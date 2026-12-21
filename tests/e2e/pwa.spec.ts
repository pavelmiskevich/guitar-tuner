import { test as rawTest, type Page } from '@playwright/test';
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
  async function waitForServiceWorker(page: Page) {
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  }

  // У приложения смена контроллера вызывает reload, а при загрузке оно снова
  // регистрирует /sw.js. Управляем обеими установками из одного документа
  // того же origin, чтобы /sw.js?update не запускал ещё одну смену контроллера.
  async function openWorkerClient(page: Page) {
    await page.route('**/sw-test.html', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>SW</title>' }),
    );
    await page.goto('/sw-test.html');
    await activateWorker(page, '/sw.js');
  }

  async function activateWorker(page: Page, path: string) {
    const url = new URL(path, page.url()).href;
    await page.evaluate(async (script) => {
      await navigator.serviceWorker.register(script);
    }, url);

    // controllerchange возможен до завершения activate.waitUntil (уборки
    // кэшей). Проверяем и URL, и состояние именно нового воркера.
    await expect.poll(() => page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      const controller = navigator.serviceWorker.controller;
      return {
        controller: controller?.scriptURL,
        state: controller?.state,
        active: registration?.active?.scriptURL,
        installing: registration?.installing?.scriptURL ?? null,
        waiting: registration?.waiting?.scriptURL ?? null,
      };
    }), { timeout: 15_000 }).toEqual({
      controller: url,
      state: 'activated',
      active: url,
      installing: null,
      waiting: null,
    });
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

  test('повторная регистрация той же сборки сохраняет кэш при недоступном JS (#119)', { tag: '@sw-offline' }, async ({ page, context }) => {
    await openWorkerClient(page);

    // Повторная установка должна обойтись готовым кэшем. В Chromium
    // перехватим и запросы самого воркера, если он снова пойдёт за JS.
    const failingAssets = /\/assets\/.*\.js$/;
    const requested: string[] = [];
    await context.route(failingAssets, (route) => {
      requested.push(route.request().url());
      return route.fulfill({ status: 404, body: 'нет файла' });
    });
    await activateWorker(page, '/sw.js?update');
    await context.unroute(failingAssets);
    expect(requested).toEqual([]);

    const cachedIndex = await page.evaluate(async () => {
      const key = (await caches.keys()).find((name) => name.startsWith('gt-precache:%2F:'));
      if (!key) return false;
      return !!(await (await caches.open(key)).match('/index.html', { ignoreVary: true }));
    });
    expect(cachedIndex, 'повторная регистрация удалила страницу из кэша').toBe(true);

    // Новая вкладка впервые загружает настоящее приложение уже без сети.
    await context.setOffline(true);
    const fresh = await context.newPage();
    await fresh.goto('/');
    await expect(fresh.getByTestId('header-subtitle')).toBeVisible();
    await fresh.close();
    await context.setOffline(false);
  });

  test('при обновлении удаляет старые кэши своей области и сохраняет соседние (#81)', async ({ page }) => {
    await openWorkerClient(page);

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
    });
    await activateWorker(page, '/sw.js?update');

    const { keys, current, cached, foreignLesson, neighborPage, legacyNeighborPage, sharedPage } = await page.evaluate(async () => {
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
