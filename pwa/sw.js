/*
 * Service worker «Ночной репетиции».
 *
 * Это шаблон: список файлов сборки и её хэш подставляет pwa/swPlugin.ts после
 * `vite build`. В dist попадает уже готовый sw.js; в режиме разработки воркер
 * не регистрируется (см. src/main.tsx).
 *
 * Стратегии:
 *  - навигация — сеть с таймаутом, при отказе или задержке — index.html из кэша;
 *    честный 3xx-редирект проходит насквозь, без подмены копией;
 *  - файлы сборки (assets, шрифты, иконки, манифест) — из кэша, без сети:
 *    они версионированы хэшем сборки в имени кэша; в кэш кладём только ответы
 *    с правильным Content-Type — в окне выкладки SPA-заглушка отдаёт index.html
 *    со статусом 200 вместо отсутствующих файлов, и такие подмены его отравят (#119);
 *  - всё остальное — сеть как есть, без подмен: index.html вместо скрипта или
 *    картинки ломал бы страницу хуже, чем честная сетевая ошибка.
 */

const BUILD_HASH = '__BUILD_HASH__';
// Хэш шаблона: правка кода воркера без смены сборки даёт другое имя кэша,
// поэтому сорванная установка нового воркера удаляет только свой кэш, а не
// хранилище действующего (#119).
const TEMPLATE_HASH = '__TEMPLATE_HASH__';
const PRECACHE = /* __PRECACHE__ */ [];

const CACHE_PREFIX = `gt-precache:${encodeURIComponent(new URL(self.registration.scope).pathname)}:`;
const CACHE_NAME = `${CACHE_PREFIX}${BUILD_HASH}+t${TEMPLATE_HASH}`;
const LEGACY_CACHE_NAME = /^(?:gt-precache-[0-9a-f]{12}|night-rehearsal-v[12])$/;
/** Сколько ждать сеть при открытии страницы, прежде чем отдать копию из кэша. */
const NAVIGATION_TIMEOUT_MS = 3000;

const toUrl = (path) => new URL(path, self.registration.scope).href;
const INDEX_URL = toUrl('index.html');
const PRECACHE_URLS = new Set(PRECACHE.map(toUrl));

self.addEventListener('install', (event) => {
  // Весь набор файлов кэшируется при установке, а не «по ходу»: при первом
  // визите воркер регистрируется уже после загрузки бандла, и без этого
  // офлайн-запуск получал index.html без скриптов — белый экран.
  // cache: 'reload' — мимо HTTP-кэша браузера, чтобы не законсервировать старую копию.
  event.waitUntil(precacheAll().then(() => self.skipWaiting()));
});

async function precacheAll() {
  const cache = await caches.open(CACHE_NAME);
  // Повторная установка той же сборки (то же имя кэша = те же хэши сборки и
  // шаблона): если весь набор уже в хранилище, переиспользуем его как есть —
  // без сети, записей и удаления. Иначе первый сбой сети или 404 уходит в
  // catch ниже и удаляет кэш, с которого работает действующий воркер, —
  // страница теряет офлайн (#119, ревью #150).
  if (PRECACHE.length) {
    const stored = new Set((await cache.keys()).map((request) => request.url));
    if (PRECACHE.every((path) => stored.has(toUrl(path)))) return;
  }
  try {
    await Promise.all(
      PRECACHE.map(async (path) => {
        const request = new Request(toUrl(path), { cache: 'reload' });
        const response = await fetch(request);
        if (!response.ok) throw new Error(`precache ${path}: HTTP ${response.status}`);
        // Во время выкладки или отката отсутствующие /assets/* и /fonts/*
        // серверы отдают index.html со статусом 200 (SPA-заглушка). Сохранённая
        // вместо скрипта страница уходит в белый экран и ломает офлайн (#119).
        // Тип выделяем до «;», снимаем пробелы и приводим к нижнему
        // регистру: серверы вправе ответить «Text/HTML; charset=UTF-8».
        const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (!path.endsWith('.html') && type === 'text/html') {
          throw new Error(`precache ${path}: сервер ответил страницу вместо файла`);
        }
        await cache.put(request, response);
      }),
    );
  } catch (error) {
    // Недостаточный кэш хуже отсутствия: убираем его и не перехватываем управление —
    // старый воркер с рабочим кэшем остаётся до следующей попытки установки.
    await caches.delete(CACHE_NAME);
    throw error;
  }
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map(deleteOutdatedCache)))
      .then(() => self.clients.claim())
  );
});

async function deleteOutdatedCache(key) {
  if (key.startsWith(CACHE_PREFIX)) {
    await caches.delete(key);
    return;
  }
  if (!LEGACY_CACHE_NAME.test(key)) return;

  // У старых кэшей область не входила в имя. Удаляем кэш, только если
  // все сохранённые адреса index.html относятся к текущей регистрации.
  const cache = await caches.open(key);
  const indexUrls = new Set();
  for (const request of await cache.keys()) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/index.html')) indexUrls.add(url.origin + url.pathname);
  }

  if (indexUrls.size === 1 && indexUrls.has(INDEX_URL)) await caches.delete(key);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request));
    return;
  }

  if (PRECACHE_URLS.has(url.origin + url.pathname)) {
    event.respondWith(cacheFirst(request));
  }
  // Остальное браузер запросит сам, без участия воркера.
});

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  // ignoreVary: модульный скрипт и шрифты запрашиваются с заголовком Origin,
  // а при установке кэшировались без него; сервер же отвечает с Vary: Origin
  // (vite preview) или Vary: Accept-Encoding (Caddy) — и совпадения не было бы.
  // Файлы сборки неизменны, вариантов у них нет.
  const cached = await cache.match(request, { ignoreSearch: true, ignoreVary: true });
  return cached || fetch(request);
}

async function handleNavigation(request) {
  const cache = await caches.open(CACHE_NAME);
  const network = fetch(request);
  // Если сеть ответит после таймаута или упадёт, когда страница уже отдана из
  // кэша, этот промис никто не ждёт — гасим отказ, чтобы не было необработанной ошибки.
  network.catch(() => {});

  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), NAVIGATION_TIMEOUT_MS);
  });

  try {
    const response = await Promise.race([network, timeout]);
    // Навигационный запрос идёт с redirect: manual, и 3xx приходит как
    // opaqueredirect с ok === false. Это настоящий ответ сервера: подмена
    // кэшированной копией убила бы редирект (#119).
    if (response && (response.ok || response.type === 'opaqueredirect')) return response;

    // Сеть молчит дольше таймаута или сервер ответил ошибкой — копия из кэша
    // лучше. Если копии нет, остаётся только то, что даст сеть.
    const cached = await cache.match(INDEX_URL, { ignoreVary: true });
    if (cached) return cached;
    return response || network;
  } catch {
    const cached = await cache.match(INDEX_URL, { ignoreVary: true });
    return cached || Response.error();
  } finally {
    clearTimeout(timer);
  }
}
