type TimerId = ReturnType<typeof setTimeout>;

export interface Timeouts {
  /**
   * Ставит таймер. Ключ — для «одиночных» таймеров: новый с тем же ключом
   * отменяет прежний. Без ключа таймеры независимы.
   */
  set(callback: () => void, delayMs: number, key?: string): void;
  /** Снимает все ещё не сработавшие таймеры. */
  clearAll(): void;
}

/** Набор таймеров, который можно снять целиком. React-обёртка — useTimeouts. */
export function createTimeouts(): Timeouts {
  const pending = new Set<TimerId>();
  const byKey = new Map<string, TimerId>();

  return {
    set(callback, delayMs, key) {
      if (key !== undefined) {
        const previous = byKey.get(key);
        if (previous !== undefined) {
          clearTimeout(previous);
          pending.delete(previous);
        }
      }
      const id = setTimeout(() => {
        pending.delete(id);
        if (key !== undefined) byKey.delete(key);
        callback();
      }, delayMs);
      pending.add(id);
      if (key !== undefined) byKey.set(key, id);
    },
    clearAll() {
      pending.forEach(id => clearTimeout(id));
      pending.clear();
      byKey.clear();
    }
  };
}
