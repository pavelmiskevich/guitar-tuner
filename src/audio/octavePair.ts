import { calculateCents } from '../domain/notes';
import { MAX_FRAME_GAP_MS, STEADY_HOLD_MS } from '../domain/tuneStability';
import type { Tuning } from '../domain/tunings';
import { ARPEGGIO_WINDOW_CENTS, type StringTuningStatus } from './chordAnalyzer';
import { computeSpectrum, findPeakNear } from './spectrum';

/** Для короткого захвата и слившихся пиков оставляем монофоническую оценку. */
export function measureOctavePair(
  samples: Float32Array,
  sampleRate: number,
  lowTarget: number,
  highB = 0
) {
  const duration = samples.length / sampleRate;
  if (duration < 0.3) return null;
  const spectrum = computeSpectrum(samples, sampleRate);
  const fundamental = findPeakNear(spectrum, lowTarget, ARPEGGIO_WINDOW_CENTS);
  if (!fundamental || fundamental.db < spectrum.maxDb - 25) return null;

  // Нечётные гармоники принадлежат нижней струне. По 1-й и 5-й находим
  // её фактическую жёсткость: (f_h / h)² = f0² + f0²·B·h².
  const third = findPeakNear(spectrum, 3 * fundamental.frequency, 30);
  const fifth = findPeakNear(spectrum, 5 * fundamental.frequency, 30);
  if (!third || !fifth || Math.min(third.db, fifth.db) < spectrum.maxDb - 40) return null;
  const slope = Math.max(0, ((fifth.frequency / 5) ** 2 - fundamental.frequency ** 2) / 24);
  const base = fundamental.frequency ** 2 - slope;
  const lowPartial = (h: number) => h * Math.sqrt(base + slope * h * h);
  if (Math.abs(calculateCents(third.frequency, lowPartial(3))) > 2) return null;

  // У окна Ханна первое обнуление на 2/T. Оставляем запас на затухание
  // и ошибку экстраполяции: близкий пик может быть чётной гармоникой баса.
  const offsets: number[] = [];
  const radiusHz = 2.3 / duration;
  for (let h = 1; h <= 5; h++) {
    const expected = lowTarget * 2 * h * Math.sqrt(1 + highB * h * h);
    const other = lowPartial(2 * h);
    const peak = findPeakNear(spectrum, expected, ARPEGGIO_WINDOW_CENTS, { frequency: other, radiusHz });
    if (!peak || peak.db < spectrum.maxDb - 35) continue;
    if (Math.abs(peak.frequency - other) < radiusHz ||
        Math.abs(calculateCents(peak.frequency, other)) < 5) continue;
    offsets.push(calculateCents(peak.frequency, expected));
  }

  // Один отдельный пик не доказывает наличие второй струны.
  if (offsets.length < 2 || Math.max(...offsets) - Math.min(...offsets) > 4) return null;
  return {
    lowCents: calculateCents(Math.sqrt(base), lowTarget),
    highCents: offsets.reduce((sum, value) => sum + value, 0) / offsets.length,
    usedPartials: offsets.length
  };
}

type CaptureSource = {
  getCaptureWindowMs(): number;
  getRecentSamples(): { samples: Float32Array; sampleRate: number } | null;
};

/** Один спектр за окно, вне рендера. Между замерами монофоническая оценка
 * смеси не должна перезаписывать уже разделённые частоты. */
export class OctavePairCapture {
  private previousLow = -1;
  private lastAt = -Infinity;
  private nextAt = 0;
  private pair: ReturnType<typeof measureOctavePair> = null;

  reset(): void {
    this.previousLow = -1;
    this.lastAt = -Infinity;
    this.nextAt = 0;
    this.pair = null;
  }

  refine(
    statuses: StringTuningStatus[], index: number, partner: number,
    tuning: Tuning, tolerance: number, now: number, source: CaptureSource
  ): StringTuningStatus[] {
    const [low, high] = statuses[index].targetFreq < statuses[partner].targetFreq
      ? [index, partner] : [partner, index];
    const windowMs = source.getCaptureWindowMs();
    if (low !== this.previousLow || now - this.lastAt > MAX_FRAME_GAP_MS) {
      this.previousLow = low;
      this.pair = null;
      // Ворота уже дождались устойчивого тона. Дозаполняем окно этим же хором.
      this.nextAt = now + Math.max(0, windowMs - STEADY_HOLD_MS);
    }
    this.lastAt = now;
    if (now >= this.nextAt) {
      const capture = source.getRecentSamples();
      if (!capture) return statuses;
      this.nextAt = now + windowMs;
      this.pair = measureOctavePair(
        capture.samples, capture.sampleRate, statuses[low].targetFreq, tuning.strings[high].inharmonicityB
      );
    } else if (!this.pair) {
      // Пока копится окно, предыдущая оценка напарницы остаётся на экране.
      return statuses;
    }
    if (!this.pair) {
      // Новый щипок не подтвердил прежний спектральный замер напарницы.
      // Прямой замер отдельной струны (один тон) при этом сохраняем.
      if ((statuses[partner].usedPartials ?? 0) <= 1) return statuses;
      const updated = [...statuses];
      updated[partner] = {
        ...statuses[partner], status: 'unmeasured', measuredFreq: 0, cents: 0,
        confidence: 'none', usedPartials: 0
      };
      return updated;
    }

    const updated = [...statuses];
    const assign = (idx: number, cents: number, usedPartials: number) => {
      updated[idx] = {
        ...statuses[idx], cents, usedPartials, confidence: 'medium',
        measuredFreq: statuses[idx].targetFreq * 2 ** (cents / 1200),
        status: cents < -tolerance ? 'low' : cents > tolerance ? 'high' : 'in-tune'
      };
    };
    assign(low, this.pair.lowCents, 3);
    assign(high, this.pair.highCents, this.pair.usedPartials);
    return updated;
  }
}
