/// <reference types="vite/client" />
import processorUrl from './strumCaptureProcessor.js?url&no-inline';

/** Окно, на котором спектр различает основные тоны соседних басовых струн. */
export const CAPTURE_LENGTH = 32_768;
export const CAPTURE_REFERENCE_RATE = 48_000;
const PROCESSOR_NAME = 'strum-capture';

/** Последнее окно прореженных отсчётов; сообщения поступают по порядку. */
export class ExtendedStrumCapture {
  private readonly node: AudioWorkletNode;
  private readonly sampleRate: number;
  private readonly buffer: Float32Array;
  private writeAt = 0;
  private filled = 0;
  private total = 0;
  readonly windowMs: number;

  private constructor(node: AudioWorkletNode, sampleRate: number) {
    this.node = node;
    this.sampleRate = sampleRate;
    this.buffer = new Float32Array(Math.round(CAPTURE_LENGTH * sampleRate / CAPTURE_REFERENCE_RATE));
    this.windowMs = this.buffer.length / sampleRate * 1000;
    node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => this.append(data);
  }

  static async connect(context: AudioContext, source: AudioNode): Promise<ExtendedStrumCapture | null> {
    if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') return null;
    const factor = Math.ceil(context.sampleRate / CAPTURE_REFERENCE_RATE);
    let capture: ExtendedStrumCapture | null = null;
    try {
      await context.audioWorklet.addModule(processorUrl);
      const node = new AudioWorkletNode(context, PROCESSOR_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
        channelCountMode: 'explicit',
        processorOptions: { factor }
      });
      capture = new ExtendedStrumCapture(node, context.sampleRate / factor);
      source.connect(node);
      return capture;
    } catch {
      capture?.dispose();
      // Браузер с недоступным AudioWorklet сохраняет прежний захват через AnalyserNode.
      return null;
    }
  }

  private append(samples: Float32Array): void {
    const remaining = this.buffer.length - this.writeAt;
    const first = Math.min(remaining, samples.length);
    this.buffer.set(samples.subarray(0, first), this.writeAt);
    this.buffer.set(samples.subarray(first), 0);
    this.writeAt = (this.writeAt + samples.length) % this.buffer.length;
    this.filled = Math.min(this.filled + samples.length, this.buffer.length);
    this.total += samples.length;
  }

  /** Кольцо заполнено целиком: полное окно анализа готово. */
  isReady(): boolean {
    return this.filled >= this.buffer.length;
  }

  /** Миллисекунды пути, прошедшие в кольцо с момента подключения. */
  streamMs(): number {
    return (this.total / this.sampleRate) * 1000;
  }

  /**
   * Последнее полное окно. До заполнения кольца null: анализ заполненной
   * части путает соседние низкие ноты (#74), а экран дожидается заполнения
   * (STRUM_FILL_WAIT_MS), поэтому удар сразу после запуска микрофона не
   * теряется молча (ревью #107).
   */
  read(): { samples: Float32Array; sampleRate: number } | null {
    if (!this.isReady()) return null;
    const samples = new Float32Array(this.buffer.length);
    samples.set(this.buffer.subarray(this.writeAt));
    samples.set(this.buffer.subarray(0, this.writeAt), this.buffer.length - this.writeAt);
    return { samples, sampleRate: this.sampleRate };
  }

  dispose(): void {
    this.node.port.onmessage = null;
    this.node.port.close();
    this.node.disconnect();
  }
}
