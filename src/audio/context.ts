/** Каждому запуску захвата, экрану ритма и звучащей ноте — своё право на контекст. */
export interface AudioContextLease {
  context: AudioContext;
  setPaused(paused: boolean): void;
  release(): void;
}

interface SharedContext {
  context: AudioContext;
  users: Set<AudioContextLease>;
  active: Set<AudioContextLease>;
}

let shared: SharedContext | null = null;

/** Создаём только при первом действии пользователя, в том числе в Safari. */
export function acquireAudioContext(): AudioContextLease {
  if (!shared || shared.context.state === 'closed') {
    const AudioCtor = window.AudioContext
      ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) throw new Error('Web Audio API недоступен');
    shared = {
      context: new AudioCtor({ latencyHint: 'interactive' }),
      users: new Set(),
      active: new Set()
    };
  }

  // После системного закрытия запоздалый release относится только к старому экземпляру.
  const entry = shared;
  const { context, users, active } = entry;
  const suspendIfIdle = () => {
    if (active.size === 0 && context.state === 'running') context.suspend().catch(() => {});
  };
  const lease: AudioContextLease = {
    context,
    setPaused(paused) {
      if (!users.has(lease)) return;
      if (paused) {
        active.delete(lease);
        suspendIfIdle();
      } else {
        active.add(lease);
      }
    },
    release() {
      if (!users.delete(lease)) return;
      active.delete(lease);
      if (users.size > 0) {
        suspendIfIdle();
        return;
      }
      if (shared === entry) shared = null;
      if (context.state !== 'closed') context.close().catch(() => {});
    }
  };
  users.add(lease);
  active.add(lease);
  return lease;
}
