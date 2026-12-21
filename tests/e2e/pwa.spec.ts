import { test as rawTest } from '@playwright/test';
import { expect, test } from './fixtures/test-base';
import { waitForBeatActive } from './fixtures/beats';

test.describe('PWA', () => {
  test('манифест доступен и содержит обязательные поля', async ({ page, request }) => {
    await page.goto('/');

    const href = await page.locator('link[rel="manifest"]').getAttribute('href');
    expect(href, 'в index.html нет ссылки на манифест').toBeTruthy();

    const res = await request.get(href!);
    expect(res.status()).toBe(200);

    const manifest = await res.json();
    expect(manifest.name).toBeTruthy();
    expect(manifest.start_url).toBeTruthy();
    expect(manifest.display).toBeTruthy();
    expect(Array.isArray(manifest.icons)).toBe(true);
    expect(manifest.icons.length).toBeGreaterThan(0);
  });

  test('все иконки манифеста отдаются', async ({ page, request }) => {
    await page.goto('/');
    const href = await page.locator('link[rel="manifest"]').getAttribute('href');
    const manifest = await (await request.get(href!)).json();

    for (const icon of manifest.icons) {
      const iconRes = await request.get(new URL(icon.src, page.url()).toString());
      expect(iconRes.status(), `иконка ${icon.src}`).toBe(200);
    }
  });

  test('service worker регистрируется', async ({ page }) => {
    await page.goto('/');
    const scope = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      return reg.scope;
    });
    expect(scope).toBe(new URL('/', page.url()).href);
  });

  /** Воркер установлен, файлы сборки в кэше, страница под его управлением. */
  async function waitForServiceWorker(page: import('@playwright/test').Page) {
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  }

  /**
   * Страницный наблюдатель цикла «та же сборка под другим URL» (#119, ревью
   * #150). Итог пишется в sessionStorage: он переживает перезагрузку вкладки,
   * которую приложение делает при смене контроллера. Наблюдатель не зависит от
   * того, когда разрешается register(): ловится и ранняя резолюция (statechange
   * на installing), и поздняя (active — уже новый воркер), и срыв установки
   * (промиc отклонён → воркер стал redundant).
   */
  const swRegisterRecord = async (url: string) => {
    const mark = (value: string) => sessionStorage.setItem('sw-cycle', value);
    mark('pending');
    const isThis = (u?: string | null) => !!u && new URL(u).search === '?update';
    let reg: ServiceWorkerRegistration;
    try {
      reg = await navigator.serviceWorker.register(url);
    } catch {
      mark('redundant');
      return;
    }
    const worker = [reg.installing, reg.waiting].find((w) => w && isThis(w.scriptURL));
    if (worker) {
      worker.addEventListener('statechange', () => {
        if (worker.state === 'activated') mark('activated');
        else if (worker.state === 'redundant') mark('redundant');
      });
      if (worker.state === 'activated') mark('activated');
      else if (worker.state === 'redundant') mark('redundant');
      return;
    }
    if (reg.active && isThis(reg.active.scriptURL)) mark('activated');
    else if (reg.waiting && isThis(reg.waiting.scriptURL)) mark('waiting');
    else mark('noop'); // браузер счёл версию той же: цикл не начинался
  };

  /**
   * Цикл «та же сборка под другим URL» финализирован для теста со срывом
   * установки (#119, ревью #150): наблюдатель swRegisterRecord записал в
   * sessionStorage терминальное состояние нового воркера — оно переживает
   * перезагрузку вкладки от смены контроллера. «redundant» наступает уже
   * после отклонения waitUntil установки, то есть и после возможной уборки
   * кэша; «activated» — когда новый воркер стал контроллером. Дальше —
   * конечное состояние приложения: контроллер активен, страница загружена,
   * установка/активация ничего не ждут. Функция сериализуется в страницу
   * целиком и потому самодостаточна; pathname сверяется без запроса — query
   * в pathname не входит, а после цикла приложение перерегистрирует ./sw.js.
   */
  const swCycleFinished = async () => {
    const marker = sessionStorage.getItem('sw-cycle');
    if (marker !== 'activated' && marker !== 'redundant') return false;
    const controller = navigator.serviceWorker.controller;
    if (!controller || controller.state !== 'activated' || document.readyState !== 'complete') return false;
    if (new URL(controller.scriptURL).pathname !== new URL('./sw.js', location.href).pathname) return false;
    const reg = await navigator.serviceWorker.getRegistration();
    return !!reg && !reg.installing && !reg.waiting;
  };

  /**
   * Уборка активированного воркера завершилась (#119, ревью #150): удалять
   * свои старые кэши воркеру больше нечего — это монотонный признак, дальше
   * набор кэшей только стабилен. Ждать «переходящего» контроллера нельзя:
   * приложение перезагружает вкладку при смене контроля, и чтение кэшей в
   * промежуток между активацией и уборкой ловило ещё не удалённые кэши.
   */
  const swCleanupFinished = async () => {
    const controller = navigator.serviceWorker.controller;
    if (!controller || controller.state !== 'activated' || document.readyState !== 'complete') return false;
    if (new URL(controller.scriptURL).pathname !== new URL('./sw.js', location.href).pathname) return false;
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg || reg.installing || reg.waiting) return false;
    const keys = await caches.keys();
    return ['night-rehearsal-v2', 'gt-precache-000000000000', 'gt-precache:%2F:000000000000'].every(
      (name) => !keys.includes(name),
    );
  };

  /**
   * Читает состояние, перезапуская попытку, если перезагрузка приложения от
   * смены контроллера убила контекст посреди вызова (#119, ревью #150).
   */
  async function evaluateStable<T>(page: import('@playwright/test').Page, fn: () => Promise<T> | T): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await page.evaluate(fn);
      } catch (error) {
        if (!String(error).includes('Execution context was destroyed')) throw error;
        await page.waitForLoadState('load');
      }
    }
    return page.evaluate(fn);
  }

  /**
   * Ждёт истинности страничного предиката, опрашивая его из Node (#119, ревью
   * #150). page.waitForFunction здесь непригоден: async-предикат разрешается
   * им мгновенно (Promise истинен для опроса), а предикат обязан быть
   * асинхронным — getRegistration и caches.keys возвращают промисы.
   */
  async function waitForInPage(page: import('@playwright/test').Page, fn: () => Promise<boolean>) {
    await expect
      .poll(
        async () => {
          try {
            return (await evaluateStable(page, fn)) ? 'готово' : 'ждём';
          } catch {
            return 'ждём'; // страница пересоздаётся во время навигации
          }
        },
        { timeout: 30_000 },
      )
      .toBe('готово');
  }

  test('открывается офлайн сразу после первого визита (#9)', { tag: '@sw-offline' }, async ({ page, context }) => {
    // Без прогревочной перезагрузки: раньше офлайн работал, только если до
    // отключения сети страницу открывали второй раз, и тест это маскировал.
    await page.goto('/');
    await page.evaluate(() => navigator.serviceWorker.ready);

    await context.setOffline(true);
    await page.reload();

    await expect(page.getByTestId('header-subtitle')).toBeVisible();
    await expect(page.getByTestId('mic-toggle')).toBeVisible();

    await context.setOffline(false);
  });

  test('метроном играет офлайн: скрипт его воркера берётся из кэша (#7)', { tag: ['@audio-clock', '@sw-offline'] }, async ({ page, context }, testInfo) => {
    // Тикер метронома — отдельный файл сборки (Web Worker). Его запрос идёт уже
    // после загрузки страницы, по нажатию «Старт»; если бы он не попал в
    // предкэш, офлайн метроном молча перешёл бы на таймер страницы.
    await page.goto('/');
    await waitForServiceWorker(page);

    await context.setOffline(true);
    await page.reload();
    const prefix = testInfo.project.use.isMobile ? 'nav-mobile' : 'nav-desktop';
    await page.getByTestId(`${prefix}-metronome`).click();
    await page.getByTestId('mt-toggle').click();
    await waitForBeatActive(page, 1);

    const worker = await page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .find((e) => e.name.includes('schedulerTicker.worker')) as PerformanceResourceTiming | undefined
    );
    expect(worker, 'скрипт воркера метронома не загружался').toBeTruthy();

    await context.setOffline(false);
  });

  // Без стража консоли: браузер сам пишет в неё ERR_INTERNET_DISCONNECTED на
  // этот запрос — здесь это ожидаемый результат, а не ошибка страницы.
  rawTest('офлайн не подменяет недоступный ресурс на index.html (#9)', async ({ page, context }) => {
    await page.goto('/');
    await waitForServiceWorker(page);

    await context.setOffline(true);
    const result = await page.evaluate(async () => {
      try {
        const res = await fetch('./assets/no-such-file.js');
        return `ответ ${res.status} ${res.headers.get('content-type')}`;
      } catch {
        return 'сетевая ошибка';
      }
    });
    await context.setOffline(false);

    expect(result).toBe('сетевая ошибка');
  });

  // Без стража консоли: 404 на файл сборки и сорванная установка пишут в неё —
  // это смоделированная ситуация теста, а не дефект страницы.
  rawTest('сбой повторной регистрации той же сборки сохраняет кэш действующего воркера (#119, ревью #150)', { tag: '@sw-offline' }, async ({ page, context }) => {
    await page.goto('/');
    await waitForServiceWorker(page);

    // Сценарий ревью #150: тот же sw.js регистрируется под другим URL, и
    // сервер отвечает 404 на JS сборки. Прежний код при сорванной установке
    // удалял кэш с тем же именем — хранилище действующего воркера. Маршрут
    // перехватывает эти запросы в Chromium (там воркерные fetch-ы routed);
    // в браузерах без перехвата воркерных запросов тест остаётся зелёным —
    // сигнальную нагрузку несёт Chromium, как и в сценарии ревьюера.
    const failingAssets = /\/assets\/.*\.js$/;
    await context.route(failingAssets, (route) => route.fulfill({ status: 404, body: 'нет файла' }));
    await page.evaluate(swRegisterRecord, '/sw.js?update');

    await waitForInPage(page, swCycleFinished);
    await context.unroute(failingAssets);

    const cachedIndex = await evaluateStable(page, async () => {
      const key = (await caches.keys()).find((name) => name.startsWith('gt-precache:%2F:'));
      if (!key) return null;
      const response = await (await caches.open(key)).match('/index.html', { ignoreVary: true });
      return response ? 'есть' : null;
    });
    expect(cachedIndex, 'сбой перерегистрации удалил кэш действующего воркера').toBe('есть');

    // И страница по-прежнему открывается офлайн. Открываем её заново в новой
    // вкладке: приложение после смены контроллера может перезагружать первую,
    // и reload первой вкладки ловил гонку с той перезагрузкой.
    await context.setOffline(true);
    const fresh = await context.newPage();
    await fresh.goto('/');
    await expect(fresh.getByTestId('header-subtitle')).toBeVisible();
    await fresh.close();
    await context.setOffline(false);
  });

  test('при обновлении удаляет старые кэши своей области и сохраняет соседние (#81)', async ({ page }) => {
    await page.goto('/');
    await waitForServiceWorker(page);

    await page.evaluate(async () => {
      // Старые кэши без области определяются по адресу сохранённой страницы.
      await (await caches.open('night-rehearsal-v2')).put('/index.html', new Response('старая сборка'));
      await (await caches.open('gt-precache-000000000000')).put('/index.html', new Response('старая сборка'));
      await caches.open('gt-precache:%2F:000000000000');

      const shared = await caches.open('gt-precache-111111111111');
      await shared.put('/index.html', new Response('тюнер'));
      await shared.put('/practice/index.html', new Response('тюнер в соседней области'));

      const legacyNeighbor = await caches.open('night-rehearsal-v1');
      await legacyNeighbor.put('/practice/index.html', new Response('старая соседняя сборка'));
      const neighbor = await caches.open('gt-precache:%2Fpractice%2F:000000000000');
      await neighbor.put('/practice/index.html', new Response('соседняя сборка'));

      const foreign = await caches.open('metronome-lessons');
      await foreign.put('/lessons/first.json', new Response('первый урок'));

      // Смена URL запускает установку и активацию даже с той же сборкой.
      await navigator.serviceWorker.register('/sw.js?update');
    });
    // Активация нового воркера делает уборку, затем приложение перезагружает
    // вкладку и перерегистрирует ./sw.js: ждём устойчивого конечного состояния
    // — своих старых кэшей в наборе больше нет, перезагрузки контекст не теряет
    // (#119, ревью #150).
    await waitForInPage(page, swCleanupFinished);

    const { keys, current, cached, foreignLesson, neighborPage, legacyNeighborPage, sharedPage } = await evaluateStable(page, async () => {
      const keys = await caches.keys();
      const current = keys.filter((key) => key.startsWith('gt-precache:%2F:'));
      const cached = current.length === 1
        ? (await (await caches.open(current[0])).keys()).map((request) => new URL(request.url).pathname)
        : [];
      const readCache = async (name: string, url: string) => (await caches.match(url, { cacheName: name }))?.text();

      return {
        keys,
        current,
        cached,
        foreignLesson: await readCache('metronome-lessons', '/lessons/first.json'),
        neighborPage: await readCache('gt-precache:%2Fpractice%2F:000000000000', '/practice/index.html'),
        legacyNeighborPage: await readCache('night-rehearsal-v1', '/practice/index.html'),
        sharedPage: await readCache('gt-precache-111111111111', '/practice/index.html'),
      };
    });

    expect(foreignLesson).toBe('первый урок');
    expect(neighborPage).toBe('соседняя сборка');
    expect(legacyNeighborPage).toBe('старая соседняя сборка');
    expect(sharedPage).toBe('тюнер в соседней области');
    expect(keys).not.toContain('night-rehearsal-v2');
    expect(keys).not.toContain('gt-precache-000000000000');
    expect(keys).not.toContain('gt-precache:%2F:000000000000');
    expect(current).toHaveLength(1);
    // Имя кэша: префикс области, хэш сборки и через «+t» хэш шаблона (#119).
    expect(current[0]).toMatch(/^gt-precache:%2F:[0-9a-f]{12}\+t[0-9a-f]{12}$/);
    expect(cached).toContain('/index.html');
    expect(cached).toContain('/manifest.json');
    expect(cached.some((p) => /^\/assets\/index-.+\.js$/.test(p))).toBe(true);
    expect(cached.some((p) => p.startsWith('/fonts/'))).toBe(true);
  });
});
