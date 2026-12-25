import { expect, grantClipboard, test } from './fixtures/test-base';

test.describe('гриф', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await page.goto('/');
    const prefix = testInfo.project.use.isMobile ? 'nav-mobile' : 'nav-desktop';
    await page.getByTestId(`${prefix}-fretboard`).click();
    await expect(page.getByTestId('fretboard-svg')).toBeVisible();
  });

  test('переключает режимы отображения', async ({ page }) => {
    await page.getByTestId('fb-mode-scales').click();
    await expect(page.getByTestId('fb-root')).toBeVisible();
    await expect(page.getByTestId('fb-scale')).toBeVisible();

    await page.getByTestId('fb-mode-chords').click();
    await expect(page.getByTestId('fb-voicing')).toBeVisible();

    await page.getByTestId('fb-mode-explore').click();
    await expect(page.getByTestId('fb-detected-chord')).toContainText('Нажмите лады');
  });

  for (const leftHanded of [false, true]) {
    test(`открытая струна и первый лад, мышь и Enter (${leftHanded ? 'левша' : 'правша'}, #105)`, async ({ page }) => {
      await page.getByTestId('fb-mode-explore').click();
      await page.getByTestId('fb-lefty').setChecked(leftHanded);
      const lastNote = page.getByTestId('fb-last-note');
      const notes = ['Струна 6, Лад 0: E2', 'Струна 6, Лад 1: F2'];

      for (const [fret, note] of notes.entries()) {
        const cell = page.getByTestId(`fb-cell-0-${fret}`);
        const hit = cell.locator('.fb-cell-hit');
        await hit.scrollIntoViewIfNeeded();
        // Щёлкаем именно в центр прямоугольника, даже если его перекрывает сосед.
        const box = await hit.boundingBox();
        if (!box) throw new Error('Нет области нажатия');
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await expect(lastNote).toHaveText(note);
        await expect(cell.locator('[data-highlighted="true"]')).toHaveCount(1);
      }

      for (const [fret, note] of notes.entries()) {
        await page.getByTestId(`fb-cell-0-${fret}`).press('Enter');
        await expect(lastNote).toHaveText(note);
      }
    });
  }

  test('гамма подсвечивает ноты на грифе', async ({ page }) => {
    await page.getByTestId('fb-mode-scales').click();
    await page.getByTestId('fb-root').selectOption('A');
    await page.getByTestId('fb-scale').selectOption('pentatonic-minor');

    // Минорная пентатоника — 5 ступеней; на 6 струнах и 16 ладах их заведомо больше 20.
    const highlighted = page.getByTestId('fretboard-svg').locator('[data-highlighted="true"]');
    await expect(highlighted.first()).toBeVisible();
    expect(await highlighted.count()).toBeGreaterThan(20);
  });

  test('диапазон ладов меняет объём грифа', async ({ page }) => {
    await page.getByTestId('fb-mode-scales').click();
    const highlighted = page.getByTestId('fretboard-svg').locator('[data-highlighted="true"]');

    await page.getByTestId('fb-range').selectOption('0-12');
    await expect(highlighted.first()).toBeVisible();
    const narrow = await highlighted.count();

    await page.getByTestId('fb-range').selectOption('0-24');
    // Вдвое больше ладов — строго больше подсвеченных ступеней гаммы.
    await expect(async () => {
      expect(await highlighted.count()).toBeGreaterThan(narrow);
    }).toPass();
  });

  test.describe('диапазон 5–12 (#83)', () => {
    test.beforeEach(async ({ page }) => {
      await page.getByTestId('fb-mode-explore').click();
      await page.getByTestId('fb-range').selectOption('5-12');
    });

    test('оба крайних лада можно отметить указателем с любой ориентацией', async ({ page }) => {
      const lefty = page.getByTestId('fb-lefty');
      for (const leftHanded of [false, true]) {
        await lefty.setChecked(leftHanded);
        for (const fret of [5, 12]) {
          const cell = page.getByTestId(`fb-cell-0-${fret}`);
          const width = await cell.locator('.fb-cell-hit').getAttribute('width');
          expect(Number(width), `ширина зоны нажатия лада ${fret}`).toBeGreaterThan(0);
          await cell.click();
          await expect(cell.locator('[data-highlighted="true"]')).toHaveCount(1);
        }
      }
    });

    test('Home, End и стрелки достигают краёв в обеих ориентациях', async ({ page }) => {
      const first = page.getByTestId('fb-cell-0-5');
      const second = page.getByTestId('fb-cell-0-6');
      const last = page.getByTestId('fb-cell-0-12');
      const lefty = page.getByTestId('fb-lefty');
      for (const leftHanded of [false, true]) {
        await lefty.setChecked(leftHanded);
        await last.press('Home');
        await expect(first).toBeFocused();
        await first.press('End');
        await expect(last).toBeFocused();
        await second.press(leftHanded ? 'ArrowRight' : 'ArrowLeft');
        await expect(first).toBeFocused();
      }
    });

    test('каподастр на 5-м ладу: полоска целиком в грифе, открытые от него ячейки доступны (#83)', async ({ page }) => {
      await page.getByTestId('fb-capo').selectOption('5');
      const lefty = page.getByTestId('fb-lefty');
      for (const leftHanded of [false, true]) {
        await lefty.setChecked(leftHanded);

        // Каподастр стоит на левом краю видимого диапазона — затени за собой нечего.
        await expect(page.getByTestId('fb-behind-capo')).toHaveCount(0);
        const label = page.getByTestId('fb-capo-label');
        await expect(label).toHaveText('CAPO 5');
        // Без правки первый лад диапазона прижат к краю, и полоска (x = getFretX(5) − 6)
        // уезжает за viewBox: у правши с −6, у левши с 854 при ширине 12.
        const stripX = Number(await page.locator('g:has([data-testid="fb-capo-label"]) > rect').getAttribute('x'));
        expect(stripX).toBeGreaterThanOrEqual(0);
        expect(stripX + 12).toBeLessThanOrEqual(860);

        // Ячейка на ладу каподастра — полноценная: не нулевая зона, клик ставит
        // маркер, нота — открытая струна, поднятая каподастром (A2), в подписи
        // физический лад, Home с клавиатуры ведёт на неё.
        const cell = page.getByTestId('fb-cell-0-5');
        // Маркер одного лада на струну: если от прошлого прохода остался — снять,
        // иначе клик ниже не поставит маркер, а сбросит его.
        if (await cell.locator('[data-highlighted="true"]').count()) {
          await cell.click();
        }
        const width = await cell.locator('.fb-cell-hit').getAttribute('width');
        expect(Number(width), 'ширина зоны нажатия 5-го лада').toBeGreaterThan(0);
        await cell.click();
        await expect(cell.locator('[data-highlighted="true"]')).toHaveCount(1);
        await expect(page.getByTestId('fb-last-note')).toContainText('Струна 6, Лад 5: A2');
        await page.getByTestId('fb-cell-0-12').press('Home');
        await expect(cell).toBeFocused();
      }
    });
  });

  test('каподастр меняет подсветку', async ({ page }) => {
    await page.getByTestId('fb-mode-scales').click();
    const before = await page
      .getByTestId('fretboard-svg')
      .locator('[data-highlighted="true"]')
      .count();

    await page.getByTestId('fb-capo').selectOption('3');

    await expect(async () => {
      const after = await page
        .getByTestId('fretboard-svg')
        .locator('[data-highlighted="true"]')
        .count();
      expect(after).not.toBe(before);
    }).toPass();
  });

  test('леворукий режим зеркалит гриф', async ({ page }) => {
    const svg = page.getByTestId('fretboard-svg');
    const before = await svg.innerHTML();

    await page.getByTestId('fb-lefty').check();

    await expect(async () => {
      expect(await svg.innerHTML()).not.toBe(before);
    }).toPass();
  });

  test('маркер открытой струны остаётся внутри зоны нажатия у левши (#82)', async ({ page }) => {
    await page.getByTestId('fb-mode-explore').click();
    const cell = page.getByTestId('fb-cell-0-0');
    await cell.press('Enter');
    await expect(cell.locator('[data-highlighted="true"]')).toHaveCount(1);

    const readGeometry = () => cell.evaluate((element) => {
      const hit = element.querySelector('.fb-cell-hit')!;
      const marker = element.querySelector('[data-highlighted="true"] circle')!;
      const label = element.querySelector('[data-highlighted="true"] text')!;
      const hitLeft = Number(hit.getAttribute('x'));
      return {
        hitLeft,
        hitRight: hitLeft + Number(hit.getAttribute('width')),
        markerX: Number(marker.getAttribute('cx')),
        labelX: Number(label.getAttribute('x')),
      };
    });

    const rightHanded = await readGeometry();
    expect(rightHanded.markerX).toBeGreaterThan(rightHanded.hitLeft);
    expect(rightHanded.markerX).toBeLessThan(rightHanded.hitRight);
    expect(rightHanded.labelX).toBe(rightHanded.markerX);

    await page.getByTestId('fb-lefty').check();
    const leftHanded = await readGeometry();
    expect(leftHanded.markerX).toBeGreaterThan(leftHanded.hitLeft);
    expect(leftHanded.markerX).toBeLessThan(leftHanded.hitRight);
    expect(leftHanded.labelX).toBe(leftHanded.markerX);

    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('fb-export').click();
    const stream = await (await downloadPromise).createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    const exportedMarker = await page.evaluate((markup) => {
      const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
      return doc.querySelector('[data-testid="fb-cell-0-0"] [data-highlighted="true"] circle')?.getAttribute('cx');
    }, Buffer.concat(chunks).toString('utf8'));
    expect(exportedMarker).toBe(String(leftHanded.markerX));
  });

  test('кнопка «Поделиться» кладёт в буфер ссылку с параметрами схемы', async ({
    page,
    context,
  }) => {
    await grantClipboard(context);

    await page.getByTestId('fb-mode-scales').click();
    await page.getByTestId('fb-root').selectOption('D');
    await page.getByTestId('fb-scale').selectOption('blues');
    await page.getByTestId('fb-share').click();

    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain('mode=scales');
    expect(copied).toContain('root=D');
    expect(copied).toContain('scale=blues');
  });

  test('открытие ссылки с хэшем восстанавливает состояние', async ({ page }, testInfo) => {
    // Состояние из хэша читается при монтировании экрана грифа, поэтому
    // грузим страницу с хэшем заново и снова открываем гриф.
    // Навигация только на хэш не создаёт новый документ (проверено эмпирически:
    // маркер, выставленный в window до перехода, переживает такой goto), а экран
    // грифа из beforeEach уже смонтирован с пустым хэшем — поэтому здесь нужна
    // явная перезагрузка страницы, а не просто goto на URL с другим хэшем.
    await page.goto('/#mode=scales&root=D&scale=blues&capo=3');
    await page.reload();
    const prefix = testInfo.project.use.isMobile ? 'nav-mobile' : 'nav-desktop';
    await page.getByTestId(`${prefix}-fretboard`).click();

    await expect(page.getByTestId('fb-root')).toHaveValue('D');
    await expect(page.getByTestId('fb-scale')).toHaveValue('blues');
    await expect(page.getByTestId('fb-capo')).toHaveValue('3');
  });

  test('ссылка открывает сразу вкладку «Гриф» без ручного переключения', async ({ page }) => {
    await page.goto('/#tab=fretboard&mode=scales&root=D&scale=blues');
    await page.reload();

    await expect(page.getByTestId('fretboard-svg')).toBeVisible();
    await expect(page.getByTestId('fb-root')).toHaveValue('D');
  });

  test('ссылка несёт строй, капо, диапазон, ориентацию и режим подписей', async ({ page }) => {
    await page.goto('/#tab=fretboard&mode=scales&root=A&scale=blues&tuning=drop-c&capo=2&range=5-12&left=1&labels=degree');
    await page.reload();

    await expect(page.getByTestId('fb-capo')).toHaveValue('2');
    await expect(page.getByTestId('fb-range')).toHaveValue('5-12');
    await expect(page.getByTestId('fb-lefty')).toBeChecked();
    // Строй из ссылки применяется глобально — его видно в подзаголовке шапки.
    await expect(page.getByTestId('header-subtitle')).toContainText('Drop C');
  });

  test('пользовательский строй из ссылки сохраняет инструмент и прежний выбор получателя (#79)', async ({ page }) => {
    const subtitle = page.getByTestId('header-subtitle');
    const storedTuning = () => page.evaluate(() => localStorage.getItem('gt_tuning'));
    await expect(subtitle).toContainText('Standard E');
    await expect.poll(storedTuning).toBe('standard-e');

    // Query меняет документ: проверяем обычное открытие ссылки, а не только hashchange.
    await page.goto('/?source=share#tab=fretboard&mode=explore&tuning=custom-review&strings=67.60.64.69&inst=guitar&frets=0.0.0.0');

    await expect(subtitle).toContainText('Строй из ссылки');
    await expect(page).toHaveURL(/[&#]inst=guitar(?:&|$)/);
    const highlighted = page.getByTestId('fretboard-svg').locator('[data-highlighted="true"]');
    await expect(highlighted).toHaveCount(4);
    await expect.poll(storedTuning).toBe('standard-e');

    await page.goto('/');
    await expect(subtitle).toContainText('Standard E');
    await expect(page.getByTestId('tuning-select')).toHaveValue('standard-e');
  });

  test('ссылка восстанавливает аппликатуру аккорда', async ({ page }) => {
    await page.goto('/#tab=fretboard&mode=chords&root=C&voicing=c-open');
    await page.reload();

    await expect(page.getByTestId('fb-voicing')).toHaveValue('c-open');
  });

  test('ссылка восстанавливает ноты, расставленные вручную', async ({ page }) => {
    await page.goto('/#tab=fretboard&mode=explore&root=A&frets=x.3.2.0.1.0');
    await page.reload();

    await expect(page.getByTestId('fb-detected-chord')).toContainText('Распознан');
    const highlighted = page.getByTestId('fretboard-svg').locator('[data-highlighted="true"]');
    await expect(highlighted).toHaveCount(5);
  });

  test('ссылка различается для разных наборов нот на грифе', async ({ page, context }) => {
    await grantClipboard(context);

    await page.getByTestId('fb-mode-explore').click();
    await page.getByTestId('fb-cell-1-3').click();
    await page.getByTestId('fb-share').click();
    const first = await page.evaluate(() => navigator.clipboard.readText());

    await page.getByTestId('fb-cell-2-2').click();
    await page.getByTestId('fb-share').click();
    const second = await page.evaluate(() => navigator.clipboard.readText());

    expect(first).toContain('frets=');
    expect(second).toContain('frets=');
    expect(second).not.toBe(first);
  });

  test('адрес в браузере обновляется вслед за схемой', async ({ page }) => {
    await page.getByTestId('fb-mode-scales').click();
    await page.getByTestId('fb-root').selectOption('G');
    await page.getByTestId('fb-scale').selectOption('dorian');

    await expect(async () => {
      const hash = page.url().split('#')[1] ?? '';
      expect(hash).toContain('tab=fretboard');
      expect(hash).toContain('root=G');
      expect(hash).toContain('scale=dorian');
    }).toPass();
  });

  test('раздел объясняет, что делает кнопка «Поделиться»', async ({ page }) => {
    const hint = page.getByTestId('fb-share-hint');
    await expect(hint).toBeVisible();
    await expect(hint).toContainText('ссылк');
  });

  test('экспорт скачивает схему грифа, а не иконку', async ({ page }) => {
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('fb-export').click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toMatch(/^fretboard-.*\.svg$/);

    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    const svg = Buffer.concat(chunks).toString('utf8');

    // У иконки lucide viewBox "0 0 24 24" и десяток символов разметки.
    // У схемы грифа — сотни элементов и подписи ладов.
    expect(svg.length).toBeGreaterThan(2000);
    expect(svg).not.toContain('viewBox="0 0 24 24"');
  });

  test('экспортированный SVG самостоятелен: без переменных темы, с фоном и заголовком (#13)', async ({ page }) => {
    await page.getByTestId('fb-mode-scales').click();
    await page.getByTestId('fb-root').selectOption('G');
    await page.getByTestId('fb-scale').selectOption('dorian');

    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('fb-export').click();
    const download = await downloadPromise;

    // Имя говорит, что внутри: тоника, гамма и строй.
    expect(download.suggestedFilename()).toBe('fretboard-g-dorian-standard-e.svg');

    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    const svg = Buffer.concat(chunks).toString('utf8');

    // Вне страницы var(--…) недействительны — элементы рисовались бы чёрным.
    expect(svg).not.toContain('var(');
    expect(svg).toContain('<title>');
    expect(svg).toContain('Standard E');
    expect(svg).toContain('export-background');

    // Файл разбирается как SVG и рисуется: проверяем в чистой странице без стилей приложения.
    const rendered = await page.evaluate((markup) => {
      const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
      return {
        error: doc.querySelector('parsererror') !== null,
        root: doc.documentElement.nodeName
      };
    }, svg);
    expect(rendered).toEqual({ error: false, root: 'svg' });
  });

  test('обратный поиск аккорда учитывает каподастр (#13)', async ({ page }) => {
    await page.goto('/#tab=fretboard&mode=explore&root=A&frets=x.0.2.2.1.0&capo=2');
    await page.reload();

    // Ноты на точках считаются с капо — и название аккорда тоже.
    await expect(page.getByTestId('fb-detected-chord')).toHaveText('Распознан: Bm');
  });

  test('с каподастром форма аккорда стоит за ним, на физических ладах (#26)', async ({ page }) => {
    await page.goto('/#tab=fretboard&mode=chords&voicing=am-open&capo=2');
    await page.reload();

    const svg = page.getByTestId('fretboard-svg');
    // Форма Am (x.0.2.2.1.0) с капо на 2-м ладу играется на x.2.4.4.3.2.
    for (const [str, fret] of [[1, 2], [2, 4], [3, 4], [4, 3], [5, 2]]) {
      await expect(svg.getByTestId(`fb-cell-${str}-${fret}`).locator('[data-highlighted="true"]')).toHaveCount(1);
    }
    await expect(svg.locator('[data-highlighted="true"]')).toHaveCount(5);

    // Лады за каподастром не звучат и затенены.
    await expect(svg.getByTestId('fb-cell-0-1')).toHaveAttribute('data-behind-capo', 'true');
    await expect(svg.getByTestId('fb-behind-capo')).toHaveCount(1);
  });

  test('щелчок с каподастром даёт ноту того лада, на который нажали (#26)', async ({ page }) => {
    await page.goto('/#tab=fretboard&mode=explore&capo=2');
    await page.reload();

    await page.getByTestId('fb-cell-0-3').click();
    await expect(page.getByTestId('fb-last-note')).toHaveText('Струна 6, Лад 3: G2');
    await expect(page.getByTestId('fb-cell-0-3').locator('[data-highlighted="true"]')).toHaveCount(1);
    // В ссылке лад записан от каподастра, как формы аккордов.
    await expect(page).toHaveURL(/frets=1\.x\.x\.x\.x\.x/);
  });

  test('ссылка, вставленная в уже открытую вкладку, применяется без перезагрузки (#13)', async ({ page }) => {
    // Маркер в window переживает только переход по хэшу, но не перезагрузку.
    await page.evaluate(() => { (window as unknown as { __noReload: boolean }).__noReload = true; });

    await page.evaluate(() => { window.location.hash = 'tab=fretboard&mode=scales&root=D&scale=blues&capo=3'; });

    await expect(page.getByTestId('fb-root')).toHaveValue('D');
    await expect(page.getByTestId('fb-scale')).toHaveValue('blues');
    await expect(page.getByTestId('fb-capo')).toHaveValue('3');
    expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
  });

  test('ссылка на другой строй в открытой вкладке меняет строй (#13)', async ({ page }) => {
    await page.evaluate(() => { window.location.hash = 'tab=fretboard&mode=scales&root=A&scale=blues&tuning=drop-c'; });
    await expect(page.getByTestId('header-subtitle')).toContainText('Drop C');
  });
});

test.describe('гриф: каподастр и подпись CAPO из ссылки (#129)', () => {
  // Состояние из хэша читается при монтировании экрана — перезагружаем страницу,
  // вкладку открывает сам параметр tab=.
  const openWithHash = async (page: import('@playwright/test').Page, hash: string) => {
    await page.goto(`/#${hash}`);
    await page.reload();
    await expect(page.getByTestId('fretboard-svg')).toBeVisible();
  };

  test('капо за последним видимым ладом отбрасывается, гриф остаётся управляем', async ({ page }) => {
    await openWithHash(page, 'tab=fretboard&mode=explore&capo=17');

    await expect(page.getByTestId('fb-capo')).toHaveValue('none');
    const svg = page.getByTestId('fretboard-svg');
    // Раз каподастра нет — нет и затенения, свернутого к порожку.
    await expect(svg.getByTestId('fb-behind-capo')).toHaveCount(0);
    // Roving tabindex: ровно одна точка входа с клавиатуры.
    await expect(svg.locator('[tabindex="0"]')).toHaveCount(1);
  });

  test('капо внутри диапазона из ссылки виден в селекторе, сужение диапазона его снимает', async ({ page }) => {
    await openWithHash(page, 'tab=fretboard&mode=explore&capo=17&range=0-24');
    await expect(page.getByTestId('fb-capo')).toHaveValue('17');

    await page.getByTestId('fb-range').selectOption('0-12');
    await expect(page.getByTestId('fb-capo')).toHaveValue('none');
    await expect(page.getByTestId('fretboard-svg').locator('[tabindex="0"]')).toHaveCount(1);
  });

  test('диапазон из ссылки строго из списка селектора', async ({ page }) => {
    await openWithHash(page, 'tab=fretboard&mode=explore&range=5-12-garbage');
    await expect(page.getByTestId('fb-range')).toHaveValue('0-15');

    await openWithHash(page, 'tab=fretboard&mode=explore&range=3-10');
    await expect(page.getByTestId('fb-range')).toHaveValue('0-15');
  });

  test('подпись CAPO целиком в картинке и не зависит от темы', async ({ page }) => {
    await openWithHash(page, 'tab=fretboard&mode=explore&capo=3');
    const label = page.getByTestId('fb-capo-label');
    await expect(label).toHaveCount(1);

    // Верх букв не должен выходить за верхний край viewBox — раньше базовая
    // линия стояла на y = 4 и половина высоты букв обрезалась.
    const geometry = await label.evaluate((el) => {
      const text = el as unknown as SVGTextElement;
      const svg = text.closest('svg') as SVGSVGElement;
      const [, minY] = (svg.getAttribute('viewBox') ?? '0 0 0 0').split(/[\s,]+/).map(Number);
      return { top: text.getBBox().y, minY };
    });
    expect(geometry.top).toBeGreaterThanOrEqual(geometry.minY);

    // Гриф всегда тёмный, а var(--ink-050) в дневной теме становится чёрным —
    // подпись берётся из палитры грифа и обязана оставаться светлой.
    const switchToDay = async () => {
      await page.getByTestId('settings-open').click();
      await page.getByTestId('settings-theme-day').click();
      await page.getByTestId('settings-close').click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'day');
    };
    await switchToDay();

    const lightness = await label.evaluate((el) => {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(el).fill);
      return m ? Number(m[1]) + Number(m[2]) + Number(m[3]) : -1;
    });
    expect(lightness).toBeGreaterThan(450);
  });
});
