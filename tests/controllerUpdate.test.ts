import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchForControllerUpdate } from '../src/pwa/controllerUpdate';

/**
 * Перезагрузка вкладки при смене контроллера (#119): skipWaiting забирает
 * управление у открытой вкладки, а activate удаляет её кэш — без перезагрузки
 * вкладка дотягивает ассеты нового релиза из чужого кэша (или index.html).
 */

function fakeNavigator(controller: unknown) {
  const listeners = new Map<string, Set<() => void>>();
  const serviceWorker = {
    controller,
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => listeners.get(type)?.delete(fn),
  };
  vi.stubGlobal('navigator', { serviceWorker });
  return {
    emit: (type: string) => listeners.get(type)?.forEach((fn) => fn()),
  };
}

describe('Обновление вкладки новым воркером (#119)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('перезагружает ровно один раз вкладку, которая была под управлением старого воркера', () => {
    const navigator = fakeNavigator({ scriptURL: 'https://tuner.test/sw.js' });
    const reload = vi.fn();
    watchForControllerUpdate(reload);

    navigator.emit('controllerchange');
    navigator.emit('controllerchange');

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('не перезагружает страницу первого визита: её принёс из сети текущий релиз', () => {
    const navigator = fakeNavigator(null);
    const reload = vi.fn();
    watchForControllerUpdate(reload);

    navigator.emit('controllerchange');

    expect(reload).not.toHaveBeenCalled();
  });

  it('вкладку первого визита следующий релиз всё же перезагружает: пропускается только первое получение контроллера', () => {
    // null → v1 → v2 на одной вкладке: v1 отдал странице её же сборку,
    // v2 — уже новый релиз, старая вкладка обязана перезагрузиться.
    const navigator = fakeNavigator(null);
    const reload = vi.fn();
    watchForControllerUpdate(reload);

    navigator.emit('controllerchange'); // v1 — первое назначение контроллера
    navigator.emit('controllerchange'); // v2 — новый воркер забрал вкладку

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('после остановки слушателя вкладку не перезагружает', () => {
    const navigator = fakeNavigator({ scriptURL: 'https://tuner.test/sw.js' });
    const reload = vi.fn();
    watchForControllerUpdate(reload)();

    navigator.emit('controllerchange');

    expect(reload).not.toHaveBeenCalled();
  });
});
