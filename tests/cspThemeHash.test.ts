import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Ревью #151 к #120. Браузер вычисляет CSP-хэш inline-скрипта после того,
// как HTML-парсер нормализует переносы до LF. Хэш, посчитанный по тексту с
// CRLF (а index.html в репозитории — CRLF), начальный выбор темы блокирует:
// Chromium нарушает политику и оставляет документ без data-theme.

const doc = readFileSync(new URL('../DEPLOYMENT.md', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

describe('CSP-хэш скрипта темы в DEPLOYMENT.md', () => {
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
  const docHash = doc.match(/sha256-([A-Za-z0-9+/=]{44})/)?.[1] ?? '';

  it('берётся из текста между <script> и </script> в index.html', () => {
    expect(script).not.toBe('');
    expect(docHash).not.toBe('');
  });

  it('совпадает с хэшем текста после нормализации переносов к LF', () => {
    // то же, что делает HTML-парсер браузера до подсчёта хэша: CRLF → LF,
    // начальные и конечные пробелы и переводы строк при этом сохраняются
    const normalized = script.replace(/\r\n/g, '\n');
    const expected = createHash('sha256').update(normalized, 'utf8').digest('base64');
    expect(docHash).toBe(expected);
  });

  it('инструкция предупреждает о нормализации переносов до LF', () => {
    // иначе следующий, кто пересчитает хэш по файлу с CRLF, вернёт ошибку CSP
    expect(doc).toMatch(/LF/);
  });
});
