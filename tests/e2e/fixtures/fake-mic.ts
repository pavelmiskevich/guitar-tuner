import type { Page } from '@playwright/test';

interface FakeMic {
  setFrequency(freq: number): void;
  setCents(note: string, cents: number, a4?: number): void;
  /**
   * Аккорд: несколько струн звучат разом, у каждой те же гармоники 1/h. Громкость
   * делится поровну, суммарно — как у одной ноты. setFrequency возвращает одну ноту.
   */
  setChord(freqs: number[]): void;
  createChordSource(context: AudioContext): GainNode;
  /** Уровень сигнала в dBFS: реальная гитара через микрофон телефона даёт около -60. */
  setLevel(dbfs: number): void;
  /** Имитация отказа в доступе: getUserMedia начинает отклоняться, как при запрете. */
  denyAccess(): void;
  /**
   * Обрыв со стороны источника: все выданные приложению дорожки завершаются
   * с событием ended — как при отзыве разрешения или отключении гарнитуры.
   */
  endTracks(): void;
  /**
   * Временная тишина источника (на iOS так бывает во время звонка): у выданных
   * дорожек muted становится true и уходит событие 'mute' — это пауза, а не обрыв.
   */
  muteTracks(): void;
  /** Снимает muteTracks(): событие 'unmute' возвращает анализ к работе. */
  unmuteTracks(): void;
  /**
   * Задержка getUserMedia: запрос висит, как над открытым диалогом разрешения,
   * и тест успевает что-то изменить до его ответа.
   */
  setAccessDelay(ms: number): void;
  silence(): void;
  stop(): void;
  readonly frequency: number;
}

declare global {
  interface Window {
    __fakeMic: FakeMic;
  }
}

/**
 * Подменяет getUserMedia генератором гармонического сигнала.
 * Регистрируется до загрузки приложения и действует на все навигации страницы.
 */
export async function installFakeMic(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const NOTE_INDEX: Record<string, number> = {
      C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5,
      'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11,
    };

    const HARMONICS = 5;
    const LEVEL = 0.056; // суммарно около -26 dBFS: выше порога -65 и без клиппинга

    let ctx: AudioContext | null = null;
    let master: GainNode | null = null;
    /** Шина одной ноты: при аккорде глушится, при setFrequency включается обратно. */
    let monoBus: GainNode | null = null;
    let chordBus: GainNode | null = null;
    const chordOscillators: OscillatorNode[] = [];
    let stream: MediaStream | null = null;
    const oscillators: OscillatorNode[] = [];
    let currentFreq = 82.41;
    let accessDenied = false;
    let accessDelayMs = 0;
    /** Клоны, выданные приложению: их и обрываем в endTracks(). */
    const issuedStreams: MediaStream[] = [];

    function ensureGraph(): MediaStream {
      if (stream && ctx) return stream;

      ctx = new AudioContext();
      const dest = ctx.createMediaStreamDestination();
      master = ctx.createGain();
      master.gain.value = LEVEL;
      master.connect(dest);
      monoBus = ctx.createGain();
      monoBus.connect(master);

      for (let h = 1; h <= HARMONICS; h++) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = currentFreq * h;
        const g = ctx.createGain();
        g.gain.value = 1 / h; // спад амплитуды гармоник, как у щипковой струны
        osc.connect(g);
        g.connect(monoBus);
        osc.start();
        oscillators.push(osc);
      }

      stream = dest.stream;
      return stream;
    }

    function stopChord(): void {
      chordOscillators.splice(0).forEach((osc) => osc.stop());
      chordBus?.disconnect();
      chordBus = null;
    }

    let directInput: { context: AudioContext; output: GainNode } | null = null;

    function applyChord(freqs: number[]): void {
      if (directInput) {
        playChord(directInput.context, directInput.output, freqs);
        return;
      }
      ensureGraph();
      if (!ctx || !master || !monoBus) return;
      monoBus.gain.setValueAtTime(0, ctx.currentTime);
      playChord(ctx, master, freqs);
    }

    function playChord(ctx: AudioContext, master: GainNode, freqs: number[]): void {
      stopChord();
      const t = ctx.currentTime;
      chordBus = ctx.createGain();
      chordBus.gain.value = 1 / Math.max(1, freqs.length);
      chordBus.connect(master);
      for (const freq of freqs) {
        for (let h = 1; h <= HARMONICS; h++) {
          const osc = ctx.createOscillator();
          osc.type = 'sine';
          osc.frequency.value = freq * h;
          const g = ctx.createGain();
          g.gain.value = 1 / h;
          osc.connect(g);
          g.connect(chordBus);
          osc.start();
          chordOscillators.push(osc);
        }
      }
      master.gain.setValueAtTime(LEVEL, t);
      void ctx.resume();
    }

    function applyFrequency(freq: number): void {
      currentFreq = freq;
      ensureGraph();
      if (!ctx || !master || !monoBus) return;
      stopChord();
      const t = ctx.currentTime;
      monoBus.gain.setValueAtTime(1, t);
      oscillators.forEach((osc, i) => {
        osc.frequency.setValueAtTime(freq * (i + 1), t);
      });
      master.gain.setValueAtTime(LEVEL, t);
      void ctx.resume();
    }

    function noteToFrequency(note: string, cents: number, a4: number): number {
      const match = /^([A-G]#?)(-?\d+)$/.exec(note);
      if (!match) throw new Error(`Некорректное имя ноты: ${note}`);
      const [, name, octaveRaw] = match;
      const octave = Number(octaveRaw);
      const midi = (octave + 1) * 12 + NOTE_INDEX[name];
      return a4 * Math.pow(2, (midi - 69) / 12) * Math.pow(2, cents / 1200);
    }

    const fakeMic = {
      setFrequency(freq: number) {
        applyFrequency(freq);
      },
      setCents(note: string, cents: number, a4 = 440) {
        applyFrequency(noteToFrequency(note, cents, a4));
      },
      createChordSource(context: AudioContext) {
        const output = context.createGain();
        output.gain.value = 0;
        directInput = { context, output };
        return output;
      },
      setChord(freqs: number[]) {
        applyChord(freqs);
      },
      denyAccess() {
        accessDenied = true;
      },
      endTracks() {
        // stop() сам событие ended не порождает (по спецификации его шлёт
        // только источник), поэтому отправляем его вручную.
        issuedStreams.splice(0).forEach((issued) => {
          issued.getTracks().forEach((track) => {
            track.stop();
            track.dispatchEvent(new Event('ended'));
          });
        });
      },
      muteTracks() {
        // muted — readonly-атрибут настоящего дорожки, поэтому подменяем его
        // собственным геттером на объекте дорожки; событие, как и в endTracks,
        // уходит вручную. Список не вычищаем: дорожки нужны и для unmute.
        issuedStreams.forEach((issued) => {
          issued.getAudioTracks().forEach((track) => {
            Object.defineProperty(track, 'muted', { configurable: true, get: () => true });
            track.dispatchEvent(new Event('mute'));
          });
        });
      },
      unmuteTracks() {
        issuedStreams.forEach((issued) => {
          issued.getAudioTracks().forEach((track) => {
            delete (track as unknown as { muted?: boolean }).muted;
            track.dispatchEvent(new Event('unmute'));
          });
        });
      },
      setAccessDelay(ms: number) {
        accessDelayMs = ms;
      },
      setLevel(dbfs: number) {
        ensureGraph();
        if (!ctx || !master) return;
        master.gain.setValueAtTime(Math.pow(10, dbfs / 20), ctx.currentTime);
      },
      silence() {
        if (!ctx || !master) return;
        master.gain.setValueAtTime(0, ctx.currentTime);
      },
      stop() {
        stopChord();
        oscillators.forEach((osc) => osc.stop());
        oscillators.length = 0;
        void ctx?.close();
        ctx = null;
        master = null;
        monoBus = null;
        stream = null;
      },
      get frequency() {
        return currentFreq;
      },
    };

    Object.defineProperty(window, '__fakeMic', {
      configurable: true,
      value: fakeMic,
    });

    // WebKit под Windows, на котором Playwright гоняет локальный прогон, не даёт
    // mediaDevices вовсе. Подменять там нечего: приложение само покажет, что
    // микрофон недоступен, а спеки с микрофоном в этом браузере не запускаются
    // (см. playwright.config.ts).
    if (!navigator.mediaDevices) return;

    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      configurable: true,
      writable: true,
      // Клон: продукт останавливает дорожки при выключении микрофона.
      value: async () => {
        // Диалог разрешения может «висеть» — тест подвешивает ответ через
        // setAccessDelay, чтобы успеть что-то изменить до его прихода.
        const delay = accessDelayMs;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        if (accessDenied) {
          const err = new Error('Permission denied');
          err.name = 'NotAllowedError';
          throw err;
        }
        const issued = ensureGraph().clone();
        issuedStreams.push(issued);
        return issued;
      },
    });
  });
}
