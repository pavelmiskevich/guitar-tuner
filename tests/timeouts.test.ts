import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTimeouts } from '../src/ui/timeouts';

describe('createTimeouts', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('таймеры без ключа независимы', () => {
    const t = createTimeouts();
    const calls: string[] = [];
    t.set(() => calls.push('a'), 100);
    t.set(() => calls.push('b'), 200);
    vi.advanceTimersByTime(150);
    expect(calls).toEqual(['a']);
    vi.advanceTimersByTime(100);
    expect(calls).toEqual(['a', 'b']);
  });

  it('новый таймер с тем же ключом отменяет прежний', () => {
    const t = createTimeouts();
    const first = vi.fn();
    const second = vi.fn();
    t.set(first, 100, 'copy');
    vi.advanceTimersByTime(80);
    t.set(second, 100, 'copy');
    vi.advanceTimersByTime(80);
    expect(second).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('разные ключи друг друга не трогают', () => {
    const t = createTimeouts();
    const a = vi.fn();
    const b = vi.fn();
    t.set(a, 100, 'a');
    t.set(b, 100, 'b');
    vi.advanceTimersByTime(100);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('clearAll снимает всё, в том числе таймеры с ключом', () => {
    const t = createTimeouts();
    const cb = vi.fn();
    t.set(cb, 100);
    t.set(cb, 100, 'k');
    t.clearAll();
    vi.advanceTimersByTime(1000);
    expect(cb).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('после clearAll набор пригоден: StrictMode снимает таймеры и монтирует экран заново', () => {
    const t = createTimeouts();
    const cb = vi.fn();
    t.set(cb, 100, 'k');
    t.clearAll();
    t.set(cb, 100, 'k');
    vi.advanceTimersByTime(100);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('таймер можно поставить из колбэка таймера с тем же ключом', () => {
    const t = createTimeouts();
    const inner = vi.fn();
    t.set(() => t.set(inner, 50, 'k'), 100, 'k');
    vi.advanceTimersByTime(150);
    expect(inner).toHaveBeenCalledTimes(1);
  });
});
