/**
 * Синтезатор физического моделирования струны (Karplus-Strong Algorithm)
 */

import { sharedAudioEngine } from './audioEngine';
import { acquireAudioContext, type AudioContextLease } from './context';

/** Запас после затухания: динамик и комната отзвучивают не мгновенно. */
const SELF_PLAY_TAIL_MS = 400;

/**
 * Отмена ноты, ожидающей возобновления контекста (см. playGuitarString).
 * Храним ровно одну: новые нажатия не должны копить отложенные ноты (#123).
 */
let cancelPending: (() => void) | null = null;

/**
 * Рендер щипка струны алгоритмом Karplus-Strong с дробной задержкой.
 *
 * Чистая функция: не трогает Web Audio, поэтому её высоту можно измерить
 * модульным тестом. Раньше длина линии задержки округлялась до целого
 * (`Math.round(sampleRate / freq)`), и на высоких нотах это давало заметную
 * расстройку — при 44100 Гц, типичных для iOS, B3 звучала на 8.9 цента ниже
 * цели, а E4 на 9.2. Тюнер честно показывал «не в строе» для собственного же
 * эталона. Остаток периода теперь берёт на себя всепропускающий фильтр.
 */
export function renderPluckedString(
  freq: number,
  sampleRate: number,
  durationSec: number
): Float32Array {
  const totalSamples = Math.floor(sampleRate * durationSec);
  const out = new Float32Array(totalSamples);

  const period = sampleRate / freq;
  // Усредняющий фильтр в петле даёт задержку в полсэмпла, остальное — линия
  // плюс всепропускающий интерполятор.
  const lineLength = Math.max(2, Math.floor(period - 0.5));
  const fraction = period - 0.5 - lineLength;
  const allpassCoeff = (1 - fraction) / (1 + fraction);

  const line = new Float32Array(lineLength);
  for (let i = 0; i < lineLength; i++) {
    line[i] = (Math.random() * 2 - 1) * 0.9; // импульс медиатора
  }

  const damping = 0.996;
  let index = 0;
  let lowpassPrev = 0;
  let allpassX = 0;
  let allpassY = 0;

  for (let i = 0; i < totalSamples; i++) {
    const sample = line[index];
    out[i] = sample;

    const lowpass = 0.5 * (sample + lowpassPrev) * damping;
    lowpassPrev = sample;

    const allpass = allpassCoeff * lowpass + allpassX - allpassCoeff * allpassY;
    allpassX = lowpass;
    allpassY = allpass;

    line[index] = allpass;
    index = (index + 1) % lineLength;
  }

  return out;
}

/**
 * Синтез щипка струны алгоритмом Karplus-Strong.
 * Возвращает длительность подавления микрофона в мс (0 при ошибке или когда
 * нота отложена до успешного resume контекста — микрофон тогда глушится при
 * фактическом старте).
 */
export function playGuitarString(
  freq: number,
  durationSec = 2.5,
  gainLevel = 0.6,
  tailMs = SELF_PLAY_TAIL_MS
): number {
  let lease: AudioContextLease | undefined;
  try {
    lease = acquireAudioContext();
    const { context: ctx, release } = lease;

    // Прежняя нота, ожидающая resume, отменяется: при возобновлении контекста
    // несколько накопленных нот ударили бы разом на currentTime === 0 (#123).
    cancelPending?.();

    const rendered = renderPluckedString(freq, ctx.sampleRate, durationSec);

    const buffer = ctx.createBuffer(1, rendered.length, ctx.sampleRate);
    buffer.getChannelData(0).set(rendered);

    const source = ctx.createBufferSource();
    source.buffer = buffer;

    const gainNode = ctx.createGain();
    gainNode.gain.setValueAtTime(gainLevel, ctx.currentTime);
    gainNode.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + durationSec);

    source.connect(gainNode);
    gainNode.connect(ctx.destination);

    const suppressMs = Math.round(durationSec * 1000 + tailMs);
    let settled = false;
    const startNote = () => {
      if (settled || ctx.state !== 'running') return;
      settled = true;
      if (cancelPending === abortNote) cancelPending = null;
      source.onended = release;
      source.start();
      // Микрофон услышит этот звук — на время воспроизведения анализ выключаем.
      sharedAudioEngine.suppressFor(suppressMs);
    };
    const abortNote = () => {
      if (settled) return;
      settled = true;
      if (cancelPending === abortNote) cancelPending = null;
      source.onended = null;
      source.disconnect();
      release();
    };

    if (ctx.state === 'running') {
      startNote();
      return suppressMs;
    }

    // 'suspended' и 'interrupted' (после звонка/Siri/фона на iOS): стартуем
    // только после успешного resume. Отказ (например, автозапуск вне жеста)
    // не уходит в unhandled rejection — нота отменяется, микрофон не глушится (#123).
    cancelPending = abortNote;
    ctx.resume().then(startNote, abortNote);
    return 0;
  } catch (e) {
    lease?.release();
    console.warn('Synth audio play error:', e);
    return 0;
  }
}
