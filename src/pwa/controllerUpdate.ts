/**
 * Перезагрузка вкладки, когда её забирает новый service worker (#119).
 *
 * Воркер вызывает skipWaiting(), а activate удаляет старые кэши. Открытая
 * вкладка прежнего релиза без перезагрузки остаётся на старом HTML и при
 * ленивой загрузке (например, скрипта воркера метронома) просит уже удалённые
 * файлы — сервер отвечает index.html, и приложение тихо деградирует.
 *
 * Перезагружаем только страницы, которые уже были под управлением воркера:
 * первое назначение контроллера достаётся странице её же сборкой — она и так
 * свежая, его пропускаем. Следующие смены — новый воркер забрал вкладку,
 * нуж reload. Флаг фиксируется на первое получение, а не на момент подписки:
 * иначе вкладка первого визита не перезагружалась бы никогда (#119, ревью).
 *
 * @param reload действия перезагрузки — инъекция ради тестируемости.
 * @returns функцию отписки.
 */
export function watchForControllerUpdate(reload: () => void): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return () => {};

  let hadController = navigator.serviceWorker.controller !== null;
  let reloading = false;

  const onControllerChange = () => {
    if (!hadController) {
      hadController = true; // первое получение контроллера: страница уже текущей сборки
      return;
    }
    if (reloading) return;
    reloading = true;
    reload();
  };

  navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
  return () => navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
}
