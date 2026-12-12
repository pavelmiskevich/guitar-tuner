import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/test-base';
import { centsOff } from './fixtures/notes';

async function failNextCustomTuningWrite(page: Page, errorName: 'QuotaExceededError' | 'SecurityError') {
  await page.evaluate((name) => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'gt_custom_tunings') {
        Storage.prototype.setItem = setItem;
        throw new DOMException('Запись строя отклонена', name);
      }
      setItem.call(this, key, value);
    };
  }, errorName);
}

test.describe('настройки', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('settings-open').click();
    await expect(page.getByTestId('settings-modal')).toBeVisible();
  });

  test('показывает версию и сборку (#15)', async ({ page }) => {
    // По открытому сайту должно быть видно, какая сборка развёрнута.
    await expect(page.getByTestId('settings-version')).toHaveText(/^Версия \d+\.\d+\.\d+ · сборка [0-9a-f]{7}$/);
  });

  test('меняет эталон A4 и показывает его в шапке', async ({ page }) => {
    await page.getByTestId('settings-a4-432').click();
    await page.getByTestId('settings-close').click();
    await expect(page.getByTestId('header-subtitle')).toContainText('A4=432Hz');
  });

  test('немецкая нотация показывает си как H', async ({ page }) => {
    await page.getByTestId('settings-notation-german').check();
    await page.getByTestId('settings-close').click();

    // 2-я струна Standard E — это B3; в немецкой нотации это H.
    await expect(page.getByTestId('string-chip-2')).toContainText('H3');
  });

  test('сольфеджио показывает си как Си', async ({ page }) => {
    await page.getByTestId('settings-notation-solfege').check();
    await page.getByTestId('settings-close').click();
    await expect(page.getByTestId('string-chip-2')).toContainText('Си3');
  });

  // Отклонение в 4¢ было слишком близко к принятому в этом наборе разбросу детектора
  // (±0.3 Гц ≈ ±6.3¢ на E2): сигнал успевал уйти за 5¢ (дефолтный порог) в течение 8с
  // просто из-за шума, и тест «проходил» независимо от выбранного порога. 8¢ лежит
  // заведомо между строгим (3¢) и свободным (10¢) порогами, поэтому именно порог,
  // а не шум детектора, решает исход теста. Оба чтения — в одном снимке DOM внутри
  // toPass, как в tests/e2e/tuner.spec.ts:45-52.
  test('строгий порог сужает зону «В СТРОЕ»', { tag: '@mic' }, async ({ page }) => {
    await page.getByTestId('settings-threshold-3').click();
    await page.getByTestId('settings-close').click();

    await page.getByTestId('mic-toggle').click();
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), centsOff('E2', 8));

    await expect(async () => {
      const action = await page.getByTestId('tuner-action').innerText();
      expect(action).toContain('ОСЛАБИТЬ');
    }).toPass({ timeout: 8_000 });
  });

  test('свободный порог расширяет зону «В СТРОЕ»', { tag: '@mic' }, async ({ page }) => {
    await page.getByTestId('settings-threshold-10').click();
    await page.getByTestId('settings-close').click();

    await page.getByTestId('mic-toggle').click();
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), centsOff('E2', 8));

    await expect(async () => {
      const action = await page.getByTestId('tuner-action').innerText();
      expect(action).toContain('В СТРОЕ');
    }).toPass({ timeout: 8_000 });
  });

  test('переключение темы меняет атрибут на html', async ({ page }) => {
    await page.getByTestId('settings-theme-day').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'day');

    await page.getByTestId('settings-theme-night').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'night');
  });

  test('создаёт пользовательский строй и сохраняет его', async ({ page }) => {
    await page.getByTestId('custom-tuning-create').click();
    await page.getByTestId('custom-tuning-name').fill('Тестовый строй');
    await page.getByTestId('custom-tuning-save').click();

    await expect(page.getByTestId('settings-modal')).toContainText('Тестовый строй');

    const saved = await page.evaluate(() =>
      localStorage.getItem('gt_custom_tunings')
    );
    expect(saved).toContain('Тестовый строй');
  });

  // Дефект D-1 из отчёта разведки исправлен: селектор тюнера строится из пресетов
  // и пользовательских строёв вместе, поэтому сохранённый строй можно выбрать снова.
  test('сохранённый пользовательский строй можно выбрать повторно', async ({ page }) => {
    await page.getByTestId('custom-tuning-create').click();
    await page.getByTestId('custom-tuning-name').fill('Строй для проверки');
    await page.getByTestId('custom-tuning-save').click();
    await page.getByTestId('settings-close').click();

    // Сразу после создания строй становится активным.
    await expect(page.getByTestId('header-subtitle')).toContainText('Строй для проверки');

    // Уходим на пресет: подтверждаем, что строй действительно сменился,
    // иначе возврат ничего не доказывал бы.
    await page.getByTestId('tuning-select').selectOption('drop-d');
    await expect(page.getByTestId('header-subtitle')).toContainText('Drop D');

    // И возвращаемся к своему строю через тот же селектор.
    await page.getByTestId('tuning-select').selectOption({ label: 'Строй для проверки' });
    await expect(page.getByTestId('header-subtitle')).toContainText('Строй для проверки');
  });

  test('удаление активного пользовательского строя откатывает на стандартный', async ({ page }) => {
    await page.getByTestId('custom-tuning-create').click();
    await page.getByTestId('custom-tuning-name').fill('Временный строй');
    await page.getByTestId('custom-tuning-save').click();
    await expect(page.getByTestId('header-subtitle')).toContainText('Временный строй');

    await page.getByTestId('custom-tuning-delete').click();
    await page.getByTestId('settings-close').click();

    await expect(page.getByTestId('header-subtitle')).toContainText('Standard E');
    const options = await page.getByTestId('tuning-select').locator('option').allTextContents();
    expect(options).not.toContain('Временный строй');
  });

  test('при отказе записи сохраняет введённый строй для повторной попытки (#78)', async ({ page }) => {
    const name = page.getByTestId('custom-tuning-name');
    const save = page.getByTestId('custom-tuning-save');
    const count = page.getByRole('button', { name: '4 струны' });
    const note = page.getByRole('combobox', { name: 'Нота 4-й струны' });
    const octave = page.getByRole('combobox', { name: 'Октава 4-й струны' });

    await page.getByTestId('custom-tuning-create').click();
    await name.fill('Мой строй');
    await count.click();
    await note.selectOption('D');
    await octave.selectOption('1');
    await failNextCustomTuningWrite(page, 'QuotaExceededError');
    await save.click();

    await expect(name).toHaveValue('Мой строй');
    await expect(count).toHaveAttribute('aria-pressed', 'true');
    await expect(note).toHaveValue('D');
    await expect(octave).toHaveValue('1');
    await expect(page.getByRole('alert')).toContainText('Не удалось сохранить строй');
    await expect(page.getByTestId('header-subtitle')).toContainText('Standard E');

    await save.click();
    await expect(name).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.getByTestId('settings-close').click();
    await page.reload();

    await expect(page.getByTestId('header-subtitle')).toContainText('Мой строй');
    await expect(page.getByTestId('string-chip-4')).toContainText('D1');
  });

  test('при отказе удаления оставляет активный пользовательский строй (#78)', async ({ page }) => {
    const subtitle = page.getByTestId('header-subtitle');
    const remove = page.getByTestId('custom-tuning-delete');

    await page.getByTestId('custom-tuning-create').click();
    await page.getByTestId('custom-tuning-name').fill('Мой строй');
    await page.getByTestId('custom-tuning-save').click();
    await expect(subtitle).toContainText('Мой строй');

    await failNextCustomTuningWrite(page, 'SecurityError');
    await remove.click();

    await expect(subtitle).toContainText('Мой строй');
    await expect(remove).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Не удалось удалить строй');

    await remove.click();
    await expect(remove).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.getByTestId('settings-close').click();
    await page.reload();

    await expect(subtitle).toContainText('Standard E');
    await expect(page.getByTestId('tuning-select').getByRole('option', { name: 'Мой строй' })).toHaveCount(0);
  });

  test('настройки переживают перезагрузку', async ({ page }) => {
    await page.getByTestId('settings-a4-442').click();
    await page.getByTestId('settings-theme-day').click();
    await page.getByTestId('settings-close').click();

    await page.reload();

    await expect(page.getByTestId('header-subtitle')).toContainText('A4=442Hz');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'day');
  });
});
