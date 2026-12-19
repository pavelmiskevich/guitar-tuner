import { describe, it, expect } from 'vitest';
import { PitchDetector, TUNER_MIN_RMS_DB } from '../src/audio/dsp';
import { calculateCents } from '../src/domain/notes';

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
      const estimate = highDetector.detectPitch(buffer, 40, 1400);

      expect(Math.abs(calculateCents(estimate.frequency, targetFreq))).toBeLessThan(0.5);
    });
  });

  it('пропускает высокий пик гармоники внутри области нулевой задержки', () => {
    const harmonics = new Array<number>(20).fill(0);
    harmonics[0] = 0.5;
    harmonics[19] = 0.15; // Добавляет пик около 1000 Гц до первого пересечения нуля.
    const buffer = generateHarmonicBuffer(50, harmonics, sampleRate, bufferSize);

    const narrow = detector.detectPitch(buffer, 40, 100);
    const wide = detector.detectPitch(buffer, 40, 1400);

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

  it('should tolerate a DC offset in the input', () => {
    const buffer = generateSineBuffer(196.0, sampleRate, bufferSize);
    for (let i = 0; i < buffer.length; i++) buffer[i] += 0.15;

    const estimate = detector.detectPitch(buffer);

    expect(Math.abs(calculateCents(estimate.frequency, 196.0))).toBeLessThanOrEqual(0.5);
  });
});
