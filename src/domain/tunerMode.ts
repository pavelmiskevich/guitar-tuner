import type { StringSpec, Tuning } from './tunings';
import { findClosestString } from './tunings';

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
