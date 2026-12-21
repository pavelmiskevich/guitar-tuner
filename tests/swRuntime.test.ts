import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { renderServiceWorker } from '../pwa/swPlugin';

/**
 * Исполнение шаблона pwa/sw.js в заглушках сервисворкер-глобалов (#119):
 * отравление прекэша страницей index.html и подмена 3xx-редиректов.
 * Глобалы (self, caches, fetch) подставляются параметрами new Function —
 * сам шаблон при этом читается как есть, после подстановки хэша и списка.
 */

const TEMPLATE = readFileSync(new URL('../pwa/sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://tuner.test';
const HTML = 'text/html; charset=utf-8';
const JS = 'text/javascript';

/** Ответ в духе Response: реальные Response подходят по структуре, плюс нужен opaqueredirect. */
type FakeResponse = {
  ok: boolean;
  status: number;
  type: string;
  headers: Headers;
  clone(): FakeResponse;
};

const html = () => new Response('<html>страница</html>', { headers: { 'content-type': HTML } });
const script = () => new Response('console.log(1)', { headers: { 'content-type': JS } });

/** Ответ, который браузер даёт 3xx-редиректу навигационного запроса (redirect: manual). */
const OPAQUE_REDIRECT: FakeResponse = {
  type: 'opaqueredirect',
  status: 0,
  ok: false,
  headers: new Headers(),
  clone() {
    return this;
  },
};

function loadSw(precache: readonly string[], routes: Record<string, FakeResponse | TypeError>) {
  const listeners = new Map<string, (event: never) => void>();
  const stores = new Map<string, Map<string, FakeResponse>>();
  const skipWaiting = vi.fn(async () => undefined);

  const fetchMock = vi.fn(async (input: string | { url: string }): Promise<FakeResponse> => {
    const url = typeof input === 'string' ? input : input.url;
    const route = routes[new URL(url).pathname];
    if (!route) throw new Error(`нет маршрута: ${new URL(url).pathname}`);
    if (route instanceof Error) throw route;
    return route.clone();
  });

  const self = {
    registration: { scope: `${ORIGIN}/` },
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: (event: never) => void) => listeners.set(type, handler),
    skipWaiting,
    clients: { claim: async () => undefined },
  };

  const keyOf = (req: unknown) => {
    const url = typeof req === 'string' ? req : (req as { url: string }).url;
    const parsed = new URL(url, `${ORIGIN}/`);
    return parsed.origin + parsed.pathname;
  };

  const caches = {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name)!;
      return {
        put: async (req: unknown, res: FakeResponse) => entries.set(keyOf(req), res),
        match: async (req: unknown) => entries.get(keyOf(req)),
        keys: async () => [...entries.keys()].map((url) => ({ url })),
        // Браузерный addAll: проверяет только response.ok — ровно то поведение,
        // из-за которого прекэш отравлялся index.html.
        addAll: async (requests: { url: string }[]) => {
          for (const req of requests) {
            const res = await fetchMock(typeof req === 'string' ? req : req.url);
            if (!res.ok) throw new TypeError('addAll: некорректный ответ');
            entries.set(keyOf(req), res);
          }
        },
      };
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };

  const source = renderServiceWorker(TEMPLATE, precache, 'aaaaaaaaaaaa');
  new Function('self', 'caches', 'fetch', source)(self, caches, fetchMock);

  const waitEvents = (type: string) => {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)?.({ waitUntil: (p: Promise<unknown>) => waits.push(p) } as never);
    return Promise.allSettled(waits);
  };

  const navigate = (path: string) => {
    let respond: (p: Promise<unknown>) => void = () => {};
    const answered = new Promise<unknown>((resolve) => {
      respond = resolve;
    });
    listeners.get('fetch')?.({
      request: { url: `${ORIGIN}${path}`, method: 'GET', mode: 'navigate' },
      respondWith: respond,
    } as never);
    return answered;
  };

  return { stores, skipWaiting, fetchMock, caches, install: () => waitEvents('install'), navigate };
}

describe('Установка воркера (#119)', () => {
  it('кэширует все файлы и перехватывает страницу, когда сервер отвечает правильными типами', async () => {
    const env = loadSw(['index.html', 'assets/app-hash.js'], {
      '/index.html': html(),
      '/assets/app-hash.js': script(),
    });

    const results = await env.install();

    expect(results.map((r) => r.status)).toEqual(['fulfilled']);
    expect(env.skipWaiting).toHaveBeenCalledTimes(1);
    const cached = [...env.stores.values()].flatMap((e) => [...e.keys()]);
    expect(cached).toEqual(
      expect.arrayContaining([`${ORIGIN}/index.html`, `${ORIGIN}/assets/app-hash.js`]),
    );
  });

  it('срывает установку, если вместо отсутствующего ассета сервер вернул index.html со статусом 200', async () => {
    // Окно выкладки/отката: релиз v2 уже снят, и на его хэшированные файлы
    // сервер отвечает SPA-заглушкой — страницу нельзя класть в кэш вместо скрипта.
    const env = loadSw(['index.html', 'assets/app-hash.js'], {
      '/index.html': html(),
      '/assets/app-hash.js': html(),
    });

    const results = await env.install();

    expect(results[0].status).toBe('rejected');
    expect(env.skipWaiting).not.toHaveBeenCalled();
    const poisoned = [...env.stores.values()].flatMap((e) => [...e.entries()]).filter(
      ([url, res]) => !url.endsWith('.html') && (res.headers.get('content-type') ?? '').includes('text/html'),
    );
    expect(poisoned).toEqual([]);
  });

  it('срывает установку и при не-2xx ответе, не оставляя полукэша (регрессия атомарности addAll)', async () => {
    const env = loadSw(['index.html', 'assets/app-hash.js'], {
      '/index.html': html(),
      '/assets/app-hash.js': new TypeError('404'),
    });
    // 404 как ответ, а не отказ сети: addAll считал бы его некорректным.
    env.fetchMock.mockImplementation(async (input: { url: string } | string) => {
      const url = typeof input === 'string' ? input : input.url;
      if (new URL(url).pathname === '/assets/app-hash.js') {
        return new Response('нет файла', { status: 404, headers: { 'content-type': JS } });
      }
      return html();
    });

    const results = await env.install();

    expect(results[0].status).toBe('rejected');
    expect(env.skipWaiting).not.toHaveBeenCalled();
    expect([...env.stores.values()].every((e) => e.size === 0)).toBe(true);
  });
});

describe('Навигационные запросы (#119)', () => {
  it('пропускает 3xx-редирект насквозь, а не подменяет его кэшированным index.html', async () => {
    const env = loadSw(['index.html'], { '/index.html': html() });
    await env.install();
    env.fetchMock.mockImplementation(async (input: string | { url: string }) =>
      new URL(typeof input === 'string' ? input : input.url).pathname === '/old-page'
        ? OPAQUE_REDIRECT
        : html(),
    );

    const served = await env.navigate('/old-page');

    expect(served).toBe(OPAQUE_REDIRECT);
  });

  it('при отказе сети по-прежнему отдаёт копию index.html (регрессия офлайна)', async () => {
    const env = loadSw(['index.html'], { '/index.html': html() });
    await env.install();
    env.fetchMock.mockRejectedValue(new TypeError('off line'));

    const served = (await env.navigate('/')) as Response;

    expect(served.ok).toBe(true);
    expect(served.headers.get('content-type')).toContain('text/html');
  });
});
