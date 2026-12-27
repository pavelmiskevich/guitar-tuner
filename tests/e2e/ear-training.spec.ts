import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/test-base';
import { noteFrequency } from './fixtures/notes';

/**
 * Переходит к следующему вопросу.
 *
 * Приложение переключает вопрос само через 3 секунды после ответа, поэтому
 * кнопка «Следующий вопрос» может исчезнуть прямо под курсором. Жмём её, только
 * если успели, и в любом случае дожидаемся, когда карточка ответа пропадёт.
 */
async function goToNextQuestion(page: Page) {
  const next = page.getByTestId('et-next');
  if (await next.isVisible().catch(() => false)) {
    await next.click({ timeout: 1500 }).catch(() => {});
  }
  await expect(page.getByTestId('et-feedback')).toHaveCount(0, { timeout: 6_000 });
}

/**
 * Кликает варианты, пока не попадёт в правильный. Возвращает индекс верного ответа.
 *
 * Каждый вопрос допускает только одну попытку (кнопки блокируются после клика,
 * а следующий вопрос приходит с новым случайным правильным индексом), поэтому это
 * не перебор вариантов ОДНОГО вопроса, а серия независимых угадываний на РАЗНЫХ
 * вопросах. При четырёх вариантах вероятность не угадать за 40 попыток — около 1e-5.
 */
async function answerCorrectly(page: Page): Promise<number> {
  const optionCount = await page.locator('[data-testid^="et-answer-"]').count();
  const MAX_ATTEMPTS = 40;
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const guessIndex = i % optionCount;
    await page.getByTestId(`et-answer-${guessIndex}`).click();
    const feedback = await page.getByTestId('et-feedback').innerText();
    if (feedback.includes('Правильно')) return guessIndex;
    await goToNextQuestion(page);
  }
  throw new Error('Ни один вариант не оказался правильным');
}

test.describe('унисонные струны (#77)', () => {
  const tunings = [
    { name: '12-струнный пресет', link: 'tuning=12-string-std', random: 9.5 / 12, equivalent: 8 },
    { name: 'пользовательский строй', link: 'tuning=custom-unison&strings=40.59.64.59&inst=guitar', random: 3.5 / 4, equivalent: 1 },
  ];

  for (const { name, link, random, equivalent } of tunings) {
    test.describe(name, () => {
      test.beforeEach(async ({ page }) => {
        await page.goto(`/#tab=ear-training&${link}`);
        await page.evaluate((value) => { Math.random = () => value; }, random);
        await page.getByTestId('et-mode-string').click();
      });

      test('засчитывает кнопку другой струны той же высоты', async ({ page }) => {
        const answer = page.getByTestId(`et-answer-${equivalent}`);
        await expect(answer).toContainText('(B3)');
        await answer.click();

        await expect(page.getByTestId('et-score')).toContainText('1 / 1');
        await expect(page.getByTestId('et-streak')).toContainText('1');
        await expect(page.getByTestId('et-announcement')).toContainText('Правильно!');
      });

      test('засчитывает унисон, сыгранный в микрофон', async ({ page }) => {
        // Задаём B3 до открытия потока. Иначе микрофон успевает ответить
        // нотой E2 по умолчанию, которая есть в обоих строях.
        await page.evaluate((freq) => window.__fakeMic.setFrequency(freq), noteFrequency('B3'));
        await page.getByTestId('et-input-guitar').click();
        await expect(page.getByTestId('et-guitar-hint')).toBeVisible();
        await expect(page.getByTestId('et-score')).toContainText('1 / 1', { timeout: 12_000 });
        await expect(page.getByTestId('et-streak')).toContainText('1');
      });
    });
  }
});

async function trackQuestionPlayback(page: Page) {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  await page.goto('/#tab=ear-training');

  const sources = await page.evaluateHandle(() => {
    const starts = { count: 0 };
    const originalStart = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...args: Parameters<typeof originalStart>) {
      originalStart.apply(this, args);
      starts.count++;
    };
    return starts;
  });
  await page.clock.runFor(1_000);
  expect(await sources.evaluate(starts => starts.count)).toBe(1);
  return () => sources.evaluate(starts => starts.count);
}

test('при быстрой смене режима звучит только последний вопрос (#86)', async ({ page }) => {
  const countStarts = await trackQuestionPlayback(page);

  await page.getByTestId('et-mode-quality').click();
  await page.clock.runFor(50);
  await page.getByTestId('et-mode-string').click();
  await page.clock.runFor(1_000);

  await expect(page.getByText('Какая струна прозвучала?')).toBeVisible();
  expect(await countStarts()).toBe(2);
  await expect(page.getByTestId('et-play')).toBeEnabled();
});

test('при замене вопроса отменяет остаток арпеджио и сбрасывает индикатор (#86)', async ({ page }, testInfo) => {
  const countStarts = await trackQuestionPlayback(page);
  const play = page.getByTestId('et-play');

  await page.getByTestId('et-mode-quality').click();
  await page.clock.runFor(160);
  expect(await countStarts()).toBe(2);
  await expect(play).toBeDisabled();

  await page.getByTestId('et-mode-string').click();
  await expect(play).toBeEnabled();
  await page.clock.runFor(160);
  await expect(play).toBeDisabled();
  await page.clock.runFor(1_000);
  expect(await countStarts()).toBe(3);
  await expect(play).toBeEnabled();

  await page.getByTestId('et-mode-quality').click();
  const prefix = testInfo.project.use.isMobile ? 'nav-mobile' : 'nav-desktop';
  await page.getByTestId(`${prefix}-tuner`).click();
  await page.clock.runFor(1_000);
  expect(await countStarts()).toBe(3);
});

/**
 * Счётчики жизни источников звука: старт, досрочная остановка и фактическое
 * окончание (#86). Часы стоят, поэтому звучат только реально запущенные ноты.
 */
async function trackSourceStops(page: Page) {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  await page.goto('/#tab=ear-training');

  const stats = await page.evaluateHandle(() => {
    const s = { started: 0, stopped: 0, ended: 0 };
    const originalStart = AudioBufferSourceNode.prototype.start;
    const originalStop = AudioBufferSourceNode.prototype.stop;
    AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...args: Parameters<typeof originalStart>) {
      s.started++;
      this.addEventListener('ended', () => {
        s.ended++;
      });
      originalStart.apply(this, args);
    };
    AudioBufferSourceNode.prototype.stop = function (this: AudioBufferSourceNode, ...args: Parameters<typeof originalStop>) {
      s.stopped++;
      originalStop.apply(this, args);
    };
    return s;
  });
  return () => stats.evaluate((s) => ({ ...s }));
}

test('смена вопроса обрывает уже звучащие ноты предыдущего (#86)', async ({ page }) => {
  const stats = await trackSourceStops(page);
  await page.clock.runFor(1_000);
  expect((await stats()).started).toBe(1);

  await page.getByTestId('et-mode-quality').click();
  await page.clock.runFor(160);
  expect((await stats()).started).toBe(2);

  // Замечание ревью: снятия одних таймеров мало — запущенный источник обязан
  // замолчать к старту звука нового вопроса, а не доспевать поверх него.
  await page.getByTestId('et-mode-string').click();
  await page.clock.runFor(160);
  const after = await stats();
  expect(after.started).toBe(3);
  expect(after.stopped).toBe(2);
  // Остановка с коротким затуханием — «ended» приходит и в реальном времени.
  await expect.poll(async () => (await stats()).ended).toBe(2);
});

test('повтор звука не наслаивается на ещё звучащий (#86)', async ({ page }) => {
  const stats = await trackSourceStops(page);
  await page.getByTestId('et-mode-quality').click();
  await page.clock.runFor(1_600);
  const arpeggio = (await stats()).started;
  expect(arpeggio).toBeGreaterThanOrEqual(3);
  const play = page.getByTestId('et-play');
  await expect(play).toBeEnabled();

  // Кнопка активируется, когда арпеджио ещё звучит: повтор обязан оборвать
  // предыдущие ноты, иначе две мелодии накладываются (#86).
  await play.click();
  await page.clock.runFor(1_600);
  const after = await stats();
  expect(after.started).toBe(arpeggio * 2);
  expect(after.stopped).toBe(arpeggio);

  await page.clock.runFor(5_000);
  expect((await stats()).started).toBe(arpeggio * 2);
});

test.describe('тренажёр слуха', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await page.goto('/');
    const prefix = testInfo.project.use.isMobile ? 'nav-mobile' : 'nav-desktop';
    await page.getByTestId(`${prefix}-ear-training`).click();
  });

  test('переключает три режима игры', async ({ page }) => {
    await page.getByTestId('et-mode-string').click();
    await expect(page.locator('main')).toContainText('Какая струна прозвучала?');

    await page.getByTestId('et-mode-quality').click();
    await expect(page.locator('main')).toContainText('Какой характер у аккорда?');
    await expect(page.getByTestId('et-answer-0')).toContainText('Мажор');

    await page.getByTestId('et-mode-note').click();
    await expect(page.locator('main')).toContainText('Какая нота звучит?');
  });

  test('верный ответ увеличивает счёт и серию', async ({ page }) => {
    await expect(page.getByTestId('et-streak')).toContainText('0');

    // Внутри хелпера уже проверено, что обратная связь сказала «Правильно».
    // Дальше опираемся на счётчики: они переживают автопереход, а баннер — нет.
    await answerCorrectly(page);

    await expect(page.getByTestId('et-streak')).toContainText('1');
    await expect(page.getByTestId('et-score')).toContainText('1 /');
  });

  test('неверный ответ обнуляет серию', async ({ page }) => {
    // Сначала набираем серию, затем намеренно отвечаем неверно.
    const correctIndex = await answerCorrectly(page);
    await expect(page.getByTestId('et-streak')).toContainText('1');
    await goToNextQuestion(page);

    const optionCount = await page.locator('[data-testid^="et-answer-"]').count();
    let answered = false;
    for (let attempt = 0; attempt < 6 && !answered; attempt++) {
      const wrongCandidate = (correctIndex + 1) % optionCount;
      await page.getByTestId(`et-answer-${wrongCandidate}`).click();
      const feedback = await page.getByTestId('et-feedback').innerText();
      if (feedback.includes('Не совсем точно')) {
        answered = true;
      } else {
        await goToNextQuestion(page);
      }
    }
    expect(answered, 'не удалось получить неверный ответ за 6 попыток').toBe(true);
    await expect(page.getByTestId('et-streak')).toContainText('0');
  });

  test('рекорд серии сохраняется между сессиями', async ({ page }, testInfo) => {
    await answerCorrectly(page);
    // et-best рендерится как «{bestStreak} ({accuracy}%)», а accuracy равна 100 и при
    // totalAttempts === 0. Проверяем позицию значения — «1 (» в начале строки, — а не
    // просто наличие «1»: иначе совпадение дало бы «100%», а не сам рекорд.
    await expect(page.getByTestId('et-best')).toHaveText(/^1 \(/);

    const stored = await page.evaluate(() => localStorage.getItem('gt_ear_best_streak'));
    expect(stored).toBe('1');

    await page.reload();
    const prefix = testInfo.project.use.isMobile ? 'nav-mobile' : 'nav-desktop';
    await page.getByTestId(`${prefix}-ear-training`).click();
    await expect(page.getByTestId('et-best')).toHaveText(/^1 \(/);
  });

  test('сам переходит к следующему вопросу через 3 секунды', async ({ page }) => {
    await page.getByTestId('et-answer-0').click();
    await expect(page.getByTestId('et-feedback')).toBeVisible();

    // Ничего не нажимаем: карточка ответа обязана исчезнуть сама.
    // Верхняя граница с запасом на планировщик, нижняя — чтобы тест ловил
    // случай «переключилось мгновенно», который сбивал бы чтение разбора.
    const started = Date.now();
    await expect(page.getByTestId('et-feedback')).toHaveCount(0, { timeout: 6_000 });
    const elapsed = Date.now() - started;

    expect(elapsed, `автопереход занял ${elapsed} мс`).toBeGreaterThan(1_500);
    await expect(page.getByTestId('et-answer-0')).toBeEnabled();
  });

  test('кнопка следующего вопроса помещается на экран', async ({ page }, testInfo) => {
    test.skip(!testInfo.project.use.isMobile, 'проверка про мобильный экран');

    // 390x480 — заведомо меньше любого реального телефона. Подгонка высот
    // дважды оказывалась оптимистичнее реальности: доступная высота Safari
    // меняется на ходу, а env(safe-area-inset-bottom) в эмуляции равен нулю.
    // Блок с кнопкой прижат к низу экрана, поэтому высота вообще не важна —
    // именно это свойство здесь и проверяется.
    await page.setViewportSize({ width: 390, height: 480 });

    await page.getByTestId('et-answer-0').click();
    await expect(page.getByTestId('et-next')).toBeVisible();

    const fits = await page.evaluate(() => {
      const n = document.querySelector('[data-testid="et-next"]')!.getBoundingClientRect();
      return { overflow: Math.round(n.bottom - window.innerHeight), top: Math.round(n.top) };
    });
    // До исправления кнопка уходила под сгиб на 19–89px, а документ не скроллился.
    expect(fits.overflow, `кнопка ниже экрана на ${fits.overflow}px`).toBeLessThanOrEqual(0);
    expect(fits.top, `кнопка выше экрана на ${-fits.top}px`).toBeGreaterThanOrEqual(0);
  });

  test('переключатель способа ответа скрыт в режиме «Мажор/минор»', async ({ page }) => {
    await expect(page.getByTestId('et-input-guitar')).toBeVisible();

    await page.getByTestId('et-mode-string').click();
    await expect(page.getByTestId('et-input-guitar')).toBeVisible();

    // Характер аккорда одной струной не сыграть — переключателя тут быть не должно.
    await page.getByTestId('et-mode-quality').click();
    await expect(page.getByTestId('et-input-guitar')).toHaveCount(0);
  });

  test('ответ засчитывается игрой на струне', async ({ page }) => {
    await page.getByTestId('et-mode-string').click();
    await page.getByTestId('et-input-guitar').click();
    await expect(page.getByTestId('et-guitar-hint')).toBeVisible();

    // Играем открытую шестую струну. Какой вариант окажется верным — дело случая,
    // проверяем сам факт: сыгранная нота регистрируется как ответ без нажатий.
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));

    // Опираемся на счётчик попыток, а не на баннер обратной связи: баннер живёт
    // всего три секунды до автоперехода, и под параллельной нагрузкой проверка
    // успевала прийти уже после его исчезновения.
    await expect(page.getByTestId('et-score')).toContainText('/ 1', { timeout: 12_000 });
  });

  test('непрерывно звучащая струна не отвечает дважды', async ({ page }) => {
    await page.getByTestId('et-mode-string').click();
    await page.getByTestId('et-input-guitar').click();
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(page.getByTestId('et-score')).toContainText('/ 1', { timeout: 12_000 });

    // Звук не прерываем и ждём дольше автоперехода (3 с). Без требования нового
    // щипка тот же тон засчитался бы за ответ на следующий вопрос, и счётчик
    // попыток пополз бы сам собой.
    await page.waitForTimeout(5_000);
    await expect(page.getByTestId('et-score')).toContainText('/ 1');

    // А после паузы новый щипок снова принимается.
    await page.evaluate(() => window.__fakeMic.silence());
    // Анализатору нужно накопить окно тишины, чтобы снять блокировку: при 8192
    // отсчётах и 48 кГц это около 170 мс плюс кадры отрисовки. Берём с запасом,
    // иначе звук возвращается раньше, чем приложение увидело паузу.
    await page.waitForTimeout(1_500);
    await page.evaluate((f) => window.__fakeMic.setFrequency(f), noteFrequency('E2'));
    await expect(page.getByTestId('et-score')).toContainText('/ 2', { timeout: 12_000 });
  });

  test('выключение микрофона возвращает ответ кнопками', async ({ page }) => {
    await page.getByTestId('et-input-guitar').click();
    await expect(page.getByTestId('et-guitar-hint')).toBeVisible();

    await page.getByTestId('header-mic').click();
    await expect(page.getByTestId('et-guitar-hint')).toHaveCount(0);
    await expect(page.getByTestId('et-input-buttons')).toHaveAttribute('aria-pressed', 'true');
  });

  test('микрофон на паузе: виден статус паузы и кнопка «Продолжить» (#126)', async ({ page }) => {
    await page.getByTestId('et-input-guitar').click();
    await expect(page.getByTestId('et-guitar-hint')).toBeVisible();

    // Источник временно не даёт звук (на iOS так бывает во время звонка):
    // это пауза, а не обрыв, — плашки обрыва на экране нет.
    await page.evaluate(() => window.__fakeMic.muteTracks());
    await expect(page.getByTestId('et-mic-paused')).toBeVisible();
    // Подсказка «Сыграйте…» на паузе вводила бы в заблуждение: игра не засчитывается.
    await expect(page.getByTestId('et-guitar-hint')).toHaveCount(0);

    // «Продолжить» не роняет захват: пока источник молчит, остаёмся в паузе.
    await page.getByTestId('et-mic-resume').click();
    await expect(page.getByTestId('et-mic-paused')).toBeVisible();

    // Как только источник снова даёт звук, анализ оживает и подсказка возвращается.
    await page.evaluate(() => window.__fakeMic.unmuteTracks());
    await expect(page.getByTestId('et-guitar-hint')).toBeVisible();
  });

  test('передумали в диалоге разрешения: поздний ответ не включает «Игру на гитаре» (#126)', async ({ page }) => {
    // getUserMedia висит, как будто человек ещё не ответил на диалог разрешения.
    await page.evaluate(() => window.__fakeMic.setAccessDelay(1_500));
    await page.getByTestId('et-input-guitar').click();
    // До ответа возвращаемся на «Кнопками».
    await page.getByTestId('et-input-buttons').click();
    // Ждём позднего успешного ответа: микрофон включится, но способ ответа
    // должен остаться «Кнопками».
    await page.waitForTimeout(2_500);
    await expect(page.getByTestId('et-guitar-hint')).toHaveCount(0);
    await expect(page.getByTestId('et-input-buttons')).toHaveAttribute('aria-pressed', 'true');
  });

  test('смена режима в диалоге разрешения отменяет поздний ответ (#126)', async ({ page }) => {
    await page.evaluate(() => window.__fakeMic.setAccessDelay(1_500));
    await page.getByTestId('et-input-guitar').click();
    await page.getByTestId('et-mode-quality').click();
    await page.waitForTimeout(2_500);
    // После возврата к «Нотам» игра на гитаре не должна включиться сама.
    await page.getByTestId('et-mode-note').click();
    await expect(page.getByTestId('et-guitar-hint')).toHaveCount(0);
  });

  test('кнопка прослушивания не меняет размер, пока играет (#126)', async ({ page }) => {
    // Низкий экран: на нём действует правило уплотнения (max-height: 740px).
    await page.setViewportSize({ width: 390, height: 700 });

    const play = page.getByTestId('et-play');
    await play.click();

    // Отбираем РАЗМЕР РАЗМЕТКИ кнопки (offsetWidth, без transform scale) до конца
    // воспроизведения: раньше их было два — 52 px, пока кнопка отключена, и
    // 64 px сразу после, из-за чего сетка ответов прыгала на каждом вопросе.
    const sizes = await page.evaluate(
      () =>
        new Promise<Array<{ w: number; h: number }>>((resolve) => {
          const btn = document.querySelector('[data-testid="et-play"]')! as HTMLElement;
          const seen: Array<{ w: number; h: number }> = [];
          const started = performance.now();
          const sample = () => {
            const last = seen[seen.length - 1];
            if (!last || last.w !== btn.offsetWidth || last.h !== btn.offsetHeight) {
              seen.push({ w: btn.offsetWidth, h: btn.offsetHeight });
            }
            if (performance.now() - started < 1_600) requestAnimationFrame(sample);
            else resolve(seen);
          };
          requestAnimationFrame(sample);
        }),
    );

    // Уплотнение действительно применяется: кнопка меньше обычных 64 px.
    expect(sizes[0].w).toBeLessThan(64);
    expect(sizes, `размеры кнопки за воспроизведение: ${JSON.stringify(sizes)}`).toHaveLength(1);
  });
});
