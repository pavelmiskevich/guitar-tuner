/**
 * Высокоточный алгоритм определения высоты тона (DSP)
 * Реализация McLeod Pitch Method (MPM) на основе NSDF + параболическая интерполяция + фазовое уточнение
 */

import { HeadCorrelator } from './fft';

export interface PitchEstimate {
  frequency: number;   // Гц
  clarity: number;     // 0..1 (мера уверенности детектора)
  rms: number;         // dBFS
  isSilent: boolean;
  isClipping: boolean;
}

/**
 * Длина кадра анализа в отсчётах после прореживания. При 44,1–48 кГц это
 * ~85–93 мс: два с половиной периода B0 (30,87 Гц) — достаточно, чтобы
 * найти период самой низкой басовой струны.
 */
export const ANALYSIS_LENGTH = 4096;

export interface DetectPitchOptions {
  minFreq?: number;
  maxFreq?: number;
  minRmsDb?: number;
}

const DEFAULT_MIN_FREQ = 40;
const DEFAULT_MAX_FREQ = 1400;
export const DEFAULT_MIN_RMS_DB = -65;
export const TUNER_MIN_RMS_DB = -88;

/**
 * Во сколько раз прореживать вход, чтобы частота анализа была 44,1–48 кГц.
 *
 * Кадр задан во времени, а не в отсчётах: на 96 и 192 кГц те же 4096 отсчётов
 * покрывали бы 43 и 21 мс, и нижняя граница поднималась до 47 и 94 Гц (не
 * определялась даже E2 гитары). Брать вдвое-вчетверо более длинный кадр без
 * прореживания — квадратично дороже, а для диапазона до 1400 Гц лишняя
 * частота дискретизации ничего не даёт.
 */
export function decimationFactor(sampleRate: number): number {
  return Math.max(1, Math.floor(sampleRate / 44100));
}

/**
 * Прореживание усреднением блоков по `factor` отсчётов. Усреднение — заодно
 * простой фильтр нижних частот: на 96/192 кГц выше новой частоты Найквиста
 * лежит только ультразвук, которого у струны и микрофона практически нет.
 */
export function decimate(input: Float32Array, factor: number, output: Float32Array): void {
  const count = Math.min(output.length, Math.floor(input.length / factor));
  // Берём последние отсчёты входа: они самые свежие.
  const offset = input.length - count * factor;
  for (let i = 0; i < count; i++) {
    let sum = 0;
    const start = offset + i * factor;
    for (let k = 0; k < factor; k++) sum += input[start + k];
    output[i] = sum / factor;
  }
}

/** Предвычисленное окно Ханна для точечной оценки гармоник (Гёрцель). */
function buildHannWindow(len: number): Float32Array {
  const win = new Float32Array(len);
  const denom = Math.max(1, len - 1);
  for (let i = 0; i < len; i++) {
    win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / denom);
  }
  return win;
}

export class PitchDetector {
  private sampleRate: number;
  private cutoffRate: number;
  private nsdfBuffer: Float32Array;

  // Рабочие буферы живут вместе с детектором: detectPitch вызывается до 30 раз
  // в секунду, и аллокации на кадр создавали заметное давление на сборщик мусора.
  private preprocessed: Float32Array;
  private squarePrefix: Float64Array;
  private peakTaus: Int32Array;
  private peakCount = 0;
  private hannWindow: Float32Array;
  private correlator = new HeadCorrelator();
  private acf: Float64Array;

  constructor(sampleRate = 48000, bufferSize = 4096, cutoffRate = 0.85) {
    this.sampleRate = sampleRate;
    this.cutoffRate = cutoffRate;
    this.nsdfBuffer = new Float32Array(bufferSize);
    this.preprocessed = new Float32Array(bufferSize);
    this.squarePrefix = new Float64Array(bufferSize + 1);
    this.peakTaus = new Int32Array(Math.floor(bufferSize / 2) + 1);
    this.hannWindow = buildHannWindow(bufferSize);
    this.acf = new Float64Array(bufferSize);
  }

  /** Входной буфер может оказаться длиннее заявленного — тогда буферы растут один раз. */
  private ensureCapacity(len: number): void {
    if (this.preprocessed.length >= len) return;
    this.nsdfBuffer = new Float32Array(len);
    this.preprocessed = new Float32Array(len);
    this.squarePrefix = new Float64Array(len + 1);
    this.peakTaus = new Int32Array(Math.floor(len / 2) + 1);
    this.hannWindow = buildHannWindow(len);
    this.acf = new Float64Array(len);
  }

  /** Энергия сигнала на заданной частоте (Гёрцель, по умолчанию с окном Ханна). */
  private goertzelEnergy(buffer: Float32Array, len: number, freq: number, useHann = true): number {
    if (freq <= 0 || freq >= this.sampleRate * 0.45) return 0;
    const omega = (2 * Math.PI * freq) / this.sampleRate;
    const coeff = 2 * Math.cos(omega);
    const win = this.hannWindow;
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < len; i++) {
      const s0 = buffer[i] * (useHann ? win[i] : 1) + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return s1 * s1 + s2 * s2 - coeff * s1 * s2;
  }

  /**
   * Расчёт RMS (уровня громкости) в dBFS и проверка клиппинга.
   *
   * RMS считается после снятия DC-смещения: постоянная составляющая микрофона
   * на уровне −60 dBFS иначе обходила бы тихий порог −88 dBFS и «подвешивала»
   * VU-метр в тишине. Клиппинг проверяется по сырым отсчётам до снятия DC.
   */
  public computeRmsAndClipping(buffer: Float32Array): { rmsDb: number; isClipping: boolean } {
    const len = buffer.length;
    if (len === 0) return { rmsDb: -100, isClipping: false };

    let mean = 0;
    let clipCount = 0;

    for (let i = 0; i < len; i++) {
      const val = buffer[i];
      if (Math.abs(val) >= 0.98) clipCount++;
      mean += val;
    }
    mean /= len;

    let sumSq = 0;
    for (let i = 0; i < len; i++) {
      const centered = buffer[i] - mean;
      sumSq += centered * centered;
    }

    const rms = Math.sqrt(sumSq / len);
    const rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -100;
    const isClipping = clipCount > len * 0.01;

    return { rmsDb, isClipping };
  }

  /**
   * Предобработка сигнала: удаление DC-смещения
   */
  private preprocess(input: Float32Array, output: Float32Array, len: number): void {
    let mean = 0;
    for (let i = 0; i < len; i++) mean += input[i];
    mean /= len;

    for (let i = 0; i < len; i++) {
      output[i] = input[i] - mean;
    }
  }

  /**
   * Вычисление Normalized Square Difference Function (NSDF) для задержек 0..maxTau+1.
   *
   * Окно суммирования — всё, что остаётся от кадра после самой большой
   * задержки: W = len − maxTau − 1. Раньше окно и диапазон задержек были жёстко
   * равны половине кадра, и период длиннее половины кадра не находился вовсе
   * (B0, спущенная E1). Теперь узкий диапазон (гитара) даёт длинное окно и
   * меньше работы, широкий (бас) — более короткое окно, но период в него влезает.
   *
   * Знаменатель m(τ) = Σ x[i]² + Σ x[i+τ]² берётся из префикс-сумм квадратов —
   * O(1) на каждую задержку. Префикс-суммы в Float64, иначе на тысячах
   * отсчётов накапливается ошибка округления и знаменатель уводит частоту.
   */
  private computeNSDF(buffer: Float32Array, len: number, maxTau: number): void {
    const window = len - maxTau - 1;
    const prefix = this.squarePrefix;

    prefix[0] = 0;
    for (let i = 0; i < len; i++) {
      prefix[i + 1] = prefix[i] + buffer[i] * buffer[i];
    }
    const headEnergy = prefix[window];

    // Числитель — корреляция начала кадра со всем кадром, через БПФ (#14):
    // прямой двойной цикл стоил 2,6–4,2 млн умножений на кадр.
    this.correlator.correlate(buffer, len, window, maxTau + 1, this.acf);

    for (let tau = 0; tau <= maxTau + 1; tau++) {
      const acf = this.acf[tau];

      const divisorM = headEnergy + (prefix[tau + window] - prefix[tau]);
      this.nsdfBuffer[tau] = divisorM > 1e-9 ? (2 * acf) / divisorM : 0;
    }
  }

  /** Сильнейший пик NSDF в окрестности ожидаемой задержки (±3%, но не менее 2 отсчётов). */
  private findPeakNear(expectedTau: number, localPeakLimit?: number): number {
    const tol = Math.max(2, Math.round(expectedTau * 0.03));
    let bestTau = -1;
    let bestVal = 0;
    for (let i = 0; i < this.peakCount; i++) {
      const tau = this.peakTaus[i];
      if (Math.abs(tau - expectedTau) <= tol) {
        const val = this.nsdfBuffer[tau];
        if (val > bestVal) {
          bestVal = val;
          bestTau = tau;
        }
      }
    }
    if (bestTau !== -1 || localPeakLimit === undefined) return bestTau;

    // При расщеплении вершины ключевой пик области может выйти за допуск
    // (#144). Только для проверки нижней октавы ищем оставшийся локальный
    // пик внутри допуска. Не принимаем оборванный подъём у maxTau (#121).
    const nsdf = this.nsdfBuffer;
    const end = Math.min(expectedTau + tol, localPeakLimit - 1);
    for (let tau = expectedTau - tol; tau <= end; tau++) {
      const val = nsdf[tau];
      if (val > bestVal && val > nsdf[tau - 1] && val >= nsdf[tau + 1]) {
        bestTau = tau;
        bestVal = val;
      }
    }
    return bestTau;
  }

  /**
   * Есть ли у предполагаемого основного тона `fLo` спектральная поддержка
   * нечётных гармоник (`3·fLo`, `5·fLo`, а для баса при `allowF0Peak` — также
   * острый локальный пик на самой `fLo`, чтобы не путать основной тон с утечкой
   * соседнего резонанса деки).
   */
  private hasOddHarmonicSupport(len: number, fLo: number, allowF0Peak: boolean): boolean {
    const eEven =
      this.goertzelEnergy(this.preprocessed, len, 2 * fLo) +
      this.goertzelEnergy(this.preprocessed, len, 4 * fLo);
    if (eEven <= 0) return false;

    const eOddUpper =
      this.goertzelEnergy(this.preprocessed, len, 3 * fLo) +
      this.goertzelEnergy(this.preprocessed, len, 5 * fLo);
    if (eOddUpper >= 0.005 * eEven) return true;

    if (allowF0Peak) {
      const binHz = this.sampleRate / len;
      const pF0 = this.goertzelEnergy(this.preprocessed, len, fLo);
      if (pF0 + eOddUpper >= 0.005 * eEven) {
        const pLeft = this.goertzelEnergy(this.preprocessed, len, fLo - binHz);
        const pRight = this.goertzelEnergy(this.preprocessed, len, fLo + binHz);
        if (pF0 > pLeft * 1.5 && pF0 > pRight * 1.5) return true;
      }
    }
    return false;
  }

  /**
   * На B0 в кадре всего 2–3 периода. В окне Ханна сильная вторая гармоника
   * искажает соседние отсчёты спектра вокруг слабой первой (#113).
   * На целом числе периодов синусоиды f0 и 2·f0 ортогональны без окна.
   */
  private hasWeakFundamental(len: number, maxTau: number, tau: number, gain: number): boolean {
    // Близкий гул тоже даёт энергию на f0. При удвоении периода сигнал
    // должен повторяться: остаток 1 − NSDF мал относительно прироста.
    // Сравниваем по вершине параболы, чтобы дробная задержка не портила
    // оценку слабого тона между двумя отсчётами.
    const peak = this.nsdfBuffer[tau];
    const left = this.nsdfBuffer[tau - 1];
    const right = this.nsdfBuffer[tau + 1];
    const refinedPeak = peak + (right - left) ** 2 / (8 * (2 * peak - left - right));
    // Вычитаем из 1 − NSDF вклад разницы громкости двух окон из computeNSDF:
    // затухание само по себе не меняет форму волны.
    const window = len - maxTau - 1;
    const head = this.squarePrefix[window];
    const shifted = this.squarePrefix[tau + window] - this.squarePrefix[tau];
    const levelLoss = (Math.sqrt(head) - Math.sqrt(shifted)) ** 2 / (head + shifted);
    if (1 - refinedPeak - levelLoss > 0.002 * gain) return false;

    const count = Math.floor(len / tau) * tau;
    const energy = this.goertzelEnergy(this.preprocessed, count, this.sampleRate / tau, false);
    // Доля мощности f0: требуем хотя бы 2,5% по амплитуде.
    return 2 * energy >= 0.025 ** 2 * count * this.squarePrefix[count];
  }

  /**
   * Поиск пиков NSDF выше порога с параболической интерполяцией
   */
  public detectPitch(buffer: Float32Array, options: DetectPitchOptions = {}): PitchEstimate {
    const minFreq = options.minFreq ?? DEFAULT_MIN_FREQ;
    const maxFreq = options.maxFreq ?? DEFAULT_MAX_FREQ;
    const minRmsDb = options.minRmsDb ?? DEFAULT_MIN_RMS_DB;

    const { rmsDb, isClipping } = this.computeRmsAndClipping(buffer);

    if (rmsDb < minRmsDb) {
      return { frequency: 0, clarity: 0, rms: rmsDb, isSilent: true, isClipping };
    }

    const len = buffer.length;
    this.ensureCapacity(len);
    this.preprocess(buffer, this.preprocessed, len);

    const minTau = Math.max(2, Math.floor(this.sampleRate / maxFreq));
    // Период должен целиком помещаться в окно суммирования (W ≥ maxTau), иначе
    // NSDF на больших задержках считается по обрывку и врёт. Поэтому задержка
    // ограничена примерно половиной кадра — для 4096 отсчётов на 48 кГц это ~23 Гц.
    const maxTau = Math.min(Math.floor((len - 2) / 2), Math.ceil(this.sampleRate / minFreq) + 1);
    if (maxTau <= minTau) {
      return { frequency: 0, clarity: 0, rms: rmsDb, isSilent: false, isClipping };
    }
    this.computeNSDF(this.preprocessed, len, maxTau);

    // Правило MPM: на каждую положительную область — один ключевой максимум
    // (самый высокий локальный пик). Рябь на подъёме основной
    // области иначе попадала в список первым пиком и выбор «первый выше порога»
    // давал частоту вне полутона (#121).
    const peaks = this.peakTaus;
    this.peakCount = 0;
    // Начальная положительная область относится к нулевой задержке.
    // Её конец ищем от начала NSDF: первая область с периодом сигнала
    // может начаться раньше minTau, а её пик — уже внутри диапазона.
    let firstNonPositiveTau = 1;
    while (firstNonPositiveTau < maxTau && this.nsdfBuffer[firstNonPositiveTau] > 0) {
      firstNonPositiveTau++;
    }

    let regionMaxTau = -1;
    let regionMaxVal = 0;

    for (let tau = Math.max(minTau, firstNonPositiveTau + 1); tau < maxTau; tau++) {
      const val = this.nsdfBuffer[tau];
      const prev = this.nsdfBuffer[tau - 1];

      if (val <= 0) {
        if (regionMaxTau !== -1) peaks[this.peakCount++] = regionMaxTau;
        regionMaxTau = -1;
        regionMaxVal = 0;
        continue;
      }

      // Проверяем и правого соседа: на границе maxTau область может
      // всё ещё расти, а интерполяция на склоне даёт ложную частоту.
      if (val > regionMaxVal && val > prev && val >= this.nsdfBuffer[tau + 1]) {
        regionMaxTau = tau;
        regionMaxVal = val;
      }
    }

    if (regionMaxTau !== -1) peaks[this.peakCount++] = regionMaxTau;

    if (this.peakCount === 0) {
      return { frequency: 0, clarity: 0, rms: rmsDb, isSilent: false, isClipping };
    }

    let highestPeak = 0;
    for (let i = 0; i < this.peakCount; i++) {
      const val = this.nsdfBuffer[peaks[i]];
      if (val > highestPeak) highestPeak = val;
    }

    // Мягкий порог пика (0.25) для акустических гармоник и 3-й струны G.
    // Ниже обычного порога микрофона (−65 dBFS) принимаем только явно
    // периодический сигнал, чтобы шум комнаты не рождал показания.
    const quietMinClarity = rmsDb < DEFAULT_MIN_RMS_DB ? 0.75 : 0;
    if (highestPeak < Math.max(quietMinClarity, 0.25)) {
      return { frequency: 0, clarity: highestPeak, rms: rmsDb, isSilent: false, isClipping };
    }

    // Первый пик выбираем по обычному правилу MPM (cutoffRate * highestPeak),
    // а уже затем проверяем quietMinClarity: поднимать порог самого выбора
    // нельзя — если основной тон даёт 0,72, а субгармоника 2τ — 0,76, цикл
    // пропустил бы основной тон и ошибся на октаву вниз.
    const threshold = this.cutoffRate * highestPeak;
    let chosenTau = peaks[0];

    for (let i = 0; i < this.peakCount; i++) {
      if (this.nsdfBuffer[peaks[i]] >= threshold) {
        chosenTau = peaks[i];
        break;
      }
    }

    // Двусторонняя октавная защита со спектральной проверкой (#116):
    // 1. Октава ВНИЗ: при затухании басовых струн (E2 → 164.8 Гц, A2 → 220 Гц)
    //    2-я/4-я гармоника часто сильнее основного тона; понижаем только при
    //    приросте NSDF и спектральном подтверждении нижнего тона.
    let movedDown = false;
    for (let step = 0; step < 2; step++) {
      const expectedTau = chosenTau * 2;
      if (expectedTau >= maxTau) break;
      const candTau = this.findPeakNear(expectedTau, maxTau);
      if (candTau === -1) break;

      const bestVal = this.nsdfBuffer[candTau];
      const fLo = this.sampleRate / candTau;
      const gain = bestVal - this.nsdfBuffer[chosenTau];
      const supported = bestVal >= 0.82 && gain >= 0.012 &&
        this.hasOddHarmonicSupport(len, fLo, fLo <= 155);
      // При амплитуде f0 около 3% прирост NSDF составляет всего ~0,002.
      // Снижаем порог только на первой октаве почти периодичного баса.
      const weakBass = !supported && step === 0 && fLo <= 120 &&
        bestVal >= 0.995 && gain >= 0.0012 && this.hasWeakFundamental(len, maxTau, candTau, gain);
      if (supported || weakBass) {
        chosenTau = candTau;
        movedDown = true;
        continue;
      }
      break;
    }

    // 2. Октава ВВЕРХ: если резонанс деки (~100 Гц) или призвук соседа (110 Гц)
    //    просадил пик B3/E4 ниже порога MPM и алгоритм упал на ложную субоктаву
    //    (например B3 → 123.5 Гц / A2), проверяем половинную задержку: при
    //    отсутствии нечётных гармоник у выбранной субоктавы возвращаем основной тон.
    if (!movedDown) {
      const halfExpected = Math.round(chosenTau / 2);
      if (halfExpected >= minTau) {
        const candTau = this.findPeakNear(halfExpected);
        if (candTau !== -1 && this.nsdfBuffer[candTau] >= 0.55) {
          const fLo = this.sampleRate / chosenTau;
          const eEven =
            this.goertzelEnergy(this.preprocessed, len, 2 * fLo) +
            this.goertzelEnergy(this.preprocessed, len, 4 * fLo);
          if (eEven > 0 && !this.hasOddHarmonicSupport(len, fLo, true)) {
            chosenTau = candTau;
          }
        }
      }
    }

    if (this.nsdfBuffer[chosenTau] < quietMinClarity) {
      return { frequency: 0, clarity: this.nsdfBuffer[chosenTau], rms: rmsDb, isSilent: false, isClipping };
    }

    // Параболическая интерполяция вокруг выбранного пика
    const alpha = this.nsdfBuffer[chosenTau - 1];
    const beta = this.nsdfBuffer[chosenTau];
    const gamma = this.nsdfBuffer[chosenTau + 1];
    const denom = alpha - 2 * beta + gamma;
    const delta = denom !== 0 ? (alpha - gamma) / (2 * denom) : 0;

    const refinedTau = chosenTau + delta;
    const frequency = refinedTau > 0 ? this.sampleRate / refinedTau : 0;
    const clarity = Math.max(0, Math.min(1, beta));

    return {
      frequency,
      clarity,
      rms: rmsDb,
      isSilent: false,
      isClipping
    };
  }
}
