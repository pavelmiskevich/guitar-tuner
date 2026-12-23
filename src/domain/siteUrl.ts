/**
 * Получение публичного адреса сайта для копирования и шеринга.
 * На бою автоматически берет origin текущей вкладки.
 * В локальной разработке берет VITE_SITE_URL из .env.local (если задан) или текущий хост.
 */
export function getPublicSiteUrl(): string {
  if (typeof window !== 'undefined') {
    // Все локальные хосты, включая IPv6-петлю: на dev-сервере адрес
    // разработки в метатеги попадать не должен.
    const local = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
    if (!local.has(window.location.hostname)) {
      return window.location.origin;
    }
  }
  return (import.meta.env.VITE_SITE_URL as string) || (typeof window !== 'undefined' ? window.location.origin : '');
}
