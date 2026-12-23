import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPublicSiteUrl } from '../src/domain/siteUrl';

/**
 * Канонический адрес сайта для метатегов (#136). Локальные хосты считаются
 * локальными все: IPv6-петля `[::1]` тоже, иначе на dev-сервере в метатеги
 * попадал адрес разработки вместо VITE_SITE_URL.
 */
function stubWindow(hostname: string, origin: string) {
  (globalThis as { window?: unknown }).window = { location: { hostname, origin } };
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  vi.unstubAllEnvs();
});

describe('getPublicSiteUrl: локальные хосты (#136)', () => {
  it('берёт VITE_SITE_URL на IPv6-петле, а не адрес dev-сервера', () => {
    vi.stubEnv('VITE_SITE_URL', 'https://guitar-tuner.example.test');
    stubWindow('[::1]', 'http://[::1]:5173');
    expect(getPublicSiteUrl()).toBe('https://guitar-tuner.example.test');
  });

  it('обычные хосты отдают собственный origin', () => {
    vi.stubEnv('VITE_SITE_URL', 'https://guitar-tuner.example.test');
    stubWindow('ic-albatross.com', 'https://ic-albatross.com');
    expect(getPublicSiteUrl()).toBe('https://ic-albatross.com');
  });

  it('localhost и 127.0.0.1 остаются локальными', () => {
    vi.stubEnv('VITE_SITE_URL', 'https://guitar-tuner.example.test');
    for (const host of ['localhost', '127.0.0.1']) {
      stubWindow(host, `http://${host}:5173`);
      expect(getPublicSiteUrl(), host).toBe('https://guitar-tuner.example.test');
    }
  });
});
