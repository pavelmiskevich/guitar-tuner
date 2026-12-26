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

async function failCustomTuningReadsAfterNextWrite(page: Page) {
  // Модель «запись прошла, а хранилище тут же стало нечитаемым»: любое
  // чтение gt_custom_tunings после ближайшей успешной записи бросает.
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    const getItem = Storage.prototype.getItem;
    let brokeAfterWrite = false;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'gt_custom_tunings') brokeAfterWrite = true;
      setItem.call(this, key, value);
    };
    Storage.prototype.getItem = function (key) {
      if (brokeAfterWrite && key === 'gt_custom_tunings') {
        throw new DOMException('Чтение строя отклонено', 'SecurityError');
      }
      return getItem.call(this, key);
    };
  });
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

  test('сбой чтения после успешной записи сохраняет строй в списке (#78)', async ({ page }) => {
    await failCustomTuningReadsAfterNextWrite(page);
    await page.getByTestId('custom-tuning-create').click();
    await page.getByTestId('custom-tuning-name').fill('Мой строй');
    await page.getByTestId('custom-tuning-save').click();

    // Запись в хранилище прошла, но ближайшее же чтение падает: список
    // строёв и селектор должны остаться по локальному состоянию.
    await expect(page.getByTestId('custom-tuning-delete')).toHaveCount(1);
    await expect(page.getByTestId('settings-modal')).toContainText('Мой строй');

    await page.getByTestId('settings-close').click();
    await expect(page.getByTestId('tuning-select').getByRole('option', { name: 'Мой строй' })).toBeAttached();
    await expect(page.getByTestId('header-subtitle')).toContainText('Мой строй');
  });

  test('сбой чтения после успешного удаления сохраняет остальные строи (#78)', async ({ page }) => {
    for (const name of ['Строй А', 'Строй Б']) {
      await page.getByTestId('custom-tuning-create').click();
      await page.getByTestId('custom-tuning-name').fill(name);
      await page.getByTestId('custom-tuning-save').click();
    }

    await failCustomTuningReadsAfterNextWrite(page);
    await page.getByRole('button', { name: 'Удалить пользовательский строй Строй А' }).click();

    await expect(page.getByTestId('custom-tuning-delete')).toHaveCount(1);
    await expect(page.getByTestId('settings-modal')).toContainText('Строй Б');
    await expect(page.getByTestId('settings-modal')).not.toContainText('Строй А');
    // Активный строй (Б) не должен откатываться из-за неудачного перечитывания.
    await expect(page.getByTestId('header-subtitle')).toContainText('Строй Б');

    await page.getByTestId('settings-close').click();
    await expect(page.getByTestId('tuning-select').getByRole('option', { name: 'Строй Б' })).toBeAttached();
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

test.describe('настройки: модалка и конструктор строя (#131)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('settings-open').click();
    await expect(page.getByTestId('settings-modal')).toBeVisible();
  });

  // Точка на подложке левее панели: <dialog> шире панели не бывает, а 6 px
  // влезают и в мобильный отступ 16 px, и в десктопные поля 460 px.
  const backdropLeft = async (page: import('@playwright/test').Page) => {
    const panel = await page.getByTestId('settings-modal').boundingBox();
    return { x: panel!.x - 6, y: panel!.y + 10 };
  };

  test('щелчок по подложке закрывает окно', async ({ page }) => {
    // Опорное поведение: защита от закрытия при перетаскивании не должна
    // сломать обычное закрытие щелчком по подложке.
    const spot = await backdropLeft(page);
    await page.mouse.click(spot.x, spot.y);
    await expect(page.getByTestId('settings-modal')).toBeHidden();
  });

  test('перетаскивание ползунка A4 за край панели не закрывает окно', async ({ page }) => {
    const slider = await page.getByTestId('settings-a4-slider').boundingBox();
    const spot = await backdropLeft(page);
    await page.mouse.move(slider!.x + slider!.width / 2, slider!.y + slider!.height / 2);
    await page.mouse.down();
    await page.mouse.move(spot.x, spot.y, { steps: 6 });
    await page.mouse.up();
    // Отпускание над подложкой даёт click на общем предке <dialog> —
    // раньше этого хватало, чтобы модалка закрылась посреди жеста.
    await expect(page.getByTestId('settings-modal')).toBeVisible();
  });

  test('выделение текста в названии строя за край панели не закрывает окно', async ({ page }) => {
    await page.getByTestId('custom-tuning-create').click();
    await page.getByTestId('custom-tuning-name').fill('Длинное название строя для выделения');
    const input = await page.getByTestId('custom-tuning-name').boundingBox();
    const spot = await backdropLeft(page);
    await page.mouse.move(input!.x + 5, input!.y + input!.height / 2);
    await page.mouse.down();
    await page.mouse.move(spot.x, spot.y, { steps: 6 });
    await page.mouse.up();
    await expect(page.getByTestId('settings-modal')).toBeVisible();
  });

  test('конструктор даёт октаву 0 — басовая струна B0 записывается', async ({ page }) => {
    await page.getByTestId('custom-tuning-create').click();
    const octave = page.getByLabel('Октава 6-й струны');
    await expect(octave.locator('option')).toHaveCount(6);
    await octave.selectOption('0');
    await page.getByLabel('Нота 6-й струны').selectOption('B');
    await page.getByTestId('custom-tuning-name').fill('Суббас');
    await page.getByTestId('custom-tuning-save').click();

    const saved = await page.evaluate(() => localStorage.getItem('gt_custom_tunings'));
    const sub = JSON.parse(saved!).find((t: { name: string }) => t.name === 'Суббас');
    // B0 = MIDI 23: домен допускает его (MIN_STRING_MIDI = 12), не хватало
    // только самой опции в списке октав.
    expect(sub.strings[0].open.midi).toBe(23);
  });

  test('конструктор и сохранённые строи показывают ноты активной нотации', async ({ page }) => {
    await page.getByTestId('settings-notation-german').check();
    await page.getByTestId('custom-tuning-create').click();
    const note = page.getByLabel('Нота 6-й струны');
    await expect(note.locator('option')).toHaveText([
      'C', 'Cis', 'D', 'Dis', 'E', 'F', 'Fis', 'G', 'Gis', 'A', 'B', 'H',
    ]);
    // Значения опций остаются английскими — строй от нотации не зависит.
    await expect(note).toHaveValue('E');

    await page.getByTestId('custom-tuning-name').fill('Немецкий список');
    await page.getByTestId('custom-tuning-save').click();
    // 2-я струна Стандартного набора — B3, по-немецки H3.
    await expect(page.locator('.set-saved-strings')).toContainText('H3');
  });

  test('кнопка удаления называет удаляемый строй', async ({ page }) => {
    await page.getByTestId('custom-tuning-create').click();
    await page.getByTestId('custom-tuning-name').fill('Строй с подписью');
    await page.getByTestId('custom-tuning-save').click();
    await expect(
      page.getByRole('button', { name: 'Удалить пользовательский строй Строй с подписью' })
    ).toBeVisible();
  });

  test('сохранение без названия подсказывает обязательное поле', async ({ page }) => {
    await page.getByTestId('custom-tuning-create').click();
    await expect(page.getByTestId('custom-tuning-name')).toHaveAttribute('aria-required', 'true');
    await page.getByTestId('custom-tuning-save').click();
    // Раньше «Сохранить» при пустом названии молча ничего не делал.
    await expect(page.getByTestId('custom-tuning-name')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByTestId('custom-tuning-error')).toBeVisible();

    await page.getByTestId('custom-tuning-name').fill('Есть имя');
    await expect(page.getByTestId('custom-tuning-error')).toHaveCount(0);
    await page.getByTestId('custom-tuning-save').click();
    await expect(page.getByTestId('settings-modal')).toContainText('Есть имя');
  });
});

test.describe('разовый сбой чтения строёв (#104)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('settings-open').click();
    for (const name of ['Первый', 'Второй']) {
      await page.getByTestId('custom-tuning-create').click();
      await page.getByTestId('custom-tuning-name').fill(name);
      await page.getByTestId('custom-tuning-save').click();
    }
    await expect(page.getByTestId('custom-tuning-delete')).toHaveCount(2);
    await expect(page.getByTestId('header-subtitle')).toContainText('Второй');

    // Запись доступна. Падает только первое чтение списка перед его изменением.
    await page.evaluate(() => {
      const getItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key) {
        if (key === 'gt_custom_tunings') {
          Storage.prototype.getItem = getItem;
          throw new DOMException('Чтение отклонено', 'SecurityError');
        }
        return getItem.call(this, key);
      };
    });
  });

  test('при удалении сохраняет активный строй до успешного повтора', async ({ page }) => {
    const remove = page.getByTestId('custom-tuning-delete');
    await remove.last().click();
    await expect(page.getByRole('alert')).toContainText('Не удалось удалить строй');
    await expect(remove).toHaveCount(2);
    await expect(page.getByTestId('header-subtitle')).toContainText('Второй');

    await remove.last().click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('header-subtitle')).toContainText('Standard E');
    const options = await page.getByTestId('tuning-select').locator('option').allTextContents();
    expect(options).toContain('Первый');
    expect(options).not.toContain('Второй');
  });

  test('сохраняет черновик и добавляет третий строй при повторе', async ({ page }) => {
    const name = page.getByTestId('custom-tuning-name');
    const note = page.getByRole('combobox', { name: 'Нота 6-й струны' });
    const save = page.getByTestId('custom-tuning-save');
    await page.getByTestId('custom-tuning-create').click();
    await name.fill('Третий');
    await note.selectOption('D');
    await save.click();
    await expect(page.getByRole('alert')).toContainText('Не удалось сохранить строй');
    await expect(name).toHaveValue('Третий');
    await expect(note).toHaveValue('D');
    await expect(page.getByTestId('header-subtitle')).toContainText('Второй');

    await save.click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('header-subtitle')).toContainText('Третий');
    await expect(page.getByTestId('string-chip-6')).toContainText('D2');
    const options = await page.getByTestId('tuning-select').locator('option').allTextContents();
    expect(options).toEqual(expect.arrayContaining(['Первый', 'Второй', 'Третий']));
  });
});
