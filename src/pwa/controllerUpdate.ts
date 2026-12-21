/**
 * Перезагрузка вкладки, когда её забирает новый service worker (#119).
 *
 * Воркер вызывает skipWaiting(), а activate удаляет старые кэши. Открытая
 * вкладка прежнего релиза без перезагрузки остаётся на старом HTML и при
 * ленивой загрузке (например, скрипта воркера метронома) просит уже удалённые
 * файлы — сервер отвечает index.html, и приложение тихо деградирует.
 *
 * Перезагружаем только страницы, которые уже были под управлением воркера:
 * при первом визите контроллер достаётся текущей сборке — страница и так свежая.
 *
 * @param reload действия перезагрузки — инъекция ради тестируемости.
 * @returns функцию отписки.
 */
export function watchForControllerUpdate(reload: () => void): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return () => {};

  const wasControlled = navigator.serviceWorker.controller !== null;
  let reloading = false;

  const onControllerChange = () => {
    if (!wasControlled || reloading) return;
    reloading = true;
    reload();
  };

  navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
  return () => navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
}
