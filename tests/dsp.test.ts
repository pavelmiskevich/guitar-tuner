import { describe, it, expect } from 'vitest';
import { PitchDetector, TUNER_MIN_RMS_DB } from '../src/audio/dsp';
import { calculateCents } from '../src/domain/notes';
import { DEFAULT_TUNING, pitchSearchRange, TUNING_PRESETS } from '../src/domain/tunings';

/**
 * Генерация синтетического синусоидального буфера заданной частоты
 */
function generateSineBuffer(
  frequency: number,
  sampleRate: number,
  bufferSize: number,
  amplitude = 0.8
): Float32Array {
  const buffer = new Float32Array(bufferSize);
  for (let i = 0; i < bufferSize; i++) {
    buffer[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate);
  }
  return buffer;
}

/**
 * Генерация сигнала с гармониками
 */
function generateHarmonicBuffer(
  f0: number,
  harmonics: number[],
  sampleRate: number,
  bufferSize: number
): Float32Array {
  const buffer = new Float32Array(bufferSize);
  for (let i = 0; i < bufferSize; i++) {
    let sample = 0;
    harmonics.forEach((amp, idx) => {
      const h = idx + 1;
      sample += amp * Math.sin((2 * Math.PI * f0 * h * i) / sampleRate);
    });
    buffer[i] = sample;
  }
  return buffer;
}

describe('PitchDetector (McLeod NSDF Algorithm)', () => {
  const sampleRate = 48000;
  const bufferSize = 4096;
  const detector = new PitchDetector(sampleRate, bufferSize);

  const guitarStandardPitches = [
    { note: 'E2', targetFreq: 82.407 },
    { note: 'A2', targetFreq: 110.000 },
    { note: 'D3', targetFreq: 146.832 },
    { note: 'G3', targetFreq: 195.998 },
    { note: 'B3', targetFreq: 246.942 },
    { note: 'E4', targetFreq: 329.628 },
    { note: 'A4', targetFreq: 440.000 }
  ];

  guitarStandardPitches.forEach(({ note, targetFreq }) => {
    it(`should accurately detect pure sine wave for ${note} (~${targetFreq} Hz) with error < 0.5 cents`, () => {
      const buffer = generateSineBuffer(targetFreq, sampleRate, bufferSize);
      const estimate = detector.detectPitch(buffer);

      expect(estimate.isSilent).toBe(false);
      expect(estimate.clarity).toBeGreaterThan(0.9);

      const centsError = calculateCents(estimate.frequency, targetFreq);
      expect(Math.abs(centsError)).toBeLessThanOrEqual(0.5);
    });
  });

  describe.each([44100, 48000])('Верхняя граница при %i Гц', (rate) => {
    const highDetector = new PitchDetector(rate, bufferSize);

    it.each([
      ['C6', 1046.50],
      ['C#6', 1108.73],
      ['E6', 1318.51],
      ['около границы 1400 Гц', 1399]
    ] as const)('определяет %s по первому допустимому пику', (_note, targetFreq) => {
      const buffer = generateSineBuffer(targetFreq, rate, bufferSize, 0.1);
      const estimate = highDetector.detectPitch(buffer, { minFreq: 40, maxFreq: 1400 });

      expect(Math.abs(calculateCents(estimate.frequency, targetFreq))).toBeLessThan(0.5);
    });
  });

  it('пропускает высокий пик гармоники внутри области нулевой задержки', () => {
    const harmonics = new Array<number>(20).fill(0);
    harmonics[0] = 0.5;
    harmonics[19] = 0.15; // Добавляет пик около 1000 Гц до первого пересечения нуля.
    const buffer = generateHarmonicBuffer(50, harmonics, sampleRate, bufferSize);

    const narrow = detector.detectPitch(buffer, { minFreq: 40, maxFreq: 100 });
    const wide = detector.detectPitch(buffer, { minFreq: 40, maxFreq: 1400 });

    expect(narrow.frequency).toBeGreaterThan(45);
    expect(narrow.frequency).toBeLessThan(55);
    expect(wide.frequency).toBe(narrow.frequency);
  });

  it('should correctly detect pitch for complex harmonic timbre', () => {
    // 1-я, 2-я, 3-я, 4-я гармоники со спадом амплитуды
    const targetFreq = 110.0; // A2
    const buffer = generateHarmonicBuffer(targetFreq, [0.5, 0.3, 0.2, 0.1], sampleRate, bufferSize);
    const estimate = detector.detectPitch(buffer);

    expect(estimate.isSilent).toBe(false);
    expect(estimate.clarity).toBeGreaterThan(0.85);

    const centsError = calculateCents(estimate.frequency, targetFreq);
    expect(Math.abs(centsError)).toBeLessThan(1.0);
  });

  it('разбирает тихую струну до −86 dBFS только при повышенной чувствительности тюнера', () => {
    const quiet = generateHarmonicBuffer(110, [0.00006, 0.00003, 0.000018], sampleRate, bufferSize);
    expect(detector.detectPitch(quiet).isSilent).toBe(true);
    const tone = detector.detectPitch(quiet, { minRmsDb: TUNER_MIN_RMS_DB });
    expect(tone.isSilent).toBe(false);
    expect(tone.rms).toBeLessThan(-85);
    expect(tone.rms).toBeGreaterThan(TUNER_MIN_RMS_DB);
    expect(tone.frequency).toBeCloseTo(110, 1);
  });

  it('отбрасывает почти неслышный тон, тихий шум комнаты и неясный сигнал', () => {
    const faint = generateSineBuffer(110, sampleRate, bufferSize, 0.00001);
    expect(detector.detectPitch(faint, { minRmsDb: TUNER_MIN_RMS_DB }).isSilent).toBe(true);

    // Воспроизводимый белый и окрашенный (ФНЧ) шум комнаты в диапазоне −84…−88 dBFS.
    let seed = 42;
    const whiteNoise = new Float32Array(bufferSize);
    const roomNoise = new Float32Array(bufferSize);
    let smooth = 0;
    for (let i = 0; i < bufferSize; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const sample = (seed / 2 ** 31 - 1) * 0.00008;
      whiteNoise[i] = sample;
      smooth += 0.15 * (sample * 4.5 - smooth);
      roomNoise[i] = smooth;
    }
    const whiteEst = detector.detectPitch(whiteNoise, { minRmsDb: TUNER_MIN_RMS_DB });
    expect(whiteEst.rms).toBeGreaterThan(TUNER_MIN_RMS_DB);
    expect(whiteEst.rms).toBeLessThan(-83);
    expect(whiteEst.frequency).toBe(0);

    const roomEst = detector.detectPitch(roomNoise, { minRmsDb: TUNER_MIN_RMS_DB });
    expect(roomEst.rms).toBeGreaterThan(TUNER_MIN_RMS_DB);
    expect(roomEst.rms).toBeLessThan(-83);
    expect(roomEst.frequency).toBe(0);

    // Воспроизводимая смесь тона с шумом, прошедшая бы обычный порог ясности 0,4.
    seed = 17;
    const mixed = generateSineBuffer(110, sampleRate, bufferSize, 0.0001);
    for (let i = 0; i < mixed.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      mixed[i] += (seed / 2 ** 31 - 1) * 0.0001;
    }
    const normal = detector.detectPitch(mixed.map(x => x * 100));
    expect(normal.clarity).toBeGreaterThan(0.4);
    expect(detector.detectPitch(mixed, { minRmsDb: TUNER_MIN_RMS_DB }).frequency).toBe(0);
  });

  it('на тихом сигнале отбрасывает неясный основной тон вместо прыжка на октаву вниз', () => {
    // 110 Гц + 73,33 Гц (2/3 от 110: cos = −0,5 и на τ0, и на 2τ0) + слабая
    // субгармоника 55 Гц: на τ0 (110 Гц) NSDF ≈ 0,73 (≥ 0,85 · 0,80, но < 0,75),
    // на 2τ0 (55 Гц) NSDF ≈ 0,80 (≥ 0,75). При подъёме порога выбора первого
    // пика до 0,75 детектор пропускал бы τ0 и возвращал ложные ~55 Гц.
    const quiet = new Float32Array(bufferSize);
    for (let i = 0; i < bufferSize; i++) {
      quiet[i] =
        0.0001 * Math.sin((2 * Math.PI * 110 * i) / sampleRate) +
        0.00004 * Math.sin((2 * Math.PI * (220 / 3) * i) / sampleRate) +
        0.00002 * Math.sin((2 * Math.PI * 55 * i) / sampleRate);
    }
    const loud = detector.detectPitch(quiet.map(x => x * 100));
    expect(loud.frequency).toBeGreaterThan(105);
    expect(loud.frequency).toBeLessThan(115);
    expect(loud.clarity).toBeLessThan(0.75);

    const est = detector.detectPitch(quiet, { minRmsDb: TUNER_MIN_RMS_DB });
    expect(est.isSilent).toBe(false);
    expect(est.frequency).toBe(0);
  });

  it('не считает постоянное DC-смещение сигналом при измерении RMS и тихом пороге', () => {
    const dcOnly = new Float32Array(bufferSize).fill(0.002); // −54 dBFS до снятия DC
    const dcEst = detector.detectPitch(dcOnly, { minRmsDb: TUNER_MIN_RMS_DB });
    expect(dcEst.isSilent).toBe(true);
    expect(dcEst.rms).toBeLessThan(-95);

    let seed = 17;
    const noisyWithDc = generateSineBuffer(110, sampleRate, bufferSize, 0.0001);
    for (let i = 0; i < noisyWithDc.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      noisyWithDc[i] += (seed / 2 ** 31 - 1) * 0.0001 + 0.002;
    }
    const est = detector.detectPitch(noisyWithDc, { minRmsDb: TUNER_MIN_RMS_DB });
    expect(est.rms).toBeLessThan(-65);
    expect(est.frequency).toBe(0);
  });

  it('should identify silence for low RMS input', () => {
    const silentBuffer = new Float32Array(bufferSize); // Нулевой буфер
    const estimate = detector.detectPitch(silentBuffer);

    expect(estimate.isSilent).toBe(true);
    expect(estimate.frequency).toBe(0);
    expect(estimate.rms).toBeLessThan(-90);
  });

  // Рабочие буферы переиспользуются между кадрами — проверяем, что от предыдущего
  // вызова не остаётся состояния, влияющего на следующий результат.
  it('should give identical results on repeated calls with the same buffer', () => {
    const reused = new PitchDetector(sampleRate, bufferSize);
    const buffer = generateSineBuffer(146.832, sampleRate, bufferSize);

    const first = reused.detectPitch(buffer);
    const second = reused.detectPitch(buffer);

    expect(second.frequency).toBe(first.frequency);
    expect(second.clarity).toBe(first.clarity);
  });

  it('should not carry state between different signals', () => {
    const reused = new PitchDetector(sampleRate, bufferSize);
    const fresh = new PitchDetector(sampleRate, bufferSize);

    reused.detectPitch(generateSineBuffer(329.628, sampleRate, bufferSize));
    reused.detectPitch(new Float32Array(bufferSize));
    reused.detectPitch(generateHarmonicBuffer(110, [0.5, 0.3, 0.2, 0.1], sampleRate, bufferSize));

    const low = generateSineBuffer(82.407, sampleRate, bufferSize);
    expect(reused.detectPitch(low).frequency).toBeCloseTo(fresh.detectPitch(low).frequency, 6);
  });

  it('should handle a buffer longer than the configured size', () => {
    const small = new PitchDetector(sampleRate, 2048);
    const long = generateSineBuffer(110, sampleRate, 8192);

    const estimate = small.detectPitch(long);

    expect(Math.abs(calculateCents(estimate.frequency, 110))).toBeLessThanOrEqual(0.5);
  });

  it('не перескакивает на 2-ю гармонику E2 (164.8 Гц / D3) при слабом основном тоне (#116)', () => {
    // Типичный спектр 6-й струны E2 через микрофон ноутбука: основной тон сильно ослаблен,
    // 2-я и 4-я гармоники доминируют, а 3-я гармоника даёт отличие на периоде τ0.
    const e2Dominant2nd = generateHarmonicBuffer(82.407, [0.05, 1.0, 0.2, 0.35, 0.08], sampleRate, bufferSize);
    const est = detector.detectPitch(e2Dominant2nd);
    expect(est.isSilent).toBe(false);
    expect(Math.abs(calculateCents(est.frequency, 82.407))).toBeLessThanOrEqual(1.0);

    // Даже при полностью подавленном основном тоне (missing fundamental) удерживает E2.
    const e2MissingF0 = generateHarmonicBuffer(82.407, [0.0, 1.0, 0.18, 0.3], sampleRate, bufferSize);
    const estMissing = detector.detectPitch(e2MissingF0);
    expect(Math.abs(calculateCents(estMissing.frequency, 82.407))).toBeLessThanOrEqual(1.0);

    // Тихий щипок E2 на затухании (−78 dBFS) с доминирующей 2-й гармоникой.
    const quietE2 = generateHarmonicBuffer(82.407, [0.00001, 0.00015, 0.000035, 0.00005], sampleRate, bufferSize);
    const estQuiet = detector.detectPitch(quietE2, { minRmsDb: TUNER_MIN_RMS_DB });
    expect(estQuiet.isSilent).toBe(false);
    expect(Math.abs(calculateCents(estQuiet.frequency, 82.407))).toBeLessThanOrEqual(1.0);

    // Настоящая струна D3 (146.8 Гц) и E3 (164.8 Гц) при этом не занижаются на октаву.
    for (const freq of [146.832, 164.814, 195.998, 246.942, 329.628]) {
      const real = generateHarmonicBuffer(freq, [0.5, 0.4, 0.25, 0.15], sampleRate, bufferSize);
      const realEst = detector.detectPitch(real);
      expect(Math.abs(calculateCents(realEst.frequency, freq))).toBeLessThanOrEqual(1.0);
    }
  });

  it.each([82.407, 110, 146.832])('удерживает октаву %s Гц при сильной второй гармонике и негармоническом обертоне (#144)', (f0) => {
    // Обертон 16,5·f0 расщепляет вершину у полного периода. Меняем фазу
    // с шагом в 1/30 с: у A2 и D3 скачок проявляется только на части кадров.
    const buffer = new Float32Array(bufferSize);
    for (const scale of [0.00018, 0.14]) { // около −78 и −20 dBFS
      for (let frame = 0; frame < 30; frame++) {
        for (let i = 0; i < bufferSize; i++) {
          const x = 2 * Math.PI * f0 * (frame / 30 + i / sampleRate);
          buffer[i] = scale * (
            0.15 * Math.sin(x) + Math.sin(2 * x) + 0.06 * Math.sin(3 * x) +
            0.05 * Math.sin(4 * x) + 0.18 * Math.sin(16.5 * x)
          );
        }

        const { frequency } = detector.detectPitch(buffer, { minRmsDb: TUNER_MIN_RMS_DB });
        // Обертон смещает оценку примерно на 34 цента даже в v0.1.14.
        const label = `кадр ${frame}, амплитуда ${scale}, получено ${frequency.toFixed(2)} Гц`;
        expect(frequency, label).toBeGreaterThan(0);
        expect(Math.abs(calculateCents(frequency, f0)), label).toBeLessThan(40);
      }
    }
  });

  for (const [note, f0, preset] of [
    ['E2', 82.1, DEFAULT_TUNING], ['A2', 109.8, DEFAULT_TUNING],
    ['E1', 41.203, TUNING_PRESETS.find(t => t.id === 'bass-4')!],
    ['B0', 30.868, TUNING_PRESETS.find(t => t.id === 'bass-5')!],
  ] as const) {
    it.each([44100, 48000])(`держит тихую ${note} три секунды при доминирующей второй гармонике, %i Гц (#113)`, rate => {
      const bassDetector = new PitchDetector(rate, bufferSize);
      const options = { ...pitchSearchRange(preset, 440), minRmsDb: TUNER_MIN_RMS_DB };
      const buffer = new Float32Array(bufferSize);
      // Уже на атаке микрофон ослабил низы. За 3 с амплитуда основного
      // тона падает с 25% до 3% от второй гармоники, уровень — до −84 dBFS.
      for (let frame = 0; frame < 90; frame++) {
        for (let i = 0; i < bufferSize; i++) {
          const time = frame / 30 + i / rate;
          const x = 2 * Math.PI * f0 * time;
          const fundamental = 0.25 * (0.03 / 0.25) ** (time / 3);
          const scale = 0.00022 * 0.41 ** (time / 3);
          buffer[i] = scale * (fundamental * Math.sin(x) + Math.sin(2 * x) + 0.01 * Math.sin(3 * x));
        }
        const { frequency } = bassDetector.detectPitch(buffer, options);
        const label = `кадр ${frame}, получено ${frequency.toFixed(2)} Гц`;
        expect(frequency, label).toBeGreaterThan(0);
        expect(Math.abs(calculateCents(frequency, f0)), label).toBeLessThan(1);
      }

      // Без следов основного тона настоящую верхнюю ноту не понижаем.
      const upper = generateSineBuffer(2 * f0, rate, bufferSize, 0.0001);
      expect(bassDetector.detectPitch(upper, options).frequency).toBeCloseTo(2 * f0, 2);
    });
  }

  it('не понижает ноту на октаву из-за слабого гула рядом с половинной частотой (#113)', () => {
    for (const [f0, hum, level] of [[82.406, 50, 0.07], [110, 50, 0.05], [110, 60, 0.05], [196, 100, 0.04]]) {
      for (const rate of [44100, 48000]) {
        const input = new Float32Array(bufferSize);
        for (let i = 0; i < bufferSize; i++) {
          const t = 2 * Math.PI * i / rate;
          input[i] = 0.00018 * (Math.sin(f0 * t) + level * Math.sin(hum * t));
        }
        const { frequency } = new PitchDetector(rate).detectPitch(input, { minRmsDb: TUNER_MIN_RMS_DB });
        expect(Math.abs(frequency - f0), `${f0} Гц + гул ${hum} Гц при ${rate} Гц`).toBeLessThan(0.5);
      }
    }
  });

  it('у нижней границы принимает вершину NSDF, но не оборванный подъём (#121)', () => {
    const atLimit = detector.detectPitch(generateSineBuffer(40, sampleRate, bufferSize), { minFreq: 40 });
    expect(atLimit.frequency).toBeCloseTo(40, 2);

    const belowLimit = generateSineBuffer(36, sampleRate, bufferSize);
    expect(detector.detectPitch(belowLimit, { minFreq: 40 }).frequency).toBe(0);
    expect(detector.detectPitch(belowLimit, { minFreq: 30 }).frequency).toBeCloseTo(36, 2);
  });

  it('не берёт ложный пик на подъёме основной области NSDF при сильной верхней гармонике (#121)', () => {
    // Воспроизведение из issue: E2 82.407 Гц + 12-я гармоника 989 Гц (−14 дБ).
    // Рябь на подъёме основной положительной области NSDF давала локальный
    // максимум tau=542 (0.891 ≥ 0.85), и выбор первого пика выше порога
    // возвращал 88.56 Гц (+124¢ / F2) вместо tau=582 и точной E2.
    const cases: { label: string; f0: number; harmonics: number[] }[] = [
      { label: 'E2 + 12-я', f0: 82.407, harmonics: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.2] },
      { label: 'E2 + 12-я (сильнее)', f0: 82.407, harmonics: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.3] },
      { label: 'E1 + 12-я', f0: 41.203, harmonics: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.2] },
      { label: 'A2 + 12-я', f0: 110.0, harmonics: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.2] },
      { label: 'D3 + 11-я', f0: 146.832, harmonics: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.25] }
    ];

    for (const { label, f0, harmonics } of cases) {
      const buf = generateHarmonicBuffer(f0, harmonics, sampleRate, bufferSize);
      const est = detector.detectPitch(buf);
      expect(est.isSilent, label).toBe(false);
      expect(Math.abs(calculateCents(est.frequency, f0)), `${label}: получено ${est.frequency.toFixed(2)} Гц`).toBeLessThanOrEqual(1.0);
    }
  });

  it('не сваливает 1-ю струну E4 на G3/D3/A2 при слабом резонансе деки или фоне (#116)', () => {
    const e4Freq = 329.628;
    const cases: { label: string; harmonics: number[]; interfereHz: number; ratio: number }[] = [
      { label: 'обычная E4 + 10% 150 Гц', harmonics: [0.5, 0.4, 0.25], interfereHz: 150, ratio: 0.1 },
      { label: 'обычная E4 + 10% 220 Гц', harmonics: [0.5, 0.4, 0.25], interfereHz: 220, ratio: 0.1 },
      { label: 'обычная E4 + 20% 196 Гц', harmonics: [0.5, 0.4, 0.25], interfereHz: 196, ratio: 0.2 },
      { label: 'E4 (2-я гармоника сильнее) + 25% 220 Гц', harmonics: [0.05, 1.0, 0.15, 0.2], interfereHz: 220, ratio: 0.25 },
      { label: 'E4 (2-я гармоника сильнее) + 20% 200 Гц', harmonics: [0.05, 1.0, 0.15, 0.2], interfereHz: 200, ratio: 0.2 }
    ];

    for (const { label, harmonics, interfereHz, ratio } of cases) {
      const buf = generateHarmonicBuffer(e4Freq, harmonics, sampleRate, bufferSize);
      for (let i = 0; i < bufferSize; i++) {
        buf[i] = (buf[i] + ratio * Math.sin((2 * Math.PI * interfereHz * i) / sampleRate)) * 0.2;
      }
      const est = detector.detectPitch(buf, { minRmsDb: TUNER_MIN_RMS_DB });
      expect(est.isSilent, label).toBe(false);
      expect(Math.abs(calculateCents(est.frequency, e4Freq)), `${label}: получено ${est.frequency.toFixed(1)} Гц`).toBeLessThan(25);
    }
  });

  it('держит A2 (110 Гц) на затухании со слабыми 3-й/5-й гармониками и не уходит на 220 Гц (#116)', () => {
    const cases: { label: string; harmonics: number[]; scale: number }[] = [
      { label: 'A2 [0.25, 1, 0, 0]', harmonics: [0.25, 1.0, 0, 0], scale: 0.2 },
      { label: 'A2 [0.15, 1, 0.05, 0.05]', harmonics: [0.15, 1.0, 0.05, 0.05], scale: 0.2 },
      { label: 'A2 [0.08, 1, 0.08]', harmonics: [0.08, 1.0, 0.08], scale: 0.2 },
      { label: 'A2 [0.07, 1, 0.05]', harmonics: [0.07, 1.0, 0.05], scale: 0.2 },
      { label: 'A2 тихо −78 dBFS [0.22, 1, 0.06]', harmonics: [0.22, 1.0, 0.06], scale: 0.00018 }
    ];

    for (const { label, harmonics, scale } of cases) {
      const buf = generateHarmonicBuffer(110, harmonics, sampleRate, bufferSize);
      for (let i = 0; i < bufferSize; i++) buf[i] *= scale;
      const est = detector.detectPitch(buf, { minRmsDb: TUNER_MIN_RMS_DB });
      expect(est.isSilent, label).toBe(false);
      expect(Math.abs(calculateCents(est.frequency, 110)), `${label}: получено ${est.frequency.toFixed(1)} Гц`).toBeLessThanOrEqual(1.0);
    }
  });

  it('держит D3 (146.8 Гц) на затухании и не прыгает на 2-ю гармонику 293.7 Гц (#116)', () => {
    const d3Freq = 146.832;
    const cases: { label: string; harmonics: number[] }[] = [
      { label: 'D3 [0.25, 1, 0.05]', harmonics: [0.25, 1.0, 0.05] },
      { label: 'D3 [0.15, 1, 0.05]', harmonics: [0.15, 1.0, 0.05] },
      { label: 'D3 [0.10, 1, 0.08]', harmonics: [0.10, 1.0, 0.08] }
    ];

    for (const { label, harmonics } of cases) {
      const buf = generateHarmonicBuffer(d3Freq, harmonics, sampleRate, bufferSize);
      for (let i = 0; i < bufferSize; i++) buf[i] *= 0.2;
      const est = detector.detectPitch(buf, { minRmsDb: TUNER_MIN_RMS_DB });
      expect(est.isSilent, label).toBe(false);
      expect(Math.abs(calculateCents(est.frequency, d3Freq)), `${label}: получено ${est.frequency.toFixed(1)} Гц`).toBeLessThanOrEqual(1.0);
    }
  });

  it('не сбрасывает 2-ю струну B3 (246.9 Гц) на A2 при резонансе корпуса или призвуке 110/147 Гц (#116)', () => {
    const b3Freq = 246.942;
    for (const interfereHz of [100, 110, 146.832]) {
      const buf = generateHarmonicBuffer(b3Freq, [0.6, 0.4, 0.25], sampleRate, bufferSize);
      for (let i = 0; i < bufferSize; i++) {
        buf[i] = (buf[i] + 0.3 * Math.sin((2 * Math.PI * interfereHz * i) / sampleRate)) * 0.2;
      }
      const est = detector.detectPitch(buf, { minRmsDb: TUNER_MIN_RMS_DB });
      expect(est.isSilent).toBe(false);
      expect(Math.abs(calculateCents(est.frequency, b3Freq)), `B3 + ${interfereHz} Гц: получено ${est.frequency.toFixed(1)} Гц`).toBeLessThan(25);
    }
  });

  it('should tolerate a DC offset in the input', () => {
    const buffer = generateSineBuffer(196.0, sampleRate, bufferSize);
    for (let i = 0; i < buffer.length; i++) buffer[i] += 0.15;

    const estimate = detector.detectPitch(buffer);

    expect(Math.abs(calculateCents(estimate.frequency, 196.0))).toBeLessThanOrEqual(0.5);
  });
});
