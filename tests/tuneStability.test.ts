import { describe, it, expect } from 'vitest';
import {
  InTuneHold,
  IN_TUNE_HYSTERESIS_CENTS,
  MedianSmoother,
  SteadyPitchGate,
  TunerPitchFilter,
  IN_TUNE_HOLD_MS,
  MAX_FRAME_GAP_MS,
  STEADY_HOLD_MS,
  STEADY_TOLERANCE_CENTS
} from '../src/domain/tuneStability';

const FRAME = 33;

describe('MedianSmoother', () => {
  it('первый кадр отдаёт как есть — отклик без задержки', () => {
    const s = new MedianSmoother();
    expect(s.push(82.4, 0)).toBe(82.4);
  });

  it('гасит одиночный выброс (октавная ошибка детектора)', () => {
    const s = new MedianSmoother();
    let t = 0;
    s.push(82.4, t);
    s.push(82.5, (t += FRAME));
    s.push(82.4, (t += FRAME));
    expect(s.push(164.8, (t += FRAME))).toBeCloseTo(82.4, 1);
    expect(s.push(82.4, (t += FRAME))).toBeCloseTo(82.4, 1);
  });

  it('выброс на втором кадре тоже не проходит', () => {
    const s = new MedianSmoother();
    s.push(82.4, 0);
    expect(s.push(164.8, FRAME)).toBe(82.4);
  });

  it('следует за настоящей сменой ноты за несколько кадров', () => {
    const s = new MedianSmoother();
    let t = 0;
    for (let i = 0; i < 5; i++) s.push(82.4, (t += FRAME));
    let out = 0;
    for (let i = 0; i < 3; i++) out = s.push(110, (t += FRAME));
    expect(out).toBe(110);
  });

  it('после паузы начинает с чистого листа', () => {
    const s = new MedianSmoother();
    let t = 0;
    for (let i = 0; i < 5; i++) s.push(82.4, (t += FRAME));
    expect(s.push(110, t + MAX_FRAME_GAP_MS + 1)).toBe(110);
  });
});

describe('InTuneHold', () => {
  it('одиночный кадр в допуске не делает струну настроенной', () => {
    const h = new InTuneHold();
    expect(h.update(0, true, 0)).toEqual({ stable: false, justBecameStable: false });
  });

  it('пролёт через цель во время подтяжки не засчитывается', () => {
    const h = new InTuneHold();
    let t = 0;
    h.update(0, false, t);
    h.update(0, true, (t += FRAME));
    h.update(0, true, (t += FRAME));
    const res = h.update(0, false, (t += FRAME));
    expect(res.stable).toBe(false);
  });

  it('становится устойчивой после удержания и сообщает об этом ровно один раз', () => {
    const h = new InTuneHold();
    let fired = 0;
    let last = { stable: false, justBecameStable: false };
    for (let t = 0; t <= IN_TUNE_HOLD_MS + 10 * FRAME; t += FRAME) {
      last = h.update(0, true, t);
      if (last.justBecameStable) fired++;
      if (t < IN_TUNE_HOLD_MS) expect(last.stable).toBe(false);
    }
    expect(last.stable).toBe(true);
    expect(fired).toBe(1);
  });

  it('выход из допуска сбрасывает удержание, повторный вход считается заново', () => {
    const h = new InTuneHold();
    let t = 0;
    for (; t <= IN_TUNE_HOLD_MS + FRAME; t += FRAME) h.update(0, true, t);
    expect(h.update(0, false, (t += FRAME)).stable).toBe(false);
    expect(h.update(0, true, (t += FRAME)).stable).toBe(false);

    let fired = 0;
    const end = t + IN_TUNE_HOLD_MS + FRAME;
    for (t += FRAME; t <= end; t += FRAME) {
      if (h.update(0, true, t).justBecameStable) fired++;
    }
    expect(fired).toBe(1);
  });

  it('смена струны начинает отсчёт заново', () => {
    const h = new InTuneHold();
    let t = 0;
    for (; t <= IN_TUNE_HOLD_MS + FRAME; t += FRAME) h.update(0, true, t);
    expect(h.update(1, true, (t += FRAME)).stable).toBe(false);
  });

  it('тишина дольше допустимой паузы не даёт засчитать старое удержание', () => {
    const h = new InTuneHold();
    let t = 0;
    for (; t < IN_TUNE_HOLD_MS - FRAME; t += FRAME) h.update(0, true, t);
    // Секунда тишины, затем один кадр в допуске: по часам прошло больше порога,
    // но непрерывного удержания не было.
    expect(h.update(0, true, t + 1000).stable).toBe(false);
  });

  it('короткий провал внутри удержания не мешает засчитать струну', () => {
    const h = new InTuneHold();
    let t = 0;
    let stable = false;
    for (; t <= IN_TUNE_HOLD_MS + FRAME * 3; t += FRAME) {
      if (t === FRAME * 5 || t === FRAME * 6) continue; // два кадра без оценки
      stable = h.update(0, true, t).stable;
    }
    expect(stable).toBe(true);
  });

  it('отдаёт прогресс удержания от 0 до 1 и сообщает isHolding для гистерезиса (#116)', () => {
    const h = new InTuneHold();
    expect(h.getProgress(0)).toBe(0);
    expect(h.isHolding(0, 0)).toBe(false);

    h.update(0, true, 0);
    expect(h.isHolding(0, FRAME)).toBe(true);
    expect(h.isHolding(1, FRAME)).toBe(false);

    const half = IN_TUNE_HOLD_MS / 2;
    h.update(0, true, half);
    expect(h.getProgress(half)).toBeCloseTo(0.5, 2);

    h.update(0, true, IN_TUNE_HOLD_MS);
    expect(h.getProgress(IN_TUNE_HOLD_MS)).toBe(1);
    expect(IN_TUNE_HYSTERESIS_CENTS).toBeGreaterThan(0);
  });
});

describe('TunerPitchFilter (#116)', () => {
  it.each([
    ['A2', 110, 196], ['D3', 146.832, 196], ['D3', 146.832, 246.942],
  ] as const)('при атаке %s (%s Гц) отсекает краткий призвук %s Гц в авторежиме', (_, root, spur) => {
    const filter = new TunerPitchFilter();
    // Первые 3 кадра могут принадлежать резонансу соседней струны.
    for (let i = 0; i < 3; i++) expect(filter.push(spur, i * FRAME, true)).toBeNull();
    let out = null;
    for (let i = 3; i < 7; i++) out = filter.push(root, i * FRAME, true);
    expect(out).toBeCloseTo(root, 2);

    // В процессе звучания краткий призвук не должен менять выбранную струну.
    for (let i = 7; i < 10; i++) expect(filter.push(spur, i * FRAME, true)).toBeNull();
    expect(filter.push(root, 10 * FRAME, true)).toBeCloseTo(root, 2);
    // Реальный переход на ту же соседнюю струну подтверждается за 100 мс.
    for (let i = 11; i < 15; i++) out = filter.push(spur, i * FRAME, true);
    expect(out).toBeCloseTo(spur, 2);
  });

  it('два разрозненных кадра призвука (90 и 140 мс) не подтверждают смену струны', () => {
    const filter = new TunerPitchFilter();
    for (let i = 0; i < 4; i++) filter.push(110, i * FRAME, true);

    // Два кадра с разницей ровно 90 мс (< минимума из трёх кадров) — переход не подтверждён.
    expect(filter.push(196, 200, true)).toBeNull();
    expect(filter.push(196, 290, true)).toBeNull();

    // Два кадра с разницей 140 мс (реже штатных, но всё ещё два кадра) — тоже не подтверждён.
    const filterTwoSlow = new TunerPitchFilter();
    for (let i = 0; i < 4; i++) filterTwoSlow.push(110, i * FRAME, true);
    expect(filterTwoSlow.push(196, 200, true)).toBeNull();
    expect(filterTwoSlow.push(196, 340, true)).toBeNull();
  });

  it('кадры призвука через паузу больше MAX_FRAME_GAP_MS не складываются в одно окно (#171)', () => {
    const filter = new TunerPitchFilter();
    for (let i = 0; i < 4; i++) filter.push(110, i * FRAME, true);

    // Одиночный кадр призвука G3 после устоявшейся A2.
    expect(filter.push(196, 200, true)).toBeNull();

    // Следующий кадр позже MAX_FRAME_GAP_MS — пауза, окно подтверждения начинается
    // заново, и трёх новых кадров с окном 66 мс (< AUTO_CONFIRM_MS) ещё не хватает.
    const afterPause = 200 + MAX_FRAME_GAP_MS + 1;
    expect(filter.push(196, afterPause, true)).toBeNull();
    expect(filter.push(196, afterPause + FRAME, true)).toBeNull();
    expect(filter.push(196, afterPause + 2 * FRAME, true)).toBeNull();

    // Реальный переход подтверждает только четвёртый кадр, вышедший за окно 90 мс.
    expect(filter.push(196, afterPause + 3 * FRAME, true)).toBeCloseTo(196, 2);
  });

  it.each([167, 200])(
    'устойчивый сигнал с редкими кадрами (%i мс) подтверждает струну и доводит до «В строе» (#171)',
    (gap) => {
      const filter = new TunerPitchFilter();
      const hold = new InTuneHold();

      // Редкие кадры нового щипка с регулярным шагом 167–200 мс (слабое устройство,
      // пропуски кадров) — последовательность не должна перезапускаться бесконечно.
      let t = 0;
      expect(filter.push(110, t, true)).toBeNull();
      t += gap;
      expect(filter.push(110, t, true)).toBeNull();
      t += gap;
      expect(filter.push(110, t, true)).toBeCloseTo(110, 2);

      // В связке с InTuneHold редкие кадры доходят до «В строе» без разрывов.
      let fired = 0;
      let stable = false;
      hold.update(1, true, t);
      for (t += gap; t <= 1200; t += gap) {
        const freq = filter.push(110, t, true);
        expect(freq).not.toBeNull();
        const state = hold.update(1, Math.abs(freq! - 110) < 0.3, t);
        if (state.justBecameStable) fired++;
        stable = state.stable;
      }
      expect(fired).toBe(1);
      expect(stable).toBe(true);

      // Переход на другую струну с тем же редким шагом тоже подтверждается за три кадра.
      expect(filter.push(196, t, true)).toBeNull();
      expect(filter.push(196, t + gap, true)).toBeNull();
      expect(filter.push(196, t + 2 * gap, true)).toBeCloseTo(196, 2);
    }
  );

  it('при редких кадрах (шаг 100 мс) распознаёт устойчивую струну и доводит её до «В строе»', () => {
    const SLOW_FRAME = 100;
    const filter = new TunerPitchFilter();
    const hold = new InTuneHold();

    // Первичное распознавание A2: два кадра ждут минимума, третий подтверждает.
    expect(filter.push(110, 0, true)).toBeNull();
    expect(filter.push(110, SLOW_FRAME, true)).toBeNull();
    expect(filter.push(110, SLOW_FRAME * 2, true)).toBeCloseTo(110, 2);

    // В связке с InTuneHold устойчивый сигнал с шагом 100 мс доходит до «В строе».
    let stable = false;
    let fired = 0;
    hold.update(1, true, SLOW_FRAME * 2);
    for (let t = SLOW_FRAME * 3; t <= 600; t += SLOW_FRAME) {
      const freq = filter.push(110, t, true);
      expect(freq).not.toBeNull();
      const state = hold.update(1, Math.abs(freq! - 110) < 0.3, t);
      if (state.justBecameStable) fired++;
      stable = state.stable;
    }
    expect(fired).toBe(1);
    expect(stable).toBe(true);

    // Переход на G3 (196 Гц) с тем же шагом 100 мс тоже подтверждается на третьем кадре.
    expect(filter.push(196, 700, true)).toBeNull();
    expect(filter.push(196, 800, true)).toBeNull();
    expect(filter.push(196, 900, true)).toBeCloseTo(196, 2);
  });

  it('заниженный первый кадр атаки не отравляет медиану при подтверждении в авторежиме', () => {
    const filter = new TunerPitchFilter();
    expect(filter.push(107, 0, true)).toBeNull();
    expect(filter.push(110, FRAME, true)).toBeNull();
    expect(filter.push(110, FRAME * 2, true)).toBeNull();
    expect(filter.push(110, FRAME * 3, true)).toBeCloseTo(110, 2);
  });

  it('одиночный шумный кадр между двумя паузами не стирает ориентир beforePause', () => {
    const filter = new TunerPitchFilter();
    for (let i = 0; i < 4; i++) filter.push(110.8, i * FRAME, true);
    // Пауза 400 мс, одиночный шум, снова пауза 400 мс.
    expect(filter.push(240, 500, true)).toBeNull();
    expect(filter.push(110, 900, true)).toBeNull();
    expect(filter.push(110, 900 + FRAME, true)).toBeCloseTo(110, 2);
  });

  it('призвук сразу после паузы перед повторным щипком знакомой A2 не мешает быстрому возврату', () => {
    const filter = new TunerPitchFilter();
    for (let i = 0; i < 4; i++) filter.push(110, i * FRAME, true);
    for (let i = 0; i < 3; i++) expect(filter.push(196, 1500 + i * FRAME, true)).toBeNull();
    expect(filter.push(110, 1500 + 3 * FRAME, true)).toBeNull();
    expect(filter.push(110, 1500 + 4 * FRAME, true)).toBeCloseTo(110, 2);
  });

  it('короткий всплеск G3 не перезапускает удержание A2 и сам не засчитывается', () => {
    const filter = new TunerPitchFilter();
    const hold = new InTuneHold();
    let confirmedAt = -1;
    for (let i = 0; i < 18; i++) {
      const now = i * FRAME;
      const freq = filter.push(i >= 9 && i < 12 ? 196 : 110, now, true);
      if (freq === null) continue;
      if (hold.update(1, Math.abs(freq - 110) < 0.3, now).justBecameStable) confirmedAt = now;
    }
    expect(confirmedAt).toBe(12 * FRAME);
  });

  it('после завышенной атаки A2 показывает строй за три ровных кадра и сохраняет 250 мс удержания', () => {
    const filter = new TunerPitchFilter();
    const hold = new InTuneHold();
    let inTuneAt = -1;
    let checkedAt = -1;
    for (let i = 0; i < 21; i++) {
      const now = i * FRAME;
      const freq = filter.push(i < 6 ? 111.25 : 110, now, true);
      if (freq === null) continue;
      const inTune = Math.abs(1200 * Math.log2(freq / 110)) <= 5;
      if (inTune && inTuneAt < 0) inTuneAt = now;
      if (hold.update(1, inTune, now).justBecameStable) checkedAt = now;
    }
    expect(inTuneAt).toBe(8 * FRAME);
    expect(checkedAt - inTuneAt).toBeGreaterThanOrEqual(IN_TUNE_HOLD_MS);
    expect(checkedAt - inTuneAt).toBeLessThan(IN_TUNE_HOLD_MS + FRAME);
  });

  it('повторный щипок A2 после паузы распознаёт по двум кадрам без подмешивания прошлой частоты', () => {
    const filter = new TunerPitchFilter();
    for (let i = 0; i < 6; i++) filter.push(110.8, i * FRAME, true);
    expect(filter.push(110, 1500, true)).toBeNull();
    expect(filter.push(110, 1500 + FRAME, true)).toBeCloseTo(110, 2);

    // После явного сброса (например, при смене строя) старая нота неизвестна.
    filter.reset();
    expect(filter.push(110, 2000, true)).toBeNull();
    expect(filter.push(110, 2000 + FRAME, true)).toBeNull();
  });

  it('отсекает одиночный переходный всплеск атаки после паузы', () => {
    const f = new TunerPitchFilter();
    // Первый кадр — шумный щелчок медиатора на 240 Гц: наружу не выходит.
    expect(f.push(240, 0)).toBeNull();
    // Следующий кадр — настоящая струна E2 (82.5 Гц): не согласуется с 240, ждёт подтверждения.
    expect(f.push(82.5, FRAME)).toBeNull();
    // Второй согласованный кадр E2: фильтр открывается сразу на 82.4 Гц без броска вверх.
    const out = f.push(82.4, FRAME * 2);
    expect(out).not.toBeNull();
    expect(out!).toBeCloseTo(82.4, 1);
  });

  it('плавно сглаживает мелкое дрожание и мгновенно реагирует на смену струны', () => {
    const f = new TunerPitchFilter();
    f.push(82.4, 0);
    const first = f.push(82.4, FRAME);
    expect(first).toBeCloseTo(82.4, 1);

    // Одиночный октавный выброс гасится медианой.
    const afterGlitch = f.push(164.8, FRAME * 2);
    expect(afterGlitch!).toBeCloseTo(82.4, 1);

    // Реальная смена струны на A2 (110 Гц) подхватывается быстро.
    let t = FRAME * 2;
    let out: number | null = null;
    for (let i = 0; i < 4; i++) {
      out = f.push(110, (t += FRAME));
    }
    expect(out!).toBeCloseTo(110, 1);
  });
});

describe('SteadyPitchGate (#29)', () => {
  const FRAME = 33; // ~30 кадров в секунду
  const cents = (f: number, c: number) => f * Math.pow(2, c / 1200);

  /** Подаёт ровный тон и возвращает последний выход ворот и момент первого открытия. */
  function feed(gate: SteadyPitchGate, freq: number | ((i: number) => number), from: number, frames: number) {
    let out: number | null = null;
    let firstOpenAt: number | null = null;
    for (let i = 0; i < frames; i++) {
      const t = from + i * FRAME;
      out = gate.push(typeof freq === 'number' ? freq : freq(i), t);
      if (out !== null && firstOpenAt === null) firstOpenAt = t;
    }
    return { out, firstOpenAt, end: from + frames * FRAME };
  }

  it('пропускает ровный тон только после удержания', () => {
    const gate = new SteadyPitchGate();
    const { out, firstOpenAt } = feed(gate, 110, 0, 20);
    expect(firstOpenAt).not.toBeNull();
    expect(firstOpenAt!).toBeGreaterThanOrEqual(STEADY_HOLD_MS);
    expect(out).toBeCloseTo(110, 6);
  });

  it('не пропускает переходные кадры на смене ноты', () => {
    const gate = new SteadyPitchGate();
    const a = feed(gate, 110, 0, 20);
    // Три кадра смеси двух нот, затем новая нота. Наружу не выходит ни одно
    // переходное значение: ворота закрыты или ещё отдают точную старую ноту.
    const mixed = [112, 125, 140];
    for (let i = 0; i < mixed.length; i++) {
      const out = gate.push(mixed[i], a.end + i * FRAME);
      if (out !== null) expect(out).toBeCloseTo(110, 6);
    }
    const b = feed(gate, 146.83, a.end + mixed.length * FRAME, 20);
    expect(b.out).toBeCloseTo(146.83, 6);
    expect(b.firstOpenAt! - a.end).toBeGreaterThanOrEqual(STEADY_HOLD_MS);
  });

  it('не пропускает дрейф затухания', () => {
    const gate = new SteadyPitchGate();
    const a = feed(gate, 110, 0, 20);
    // Затухание: тон уползает вверх на 2¢ за кадр — до +16¢.
    const tail = feed(gate, i => cents(110, 2 * (i + 1)), a.end, 8);
    // Ворота либо закрыты, либо отдают значение в пределах допуска от ровного тона.
    if (tail.out !== null) {
      expect(Math.abs(1200 * Math.log2(tail.out / 110))).toBeLessThanOrEqual(STEADY_TOLERANCE_CENTS);
    }
    for (let i = 3; i < 8; i++) {
      // Дальше половины затухания ворота уже закрыты.
      expect(gate.push(cents(110, 2 * (i + 9)), tail.end + i * FRAME)).toBeNull();
    }
  });

  it('одиночный выброс октавы не закрывает ворота', () => {
    const gate = new SteadyPitchGate();
    const a = feed(gate, 110, 0, 20);
    expect(gate.push(220, a.end)).toBeCloseTo(110, 6);
    expect(gate.push(110, a.end + FRAME)).toBeCloseTo(110, 6);
  });

  it('пауза начинает отсчёт заново', () => {
    const gate = new SteadyPitchGate();
    const a = feed(gate, 110, 0, 20);
    expect(gate.push(110, a.end + MAX_FRAME_GAP_MS + 50)).toBeNull();
  });

  it('reset закрывает ворота', () => {
    const gate = new SteadyPitchGate();
    const a = feed(gate, 110, 0, 20);
    gate.reset();
    expect(gate.push(110, a.end)).toBeNull();
  });
});
