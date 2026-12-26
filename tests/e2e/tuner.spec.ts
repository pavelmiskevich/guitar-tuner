import { PitchDetector } from '../../src/audio/dsp';
import { expect, grantClipboard, test } from './fixtures/test-base';
import { centsOff, noteFrequency } from './fixtures/notes';

async function startMic(page: import('@playwright/test').Page) {
  await page.getByTestId('mic-toggle').click();
  await expect(page.getByTestId('mic-status')).toBeVisible();
}

/**
 * Доводим 6-ю струну до статуса «настроена» в режиме мастера с замороженными
 * часами страницы. Удержание набирается от runFor, а отложенный автошаг
 * (через 800 мс выбрать 5-ю струну — следующий индекс в строе EADGBE) остаётся
 * висеть — его и проверяют тесты #80.
 */
async function queueMasterStep(page: import('@playwright/test').Page) {
  await page.clock.install();
  await page.goto('/');
  await startMic(page);
  await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
  // Атака и переход частоты должны целиком уйти в живом аудио: оценки на паузе
  // читают буфер медленнее реального времени, и смесь частот в нём залипает
  // в сглаживании — удержание тогда не набирается никогда.
  await expect(page.getByTestId('tuner-note')).toHaveText('E', { timeout: 8_000 });
  await expect(page.getByTestId('tuner-measured')).toHaveText('82.4 Гц', { timeout: 8_000 });
  await page.waitForTimeout(1_500);

  // Pending-таймеров ещё нет — переносим часы в будущее (прыжок безопасен) и останавливаем.
  await page.clock.pauseAt(Date.now() + 2_000);
  await page.getByTestId('master-mode').check();
  await expect.poll(async () => {
    await page.clock.runFor(100);
    // Короткая реальная пауза: за неё буфер микрофона успевает обновиться.
    await page.waitForTimeout(50);
    return page.getByTestId('string-chip-6').getAttribute('data-tuned');
  }, { timeout: 15_000 }).toBe('true');

  // Кадр, на котором встаёт таймер отложенного шага: на замороженных часах он
  // приходит через пару сотен мс после засчитывания. Без этого прокручивания
  // остановка микрофона не отменяла бы ничего — планирующего таймер кадра ещё
  // не было, и тесты #80 стали бы пустышками.
  await page.clock.runFor(500);
}

test.describe('тюнер', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('до включения микрофона просит сыграть струну', async ({ page }) => {
    await expect(page.getByTestId('mic-toggle')).toContainText('Включить микрофон');
    await expect(page.getByTestId('tuner-action')).toContainText('Сыграйте струну');
  });

  test('распознаёт точную ноту и сообщает «В СТРОЕ»', async ({ page }) => {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));

    await expect(async () => {
      await expect(page.getByTestId('tuner-note')).toHaveText('E');
      await expect(page.getByTestId('tuner-action')).toContainText('В СТРОЕ');
      await expect(page.getByTestId('tuner-target')).toContainText('82.4 Гц');

      const measured = await page.getByTestId('tuner-measured').innerText();
      const value = Number(measured.replace(/[^\d.]/g, ''));
      expect(Math.abs(value - 82.41)).toBeLessThanOrEqual(0.3);
    }).toPass({ timeout: 8_000 });

    await expect(page.getByTestId('string-chip-6')).toHaveAttribute('data-state', 'done');
  });

  test('выбирает верхнюю струну октавной пары E5–E6 (#84)', async ({ page }) => {
    await page.goto('/?source=share#tab=tuner&tuning=custom-high&strings=40.45.76.88&inst=guitar');
    await startMic(page);
    const frequency = noteFrequency('E6');
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), frequency);

    const measured = page.getByTestId('tuner-measured');
    await expect.poll(async () => {
      return Math.abs(Number.parseFloat(await measured.innerText()) - frequency);
    }, { timeout: 8_000 }).toBeLessThan(3);
    await expect(page.getByTestId('tuner-target')).toContainText('1318.5 Гц');
  });

  test('на заниженной струне требует подтянуть', async ({ page }) => {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), centsOff('E2', -20));

    // Пока анализатор высоты тона «домотает» окно анализа до новой частоты, показания
    // цента колеблются (наблюдалось от -26 до +5, включая кратковременное «ОСЛАБИТЬ»).
    // Оба чтения текста и числовое сравнение должны выполняться за один снимок DOM
    // внутри toPass — иначе toPass может зафиксировать успех на переходном значении,
    // а последующее отдельное чтение подхватит уже другое число и упадёт без вины теста.
    await expect(async () => {
      const action = await page.getByTestId('tuner-action').innerText();
      expect(action).toContain('ПОДТЯНУТЬ');
      expect(action).toContain('¢');

      const cents = Number(/\(([-+]?\d+)¢\)/.exec(action)?.[1]);
      expect(Math.abs(cents + 20)).toBeLessThanOrEqual(1);
    }).toPass({ timeout: 8_000 });
  });

  test('на завышенной струне требует ослабить и даёт совет мастера', async ({ page }) => {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), centsOff('E2', 20));

    await expect(page.getByTestId('tuner-action')).toContainText('ОСЛАБИТЬ', { timeout: 8_000 });
    // Подсказка показывается при отклонении больше 15 центов.
    await expect(page.getByTestId('master-tip')).toBeVisible();
  });

  test('возвращается в исходное состояние после тишины', async ({ page }) => {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(page.getByTestId('tuner-action')).toContainText('В СТРОЕ', { timeout: 8_000 });

    await page.evaluate(() => window.__fakeMic.silence());
    // Затухание в коде — 1200 мс; берём запас.
    await expect(page.getByTestId('tuner-action')).toContainText('Сыграйте струну', { timeout: 5_000 });
  });

  function inputLevel(page: import('@playwright/test').Page) {
    const meter = page.getByTestId('tuner-vu-fill');
    return meter.evaluate(el => parseFloat(getComputedStyle(el).getPropertyValue('--tun-vu-level')));
  }

  test('после двух щипков видит и показывает более тихую струну', async ({ page }) => {
    await startMic(page);
    for (const [note, db] of [['E2', -32], ['E2', -42], ['A2', -78], ['D3', -84]] as const) {
      await page.evaluate(([name, gain]) => {
        window.__fakeMic.setCents(name, 0);
        window.__fakeMic.setLevel(gain);
      }, [note, db] as const);
      await expect(page.getByTestId('tuner-note')).toHaveText(note[0]);
      await expect(page.getByTestId('tuner-action')).toContainText('В СТРОЕ');
      await expect.poll(() => inputLevel(page)).toBeGreaterThan(0);
      await page.evaluate(() => window.__fakeMic.silence());
      await expect.poll(() => inputLevel(page)).toBe(0);
      await expect(page.getByTestId('tuner-action')).toContainText('Сыграйте струну');
    }
  });

  for (const hz of [50, 730]) {
    test(`тихий сигнал ${hz} Гц виден на шкале, но не мешает настройке гитары`, async ({ page }) => {
      const playQuiet = (freq: number) => page.evaluate(f => {
        window.__fakeMic.setFrequency(f);
        window.__fakeMic.setLevel(-78);
      }, freq);
      await startMic(page);
      await playQuiet(noteFrequency('A2'));
      const action = page.getByTestId('tuner-action');
      await expect(page.getByTestId('tuner-note')).toHaveText('A');
      await expect(action).toContainText('В СТРОЕ');

      // Фон остаётся слышен и после затухания струны.
      await playQuiet(hz);
      await expect(action).toContainText('Сыграйте струну');
      await expect.poll(() => inputLevel(page)).toBeGreaterThan(0);

      // При смене строя нижняя граница должна сдвинуться вслед за басом.
      await page.getByTestId('tuning-select').selectOption('bass-4');
      await playQuiet(noteFrequency('E1'));
      await expect(page.getByTestId('tuner-target')).toContainText('41.2 Гц');
      await expect(action).toContainText('В СТРОЕ');
    });
  }

  test('сам определяет струну без ручного выбора', async ({ page }) => {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('G3'));

    await expect(page.getByTestId('tuner-note')).toHaveText('G', { timeout: 8_000 });
    await expect(page.getByTestId('tuner-target')).toContainText('196.0 Гц');
  });

  for (const [note, tuning, next] of [
    ['E2', null, 'A2'], ['A2', null, 'B3'],
    ['E1', 'bass-4', 'A1'], ['B0', 'bass-5', 'E1'],
  ] as const) {
    test(`долгий октавный хвост ${note} не меняет цель и не мешает переходу на ${next} (#113)`, async ({ page }) => {
      if (tuning) await page.getByTestId('tuning-select').selectOption(tuning);
      const f0 = noteFrequency(note);
      const target = page.getByTestId('tuner-target');
      const action = page.getByTestId('tuner-action');
      await startMic(page);
      await page.evaluate(f => window.__fakeMic.setFrequency(f), f0);
      await expect(target).toContainText(f0.toFixed(1));
      await expect(action).toContainText('В СТРОЕ');

      // Остались только чётные гармоники. Держим сигнал дольше двух
      // интервалов затухания индикации (2 × 1200 мс).
      await page.evaluate(f => {
        window.__fakeMic.setFrequency(2 * f);
        window.__fakeMic.setLevel(-78);
      }, f0);
      await page.waitForTimeout(2600);
      expect(await target.innerText()).toContain(f0.toFixed(1));
      await expect(action).toContainText('Сыграйте струну');

      const nextHz = noteFrequency(next);
      await page.evaluate(f => window.__fakeMic.setFrequency(f), nextHz);
      await expect(target).toContainText(nextHz.toFixed(1));
      await expect(action).toContainText('В СТРОЕ');
    });
  }

  test('после тишины принимает самостоятельный флажолет E3 на октаву выше E2 (#113)', async ({ page }) => {
    await startMic(page);
    await page.evaluate(f => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    const action = page.getByTestId('tuner-action');
    await expect(action).toContainText('В СТРОЕ');
    await page.evaluate(() => window.__fakeMic.silence());
    await expect(action).toContainText('Сыграйте струну');

    await page.evaluate(f => window.__fakeMic.setFrequency(f), noteFrequency('E3'));
    await expect(page.getByTestId('tuner-measured')).toContainText('164.8 Гц');
  });

  test('в авторежиме октавный хвост A2 (220 Гц) не сбрасывает шкалу на G3/B3 (#116)', async ({ page }) => {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('A2'));
    await expect(page.getByTestId('tuner-target')).toContainText('110.0 Гц', { timeout: 8_000 });
    await expect(page.getByTestId('tuner-action')).toContainText('В СТРОЕ');

    // Подаём октавную гармонику 220 Гц — цель должна остаться на A2 (110.0 Гц).
    await page.evaluate(() => window.__fakeMic.setFrequency(220));
    await page.waitForTimeout(500);
    await expect(page.getByTestId('tuner-target')).toContainText('110.0 Гц');

    // Реальная 2-я струна B3 (246.9 Гц) переключает тюнер сразу.
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('B3'));
    await expect(page.getByTestId('tuner-target')).toContainText('246.9 Гц', { timeout: 8_000 });
  });

  test('при щипке A2 и D3 краткий призвук G3/B3 не переключает цель, а смена струны и сброс микрофона работают (#171)', async ({ page }) => {
    await startMic(page);
    const target = page.getByTestId('tuner-target');
    const action = page.getByTestId('tuner-action');

    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="tuner-target"]');
      if (!el) throw new Error('Не найден [data-testid="tuner-target"]');
      const log: string[] = [];
      const observer = new MutationObserver(() => {
        const text = el.textContent?.trim() ?? '';
        if (text && text !== '—') log.push(text);
      });
      observer.observe(el, { childList: true, characterData: true, subtree: true });
      const w = window as unknown as { __targetLog?: string[]; __targetObserver?: MutationObserver };
      w.__targetLog = log;
      w.__targetObserver = observer;
    });

    for (const [label, root, spur, expectedTarget, spurTarget] of [
      ['A2', 110, 196, '110.0 Гц', '196.0 Гц'],
      ['D3', 146.832, 196, '146.8 Гц', '196.0 Гц'],
      ['D3', 146.832, 246.942, '146.8 Гц', '246.9 Гц'],
    ] as const) {
      await page.evaluate(() => window.__fakeMic.silence());
      await expect(action).toContainText('Сыграйте струну', { timeout: 5_000 });
      await page.evaluate(([r, s]) => {
        const w = window as unknown as { __targetLog?: string[] };
        w.__targetLog!.length = 0;
        window.__fakeMic.setFrequency(s);
        window.setTimeout(() => window.__fakeMic.setFrequency(r), 45);
      }, [root, spur]);

      await expect(action).toContainText('В СТРОЕ', { timeout: 8_000 });
      await expect(target).toHaveText(expectedTarget, { timeout: 8_000 });
      const seen = await page.evaluate(() => (window as unknown as { __targetLog?: string[] }).__targetLog ?? []);
      expect(seen, `${label}: призвук ${spurTarget} не должен мелькать`).not.toContain(spurTarget);
    }

    // Устойчивый переход на G3 и B3 по-прежнему распознаётся.
    await page.evaluate(() => window.__fakeMic.setFrequency(196));
    await expect(target).toHaveText('196.0 Гц', { timeout: 8_000 });
    await page.evaluate(() => window.__fakeMic.setFrequency(246.942));
    await expect(target).toHaveText('246.9 Гц', { timeout: 8_000 });
    await expect(action).toContainText('В СТРОЕ ✓', { timeout: 8_000 });

    // Выключение и быстрое повторное включение микрофона на той же струне B3
    // (пауза меньше MAX_FRAME_GAP_MS = 250 мс) сбрасывают фильтр и удержание,
    // поэтому «В СТРОЕ ✓» не появляется преждевременно без нового удержания.
    const stoppedAction = await page.evaluate(async () => {
      const stopBtn = document.querySelector<HTMLButtonElement>('button[title="Остановить микрофон"]');
      if (!stopBtn) throw new Error('Не найдена кнопка остановки микрофона');
      stopBtn.click();

      for (let i = 0; i < 10 && !document.querySelector('[data-testid="mic-toggle"]'); i++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      const actionEl = document.querySelector('[data-testid="tuner-action"]');
      const startBtn = document.querySelector<HTMLButtonElement>('[data-testid="mic-toggle"]');
      if (!actionEl || !startBtn) throw new Error('Не найдены элементы после остановки микрофона');
      const stoppedText = actionEl.textContent?.trim() ?? '';

      const restartedAt = performance.now();
      const log: { text: string; elapsed: number }[] = [];
      const observer = new MutationObserver(() => {
        const text = actionEl.textContent?.trim() ?? '';
        if (log.length === 0 || log[log.length - 1].text !== text) {
          log.push({ text, elapsed: performance.now() - restartedAt });
        }
      });
      observer.observe(actionEl, { childList: true, characterData: true, subtree: true });

      const w = window as unknown as {
        __actionLog?: { text: string; elapsed: number }[];
        __actionObserver?: MutationObserver;
      };
      w.__actionLog = log;
      w.__actionObserver = observer;

      startBtn.click();
      return stoppedText;
    });

    expect(stoppedAction).toContain('Сыграйте струну');
    await expect(page.getByTestId('mic-status')).toBeVisible();
    await expect(target).toHaveText('246.9 Гц', { timeout: 8_000 });
    await expect(action).toContainText('В СТРОЕ ✓', { timeout: 8_000 });

    const actionLog = await page.evaluate(() => {
      const w = window as unknown as {
        __actionObserver?: MutationObserver;
        __actionLog?: { text: string; elapsed: number }[];
      };
      w.__actionObserver?.disconnect();
      return w.__actionLog ?? [];
    });

    const firstInTuneIndex = actionLog.findIndex((e) => e.text === 'В СТРОЕ');
    const firstStableIndex = actionLog.findIndex((e) => e.text === 'В СТРОЕ ✓');
    expect(
      firstInTuneIndex,
      `Ожидался промежуточный «В СТРОЕ» без галочки; лог: ${JSON.stringify(actionLog)}`
    ).toBeGreaterThanOrEqual(0);
    expect(
      firstStableIndex,
      `Ожидался итоговый «В СТРОЕ ✓»; лог: ${JSON.stringify(actionLog)}`
    ).toBeGreaterThan(firstInTuneIndex);
    const firstInTune = actionLog[firstInTuneIndex];
    const firstStable = actionLog[firstStableIndex];
    expect(
      firstStable.elapsed,
      `Преждевременный «В СТРОЕ ✓»; лог: ${JSON.stringify(actionLog)}`
    ).toBeGreaterThanOrEqual(250);
    expect(
      firstStable.elapsed - firstInTune.elapsed,
      `Удержание должно набираться заново; лог: ${JSON.stringify(actionLog)}`
    ).toBeGreaterThanOrEqual(200);

    // Check B: beforePause не сбрасывается по времени, а только через smootherRef.current.reset().
    // После выключения и прогрева нового AnalyserNode на тишине короткий 70 мс импульс
    // прежней B3 (2 кадра при шаге ~33 мс, размах < AUTO_CONFIRM_MS = 90 мс) не должен
    // проскочить как знакомая струна перед E2.
    await page.getByTitle('Остановить микрофон').click();
    await expect(page.getByTestId('mic-toggle')).toContainText('Включить микрофон');
    await expect(page.getByTestId('tuner-measured')).toHaveText('—');

    await page.evaluate(() => window.__fakeMic.silence());
    await startMic(page);
    await page.waitForTimeout(400);
    await expect(page.getByTestId('tuner-measured')).toHaveText('—');
    await expect(action).toContainText('Сыграйте струну');

    await page.evaluate((e2) => {
      const el = document.querySelector('[data-testid="tuner-measured"]');
      if (!el) throw new Error('Не найден [data-testid="tuner-measured"]');
      const log: string[] = [];
      const observer = new MutationObserver(() => {
        const text = el.textContent?.trim() ?? '';
        if (text && text !== '—') log.push(text);
      });
      observer.observe(el, { childList: true, characterData: true, subtree: true });
      const w = window as unknown as {
        __measuredLog?: string[];
        __measuredObserver?: MutationObserver;
      };
      w.__measuredLog = log;
      w.__measuredObserver = observer;

      window.__fakeMic.setFrequency(246.942);
      window.setTimeout(() => window.__fakeMic.setFrequency(e2), 70);
    }, noteFrequency('E2'));

    await expect(target).toHaveText('82.4 Гц', { timeout: 8_000 });
    await expect(action).toContainText('В СТРОЕ ✓', { timeout: 8_000 });

    const measuredLog = await page.evaluate(() => {
      const w = window as unknown as {
        __targetObserver?: MutationObserver;
        __actionObserver?: MutationObserver;
        __measuredObserver?: MutationObserver;
        __measuredLog?: string[];
      };
      w.__targetObserver?.disconnect();
      w.__actionObserver?.disconnect();
      w.__measuredObserver?.disconnect();
      return w.__measuredLog ?? [];
    });

    const leakedB3 = measuredLog.filter((text) => {
      const hz = Number.parseFloat(text);
      return Number.isFinite(hz) && Math.abs(hz - 246.942) < 5;
    });
    expect(
      leakedB3,
      `После выключения микрофона beforePause должен сбрасываться и не пропускать 70 мс призвук B3; лог измерений: ${JSON.stringify(measuredLog)}`
    ).toEqual([]);
  });

  test('выбор струны выключает автоопределение и не даёт 6-й перескочить на 1-ю (#116)', async ({ page }) => {
    const autoDetect = page.getByTestId('auto-detect');
    await expect(autoDetect).toBeChecked();

    // Выбираем 6-ю струну E2 до включения микрофона: флаг автоопределения выключается,
    // сразу видны цель 82.4 Гц и подсказка «Сыграйте 6-ю струну».
    const sixth = page.getByTestId('string-chip-6');
    await sixth.click();
    await expect(autoDetect).not.toBeChecked();
    await expect(sixth).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('tuner-target')).toContainText('82.4 Гц');
    await expect(page.getByTestId('tuner-action')).toContainText('Сыграйте 6-ю струну');
    await expect(page.getByTestId('tuner-mode-status')).toContainText('6-я струна');

    // Повторное нажатие на уже выбранную струну не сбрасывает выбор обратно в авто.
    await sixth.click();
    await expect(autoDetect).not.toBeChecked();
    await expect(sixth).toHaveAttribute('aria-pressed', 'true');

    // Включаем микрофон и подаём частоту 1-й струны E4 (329.6 Гц — на две октавы выше):
    // тюнер строго держит 6-ю струну E2 и не перескакивает на 1-ю.
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E4'));
    await expect(async () => {
      await expect(page.getByTestId('tuner-note')).toHaveText('E');
      await expect(page.getByTestId('tuner-target')).toContainText('82.4 Гц');
      await expect(page.getByTestId('tuner-action')).toContainText('ОСЛАБИТЬ');
    }).toPass({ timeout: 8_000 });
    await expect(sixth).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('string-chip-1')).toHaveAttribute('aria-pressed', 'false');

    // Когда 6-я струна попадает в строй, на выбранном чипе появляется отметка готовности.
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(page.getByTestId('tuner-action')).toContainText('В СТРОЕ', { timeout: 8_000 });
    await expect(sixth).toHaveAttribute('data-tuned', 'true');

    // Возвращаем автоопределение флагом — теперь 1-я струна E4 определяется сама.
    await autoDetect.check();
    await expect(autoDetect).toBeChecked();
    await expect(sixth).toHaveAttribute('aria-pressed', 'false');
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E4'));
    await expect(page.getByTestId('tuner-target')).toContainText('329.6 Гц', { timeout: 8_000 });
  });

  test('снятие флага «Автоопределение струны» фиксирует текущую струну (#116)', async ({ page }) => {
    const autoDetect = page.getByTestId('auto-detect');
    await startMic(page);

    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('D3'));
    await expect(page.getByTestId('tuner-target')).toContainText('146.8 Гц', { timeout: 8_000 });

    // Выключаем автоопределение чекбоксом — фиксируется звучавшая 4-я струна D3.
    await autoDetect.uncheck();
    await expect(page.getByTestId('string-chip-4')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('tuner-target')).toContainText('146.8 Гц');

    // Даже если сыграть 1-ю струну E4, цель остаётся на 4-й струне D3.
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E4'));
    await expect(page.getByTestId('tuner-action')).toContainText('ОСЛАБИТЬ', { timeout: 8_000 });
    await expect(page.getByTestId('tuner-target')).toContainText('146.8 Гц');
  });

  test('после выбора струны при включённом микрофоне показывает «Звучит эталон…» и быстро возвращается к приёму (#116)', async ({ page }) => {
    await startMic(page);
    await page.evaluate(() => window.__fakeMic.silence());
    await expect(page.getByTestId('tuner-action')).toContainText('Сыграйте струну', { timeout: 5_000 });

    // Нажатие на чип играет короткий эталон (~0,85 с + хвост ~0,2 с) и честно сообщает об этом.
    await page.getByTestId('string-chip-6').click();
    await expect(page.getByTestId('tuner-action')).toContainText('Звучит эталон');

    // Через ~1,1 с микрофон снова активен — намного быстрее прежних 3,2 с, и первый щипок сразу виден.
    await expect(page.getByTestId('tuner-action')).toContainText('Сыграйте 6-ю струну', { timeout: 2_500 });
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(page.getByTestId('tuner-action')).toContainText('В СТРОЕ', { timeout: 4_000 });
    await expect(page.getByTestId('string-chip-6')).toHaveAttribute('data-tuned', 'true');
  });

  test('удерживает выбранную струну при сильном отклонении (#116)', async ({ page }) => {
    await startMic(page);

    // G3 (196.0 Гц) и B3 (246.9 Гц) разделены 400 центами; частота на +220¢ от G3 (≈222.6 Гц)
    // лежит ближе по центам к B3.
    const freq = centsOff('G3', 220);

    // В авторежиме тюнер берёт ближайшую струну — B3.
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), freq);
    await expect(page.getByTestId('tuner-note')).toHaveText('B', { timeout: 8_000 });
    await expect(page.getByTestId('tuner-target')).toContainText('246.9 Гц');

    // После ручного выбора G3 автоопределение выключается, и тюнер держит G3.
    await page.getByTestId('string-chip-3').click();
    await expect(page.getByTestId('auto-detect')).not.toBeChecked();
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), freq);
    await expect(page.getByTestId('tuner-note')).toHaveText('G', { timeout: 8_000 });
    await expect(page.getByTestId('tuner-target')).toContainText('196.0 Гц');
  });

  async function checkFirstStringReference(page: import('@playwright/test').Page) {
    const reference = page.getByTestId('tuner-note-button');
    const target = page.getByTestId('tuner-target');
    const firstString = page.getByTestId('string-chip-1');
    await firstString.click();
    await expect(firstString).toHaveAttribute('aria-pressed', 'true');
    await expect(reference).toHaveAttribute('aria-label', 'E4 — прослушать эталон');
    await expect(target).toHaveText('329.6 Гц');

    // Берём фактический буфер повтора из центра после затухания атаки.
    const { samples, sampleRate } = await reference.evaluate((button: HTMLElement) => {
      const prototype = AudioBufferSourceNode.prototype;
      const start = prototype.start;
      const playback: { buffer: AudioBuffer | null } = { buffer: null };
      prototype.start = function (this: AudioBufferSourceNode, ...args: Parameters<typeof start>) {
        start.apply(this, args);
        playback.buffer = this.buffer;
      };
      try {
        button.click();
      } finally {
        prototype.start = start;
      }

      const buffer = playback.buffer;
      if (!buffer) throw new Error('Центральная кнопка не запустила эталон');
      const offset = Math.floor(buffer.sampleRate * 0.15);
      return {
        samples: Array.from(buffer.getChannelData(0).subarray(offset, offset + 4096)),
        sampleRate: buffer.sampleRate
      };
    });

    const detector = new PitchDetector(sampleRate, 4096);
    const played = detector.detectPitch(new Float32Array(samples), { minFreq: 60, maxFreq: 500 });
    expect(played.frequency).toBeCloseTo(noteFrequency('E4'), 0);
  }

  test('при включённом микрофоне выбор первой струны меняет эталон с E2 на E4 (#75)', async ({ page }) => {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(page.getByTestId('string-chip-6')).toHaveAttribute('data-state', 'done', { timeout: 8_000 });
    await expect(page.getByTestId('tuner-target')).toHaveText('82.4 Гц');
    await checkFirstStringReference(page);
    await expect(page.getByTestId('mic-status')).toBeVisible();
  });

  test('после отключения микрофона эталон следует за выбранной струной (#75)', async ({ page }) => {
    const reference = page.getByTestId('tuner-note-button');
    const target = page.getByTestId('tuner-target');
    const measured = page.getByTestId('tuner-measured');

    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(target).toHaveText('82.4 Гц', { timeout: 8_000 });
    await expect(measured).toContainText('Гц');

    // Гасим микрофон: цель и эталон держат последнюю услышанную струну (#116).
    await page.getByTestId('mic-status').getByRole('button', { name: 'Выкл' }).click();
    await expect(target).toHaveText('82.4 Гц');

    // Ручной выбор без нового микрофонного кадра перетягивает цель и эталон на себя (#75).
    await checkFirstStringReference(page);

    // Возврат к автоопределению (флаг из #116): центр снова показывает
    // последнюю услышанную струну, а без измерений цель — прочерк.
    await page.getByTestId('auto-detect').check();
    await expect(page.getByTestId('string-chip-1')).toHaveAttribute('aria-pressed', 'false');
    await expect(reference).toHaveAttribute('aria-label', 'E2 — прослушать эталон');
    await expect(target).toHaveText('—');

    // Новый звук авторежим перехватывает как обычно.
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('G3'));
    await startMic(page);
    await expect(reference).toHaveAttribute('aria-label', 'G3 — прослушать эталон', { timeout: 8_000 });
    await expect(target).toHaveText('196.0 Гц');
  });

  test('в режиме Мастера сам переходит на следующую струну', async ({ page }) => {
    await startMic(page);
    await page.getByTestId('master-mode').check();
    await page.getByTestId('string-chip-6').click();
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));

    // Автопереход срабатывает после 1200 мс удержания строя.
    await expect(page.getByTestId('string-chip-5')).toHaveAttribute('data-state', 'active', {
      timeout: 10_000,
    });
  });

  test('мастер через 800 мс выбирает следующую струну (#80, контроль часов)', async ({ page }) => {
    await queueMasterStep(page);

    // Контроль значимости остальных тестов #80: на замороженных часах шаг
    // именно висит и происходит ровно после прохождения задержки. Прокрутка
    // с запасом: таймер на паузе встаёт на несколько сотен мс позже засчитывания.
    await page.clock.runFor(2_500);
    await expect(page.getByTestId('string-chip-5')).toHaveAttribute('aria-pressed', 'true');
  });

  test('выключение мастера отменяет отложенный автошаг (#80)', async ({ page }) => {
    await queueMasterStep(page);
    const master = page.getByTestId('master-mode');
    await master.uncheck();

    await page.clock.runFor(2_500);

    // Автошаг на 5-ю струну отменён: мастер выключен, автоопределение осталось
    // включено, 5-я струна не выбрана.
    await expect(master).not.toBeChecked();
    await expect(page.getByTestId('auto-detect')).toBeChecked();
    await expect(page.getByTestId('string-chip-5')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('string-chip-5')).not.toHaveAttribute('data-state', 'active');
  });

  test('ручной выбор струны не перебивается отложенным автошагом (#80)', async ({ page }) => {
    await queueMasterStep(page);
    const thirdString = page.getByTestId('string-chip-3');
    await thirdString.click();
    await expect(thirdString).toHaveAttribute('aria-pressed', 'true');

    // Смена выбранной струны снимает и отложенный шаг: после прохождения 800 мс
    // 5-я струна (след по мастеру) не выбирается, выбор пользователя держится.
    await page.clock.runFor(2_500);
    await expect(thirdString).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('string-chip-5')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('string-chip-5')).not.toHaveAttribute('data-state', 'active');
  });

  test('остановка микрофона отменяет отложенный автошаг (#80)', async ({ page }) => {
    await queueMasterStep(page);
    await page.getByTitle('Остановить микрофон').click();
    await expect(page.getByTestId('mic-toggle')).toContainText('Включить микрофон');

    await page.clock.runFor(2_500);

    // Поток остановлен в пределах 800 мс после засчитывания — отложенный шаг
    // снимается: 5-я струна (след по мастеру) не выбирается при выключенном
    // микрофоне (#80, замечание ревью к PR #95).
    await expect(page.getByTestId('string-chip-5')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('string-chip-5')).not.toHaveAttribute('data-state', 'active');
  });

  test('учитывает эталон A4 = 432 Гц', async ({ page }) => {
    await page.getByTestId('settings-open').click();
    await page.getByTestId('settings-a4-432').click();
    await page.getByTestId('settings-close').click();

    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2', 432));

    await expect(page.getByTestId('tuner-target')).toContainText('80.9 Гц', { timeout: 8_000 });
    await expect(page.getByTestId('tuner-action')).toContainText('В СТРОЕ');
  });

  test('спектр показывает основной тон и гармоники на тихом входе', async ({ page }) => {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    // Гитара через микрофон телефона — это примерно -60 dBFS, а не -26, на которых
    // тест проходил раньше при фактически неработающей спектрограмме.
    await page.evaluate(() => window.__fakeMic.setLevel(-60));
    await page.getByTestId('spectrum-toggle').click();

    // Шкала логарифмическая: 32 полосы на диапазон 40–4000 Гц, то есть
    // множитель 1.1548 на полосу. Основной тон E2 (82.41 Гц) попадает в 5-ю.
    // Спектрограмма рисуется на <canvas> (#14), уровни полос — в data-levels.
    const canvas = page.getByTestId('spectrum-canvas');

    await expect(async () => {
      const levels = ((await canvas.getAttribute('data-levels')) ?? '')
        .split(',')
        .filter(Boolean)
        .map(Number);
      expect(levels).toHaveLength(32);

      // До исправления каждая полоса читала шумовой пол между пиками и все
      // уровни были нулевыми — этой проверки хватает, чтобы поймать регресс.
      const loud = levels.filter((v) => v >= 40).length;
      expect(loud, `полос с заметным уровнем: ${loud}`).toBeGreaterThanOrEqual(3);

      // Основной тон громче своих гармоник, поэтому пик должен лежать в 5-й полосе.
      const peakIndex = levels.indexOf(Math.max(...levels));
      expect(Math.abs(peakIndex - 5), `пик в полосе ${peakIndex}`).toBeLessThanOrEqual(1);
    }).toPass({ timeout: 8_000 });
  });

  test('при отказе в доступе объясняет, как его вернуть', async ({ page }) => {
    await page.evaluate(() => window.__fakeMic.denyAccess());
    await page.getByTestId('mic-toggle').click();

    const banner = page.getByTestId('mic-error');
    await expect(banner).toBeVisible();

    // Одного «разрешите в настройках браузера» мало: пользователь не смог найти,
    // где именно. Баннер обязан давать конкретный путь.
    await expect(page.getByTestId('mic-help-quick')).toContainText('адресной строк');

    // Chromium в тестах — значит должен показываться адрес настроек Chrome.
    await expect(page.getByTestId('mic-settings-url')).toHaveText('chrome://settings/content/microphone');
    await expect(banner).toContainText('по ссылке браузер такие адреса не открывает');
  });

  test('адрес настроек микрофона копируется в буфер', async ({ page, context }) => {
    await grantClipboard(context);
    await page.evaluate(() => window.__fakeMic.denyAccess());
    await page.getByTestId('mic-toggle').click();

    await page.getByTestId('mic-copy-settings').click();
    await expect(page.getByTestId('mic-copy-settings')).toContainText('Скопировано');

    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe('chrome://settings/content/microphone');
  });

  test('не анализирует собственный эталонный звук', async ({ page }) => {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(page.getByTestId('tuner-note')).toHaveText('E', { timeout: 8_000 });

    // Нажатие на ноту играет эталон через динамик. На телефоне микрофон слышит
    // его же, и до исправления тюнер «проверял строй» собственного звука.
    await page.getByTestId('tuner-note').click();

    // Подменяем вход на другую СТРУНУ: 440 Гц не годится — тюнер отнёс бы её
    // к ближайшей E4, и нота осталась бы «E» независимо от подавления.
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('D3'));
    await page.waitForTimeout(1_200);
    await expect(page.getByTestId('tuner-note')).toHaveText('E');

    // Эталон длится 2.8 с плюс запас на отзвук — после этого анализ возвращается.
    await expect(page.getByTestId('tuner-note')).toHaveText('D', { timeout: 8_000 });
  });

  test('нота не сдвигается, пока звучит эталон', async ({ page }) => {
    const note = page.getByTestId('tuner-note-button');
    // offset* не зависят от transform, так что пульсация кнопки их не меняет.
    const box = () =>
      note.evaluate((el: HTMLElement) => [el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight]);
    const before = await box();

    await note.click();
    await expect(note).toHaveClass(/tuner-note-playing/);
    expect(await box()).toEqual(before);
  });

  /** Настроить 6-ю струну и дождаться тишины: чип отмечен, показания от прошлого звука остались. */
  async function tuneSixthStringThenSilence(page: import('@playwright/test').Page) {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(page.getByTestId('string-chip-6')).toHaveAttribute('data-state', 'done', { timeout: 8_000 });

    await page.evaluate(() => window.__fakeMic.silence());
    await expect(page.getByTestId('tuner-action')).toContainText('Сыграйте струну', { timeout: 5_000 });
    await expect(page.getByTestId('string-chip-6')).toHaveAttribute('data-state', 'done');
  }

  test('смена строя сбрасывает отметки струн и прошлые показания (#3)', async ({ page }) => {
    await tuneSixthStringThenSilence(page);

    await page.getByTestId('tuning-select').selectOption('drop-d');

    await expect(page.getByTestId('string-chip-6')).toHaveAttribute('data-state', 'idle');
    await expect(page.getByTestId('tuner-note')).toHaveText('D');
    await expect(page.getByTestId('tuner-measured')).toHaveText('—');
    await expect(page.getByTestId('tuner-target')).toHaveText('—');
  });

  test('выбранная струна не переживает строй, где её нет', async ({ page }) => {
    const firstString = page.getByTestId('string-chip-1');
    await firstString.click();
    await expect(firstString).toHaveAttribute('aria-pressed', 'true');

    // У баса четыре струны: шестого индекса нет, выбор сбрасывается насовсем.
    await page.getByTestId('tuning-select').selectOption('bass-4');
    await expect(page.getByTestId('string-chip-5')).toHaveCount(0);

    await page.getByTestId('tuning-select').selectOption('standard-e');
    await expect(firstString).toHaveAttribute('aria-pressed', 'false');
  });

  test('смена эталона A4 сбрасывает отметки струн и прошлые показания (#3)', async ({ page }) => {
    await tuneSixthStringThenSilence(page);

    await page.getByTestId('settings-open').click();
    await page.getByTestId('settings-a4-432').click();
    await page.getByTestId('settings-close').click();

    await expect(page.getByTestId('string-chip-6')).toHaveAttribute('data-state', 'idle');
    await expect(page.getByTestId('tuner-measured')).toHaveText('—');
    await expect(page.getByTestId('tuner-target')).toHaveText('—');
  });

  test('пятиструнный бас: определяет струну B0 (#1)', async ({ page }) => {
    await page.getByTestId('tuning-select').selectOption('bass-5');
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('B0'));

    await expect(page.getByTestId('tuner-target')).toContainText('30.9 Гц', { timeout: 8_000 });
    await expect(page.getByTestId('tuner-note')).toHaveText('B');
    await expect(page.getByTestId('tuner-action')).toContainText('В СТРОЕ');
  });

  test('четырёхструнный бас: видит E1, спущенную на 60 центов (#1)', async ({ page }) => {
    await page.getByTestId('tuning-select').selectOption('bass-4');
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), centsOff('E1', -60));

    await expect(async () => {
      const action = await page.getByTestId('tuner-action').innerText();
      expect(action).toContain('ПОДТЯНУТЬ');
      const cents = Number(/\(([-+]?\d+)¢\)/.exec(action)?.[1]);
      expect(Math.abs(cents + 60)).toBeLessThanOrEqual(2);
    }).toPass({ timeout: 8_000 });
    await expect(page.getByTestId('tuner-target')).toContainText('41.2 Гц');
  });

  test('переключение на Drop D меняет шестую струну на D2', async ({ page }) => {
    await page.getByTestId('tuning-select').selectOption('drop-d');
    await expect(page.getByTestId('string-chip-6')).toContainText('D2');

    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('D2'));

    await expect(page.getByTestId('tuner-target')).toContainText('73.4 Гц', { timeout: 8_000 });
  });
});

test.describe('спектр гармоник без кадров (#128)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  // Включает микрофон, подаёт E2 и раскрывает спектр; ждёт заметных столбиков
  // и возвращает читатель уровней из data-levels.
  async function showSpectrumWithBars(page: import('@playwright/test').Page) {
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await page.getByTestId('spectrum-toggle').click();
    const levels = async () =>
      ((await page.getByTestId('spectrum-canvas').getAttribute('data-levels')) ?? '')
        .split(',')
        .filter(Boolean)
        .map(Number);
    await expect(async () => {
      expect(Math.max(...(await levels()))).toBeGreaterThanOrEqual(40);
    }).toPass({ timeout: 8_000 });
    return levels;
  }

  test('выключение микрофона гасит столбики, а не замораживает их на полной высоте (#128)', async ({ page }) => {
    const levels = await showSpectrumWithBars(page);
    await page.getByTitle('Остановить микрофон').click(); // микрофон выключен: кадры встают

    // Раньше без кадров draw() не вызывался: столбики замирали на полной
    // высоте, а data-levels хранил последние показания.
    await expect(async () => {
      const current = await levels();
      expect(current).toHaveLength(32);
      expect(Math.max(...current), `максимальный уровень: ${Math.max(...current)}`).toBe(0);
    }).toPass({ timeout: 3_000 });
  });

  test('смена темы без кадров перекрашивает холст (#128)', async ({ page }) => {
    await showSpectrumWithBars(page);
    await page.getByTitle('Остановить микрофон').click();

    // Левый нижний пиксель самого левого столбика: его заливка — из токенов
    // темы (--brand/--sig-in). Метка на элементе сторожит от подмены холста.
    const pixel = () =>
      page.evaluate(() => {
        const canvas = document.querySelector('[data-testid="spectrum-canvas"]') as HTMLCanvasElement;
        const data = canvas.getContext('2d')!.getImageData(2, canvas.height - 2, 1, 1).data;
        return `${[data[0], data[1], data[2]].join(',')}:${canvas.dataset.noremount === '1' ? 'same' : 'gone'}`;
      });
    await page.getByTestId('spectrum-canvas').evaluate((c: HTMLElement) => (c.dataset.noremount = '1'));
    const before = await pixel();
    expect(before).toContain(':same');

    await page.getByTestId('settings-open').click();
    await page.getByTestId('settings-theme-day').click();
    await page.getByTestId('settings-close').click();

    // В дневной теме свои --brand/--sig-in. Раньше без кадров перерисовки
    // не случалось — холст сохранял ночные цвета и alpha заморозки.
    await expect(async () => {
      const now = await pixel();
      expect(now, 'пиксель холста до и после смены темы').toContain(':same');
      expect(now.split(':')[0], 'пиксель холста после смены темы').not.toBe(before.split(':')[0]);
    }).toPass({ timeout: 3_000 });
  });

  test('изменение размера окна без кадров обновляет геометрию холста (#128)', async ({ page }) => {
    await showSpectrumWithBars(page);
    await page.getByTitle('Остановить микрофон').click();

    const width = () =>
      page.getByTestId('spectrum-canvas').evaluate((c: HTMLCanvasElement) => c.width);
    const before = await width();
    expect(before).toBeGreaterThan(0);

    // Ширина буфера холста синхронизировалась только в draw() — без кадров
    // холст оставался в геометрии прежнего размера. 500 px — уже предела
    // ширины приложения (520 px), поэтому layout-размер холста меняется.
    await page.setViewportSize({ width: 500, height: 700 });
    await expect(async () => {
      const current = await width();
      expect(current, `ширина холста: ${current}, было ${before}`).not.toBe(before);
    }).toPass({ timeout: 3_000 });
  });
});

test.describe('тюнер: чипы 12-струнного строя и цвет ноты после тишины (#130)', () => {
  test('12-струнный строй переносит чипы в две строки, эталон не закрывает ноту', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/#tab=tuner&tuning=12-string-std');
    await expect(page.getByTestId('string-chip-12')).toBeVisible();

    const top = (n: number) =>
      page.getByTestId(`string-chip-${n}`).evaluate((el) => el.getBoundingClientRect().top);
    // 12 чипов в одну строку дают ячейку ~23 px. Чипы обязаны переноситься,
    // причём в ряд не уже шести — иначе эталон перекрывает подпись. Порядок
    // обхода струн справа налево, поэтому сравниваем расстояние по модулю.
    expect(Math.abs((await top(7)) - (await top(1)))).toBeGreaterThan(20);
    expect(Math.abs((await top(12)) - (await top(7)))).toBeLessThan(2);
    expect(Math.abs((await top(6)) - (await top(1)))).toBeLessThan(2);

    // Зона нажатия кнопки эталона не должна залезать на подпись ноты чипа.
    const overlap = await page.getByTestId('string-chip-1').evaluate((chip) => {
      const label = chip.querySelector('span:not(.sr-only)')!.getBoundingClientRect();
      const dot = chip.parentElement!.querySelector('.schip-ref-dot')!.getBoundingClientRect();
      const w = Math.min(label.right, dot.right) - Math.max(label.left, dot.left);
      const h = Math.min(label.bottom, dot.bottom) - Math.max(label.top, dot.top);
      return w > 0 && h > 0 ? w * h : 0;
    });
    expect(overlap).toBe(0);

    // Подпись не должна вылезать за границы чипа на соседние струны.
    const fits = await page.getByTestId('string-chip-12').evaluate((chip) => {
      const outer = chip.getBoundingClientRect();
      const label = chip.querySelector('span:not(.sr-only)')!.getBoundingClientRect();
      return label.left >= outer.left - 0.5 && label.right <= outer.right + 0.5;
    });
    expect(fits).toBe(true);
  });

  test('после затухания в тишину крупная нота гаснет вместе со шкалой', async ({ page }) => {
    await page.goto('/');
    await startMic(page);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), centsOff('E2', -20));
    await expect(page.getByTestId('tuner-action')).toContainText('ПОДТЯНУТЬ', { timeout: 12_000 });
    const note = page.getByTestId('tuner-note');
    await expect(note).toHaveClass(/tun-note-name--(near|off)/);

    await page.evaluate(() => window.__fakeMic.silence());
    // Затухание в коде — 1200 мс: после него шкала, аура и плашка уже
    // нейтральны, но крупная нота держала прежний цвет.
    await expect(page.getByTestId('tuner-action')).toContainText('Сыграйте струну', { timeout: 5_000 });
    await expect(note).not.toHaveClass(/tun-note-name--(in|near|off)/);
  });
});
