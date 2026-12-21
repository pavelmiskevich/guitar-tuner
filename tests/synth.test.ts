import { describe, it, expect, vi } from 'vitest';
import { renderPluckedString } from '../src/audio/synth';
import { midiToFrequency, calculateCents } from '../src/domain/notes';
import { TUNING_PRESETS } from '../src/domain/tunings';

/**
 * Оценка основного тона автокорреляцией с параболическим уточнением пика.
 * Берём установившуюся часть сигнала: в первых миллисекундах ещё слышен
 * широкополосный импульс медиатора.
 */
function estimateFrequency(buffer: Float32Array, sampleRate: number): number {
  const start = Math.floor(buffer.length * 0.2);
  const length = Math.min(16384, buffer.length - start);
  const x = buffer.subarray(start, start + length);

  const correlationAt = (lag: number): number => {
    let sum = 0;
    for (let i = 0; i < length - lag; i++) sum += x[i] * x[i + lag];
    return sum;
  };

  const minLag = Math.floor(sampleRate / 500);
  const maxLag = Math.floor(sampleRate / 60);
  let bestLag = minLag;
  let best = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const value = correlationAt(lag);
    if (value > best) {
      best = value;
      bestLag = lag;
    }
  }

  const before = correlationAt(bestLag - 1);
  const after = correlationAt(bestLag + 1);
  const shift = (before - after) / (2 * (before - 2 * best + after));
  return sampleRate / (bestLag + shift);
}

describe('Синтез щипка струны', () => {
  // 44100 — типичная частота на iOS, 48000 — на десктопе. Ошибка округления
  // линии задержки зависит от частоты дискретизации, поэтому проверяем обе.
  const sampleRates = [44100, 48000];
  const standardE = TUNING_PRESETS[0];

  for (const sampleRate of sampleRates) {
    for (const string of standardE.strings) {
      const target = midiToFrequency(string.open.midi);
      const name = `${string.open.name}${string.open.octave}`;

      it(`${name} звучит в цель при ${sampleRate} Гц`, () => {
        const rendered = renderPluckedString(target, sampleRate, 1);
        const measured = estimateFrequency(rendered, sampleRate);
        const cents = calculateCents(measured, target);

        // Порог «в строе» в приложении — 5 центов при строгой настройке 3.
        // Эталон обязан быть заметно точнее, иначе тюнер ловит собственный звук
        // как расстроенный: до исправления B3 при 44100 давала -8.9 цента.
        expect(Math.abs(cents), `${name}: отклонение ${cents.toFixed(2)}¢`).toBeLessThan(1);
      });
    }
  }

  it('высокие ноты не уходят по высоте сильнее низких', () => {
    // Ошибка целочисленной линии задержки росла с частотой: на A4 она была
    // максимальной. Проверяем именно верх диапазона.
    for (const sampleRate of sampleRates) {
      const target = 440;
      const measured = estimateFrequency(renderPluckedString(target, sampleRate, 1), sampleRate);
      const cents = calculateCents(measured, target);
      expect(Math.abs(cents), `A4 при ${sampleRate}: ${cents.toFixed(2)}¢`).toBeLessThan(1);
    }
  });
});

// ——— playGuitarString: жизнь AudioContext (#123) ———

const h = vi.hoisted(() => {
  class FakeSource {
    buffer: unknown = null;
    onended: (() => void) | null = null;
    started = 0;
    disconnected = false;
    connect() {}
    disconnect() {
      this.disconnected = true;
    }
    start() {
      this.started++;
    }
  }
  class FakeCtx {
    state: string = 'running';
    sampleRate = 48000;
    currentTime = 0;
    destination = {};
    resumeCalls = 0;
    resumeSettled = 0;
    sources: FakeSource[] = [];
    resumeBehavior: 'resolve' | 'reject' = 'resolve';
    resume(): Promise<void> {
      this.resumeCalls++;
      if (this.resumeBehavior === 'reject') return Promise.reject(new Error('not allowed'));
      return Promise.resolve().then(() => {
        this.resumeSettled++;
        this.state = 'running';
      });
    }
    createBuffer(_ch: number, length: number) {
      const data = new Float32Array(length);
      return { length, getChannelData: () => data };
    }
    createBufferSource() {
      const s = new FakeSource();
      this.sources.push(s);
      return s;
    }
    createGain() {
      return {
        gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
        connect: () => {},
        disconnect: () => {},
      };
    }
  }
  return {
    ctx: new FakeCtx(),
    releases: 0,
    suppress: vi.fn(),
    FakeCtx,
  };
});

vi.mock('../src/audio/context', () => ({
  acquireAudioContext: () => ({
    context: h.ctx,
    setPaused: () => {},
    release: () => {
      h.releases++;
    },
  }),
}));
vi.mock('../src/audio/audioEngine', () => ({
  sharedAudioEngine: { suppressFor: h.suppress },
}));

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('playGuitarString и приостановленный контекст (#123)', () => {
  const setup = (state: string) => {
    h.ctx = new h.FakeCtx();
    h.ctx.state = state;
    h.releases = 0;
    h.suppress.mockClear();
  };

  it('на работающем контексте нота стартует сразу и глушит микрофон', async () => {
    setup('running');
    const { playGuitarString } = await import('../src/audio/synth');
    const ms = playGuitarString(110, 0.5, 0.6, 200);
    expect(ms).toBe(700);
    expect(h.ctx.sources[0].started).toBe(1);
    expect(h.suppress).toHaveBeenCalledWith(700);
  });

  it("'interrupted' (iOS после звонка/Siri): нота стартует только после resume", async () => {
    setup('interrupted');
    const { playGuitarString } = await import('../src/audio/synth');
    playGuitarString(110, 0.5, 0.6, 200);
    // До возобновления контекста ноту планировать нельзя: на приостановленном
    // контексте currentTime стоит, и ноты играют «гором» при первом клике.
    expect(h.ctx.sources[0].started).toBe(0);
    expect(h.suppress).not.toHaveBeenCalled();
    await flush();
    expect(h.ctx.resumeCalls).toBe(1);
    expect(h.ctx.sources[0].started).toBe(1);
    expect(h.suppress).toHaveBeenCalledWith(700);
  });

  it('отказ resume(): нота отменена, микрофон не заглушён, ноль возвращён', async () => {
    setup('suspended');
    h.ctx.resumeBehavior = 'reject';
    const { playGuitarString } = await import('../src/audio/synth');
    const ms = playGuitarString(110, 0.5, 0.6, 200);
    await flush();
    expect(ms).toBe(0);
    expect(h.ctx.sources[0].started).toBe(0);
    expect(h.ctx.sources[0].disconnected).toBe(true);
    expect(h.suppress).not.toHaveBeenCalled();
    expect(h.releases).toBe(1);
  });

  it('серия нот на приостановленном контексте не копится: стартует только последняя', async () => {
    setup('suspended');
    const { playGuitarString } = await import('../src/audio/synth');
    playGuitarString(110, 0.5);
    playGuitarString(220, 0.5);
    playGuitarString(330, 0.5);
    await flush();
    const started = h.ctx.sources.map((s) => s.started);
    expect(started).toEqual([0, 0, 1]);
    expect(h.suppress).toHaveBeenCalledTimes(1);
    // отказавшие/отменённые ноты освобождают свои путёвки контекста
    expect(h.releases).toBe(2);
  });
});
