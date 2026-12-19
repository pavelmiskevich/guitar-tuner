import type { StringSpec, Tuning } from './tunings';
import { findClosestString } from './tunings';
import { calculateCents, midiToFrequency } from './notes';

/**
 * Выбор целевой струны для входящего сигнала тюнера.
 *
 * Когда автоопределение выключено (пользователь выбрал конкретную струну),
 * тюнер строго держит эту струну и не перескакивает на соседние — даже при
 * сильной расстройке больше нескольких полутонов или всплеске гармоник (#116).
 * Когда автоопределение включено (`lockedStringIndex === null`), выбирается
 * ближайшая к услышанной частоте струна строя.
 */
export function resolveTuningTarget(
  freq: number,
  tuning: Tuning,
  a4: number,
  lockedStringIndex: number | null
): StringSpec {
  if (lockedStringIndex !== null) {
    const locked = tuning.strings[lockedStringIndex];
    if (locked) return locked;
  }
  return findClosestString(freq, tuning.strings, a4);
}

/**
 * Какую струну показать на экране тюнера прямо сейчас.
 *
 * В ручном режиме (`lockedStringIndex !== null`) всегда показывается выбранная
 * струна — прошлый услышанный сигнал с другой струны её не перекрывает (#116).
 * В авторежиме показывается последняя услышанная струна, а до первого звука —
 * первая струна строя (обычно 6-я E2).
 */
export function resolveDisplayedString(
  tuning: Tuning,
  lockedStringIndex: number | null,
  activeString: StringSpec | null
): StringSpec {
  if (lockedStringIndex !== null) {
    const locked = tuning.strings[lockedStringIndex];
    if (locked) return locked;
  }
  return activeString ?? tuning.strings[0];
}

/**
 * Индекс струны при ручном выключении флага «Автоопределение струны».
 *
 * Если только что звучала какая-то струна текущего строя, фиксируем именно её,
 * чтобы цель не прыгнула под руками; иначе начинаем с первой по списку (6-й).
 */
export function selectManualStringIndex(
  tuning: Tuning,
  activeString: StringSpec | null
): number {
  if (activeString) {
    const idx = tuning.strings.findIndex(s => s.stringNumber === activeString.stringNumber);
    if (idx !== -1) return idx;
  }
  return 0;
}

/**
 * Является ли услышанная частота октавным «призраком» (2× или 0.5×) текущей
 * активной струны в авторежиме (#116).
 *
 * Например, на хвосте затухания A2 остаётся почти чистая 2-я гармоника 220 Гц,
 * лежащая ровно между G3 (+200¢) и B3 (−200¢); у B3 при резонансе корпуса —
 * субоктава 123.5 Гц (+200¢ от A2). Если частота в пределах ±60¢ от октавы
 * активной струны и дальше чем 120¢ от любой реальной струны строя, её нужно
 * отбросить, чтобы шкала не сбрасывалась на чужую струну. Настоящие переходы
 * на соседние струны и октавные пары 12-струнной гитары не затрагиваются.
 */
export function isOctaveGhostOfActive(
  freq: number,
  tuning: Tuning,
  a4: number,
  activeString: StringSpec | null,
  lastMeasuredFreq?: number
): boolean {
  if (!activeString || freq <= 0) return false;
  const refFreq = lastMeasuredFreq && lastMeasuredFreq > 0
    ? lastMeasuredFreq
    : midiToFrequency(activeString.open.midi, a4);
  const nearUpperOctave = Math.abs(calculateCents(freq, refFreq * 2)) <= 60;
  const nearLowerOctave = Math.abs(calculateCents(freq, refFreq * 0.5)) <= 60;
  if (!nearUpperOctave && !nearLowerOctave) return false;

  const closest = findClosestString(freq, tuning.strings, a4);
  const distToClosest = Math.abs(calculateCents(freq, midiToFrequency(closest.open.midi, a4)));
  return distToClosest > 100;
}
