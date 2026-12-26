import { expect, test } from './fixtures/test-base';
import { noteFrequency } from './fixtures/notes';

/**
 * Аккорды для строёв, отличных от шестиструнного стандартного (#5).
 * Строй задаётся ссылкой: так тест не зависит от вёрстки селектора тюнера.
 */
test.describe('аккорды для разных инструментов', () => {
  async function openChordCheck(page: import('@playwright/test').Page, tuningId: string) {
    await page.goto(`/#tab=chord-check&tuning=${tuningId}`);
    await page.reload();
    await expect(page.getByTestId('chord-diagram')).toBeVisible();
  }

  test('у баса — только открытые струны и пояснение', async ({ page }) => {
    await openChordCheck(page, 'bass-4');

    await expect(page.getByTestId('cc-no-chords')).toBeVisible();
    await expect(page.locator('[data-testid^="cc-voicing-"]')).toHaveCount(1);
    await expect(page.getByTestId('cc-voicing-open-strings')).toBeVisible();
    for (const n of [1, 2, 3, 4]) {
      await expect(page.getByTestId(`cc-status-${n}`)).toContainText('Ожидание');
    }
    await expect(page.getByTestId('cc-string-5')).toHaveCount(0);
  });

  test('у укулеле — свои аккорды', async ({ page }) => {
    await openChordCheck(page, 'ukulele-gcea');

    await expect(page.getByTestId('cc-no-chords')).toHaveCount(0);
    await page.getByTestId('cc-voicing-uke-c').click();
    // C на укулеле — 0-0-0-3: зажата только первая струна.
    await expect(page.getByTestId('cc-string-1')).toContainText('лад 3');
    await expect(page.getByTestId('cc-string-4')).toContainText('открытая');
    // Шестиструнной библиотеки здесь нет.
    await expect(page.getByTestId('cc-voicing-am-open')).toHaveCount(0);
  });

  test('на 7-струнной седьмая струна в аккорде глушится', async ({ page }) => {
    await openChordCheck(page, '7-string-b');

    await page.getByTestId('cc-voicing-am-open').click();
    await expect(page.getByTestId('cc-status-7')).toContainText('Глушится');
    await expect(page.getByTestId('cc-status-6')).toContainText('Глушится');
    await expect(page.getByTestId('cc-string-4')).toContainText('лад 2');
  });

  test('свой семиструнный строй сохраняет библиотеку аккордов после перезагрузки (#85)', async ({ page }) => {
    await openChordCheck(page, '7-string-b');
    const options = page.locator('[data-testid^="cc-voicing-"]');
    const readIds = () => options.evaluateAll(elements => elements.map(element => element.getAttribute('data-testid')));
    const presetIds = await readIds();
    expect(presetIds).toContain('cc-voicing-am-open');

    const tuningName = 'Моя семиструнная гитара';
    await page.getByTestId('settings-open').click();
    await page.getByTestId('custom-tuning-create').click();
    await page.getByTestId('custom-tuning-name').fill(tuningName);
    await page.getByRole('button', { name: '7 струн', exact: true }).click();
    const openNotes = [['B', '1'], ['E', '2'], ['A', '2'], ['D', '3'], ['G', '3'], ['B', '3'], ['E', '4']];
    for (const [index, [note, octave]] of openNotes.entries()) {
      const stringNumber = openNotes.length - index;
      await page.getByRole('combobox', { name: `Нота ${stringNumber}-й струны`, exact: true }).selectOption(note);
      await page.getByRole('combobox', { name: `Октава ${stringNumber}-й струны`, exact: true }).selectOption(octave);
    }
    await page.getByTestId('custom-tuning-save').click();
    await page.getByTestId('settings-close').click();
    await expect(page.getByTestId('header-subtitle')).toContainText(tuningName);
    expect(await readIds()).toEqual(presetIds);

    // Убираем пресет из ссылки, чтобы приложение при загрузке прочитало сохранённый строй.
    await page.goto('/#tab=chord-check');
    await page.reload();
    await expect(page.getByTestId('header-subtitle')).toContainText(tuningName);
    expect(await readIds()).toEqual(presetIds);
    await page.getByTestId('cc-voicing-am-open').click();
    await expect(page.getByTestId('cc-status-7')).toContainText('Глушится');
  });

  test('в D Standard форма Am подписана тем, что звучит, — Gm', async ({ page }) => {
    await openChordCheck(page, 'd-standard');

    await expect(page.getByTestId('cc-voicing-am-open')).toHaveText('Gm');
    await expect(page.getByTestId('cc-transposed-hint')).toBeVisible();
    await page.getByTestId('cc-voicing-am-open').click();
    await expect(page.getByTestId('chord-shape')).toContainText('Am');
  });

  test('на 12-струнной схема рисует шесть хоров', async ({ page }) => {
    await openChordCheck(page, '12-string-std');

    await page.getByTestId('cc-voicing-am-open').click();
    // Подписи номеров снизу схемы: 6…1, а не 12…1.
    const diagram = page.getByTestId('chord-diagram');
    await expect(diagram.getByText('12', { exact: true })).toHaveCount(0);
    await expect(page.getByTestId('cc-string-12')).toContainText('Глушится');
  });

  test('на 12-струнной вторая струна октавной пары помечена «Отдельно не измеряется» (#27)', async ({ page }) => {
    await openChordCheck(page, '12-string-std');
    await expect(page.getByTestId('cc-octave-hint')).toBeVisible();

    await page.getByTestId('cc-mic-toggle').click();
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));

    // Струна 12 — E2, струна 11 — E3 того же хора.
    await expect(page.getByTestId('cc-status-12')).toContainText('В строе', { timeout: 10_000 });
    await expect(page.getByTestId('cc-status-11')).toHaveText('Отдельно не измеряется');
    // Унисонные хоры пометку не получают — их засчитывает одна нота.
    await expect(page.getByTestId('cc-status-3')).toContainText('Ожидание');
    await expect(page.getByTestId('cc-tune-11')).toBeVisible();
  });

  test('перебор различает расстроенную E3 и настроенную E2 в одном хоре (#27)', async ({ page }) => {
    await openChordCheck(page, '12-string-std');
    await page.getByTestId('cc-mic-toggle').click();
    const pair = [noteFrequency('E2'), noteFrequency('E3') * 2 ** (-20 / 1200)];
    await page.evaluate(freqs => window.__fakeMic.setChord(freqs), pair);
    await expect(page.getByTestId('cc-status-11')).toContainText('Низко');
    await expect(page.getByTestId('cc-status-12')).toContainText('В строе');
    await expect(page.getByTestId('cc-tune-11')).toBeVisible();
    await page.getByTestId('cc-reset').click();
    await page.evaluate(() => window.__fakeMic.silence());
    await expect(page.getByTestId('cc-status-11')).toContainText('Ожидание');
  });

  test('на 12-струнной аккорд собирается без вторых струн октавных пар (#27, #29)', async ({ page }) => {
    await openChordCheck(page, '12-string-std');
    await page.getByTestId('cc-mic-toggle').click();

    // Перебор шести хоров открытых струн подряд: по одной ноте на хор.
    const courses: [string, number][] = [['E2', 12], ['A2', 10], ['D3', 8], ['G3', 6], ['B3', 4], ['E4', 2]];
    for (const [note, stringNumber] of courses) {
      await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency(note));
      await expect(page.getByTestId(`cc-status-${stringNumber}`)).toContainText('В строе', { timeout: 10_000 });
    }
    await page.evaluate(() => window.__fakeMic.silence());

    await expect(page.getByText('Аккорд звучит безупречно!')).toBeVisible();
    await expect(page.getByTestId('cc-unmeasured-note')).toContainText('(4)');
    // Переходы между нотами не испортили уже настроенные хоры.
    for (const [, stringNumber] of courses) {
      await expect(page.getByTestId(`cc-status-${stringNumber}`)).toContainText('В строе');
    }
  });

  test('в режиме «Удар» подсказки про октавные пары нет', async ({ page }) => {
    await openChordCheck(page, '12-string-std');
    await page.getByTestId('cc-mode-strum').click();
    await expect(page.getByTestId('cc-octave-hint')).toHaveCount(0);
  });

  test('на грифе в режиме аккордов у баса — пояснение вместо чужих аппликатур', async ({ page }) => {
    await page.goto('/#tab=fretboard&mode=chords&root=A&tuning=bass-4');
    await page.reload();

    await expect(page.getByTestId('fb-no-chords')).toBeVisible();
    await expect(page.getByTestId('fb-voicing').locator('option')).toHaveCount(1);
  });
});
