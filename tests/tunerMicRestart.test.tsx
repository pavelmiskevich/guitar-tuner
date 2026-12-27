// @vitest-environment jsdom
/**
 * Быстрый перезапуск микрофона в окне удержания «В строе» (#171, замечание P2).
 *
 * В E2E перезапуск занимает 500+ мс, и удержание успевает устареть само по
 * порогу MAX_FRAME_GAP_MS — выключенный `holdRef.current.reset()` в TunerScreen
 * остаётся незамеченным. Здесь время кадров подконтрольно тесту: после
 * стоп/старт первый принятый кадр приходит через 120 мс (< 250 мс), и без
 * сброса старое удержание «воскресает» — галочка ✓ возвращается на первом же
 * кадре вместо нового полного удержания.
 *
 * React-компоненты рендерятся в jsdom; аудиодвижок и хук микрофона — заглушки
 * с управляемыми подписками и временем (performance.now).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { PitchEstimate } from '../src/audio/dsp';
import type { Microphone } from '../src/audio/useMicrophone';
import { DEFAULT_TUNING, TUNING_PRESETS } from '../src/domain/tunings';

interface EngineListener {
  (estimate: PitchEstimate, timeBuf: Float32Array, freqBuf: Float32Array, sampleRate: number): void;
}

const h = vi.hoisted(() => {
  const engineListeners = new Set<(estimate: unknown) => void>();
  const micListeners = new Set<() => void>();
  let version = 0;
  return {
    engineListeners,
    /** Снимок хука микрофона: поля меняет setMic(), version зовёт re-render. */
    mic: {
      state: 'running',
      error: null,
      issue: null,
      isOn: true,
      isPaused: false,
      isRequesting: false,
      isBlocked: false,
      start: async () => true,
      stop: () => {},
      toggle: async () => {},
    },
    micVersion: () => version,
    subscribeMic(listener: () => void): () => void {
      micListeners.add(listener);
      return () => micListeners.delete(listener);
    },
    setMic(patch: Record<string, unknown>): void {
      Object.assign(this.mic, patch);
      version++;
      for (const listener of micListeners) listener();
    },
  };
});

vi.mock('../src/audio/audioEngine', () => ({
  MicInterruptedError: class MicInterruptedError extends Error {},
  sharedAudioEngine: {
    setMinRmsDb: () => {},
    subscribe: (cb: EngineListener) => {
      const wrapped = (estimate: unknown) =>
        cb(estimate as PitchEstimate, new Float32Array(0), new Float32Array(0), 44100);
      h.engineListeners.add(wrapped);
      return () => h.engineListeners.delete(wrapped);
    },
    subscribeState: () => () => {},
  },
}));

vi.mock('../src/audio/useMicrophone', async () => {
  const React = await vi.importActual<typeof import('react')>('react');
  return {
    useMicrophone: (): Microphone => {
      React.useSyncExternalStore(h.subscribeMic, h.micVersion, h.micVersion);
      return { ...h.mic } as unknown as Microphone;
    },
  };
});

const { TunerScreen } = await import('../src/features/tuner/TunerScreen');

/** Метка времени последнего переданного кадра; удержания тюнера считают по ней. */
let now = 0;

function frame(frequency: number): void {
  const estimate: PitchEstimate = {
    frequency,
    clarity: 0.9,
    rms: -20,
    isSilent: false,
    isClipping: false,
  };
  act(() => {
    for (const cb of [...h.engineListeners]) cb(estimate);
  });
}

/** Кадры через каждые `step` мс, включительно до `until`. */
function frames(from: number, until: number, step: number, frequency = 110): void {
  for (let t = from; t <= until; t += step) {
    now = t;
    frame(frequency);
  }
}

describe('перезапуск микрофона в окне удержания «В строе» (#171)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    now = 0;
    h.setMic({ isOn: true, state: 'running' });
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    container = document.createElement('div');
    document.body.append(container);
    act(() => {
      root = createRoot(container);
      root.render(
        <TunerScreen
          tuning={DEFAULT_TUNING}
          availableTunings={TUNING_PRESETS}
          onTuningChange={() => {}}
          a4={440}
          notation="english"
          inTuneThreshold={5}
          lockedStringIndex={null}
          onSelectString={() => {}}
        />
      );
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function actionText(): string {
    return container.querySelector('[data-testid="tuner-action"]')?.textContent ?? '';
  }

  it('стоп/старт за 120 мс начинает удержание заново, а не восстанавливает прежнее', () => {
    // A2 110 Гц ровно: фильтр подтверждает струну на ~100 мс, удержание (250 мс)
    // доходит до «В СТРОЕ ✓».
    frames(0, 600, 20);
    expect(actionText()).toContain('В СТРОЕ ✓');

    // Микрофон выключили и тут же включили.
    act(() => h.setMic({ isOn: false }));
    expect(actionText()).toContain('Сыграйте струну');
    act(() => h.setMic({ isOn: true }));

    // Первый кадр — через 20 мс после последнего до остановки; фильтр подтверждает
    // новый щипок на 720 мс (окно ≥ 90 мс). До подтверждения — показаний нет.
    frames(620, 700, 20);
    expect(actionText()).toContain('Сыграйте струну');

    // Принятый кадр: 120 мс < порога устаревания удержания. Состояние «в строю»
    // показывается, но галочка стабильности — нет: без holdRef.current.reset()
    // здесь же вернулся бы «В СТРОЕ ✓» от удержания, оборванного стопом.
    now = 720;
    frame(110);
    expect(actionText()).toContain('В СТРОЕ');
    expect(actionText()).not.toContain('✓');

    // Через 240 мс после подтверждения галочки ещё нет.
    frames(740, 960, 20);
    expect(actionText().trim()).toBe('В СТРОЕ');

    // Ровно через 250 мс после подтверждения галочка возвращается.
    now = 970;
    frame(110);
    expect(actionText()).toContain('В СТРОЕ ✓');
  });
});
