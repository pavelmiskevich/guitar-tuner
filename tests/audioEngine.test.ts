import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioEngineStatus } from '../src/audio/audioEngine';
import { AudioEngine, CAPTURE_LENGTH, MicInterruptedError } from '../src/audio/audioEngine';
import { acquireAudioContext } from '../src/audio/context';
import { ANALYSIS_LENGTH, decimationFactor } from '../src/audio/dsp';

/**
 * Модульные тесты жизненного цикла микрофона (#8).
 *
 * Окружение — node без DOM, поэтому Web Audio и getUserMedia заменены
 * минимальными подделками на EventTarget: движку от них нужны только
 * состояния, события и освобождение ресурсов, а не настоящий звук.
 */

class FakeTrack extends EventTarget {
  readyState: 'live' | 'ended' = 'live';
  muted = false;
  stopped = false;

  stop(): void {
    this.stopped = true;
    this.readyState = 'ended';
  }

  /** Обрыв со стороны источника: отозвали разрешение, вытащили гарнитуру. */
  endBySource(): void {
    this.readyState = 'ended';
    this.dispatchEvent(new Event('ended'));
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.dispatchEvent(new Event(muted ? 'mute' : 'unmute'));
  }
}

class FakeStream {
  readonly tracks: FakeTrack[];

  /** Пустой список дорог — как у беззвучного виртуального микрофона. */
  constructor(tracks: FakeTrack[] = [new FakeTrack()]) {
    this.tracks = tracks;
  }

  getTracks(): FakeTrack[] { return this.tracks; }
  getAudioTracks(): FakeTrack[] { return this.tracks; }
}

class FakeAnalyser {
  fftSize = 2048;
  smoothingTimeConstant = 0.8;
  get frequencyBinCount(): number { return this.fftSize / 2; }
  getFloatTimeDomainData(): void {}
  getFloatFrequencyData(): void {}
  connect(): void {}
  disconnect(): void {}
}

class FakeAudioWorkletNode {
  static instances: FakeAudioWorkletNode[] = [];
  readonly options: AudioWorkletNodeOptions;
  readonly port = {
    onmessage: null as ((event: { data: Float32Array }) => void) | null,
    close: vi.fn()
  };
  readonly disconnect = vi.fn();

  constructor(_context: FakeAudioContext, _name: string, options: AudioWorkletNodeOptions) {
    this.options = options;
    FakeAudioWorkletNode.instances.push(this);
  }
}

class FakeAudioContext extends EventTarget {
  static instances: FakeAudioContext[] = [];
  /** Сбой при создании графа — для проверки освобождения ресурсов. */
  static failSourceCreation = false;
  /** Частота дискретизации новых контекстов — для проверки прореживания. */
  static sampleRate = 48000;

  state: 'running' | 'suspended' | 'closed' = 'running';
  readonly sampleRate = FakeAudioContext.sampleRate;
  /** Старые Safari меняют состояние, не присылая `statechange`. */
  silentStateChanges = false;
  readonly audioWorklet = { addModule: vi.fn(async () => {}) };
  readonly analysers: FakeAnalyser[] = [];
  suspendCalls = 0;

  constructor() {
    super();
    FakeAudioContext.instances.push(this);
  }

  private changeState(next: FakeAudioContext['state']): void {
    if (this.state === next) return;
    this.state = next;
    if (this.silentStateChanges) return;
    // Браузер сообщает о смене состояния асинхронно.
    queueMicrotask(() => this.dispatchEvent(new Event('statechange')));
  }

  // Как и в браузере, resume() и suspend() меняют состояние не синхронно.
  async resume(): Promise<void> {
    await Promise.resolve();
    if (this.state !== 'closed') this.changeState('running');
  }

  async suspend(): Promise<void> {
    this.suspendCalls++;
    await Promise.resolve();
    if (this.state !== 'closed') this.changeState('suspended');
  }

  close(): Promise<void> {
    this.changeState('closed');
    return Promise.resolve();
  }

  /** Состояние меняет сама система: звонок на iOS, закрытие устройства. */
  externalState(next: FakeAudioContext['state']): void {
    this.changeState(next);
  }

  createMediaStreamSource() {
    if (FakeAudioContext.failSourceCreation) throw new Error('graph failed');
    return { connect: () => {}, disconnect: () => {} };
  }

  createAnalyser(): FakeAnalyser {
    const analyser = new FakeAnalyser();
    this.analysers.push(analyser);
    return analyser;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function domError(name: string, message = name): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** Кадры цикла анализа копятся в массив — так тест прокручивает их сам. */
function captureFrames(): FrameRequestCallback[] {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => frames.push(cb)));
  return frames;
}

/** Прокручивает ближайший кадр; новые кадры, снятые с цикла, отбрасываются. */
function runFrame(frames: FrameRequestCallback[]): void {
  const cb = frames.shift();
  frames.length = 0;
  cb?.(0);
}

type FakeDocument = EventTarget & { hidden: boolean };

let getUserMedia: ReturnType<typeof vi.fn>;
let fakeDocument: FakeDocument;

function setHidden(hidden: boolean): void {
  fakeDocument.hidden = hidden;
  fakeDocument.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  FakeAudioContext.instances = [];
  FakeAudioContext.failSourceCreation = false;
  FakeAudioContext.sampleRate = 48000;
  FakeAudioWorkletNode.instances = [];
  vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
  getUserMedia = vi.fn(async () => new FakeStream());
  fakeDocument = Object.assign(new EventTarget(), { hidden: false });

  vi.stubGlobal('window', { AudioContext: FakeAudioContext });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('document', fakeDocument);
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});

afterEach(async () => {
  for (const ctx of FakeAudioContext.instances) ctx.externalState('closed');
  await flush();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function lastContext(): FakeAudioContext {
  const ctx = FakeAudioContext.instances.at(-1);
  if (!ctx) throw new Error('AudioContext не создавался');
  return ctx;
}

async function lastStream(): Promise<FakeStream> {
  const result = getUserMedia.mock.results.at(-1);
  if (!result) throw new Error('getUserMedia не вызывался');
  return (await result.value) as FakeStream;
}

describe('Общий аудиоконтекст (#16)', () => {
  it('микрофон в фоне не прерывает воспроизведение, после него засыпает', async () => {
    const engine = new AudioEngine();
    await engine.start();
    const playback = acquireAudioContext();
    const ctx = lastContext();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(playback.context).toBe(ctx);
    setHidden(true);
    await flush();
    expect(engine.getState()).toBe('paused');
    expect(ctx.suspendCalls).toBe(0);
    playback.release();
    await flush();
    expect(ctx.state).toBe('suspended');
    setHidden(false);
    await flush();
    expect(engine.isRunning()).toBe(true);
    engine.stop();
    expect(ctx.state).toBe('closed');
  });

  it('поздний отказ старого запроса не останавливает новый захват в том же контексте', async () => {
    const playback = acquireAudioContext();
    const engine = new AudioEngine();
    const pending = deferred<FakeStream>();
    getUserMedia.mockImplementationOnce(() => pending.promise);
    const stale = engine.start();
    engine.stop();
    await engine.start();
    pending.reject(domError('NotAllowedError'));
    await stale;
    expect(engine.isRunning()).toBe(true);
    expect(FakeAudioContext.instances).toHaveLength(1);
    engine.stop();
    expect(playback.context.state).toBe('running');
    playback.release();
    expect(playback.context.state).toBe('closed');
  });

  it('заменяет закрытый контекст, старый владелец не закрывает новый', () => {
    vi.stubGlobal('window', { webkitAudioContext: FakeAudioContext });
    const previous = acquireAudioContext();
    lastContext().externalState('closed');
    const first = acquireAudioContext();
    const second = acquireAudioContext();
    expect(first.context).not.toBe(previous.context);
    expect(first.context).toBe(second.context);
    previous.release();
    first.release();
    first.release();
    expect(second.context.state).toBe('running');
    second.release();
    expect(second.context.state).toBe('closed');
  });
});

describe('AudioEngine: запуск', () => {
  it('повторный start() во время запроса не открывает второй поток', async () => {
    const pending = deferred<FakeStream>();
    getUserMedia.mockImplementationOnce(() => pending.promise);
    const engine = new AudioEngine();

    const first = engine.start();
    const second = engine.start();
    await flush();
    expect(engine.getState()).toBe('requesting');

    pending.resolve(new FakeStream());
    await Promise.all([first, second]);

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(engine.getState()).toBe('running');
    expect(engine.isRunning()).toBe(true);
  });

  it('start() на работающем движке не запрашивает микрофон заново', async () => {
    const engine = new AudioEngine();
    await engine.start();
    await engine.start();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('ошибка при построении графа освобождает контекст и поток', async () => {
    FakeAudioContext.failSourceCreation = true;
    const onError = vi.fn();
    const engine = new AudioEngine({ onError });

    await expect(engine.start()).rejects.toThrow('graph failed');

    const stream = await lastStream();
    expect(stream.tracks.every(t => t.stopped)).toBe(true);
    expect(lastContext().state).toBe('closed');
    expect(engine.getState()).toBe('error');
    expect(engine.getStatus().error?.message).toBe('graph failed');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('отказ в доступе закрывает контекст и не повторяет запрос', async () => {
    getUserMedia.mockRejectedValue(domError('NotAllowedError', 'Permission denied'));
    const engine = new AudioEngine();

    await expect(engine.start()).rejects.toThrow('Permission denied');

    // Второй запрос после отказа снова показал бы диалог разрешения.
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(lastContext().state).toBe('closed');
    expect(engine.getState()).toBe('error');
    expect(engine.getStatus().error?.name).toBe('NotAllowedError');
  });

  it('устаревший PermissionDeniedError — это отказ, второй запрос не нужен (#125)', async () => {
    getUserMedia.mockRejectedValue(domError('PermissionDeniedError', 'Permission denied'));
    const engine = new AudioEngine();

    await expect(engine.start()).rejects.toThrow('Permission denied');

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(engine.getStatus().error?.name).toBe('PermissionDeniedError');
  });

  it('неподдержанные ограничения — повтор с простым запросом', async () => {
    getUserMedia.mockRejectedValueOnce(domError('OverconstrainedError'));
    const engine = new AudioEngine();

    await engine.start();

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(engine.getState()).toBe('running');
  });

  it('без mediaDevices сообщает понятную ошибку', async () => {
    vi.stubGlobal('navigator', {});
    const engine = new AudioEngine();

    await expect(engine.start()).rejects.toThrow(/микрофон/i);
    expect(engine.getState()).toBe('error');
    expect(FakeAudioContext.instances).toHaveLength(0);
  });

  it('stop() во время запроса отпускает поток, пришедший позже', async () => {
    const pending = deferred<FakeStream>();
    getUserMedia.mockImplementationOnce(() => pending.promise);
    const engine = new AudioEngine();

    const starting = engine.start();
    await flush();
    engine.stop();

    const stream = new FakeStream();
    pending.resolve(stream);
    await starting;

    expect(stream.tracks.every(t => t.stopped)).toBe(true);
    expect(lastContext().state).toBe('closed');
    expect(engine.getState()).toBe('uninitialized');
    expect(engine.isRunning()).toBe(false);
  });
});

describe('AudioEngine: остановка', () => {
  it('stop() освобождает микрофон, контекст и анализатор', async () => {
    const engine = new AudioEngine();
    await engine.start();
    const stream = await lastStream();

    engine.stop();

    expect(stream.tracks.every(t => t.stopped)).toBe(true);
    expect(lastContext().state).toBe('closed');
    expect((engine as unknown as { analyserNode: unknown }).analyserNode).toBeNull();
    expect(engine.getState()).toBe('uninitialized');
    expect(engine.getRecentSamples()).toBeNull();
    expect((engine as unknown as { captureAnalyser: unknown }).captureAnalyser).toBeNull();
  });

  it('после stop() можно запустить заново', async () => {
    const engine = new AudioEngine();
    await engine.start();
    engine.stop();
    await engine.start();

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(engine.getState()).toBe('running');
  });
});

describe('AudioEngine: обрыв потока', () => {
  it('track ended переводит движок в ошибку, оповещает и освобождает ресурсы', async () => {
    const engine = new AudioEngine();
    const seen: AudioEngineStatus[] = [];
    engine.subscribeState(status => seen.push(status));
    await engine.start();
    const stream = await lastStream();

    stream.tracks[0].endBySource();

    expect(engine.getState()).toBe('error');
    expect(engine.isRunning()).toBe(false);
    const error = engine.getStatus().error;
    expect(error).toBeInstanceOf(MicInterruptedError);
    expect((error as MicInterruptedError).reason).toBe('ended');
    expect(seen.at(-1)?.state).toBe('error');
    expect(stream.tracks.every(t => t.stopped)).toBe(true);
    expect(lastContext().state).toBe('closed');
  });

  it('внешнее закрытие контекста — тоже обрыв', async () => {
    const engine = new AudioEngine();
    await engine.start();

    lastContext().externalState('closed');
    await flush();

    expect(engine.getState()).toBe('error');
    expect((engine.getStatus().error as MicInterruptedError).reason).toBe('closed');
  });

  it('приостановка контекста системой — пауза, возобновление — снова работа', async () => {
    const engine = new AudioEngine();
    await engine.start();
    const ctx = lastContext();
    const states: string[] = [];
    engine.subscribeState(status => states.push(status.state));

    ctx.externalState('suspended');
    await flush();

    // Пока контекст стоит, интерфейс видит паузу, а не «Микрофон активен»;
    // на видимой странице движок сам возобновляет контекст.
    expect(states).toEqual(['paused', 'running']);
    expect(ctx.state).toBe('running');
    expect(engine.getState()).toBe('running');
  });

  it('mute дорожки — пауза, unmute — работа', async () => {
    const engine = new AudioEngine();
    await engine.start();
    const track = (await lastStream()).tracks[0];

    track.setMuted(true);
    expect(engine.getState()).toBe('paused');

    track.setMuted(false);
    expect(engine.getState()).toBe('running');
  });

  it('свой stop() не считается обрывом', async () => {
    const engine = new AudioEngine();
    await engine.start();
    engine.stop();
    await flush();

    expect(engine.getState()).toBe('uninitialized');
    expect(engine.getStatus().error).toBeNull();
  });

  it('отписка от состояния прекращает оповещения', async () => {
    const engine = new AudioEngine();
    const listener = vi.fn();
    const unsubscribe = engine.subscribeState(listener);
    unsubscribe();

    await engine.start();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('AudioEngine: скрытая страница', () => {
  it('в фоне анализ стоит, контекст приостановлен; при возврате работа продолжается', async () => {
    const engine = new AudioEngine();
    await engine.start();
    const ctx = lastContext();

    setHidden(true);
    await flush();
    expect(engine.getState()).toBe('paused');
    expect(ctx.state).toBe('suspended');
    expect(cancelAnimationFrame).toHaveBeenCalled();

    setHidden(false);
    await flush();
    expect(ctx.state).toBe('running');
    expect(engine.getState()).toBe('running');
  });

  it('долгий фон отпускает микрофон', async () => {
    vi.useFakeTimers();
    const engine = new AudioEngine();
    await engine.start();
    const stream = await lastStream();

    setHidden(true);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(engine.getState()).toBe('error');
    expect((engine.getStatus().error as MicInterruptedError).reason).toBe('background');
    expect(stream.tracks.every(t => t.stopped)).toBe(true);
  });

  it('короткий фон микрофон не отпускает', async () => {
    vi.useFakeTimers();
    const engine = new AudioEngine();
    await engine.start();

    setHidden(true);
    await vi.advanceTimersByTimeAsync(10_000);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(engine.getState()).toBe('running');
  });
});

describe('AudioEngine: собственный звук', () => {
  it('getRecentSamples() молчит, пока звучит эталон', async () => {
    const engine = new AudioEngine();
    await engine.start();
    expect(engine.getRecentSamples()).not.toBeNull();

    engine.suppressFor(1000);
    expect(engine.getRecentSamples()).toBeNull();
  });

  it('getRecentSamples() отдаёт полное окно захвата удара (#4)', async () => {
    const engine = new AudioEngine();
    await engine.start();
    const captured = engine.getRecentSamples();
    expect(captured?.samples.length).toBe(CAPTURE_LENGTH);
    expect(engine.getCaptureWindowMs()).toBeCloseTo((CAPTURE_LENGTH / captured!.sampleRate) * 1000, 6);
  });

  it('suppressFor(NaN) не отключает подавление навсегда (#125)', async () => {
    const engine = new AudioEngine();
    await engine.start();

    engine.suppressFor(Number.NaN);
    expect(engine.isSuppressed()).toBe(false);

    engine.suppressFor(1000);
    expect(engine.isSuppressed()).toBe(true);
    engine.stop();
  });

  it('suppressCut укорачивает подавление оборванной ноты (#86)', async () => {
    const engine = new AudioEngine();
    await engine.start();
    const now = vi.spyOn(performance, 'now').mockReturnValue(10_000);

    engine.suppressFor(60_000); // нота на 2,2 с + хвост
    engine.suppressCut(250); // нота оборвана досрочно — держать анализ выключенным незачем
    expect(engine.isSuppressed()).toBe(true);

    now.mockReturnValue(10_400);
    expect(engine.isSuppressed()).toBe(false);
    now.mockRestore();
    engine.stop();
  });

  it('suppressCut не глушит микрофон сам по себе и не продлевает подавление (#86)', async () => {
    const engine = new AudioEngine();
    await engine.start();
    const now = vi.spyOn(performance, 'now').mockReturnValue(10_000);

    engine.suppressCut(60_000);
    expect(engine.isSuppressed()).toBe(false);

    engine.suppressFor(1_000);
    engine.suppressCut(Number.NaN);
    engine.suppressCut(60_000);
    now.mockReturnValue(11_200);
    expect(engine.isSuppressed()).toBe(false);
    now.mockRestore();
    engine.stop();
  });
});

describe('AudioEngine: цикл анализа (#125)', () => {
  it('с подписчиком кадр снимает данные с анализатора', async () => {
    const frames = captureFrames();
    const engine = new AudioEngine();
    await engine.start();
    engine.subscribe(() => {});
    const time = vi.spyOn(lastContext().analysers[0], 'getFloatTimeDomainData');

    runFrame(frames);
    expect(time).toHaveBeenCalledTimes(1);
    engine.stop();
  });

  // Снимать окно с анализатора, считать БПФ и искать тон нужно только тем, кто
  // эти оценки слушает: на вкладках «Гриф» или «Ритм» подписчиков нет, а
  // 30 раз в секунду работа шла впустую.
  it('без подписчиков анализатор не опрашивается, цикл остаётся жив', async () => {
    const frames = captureFrames();
    const engine = new AudioEngine();
    await engine.start();
    const analyser = lastContext().analysers[0];
    const time = vi.spyOn(analyser, 'getFloatTimeDomainData');
    const freq = vi.spyOn(analyser, 'getFloatFrequencyData');

    runFrame(frames);
    expect(time).not.toHaveBeenCalled();
    expect(freq).not.toHaveBeenCalled();
    expect(frames.length).toBeGreaterThan(0);
    engine.stop();
  });

  it('пока звучит собственный эталон, анализатор не опрашивается', async () => {
    const frames = captureFrames();
    const engine = new AudioEngine();
    await engine.start();
    engine.subscribe(() => {});
    engine.suppressFor(1000);
    const time = vi.spyOn(lastContext().analysers[0], 'getFloatTimeDomainData');

    runFrame(frames);
    expect(time).not.toHaveBeenCalled();
    engine.stop();
  });
});

describe('AudioEngine: закрытый контекст и мёртвые дорожки (#125)', () => {
  it('контекст закрылся без statechange — обрыв, а не зависание в paused', async () => {
    const engine = new AudioEngine();
    await engine.start();
    const ctx = lastContext();
    const stream = await lastStream();
    ctx.silentStateChanges = true;
    ctx.externalState('closed');
    expect(engine.getState()).toBe('running');

    // Старый Safari не даёт statechange — сверяемся при любом удобном случае.
    setHidden(false);
    await flush();

    expect(engine.getState()).toBe('error');
    expect((engine.getStatus().error as MicInterruptedError).reason).toBe('closed');
    // Системный индикатор записи должен погаснуть, а не гореть на паузе.
    expect(stream.tracks.every(t => t.stopped)).toBe(true);
    expect(engine.isCapturing()).toBe(false);
  });

  it('start() на закрытом контексте — обрыв, а не вечная пауза', async () => {
    const engine = new AudioEngine();
    await engine.start();
    const ctx = lastContext();
    ctx.silentStateChanges = true;
    ctx.externalState('closed');

    await engine.start();

    expect(engine.getState()).toBe('error');
    expect((engine.getStatus().error as MicInterruptedError).reason).toBe('closed');
  });

  it('поток без аудиодорожек — обрыв, а не «работа» в тишине', async () => {
    getUserMedia.mockResolvedValueOnce(new FakeStream([]));
    const engine = new AudioEngine();

    await engine.start();

    expect(engine.getState()).toBe('error');
    expect((engine.getStatus().error as MicInterruptedError).reason).toBe('ended');
    expect(engine.isCapturing()).toBe(false);
    expect(lastContext().state).toBe('closed');
  });

  it('дорожка завершилась до подписки на события — обрыв, а не тишина', async () => {
    const stream = new FakeStream();
    stream.tracks[0].readyState = 'ended';
    getUserMedia.mockResolvedValueOnce(stream);
    const engine = new AudioEngine();

    await engine.start();

    expect(engine.getState()).toBe('error');
    expect((engine.getStatus().error as MicInterruptedError).reason).toBe('ended');
    expect(stream.tracks.every(t => t.stopped)).toBe(true);
  });
});

describe('AudioEngine: окно анализатора при прореживании (#125)', () => {
  it('fftSize — степень двойки и при decimation = 3', async () => {
    FakeAudioContext.sampleRate = 144_000;
    const engine = new AudioEngine();

    await engine.start();

    const ctx = lastContext();
    expect(ctx.sampleRate).toBe(144_000);
    // decimationFactor(144 000) = 3, а 4096 · 2 · 3 = 24576 — не степень
    // двойки: настоящий AnalyserNode бросает на таком fftSize IndexSizeError.
    expect(decimationFactor(ctx.sampleRate)).toBe(3);
    const fftSize = ctx.analysers[0].fftSize;
    expect(Number.isInteger(Math.log2(fftSize))).toBe(true);
    expect(fftSize).toBeGreaterThanOrEqual(ANALYSIS_LENGTH * 2);
    expect(fftSize).toBeLessThanOrEqual(32768);
    engine.stop();
  });
});

describe('AudioEngine: захват удара при высокой частоте дискретизации (#74)', () => {
  it.each([
    { sampleRate: 88_200, factor: 2 },
    { sampleRate: 96_000, factor: 2 },
    { sampleRate: 192_000, factor: 4 },
  ])('при $sampleRate Гц сохраняет последнее полное окно без разрывов (#74)', async ({ sampleRate, factor }) => {
    FakeAudioContext.sampleRate = sampleRate;
    const engine = new AudioEngine();
    await engine.start();
    const [node] = FakeAudioWorkletNode.instances;
    expect(node.options.processorOptions).toEqual({ factor });
    expect(engine.getRecentSamples()).toBeNull();
    const outputRate = sampleRate / factor;
    const windowLength = Math.round(CAPTURE_LENGTH * outputRate / 48_000);
    expect(engine.getCaptureWindowMs()).toBeCloseTo(windowLength / outputRate * 1000, 6);

    const input = Float32Array.from({ length: CAPTURE_LENGTH + 1024 }, (_, index) => index);
    for (let offset = 0; offset < input.length; offset += 1024) {
      node.port.onmessage?.({ data: input.subarray(offset, offset + 1024) });
    }
    expect(engine.getRecentSamples()).toEqual({ samples: input.slice(-windowLength), sampleRate: outputRate });
    engine.stop();
    expect(node.port.close).toHaveBeenCalledOnce();
  });

  it('окно готово только когда кольцо заполнено, а не на первых блоках (#74, ревью)', async () => {
    FakeAudioContext.sampleRate = 96_000;
    const engine = new AudioEngine();
    await engine.start();
    const [node] = FakeAudioWorkletNode.instances;
    expect(engine.isCaptureWindowReady()).toBe(false);
    expect(engine.getRecentSamples()).toBeNull();

    // 3/4 кольца: анализ на коротком окне путает соседние низкие ноты,
    // поэтому до заполнения результат не отдаётся.
    const chunk = Float32Array.from({ length: 1024 }, (_, index) => index / 1024);
    for (let sent = 0; sent < 24; sent++) node.port.onmessage?.({ data: chunk });
    expect(engine.isCaptureWindowReady()).toBe(false);
    expect(engine.getRecentSamples()).toBeNull();

    for (let sent = 24; sent < CAPTURE_LENGTH / 1024; sent++) node.port.onmessage?.({ data: chunk });
    expect(engine.isCaptureWindowReady()).toBe(true);
    expect(engine.getRecentSamples()?.samples.length).toBe(CAPTURE_LENGTH);
    engine.stop();
  });

  it('getCaptureStreamMs() считает путь временем потока, а не часов (ревью #107)', async () => {
    // Под нагрузкой устройство отстаёт от реального времени: экран обязан
    // отсчитывать готовность окна по отсчётам, реально записанным в кольцо.
    FakeAudioContext.sampleRate = 96_000;
    const engine = new AudioEngine();
    await engine.start();
    const [node] = FakeAudioWorkletNode.instances;
    expect(engine.getCaptureStreamMs()).toBe(0);

    const chunk = Float32Array.from({ length: 1024 }, (_, index) => index / 1024);
    node.port.onmessage?.({ data: chunk });
    expect(engine.getCaptureStreamMs()).toBeCloseTo((1024 / 48_000) * 1000, 6);

    node.port.onmessage?.({ data: chunk });
    expect(engine.getCaptureStreamMs()).toBeCloseTo((2048 / 48_000) * 1000, 6);
    engine.stop();
  });

  it('движок без узла с нулевым выходом ловит исключение и сохраняет захват через AnalyserNode (#74, ревью)', async () => {
    // Так ведёт себя браузер, не принимающий numberOfOutputs: 0: конструктор
    // бросает — захват обязан остаться на прежнем коротком окне через анализатор.
    vi.stubGlobal('AudioWorkletNode', class {
      constructor() {
        throw new TypeError('numberOfOutputs must be positive');
      }
    });
    FakeAudioContext.sampleRate = 192_000;
    const engine = new AudioEngine();

    await engine.start();

    expect(engine.getState()).toBe('running');
    const captured = engine.getRecentSamples();
    expect(captured?.samples.length).toBe(CAPTURE_LENGTH);
    expect(captured?.sampleRate).toBe(192_000);
    expect(engine.getCaptureWindowMs()).toBeCloseTo(CAPTURE_LENGTH / 192_000 * 1000, 6);
    // Через анализатор время потока неизвестно: потребитель живёт прежними часами.
    expect(engine.getCaptureStreamMs()).toBeNull();
    engine.stop();
  });
});
