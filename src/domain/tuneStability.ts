/**
 * Устойчивость показаний тюнера.
 *
 * Сырая оценка высоты тона приходит ~30 раз в секунду и шумит: на атаке щипка
 * тон выше установившегося, детектор изредка ошибается на октаву, а при
 * подтяжке частота пролетает через цель за один кадр. Решать по одиночному
 * кадру, что струна настроена, нельзя — нужны сглаживание и удержание.
 */

import { calculateCents } from './notes';

/** Сколько струна должна непрерывно пробыть в допуске, чтобы считаться настроенной. */
export const IN_TUNE_HOLD_MS = 250;

/**
 * Небольшой гистерезис на выходе из удержания «В строе», в центах.
 *
 * После входа в допуск (±5¢) живая гитарная струна естественно колеблется на 1–2¢.
 * Без гистерезиса один кадр +5,3¢ на 350-й миллисекунде обнулял таймер удержания,
 * и настройка засчитывалась только со второго-третьего щипка (#116).
 */
export const IN_TUNE_HYSTERESIS_CENTS = 2;

/** Максимальный разброс между двумя первыми кадрами щипка, чтобы считать атаку устоявшейся. */
const ATTACK_AGREE_CENTS = 80;

/** В авторежиме краткий резонанс другой струны может длиться 2–3 кадра. */
const AUTO_CONFIRM_MS = 90;

/** Минимум согласованных кадров для подтверждения новой струны в авторежиме. */
const AUTO_CONFIRM_MIN_FRAMES = 3;

/**
 * Максимальный интервал между соседними кадрами внутри окна подтверждения новой струны.
 * Позволяет распознавать устойчивый тон при редких кадрах (~100 мс на слабых устройствах
 * или при пропусках), но остаётся меньше порога полной паузы (MAX_FRAME_GAP_MS), чтобы
 * разрозненные призвуки с большим разрывом перезапускали подтверждение.
 */
const AUTO_CONFIRM_MAX_GAP_MS = 150;

/** Минимальный сдвиг медианы от сглаженного значения, при котором ускоряется выход из завышенной атаки. */
const SETTLE_JUMP_CENTS = 5;

/** Максимальное расхождение текущего кадра с медианой, чтобы считать тон устоявшимся. */
const SETTLE_AGREE_CENTS = 2;

function centsDiff(a: number, b: number): number {
  return Math.abs(calculateCents(a, b));
}

/** Коэффициент плавного сглаживания частоты поверх медианы (меньше — спокойнее стрелка). */
const SMOOTH_ALPHA = 0.45;

/** Скачок больше этого порога сбрасывает сглаживание (смена струны или быстрый поворот колка). */
const SMOOTH_SNAP_CENTS = 80;

/**
 * Пауза между оценками, после которой прежние данные считаются устаревшими.
 * Пара пропущенных кадров (провал чёткости на затухании) удержание не рвёт,
 * а новый щипок после тишины начинает отсчёт заново.
 */
export const MAX_FRAME_GAP_MS = 250;

/** Скользящая медиана: одиночный выброс не доходит до стрелки. */
export class MedianSmoother {
  private readonly size: number;
  private values: number[] = [];
  private lastAt = -Infinity;

  constructor(size = 5) {
    this.size = size;
  }

  push(value: number, now: number): number {
    if (now - this.lastAt > MAX_FRAME_GAP_MS) this.values = [];
    this.lastAt = now;

    this.values.push(value);
    if (this.values.length > this.size) this.values.shift();

    const sorted = [...this.values].sort((a, b) => a - b);
    // При чётном числе значений (пока окно наполняется) берём нижнее из двух
    // средних: тогда один выброс не проходит уже со второго кадра.
    return sorted[Math.floor((sorted.length - 1) / 2)];
  }

  reset(): void {
    this.values = [];
    this.lastAt = -Infinity;
  }
}

/**
 * Фильтр высоты тона для живого экрана тюнера (#116).
 *
 * Соединяет три ступени:
 * 1. Отсечка шумовой атаки: после паузы ждёт согласованных кадров. В авторежиме
 *    проверяет также переход на другую частоту до попадания всплеска в медиану.
 * 2. Скользящая медиана на 5 кадров — гасит одиночные выбросы и дребезг.
 * 3. Мягкое экспоненциальное сглаживание в логарифмической шкале (центах) со
 *    сбросом при реальной смене струны (> 80 центов), чтобы стрелка шла плавно.
 */
export class TunerPitchFilter {
  private readonly median: MedianSmoother;
  private pending: { t: number; f: number }[] = [];
  private pendingSince = 0;
  private beforePause: number | null = null;
  private smoothed: number | null = null;
  private lastAt = -Infinity;

  constructor(medianSize = 5) {
    this.median = new MedianSmoother(medianSize);
  }

  /** Возвращает сглаженную частоту или null, пока атака нового щипка ещё не устоялась. */
  push(frequency: number, now: number, autoDetect = false): number | null {
    if (now - this.lastAt > MAX_FRAME_GAP_MS) {
      // Сохраняем только ориентир для распознавания повторного щипка.
      // В сглаживание нового звука прошлые измерения не попадают, а одиночный
      // неподтверждённый кадр между двумя паузами не затирает прежний ориентир.
      if (this.smoothed !== null) this.beforePause = this.smoothed;
      this.smoothed = null;
      this.pending = [];
      this.pendingSince = 0;
    }
    this.lastAt = now;

    const reference = this.smoothed ?? this.beforePause;
    const confirmChange = autoDetect && (reference === null ||
      centsDiff(frequency, reference) > SMOOTH_SNAP_CENTS);
    if (this.smoothed === null || confirmChange) {
      const first = this.pending[0];
      const prev = this.pending[this.pending.length - 1];
      const restart =
        first === undefined ||
        centsDiff(frequency, first.f) > ATTACK_AGREE_CENTS ||
        (confirmChange && now - prev.t > AUTO_CONFIRM_MAX_GAP_MS);
      if (restart) {
        this.pending = [{ t: now, f: frequency }];
        this.pendingSince = now;
        return null;
      }
      this.pending.push({ t: now, f: frequency });
      if (
        confirmChange &&
        (now - this.pendingSince < AUTO_CONFIRM_MS || this.pending.length < AUTO_CONFIRM_MIN_FRAMES)
      ) {
        return null;
      }
      // Подтвердили переход. Старая струна не должна влиять на новую медиану.
      this.median.reset();
      let med = frequency;
      for (const frame of this.pending) {
        med = this.median.push(frame.f, frame.t);
      }
      this.pending = [];
      this.pendingSince = 0;
      this.smoothed = med;
      return med;
    }

    this.pending = [];
    this.pendingSince = 0;
    const med = this.median.push(frequency, now);
    const jumpCents = centsDiff(med, this.smoothed);
    // После завышенной атаки медиана уже пришла к новому тону и согласна
    // с текущим кадром. Не тянем за ней ещё и старую частоту сглаживания.
    const settled = jumpCents > SETTLE_JUMP_CENTS && centsDiff(frequency, med) <= SETTLE_AGREE_CENTS;
    if (jumpCents > SMOOTH_SNAP_CENTS || settled) {
      this.smoothed = med;
    } else {
      // Интерполяция в логарифмической шкале (линейно по центам).
      this.smoothed = this.smoothed * Math.pow(med / this.smoothed, SMOOTH_ALPHA);
    }
    return this.smoothed;
  }

  reset(): void {
    this.median.reset();
    this.pending = [];
    this.pendingSince = 0;
    this.beforePause = null;
    this.smoothed = null;
    this.lastAt = -Infinity;
  }
}

export interface InTuneHoldState {
  /** Струна удерживается в допуске дольше порога. */
  stable: boolean;
  /** Истинно ровно на одном обновлении — в момент перехода в устойчивое состояние. */
  justBecameStable: boolean;
}

/** Отслеживает непрерывное удержание в допуске для конкретной струны. */
export class InTuneHold {
  private readonly holdMs: number;
  private key: number | null = null;
  private since: number | null = null;
  private lastAt = -Infinity;
  private stable = false;

  constructor(holdMs = IN_TUNE_HOLD_MS) {
    this.holdMs = holdMs;
  }

  /**
   * @param key   идентификатор струны: смена струны начинает отсчёт заново
   * @param inTune попадает ли текущее отклонение в допуск
   * @param now   метка времени кадра, мс
   */
  update(key: number, inTune: boolean, now: number): InTuneHoldState {
    const stale = now - this.lastAt > MAX_FRAME_GAP_MS;
    this.lastAt = now;

    if (!inTune || stale || key !== this.key) {
      this.key = key;
      this.since = inTune ? now : null;
      this.stable = false;
      return { stable: false, justBecameStable: false };
    }

    if (this.since === null) this.since = now;

    const wasStable = this.stable;
    this.stable = now - this.since >= this.holdMs;
    return { stable: this.stable, justBecameStable: this.stable && !wasStable };
  }

  /** Идёт ли сейчас непрерывное удержание указанной струны (для гистерезиса допуска). */
  isHolding(key: number, now: number): boolean {
    return this.key === key && this.since !== null && now - this.lastAt <= MAX_FRAME_GAP_MS;
  }

  /** Прогресс удержания «В строе» (0..1) для наглядной шкалы заполнения. */
  getProgress(now: number): number {
    if (this.stable) return 1;
    if (this.since === null || now - this.lastAt > MAX_FRAME_GAP_MS) return 0;
    return Math.max(0, Math.min(1, (now - this.since) / this.holdMs));
  }

  reset(): void {
    this.key = null;
    this.since = null;
    this.lastAt = -Infinity;
    this.stable = false;
  }
}

/**
 * Сколько тон должен держаться ровно, чтобы проверка аккорда засчитала замер.
 * Смесь двух нот на смене струны и дрейф затухания длятся меньше (#29).
 */
export const STEADY_HOLD_MS = 250;

/** Допустимый разброс сглаженного тона за время удержания, в центах. */
export const STEADY_TOLERANCE_CENTS = 4;

/**
 * Ворота устойчивого тона для проверки аккорда в «Переборе».
 *
 * Статус струны раньше перезаписывал каждый кадр детектора: переходный кадр
 * на смене ноты попадал в соседнюю струну, а дрейф затухания уводил уже
 * настроенную струну в «Высоко» (#29). Ворота пропускают частоту, только
 * когда сглаженный медианой тон держится в пределах допуска всё окно
 * удержания, и отдают медиану этого окна.
 */
export class SteadyPitchGate {
  private readonly holdMs: number;
  private readonly toleranceCents: number;
  private readonly smoother = new MedianSmoother(5);
  private window: { t: number; f: number }[] = [];
  private lastAt = -Infinity;

  constructor(holdMs = STEADY_HOLD_MS, toleranceCents = STEADY_TOLERANCE_CENTS) {
    this.holdMs = holdMs;
    this.toleranceCents = toleranceCents;
  }

  /** @returns устойчивая частота или null, пока тон не устоялся */
  push(frequency: number, now: number): number | null {
    if (now - this.lastAt > MAX_FRAME_GAP_MS) this.window = [];
    this.lastAt = now;

    this.window.push({ t: now, f: this.smoother.push(frequency, now) });
    // Самый старый оставшийся кадр — первый, что не позже начала окна: по нему
    // видно, покрывает ли окно всё время удержания.
    while (this.window.length > 1 && this.window[1].t <= now - this.holdMs) this.window.shift();
    if (now - this.window[0].t < this.holdMs) return null;

    const sorted = this.window.map(e => e.f).sort((a, b) => a - b);
    const spread = calculateCents(sorted[sorted.length - 1], sorted[0]);
    if (spread > this.toleranceCents) return null;
    return sorted[Math.floor((sorted.length - 1) / 2)];
  }

  reset(): void {
    this.smoother.reset();
    this.window = [];
    this.lastAt = -Infinity;
  }
}
