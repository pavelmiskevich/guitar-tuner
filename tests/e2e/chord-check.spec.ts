import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/test-base';
import { centsOff, noteFrequency } from './fixtures/notes';

const OPEN_STRINGS: [string, number][] = [['E2', 6], ['A2', 5], ['D3', 4], ['G3', 3], ['B3', 2], ['E4', 1]];

async function setTolerance(page: Page, cents: 3 | 10) {
  await page.getByTestId('settings-open').click();
  await page.getByTestId(`settings-threshold-${cents}`).click();
  await page.getByTestId('settings-close').click();
}

async function expectResultToFollowTolerance(page: Page, stringNumber: number, outsideStatus: 'Высоко' | 'Низко') {
  const status = page.getByTestId(`cc-status-${stringNumber}`);
  const complete = page.getByText('Аккорд звучит безупречно!');
  await expect(status).toHaveText(/^В строе \([+-][5-9]\.\d¢\)$/);
  await expect(complete).toBeVisible();
  const measuredStatus = await status.innerText();

  const mic = page.getByTestId('header-mic');
  await mic.click();
  await expect(mic).toHaveCount(0);

  await setTolerance(page, 3);
  await expect.soft(status).toHaveText(measuredStatus.replace('В строе', outsideStatus), { timeout: 2_000 });
  await expect.soft(complete).toHaveCount(0, { timeout: 2_000 });

  await setTolerance(page, 10);
  await expect(status).toHaveText(measuredStatus);
  await expect(complete).toBeVisible();
  await expect(mic).toHaveCount(0);
}

for (const sampleRate of [48_000, 96_000, 192_000]) {
  test(`пятиструнный бас в строе при ${sampleRate / 1000} кГц (#74)`, async ({ page }) => {
    await page.addInitScript((rate) => {
      const NativeAudioContext = window.AudioContext;
      window.AudioContext = class extends NativeAudioContext {
        constructor(options?: AudioContextOptions) {
          super({ ...options, sampleRate: rate });
        }

        // При передаче между двумя AudioContext браузер может сдвинуть
        // частоты баса. Генерируем аккорд в контексте захвата, сохраняя
        // штатное прореживание и доставку отсчётов через MessagePort.
        override createMediaStreamSource(): MediaStreamAudioSourceNode {
          document.documentElement.dataset.captureSampleRate = String(this.sampleRate);
          return window.__fakeMic.createChordSource(this) as unknown as MediaStreamAudioSourceNode;
        }
      };
    }, sampleRate);
    await page.goto('/#tab=chord-check&tuning=bass-5');
    await page.getByTestId('cc-mode-strum').click();
    await page.getByTestId('cc-strum-start').click();
    await expect(page.getByTestId('cc-strum-waiting')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-capture-sample-rate', String(sampleRate));

    const frequencies = ['B0', 'E1', 'A1', 'D2', 'G2'].map(note => noteFrequency(note));
    await page.evaluate((freqs) => window.__fakeMic.setChord(freqs), frequencies);

    for (const stringNumber of [5, 4, 3, 2, 1]) {
      await expect(page.getByTestId(`cc-status-${stringNumber}`)).toContainText('В строе');
    }
  });
}

test.describe('проверка аккорда', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await page.goto('/');
    const prefix = testInfo.project.use.isMobile ? 'nav-mobile' : 'nav-desktop';
    await page.getByTestId(`${prefix}-chord-check`).click();
  });

  test('показывает схему аккорда и список струн', async ({ page }) => {
    await expect(page.getByTestId('chord-diagram')).toBeVisible();
    for (const n of [1, 2, 3, 4, 5, 6]) {
      await expect(page.getByTestId(`cc-string-${n}`)).toBeVisible();
    }
  });

  test('быстрый выбор аккорда меняет аппликатуру', async ({ page }) => {
    // По умолчанию выбран аккорд из открытых струн: заглушенных нет.
    await expect(page.getByTestId('cc-status-6')).not.toContainText('Глушится');

    // У Am шестая струна глушится, а третья зажимается на 2-м ладу —
    // проверяем и статус, и подпись лада, чтобы утверждение зависело
    // именно от выбранной аппликатуры.
    await page.getByTestId('cc-voicing-am-open').click();
    await expect(page.getByTestId('cc-status-6')).toContainText('Глушится');
    await expect(page.getByTestId('cc-string-4')).toContainText('лад 2');
  });

  test('переключает режимы анализа', async ({ page }) => {
    await expect(page.getByTestId('cc-mic-toggle')).toBeVisible();

    await page.getByTestId('cc-mode-strum').click();
    await expect(page.getByTestId('cc-strum-start')).toContainText('Ударьте по всем струнам');

    await page.getByTestId('cc-mode-arpeggio').click();
    await expect(page.getByTestId('cc-mic-toggle')).toBeVisible();
  });

  test('в режиме перебора отмечает прозвучавшую струну как настроенную', async ({ page }) => {
    await page.getByTestId('cc-mic-toggle').click();
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));

    await expect(page.getByTestId('cc-status-6')).toContainText('В строе', { timeout: 10_000 });
  });

  test('перебор пересчитывает измеренный аккорд при смене допуска (#76)', async ({ page }) => {
    await setTolerance(page, 10);
    await page.getByTestId('cc-mic-toggle').click();

    for (const [note, stringNumber] of OPEN_STRINGS) {
      const frequency = note === 'E2' ? centsOff(note, 7) : noteFrequency(note);
      await page.evaluate((f) => window.__fakeMic.setFrequency(f), frequency);
      const status = page.getByTestId(`cc-status-${stringNumber}`);
      const expected = note === 'E2' ? /^В строе \(\+[5-9]\.\d¢\)$/ : /В строе/;
      await expect(status).toHaveText(expected, { timeout: 10_000 });
    }

    await expectResultToFollowTolerance(page, 6, 'Высоко');
  });

  test('режим удара измеряет прозвучавшую струну', async ({ page }) => {
    await page.getByTestId('cc-mode-strum').click();

    // Захват сам поднимает микрофон, если он выключен. Звук уже идёт —
    // запись начинается сразу, без ожидания удара.
    await page.getByTestId('cc-strum-start').click();
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));

    await expect(page.getByTestId('cc-strum-start')).toContainText('Ударьте по всем струнам', {
      timeout: 8_000,
    });
    await expect(page.getByTestId('cc-status-6')).toContainText('В строе');
  });

  test('кнопка «Настроить» уводит в тюнер на нужную струну', async ({ page }) => {
    await page.getByTestId('cc-tune-6').click();

    await expect(page.getByTestId('header-subtitle')).toContainText('Тюнер');
    // Струна зафиксирована: подпись режима автоопределения меняется на приоритет.
    await expect(page.getByTestId('string-chip-6')).toHaveAttribute('data-state', 'active');
  });

  test('сброс возвращает статусы в ожидание', async ({ page }) => {
    await page.getByTestId('cc-mic-toggle').click();
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(page.getByTestId('cc-status-6')).toContainText('В строе', { timeout: 10_000 });

    await page.evaluate(() => window.__fakeMic.silence());
    await page.getByTestId('cc-mic-toggle').click();
    await page.getByTestId('cc-reset').click();

    await expect(page.getByTestId('cc-status-6')).toContainText('Ожидание');
  });

  test('сброс при включённом микрофоне не мигает статусом обратно', async ({ page }) => {
    // D-4: AnalyserNode отдаёт валидные оценки ещё ~100–250 мс после silence() —
    // окно анализа промывается не мгновенно. Раньше такая «догоняющая» оценка
    // переписывала сброшенный статус, и тест приходилось страховать выключением
    // микрофона. Здесь микрофон остаётся включённым — именно то, что делает
    // пользователь.
    await page.getByTestId('cc-mic-toggle').click();
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(page.getByTestId('cc-status-6')).toContainText('В строе', { timeout: 10_000 });

    await page.evaluate(() => window.__fakeMic.silence());
    await page.getByTestId('cc-reset').click();

    // Статус обязан оставаться в «Ожидании» всё время промывки окна анализа,
    // а не вернуться на мгновение в «В строе».
    for (let i = 0; i < 6; i++) {
      await expect(page.getByTestId('cc-status-6')).toContainText('Ожидание');
      await page.waitForTimeout(50);
    }
  });
});

test.describe('проверка аккорда: перебор подряд (#29)', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await page.goto('/');
    const prefix = testInfo.project.use.isMobile ? 'nav-mobile' : 'nav-desktop';
    await page.getByTestId(`${prefix}-chord-check`).click();
    await page.getByTestId('cc-mic-toggle').click();
  });

  for (const withPauses of [false, true]) {
    test(`настроенные струны не портятся переходами${withPauses ? ' и затуханием' : ''}`, async ({ page }) => {
      for (const [note, stringNumber] of OPEN_STRINGS) {
        await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency(note));
        await expect(page.getByTestId(`cc-status-${stringNumber}`)).toContainText('В строе', { timeout: 10_000 });
        if (withPauses) {
          await page.evaluate(() => window.__fakeMic.silence());
          await page.waitForTimeout(400);
        }
      }
      if (!withPauses) {
        await page.evaluate(() => window.__fakeMic.silence());
        await page.waitForTimeout(400);
      }

      // Сигнал был точно в строе — ни одна струна не должна уйти в «Высоко»/«Низко».
      for (const [, stringNumber] of OPEN_STRINGS) {
        await expect(page.getByTestId(`cc-status-${stringNumber}`)).toContainText('В строе');
      }
      await expect(page.getByText('Аккорд звучит безупречно!')).toBeVisible();
    });
  }
});

test.describe('проверка аккорда: удар (#4)', () => {
  // Am — x02210: A2 (5), E3 (4), A3 (3), C4 (2), E4 (1).
  const AM = ['A2', 'E3', 'A3', 'C4', 'E4'];

  test.beforeEach(async ({ page }, testInfo) => {
    await page.goto('/');
    const prefix = testInfo.project.use.isMobile ? 'nav-mobile' : 'nav-desktop';
    await page.getByTestId(`${prefix}-chord-check`).click();
    await page.getByTestId('cc-voicing-am-open').click();
    // Удар должен прийти после нажатия, поэтому микрофон молчит с самого
    // включения. Глушить его уже включённым нельзя: под нагрузкой в первый
    // кадр захвата успевал попасть хвост прежнего сигнала, и захват принимал
    // его за удар — «Жду удар» не появлялось вовсе. Громкость вернёт setChord.
    await page.evaluate(() => window.__fakeMic.setLevel(-200));
    await page.getByTestId('cc-mic-toggle').click();
    await expect(page.getByTestId('cc-mic-toggle')).toBeVisible();
    await page.getByTestId('cc-mode-strum').click();
  });

  async function strum(page: import('@playwright/test').Page, detune: Record<string, number> = {}) {
    const freqs = AM.map((n) => noteFrequency(n) * Math.pow(2, (detune[n] ?? 0) / 1200));
    await page.evaluate((f) => window.__fakeMic.setChord(f), freqs);
  }

  test('запись ждёт удара, а аккорд в строе засчитывается целиком', async ({ page }) => {
    await page.getByTestId('cc-strum-start').click();
    await expect(page.getByTestId('cc-strum-waiting')).toBeVisible();
    await expect(page.getByTestId('cc-strum-start')).toContainText('Жду удар');
    await page.waitForTimeout(600);
    // Тишина — запись не началась.
    await expect(page.getByTestId('cc-strum-waiting')).toBeVisible();

    await strum(page);
    await expect(page.getByTestId('cc-strum-start')).toContainText('Ударьте по всем струнам', { timeout: 8_000 });

    for (const n of [5, 4, 2]) {
      await expect(page.getByTestId(`cc-status-${n}`)).toContainText('В строе');
    }
    // A3 и E4 звучат октавой к A2 и E3 — отдельно их не измерить.
    for (const n of [3, 1]) {
      await expect(page.getByTestId(`cc-status-${n}`)).toHaveText('Отдельно не измеряется');
    }
    await expect(page.getByTestId('cc-status-6')).toContainText('Глушится');
    await expect(page.getByText('Аккорд звучит безупречно!')).toBeVisible();
  });

  test('расстроенная на −20¢ струна видна в ударе', async ({ page }) => {
    await page.getByTestId('cc-strum-start').click();
    await strum(page, { C4: -20 });
    await expect(page.getByTestId('cc-strum-start')).toContainText('Ударьте по всем струнам', { timeout: 8_000 });

    await expect(page.getByTestId('cc-status-2')).toContainText('Низко');
    await expect(page.getByTestId('cc-status-5')).toContainText('В строе');
    await expect(page.getByText('Аккорд звучит безупречно!')).toHaveCount(0);
  });

  test('удар пересчитывает измеренный аккорд при смене допуска (#76)', async ({ page }) => {
    await setTolerance(page, 10);
    await page.getByTestId('cc-strum-start').click();
    await expect(page.getByTestId('cc-strum-waiting')).toBeVisible();
    await strum(page, { C4: -7 });
    await expect(page.getByTestId('cc-strum-start')).toContainText('Ударьте по всем струнам', { timeout: 8_000 });

    await expectResultToFollowTolerance(page, 2, 'Низко');
    await expect(page.getByTestId('cc-status-6')).toContainText('Глушится');
    await expect(page.getByTestId('cc-status-3')).toHaveText('Отдельно не измеряется');
  });

  test('без удара захват сдаётся и подсказывает, что делать', async ({ page }) => {
    await page.getByTestId('cc-strum-start').click();
    await expect(page.getByTestId('cc-strum-timeout')).toBeVisible({ timeout: 8_000 });
    await expect(page.getByTestId('cc-strum-start')).toBeEnabled();
    for (const n of [5, 4, 2]) {
      await expect(page.getByTestId(`cc-status-${n}`)).toContainText('Ожидание');
    }
  });

  test('смена аккорда во время захвата не вешает кнопку', async ({ page }) => {
    await page.getByTestId('cc-strum-start').click();
    await expect(page.getByTestId('cc-strum-start')).toBeDisabled();

    await page.getByTestId('cc-voicing-e-open').click();
    await expect(page.getByTestId('cc-strum-start')).toBeEnabled();
    await expect(page.getByTestId('cc-strum-start')).toContainText('Ударьте по всем струнам');
    await expect(page.getByTestId('cc-strum-waiting')).toHaveCount(0);
  });

  test('выключение микрофона во время захвата прерывает ожидание', async ({ page }) => {
    await page.getByTestId('cc-strum-start').click();
    await expect(page.getByTestId('cc-strum-waiting')).toBeVisible();

    await page.getByTestId('header-mic').click();
    await expect(page.getByTestId('cc-strum-waiting')).toHaveCount(0);
    await expect(page.getByTestId('cc-strum-start')).toBeEnabled();

    // Повторный захват сам включает микрофон и не сбрасывается тут же.
    await page.getByTestId('cc-strum-start').click();
    await expect(page.getByTestId('cc-strum-waiting')).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByTestId('cc-strum-waiting')).toBeVisible();
  });
});

test.describe('проверка аккорда: диалог разрешения и озвучка схемы (#127)', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await page.goto('/');
    const prefix = testInfo.project.use.isMobile ? 'nav-mobile' : 'nav-desktop';
    await page.getByTestId(`${prefix}-chord-check`).click();
  });

  test('передумали в диалоге разрешения: поздний ответ не начинает захват удара (#127)', async ({ page }) => {
    // Источник глушим заранее: иначе дефолтный тон фикстуры (E2) поздний ответ
    // разрешения мгновенно засчитает как «удар», и захват завершится до проверок.
    await page.evaluate(() => window.__fakeMic.setLevel(-200));
    await page.getByTestId('cc-mode-strum').click();
    // getUserMedia висит, как будто человек ещё не ответил на диалог разрешения.
    await page.evaluate(() => window.__fakeMic.setAccessDelay(1_500));
    await page.getByTestId('cc-strum-start').click();
    // До ответа переключаемся на «Перебор».
    await page.getByTestId('cc-mode-arpeggio').click();
    await page.waitForTimeout(2_500);

    // Поздний ответ включил микрофон (в переборе он нужен и полезен), но
    // фазы удара начаться не должен: в режиме перебора баннеры удара недопустимы.
    await expect(page.getByTestId('cc-mic-toggle')).toBeVisible();
    await expect(page.getByTestId('cc-strum-waiting')).toHaveCount(0);
    await expect(page.getByTestId('cc-strum-timeout')).toHaveCount(0);
  });

  test('смена аккорда в диалоге разрешения отменяет поздний захват (#127)', async ({ page }) => {
    await page.evaluate(() => window.__fakeMic.setLevel(-200));
    await page.getByTestId('cc-mode-strum').click();
    await page.evaluate(() => window.__fakeMic.setAccessDelay(1_500));
    await page.getByTestId('cc-strum-start').click();
    await page.getByTestId('cc-voicing-am-open').click();
    await page.waitForTimeout(2_500);

    // Таймаут проверок маленький: баннер ожидания сам сгорает через 5 с,
    // и авторетрай Playwright иначе «дождался» бы его исчезновения сам.
    await expect(page.getByTestId('cc-strum-waiting')).toHaveCount(0, { timeout: 100 });
    await expect(page.getByTestId('cc-strum-start')).toContainText('Ударьте по всем струнам', { timeout: 100 });
  });

  // Арпеджио схемы аккорда играется таймерами. Считаем отыгранные ноты по
  // вызовам ctx.createBuffer: он ровно один на playGuitarString (буфер
  // Karplus-Strong рендерится синхронно) и на этом экране больше никем
  // не вызывается. Перебор ставится на таймерах (0–450 мс), а реальный клик
  // прилетает с round-trip латентностью ~300 мс — гонка превращалась в
  // лотерею по таймингам. Поэтому время в странице заморожено page.clock:
  // таймеры продвигает только тест, клики — синхронные el.click() из
  // страницы, и число сыгранных нот детерминировано.
  async function notesCounter(page: import('@playwright/test').Page): Promise<() => Promise<number>> {
    await page.evaluate(() => {
      const w = window as unknown as { __renderedNotes: number };
      w.__renderedNotes = 0;
      const orig = BaseAudioContext.prototype.createBuffer;
      BaseAudioContext.prototype.createBuffer = function (...args) {
        w.__renderedNotes += 1;
        return orig.apply(this, args);
      };
    });
    return () => page.evaluate(() => (window as unknown as { __renderedNotes: number }).__renderedNotes);
  }

  const clickInPage = (page: import('@playwright/test').Page, selector: string) =>
    page.evaluate((sel) => (document.querySelector(sel) as HTMLElement).click(), selector);

  // Произвольная фиксированная эпоха: время в странице стоит, движется
  // только runFor() — ожидания по нотам детерминированы.
  const CLOCK_T0 = 1_750_000_000_000;

  test('повторный клик «Слушать» не накладывает прежний перебор (#127)', async ({ page }) => {
    const notes = await notesCounter(page);
    await page.clock.install({ time: CLOCK_T0 });
    await page.clock.pauseAt(CLOCK_T0);

    const listen = 'button[aria-label^="Слушать аккорд"]';
    await clickInPage(page, listen);
    await page.clock.runFor(100); // из прежнего перебора доиграли ноты 0 и 90 мс
    await clickInPage(page, listen);
    await page.clock.runFor(1_000); // новый перебор доиграл целиком

    // Раньше второй клик не снимал очередь прежнего перебора — прозвучали
    // оба полных: 2 + 6 + 4 = 12 нот. Теперь хвост снят: 2 + 6.
    const total = await notes();
    expect(total, `отыграно нот: ${total}`).toBe(8);
  });

  test('смена аккорда во время перебора обрывает ещё не начавшиеся ноты (#127)', async ({ page }) => {
    const notes = await notesCounter(page);
    await page.clock.install({ time: CLOCK_T0 });
    await page.clock.pauseAt(CLOCK_T0);

    await clickInPage(page, 'button[aria-label^="Слушать аккорд"]');
    await page.clock.runFor(100); // доиграли две первые ноты
    await clickInPage(page, '[data-testid="cc-voicing-am-open"]');
    // Пассивный эффект (снятие очереди при смене схемы) исполняется
    // планировщиком React вне таймеров — даём ему очередь сообщений,
    // пока часы стоят.
    await page.evaluate(() => new Promise<void>((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => resolve();
      ch.port2.postMessage(null);
    }));
    await page.clock.runFor(1_000);

    // Раньше после перехода на Am досигрывал весь прежний перебор (6 нот).
    // Теперь снятая очередь — остались лишь две ноты до смены аккорда.
    const total = await notes();
    expect(total, `отыграно нот: ${total}`).toBe(2);
  });
});
