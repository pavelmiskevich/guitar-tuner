import { describe, it, expect } from 'vitest';
import { parseNumberSetting, parseEnumSetting } from '../src/domain/storage';
import { isValidTuning } from '../src/domain/customTunings';
import { DEFAULT_TUNING, TUNING_PRESETS, findClosestString } from '../src/domain/tunings';
import { midiToFrequency } from '../src/domain/notes';

const A4 = { fallback: 440, min: 415, max: 466 };

describe('Настройки из localStorage: числа', () => {
  it('принимает корректное значение в границах', () => {
    expect(parseNumberSetting('432', A4)).toBe(432);
    expect(parseNumberSetting('415', A4)).toBe(415);
    expect(parseNumberSetting('466', A4)).toBe(466);
  });

  it('возвращает значение по умолчанию для мусора', () => {
    expect(parseNumberSetting('abc', A4)).toBe(440);
    expect(parseNumberSetting('', A4)).toBe(440);
    expect(parseNumberSetting('   ', A4)).toBe(440);
    expect(parseNumberSetting(null, A4)).toBe(440);
    expect(parseNumberSetting('NaN', A4)).toBe(440);
    expect(parseNumberSetting('Infinity', A4)).toBe(440);
  });

  it('отбрасывает значения вне допустимого диапазона', () => {
    expect(parseNumberSetting('0', A4)).toBe(440);
    expect(parseNumberSetting('-440', A4)).toBe(440);
    expect(parseNumberSetting('100000', A4)).toBe(440);
  });
});

describe('Настройки из localStorage: перечисления', () => {
  const systems = ['english', 'german', 'solfege'] as const;

  it('принимает известное значение', () => {
    expect(parseEnumSetting('german', systems, 'english')).toBe('german');
  });

  it('заменяет неизвестное значение на значение по умолчанию', () => {
    expect(parseEnumSetting('klingon', systems, 'english')).toBe('english');
    expect(parseEnumSetting(null, systems, 'english')).toBe('english');
  });
});

describe('Подбор ближайшей струны', () => {
  const bass5 = TUNING_PRESETS.find(t => t.id === 'bass-5')!;

  it('находит струну, когда играют точно её ноту', () => {
    for (const str of DEFAULT_TUNING.strings) {
      const freq = midiToFrequency(str.open.midi, 440);
      expect(findClosestString(freq, DEFAULT_TUNING.strings).open.midi).toBe(str.open.midi);
    }
  });

  it('меряет расстояние в центах, а не в герцах', () => {
    // 260 центов выше B0 (30.87 Гц) — по слуху ближе к E1 (осталось 240 центов),
    // но в герцах ближе к B0 (4.99 Гц против 5.34). Логарифмическая мера решает верно.
    const freq = midiToFrequency(23, 440) * Math.pow(2, 260 / 1200);

    expect(findClosestString(freq, bass5.strings).open.midi).toBe(28);
  });

  it('учитывает эталон A4', () => {
    const e2at432 = midiToFrequency(40, 432);
    expect(findClosestString(e2at432, DEFAULT_TUNING.strings, 432).open.midi).toBe(40);
  });
});

describe('Настройки из localStorage: строи', () => {
  it('признаёт корректный строй', () => {
    expect(isValidTuning(DEFAULT_TUNING)).toBe(true);
    expect(isValidTuning(JSON.parse(JSON.stringify(DEFAULT_TUNING)))).toBe(true);
  });

  it('отвергает повреждённые записи', () => {
    expect(isValidTuning(null)).toBe(false);
    expect(isValidTuning('standard-e')).toBe(false);
    expect(isValidTuning({})).toBe(false);
    expect(isValidTuning({ id: 'x', name: 'X' })).toBe(false);
    expect(isValidTuning({ id: 'x', name: 'X', strings: [] })).toBe(false);
    expect(isValidTuning({ id: 'x', name: 'X', strings: [{ index: 1 }] })).toBe(false);
    expect(isValidTuning({ id: 'x', name: 'X', strings: [{ open: { midi: 'сорок' } }] })).toBe(false);
    expect(isValidTuning({ id: '', name: 'X', strings: [{ open: { midi: 40 } }] })).toBe(false);
  });

  it('проверяет инструмент, имя ноты и диапазон MIDI, как разбор ссылки', () => {
    const base = JSON.parse(JSON.stringify(DEFAULT_TUNING));
    expect(isValidTuning({ ...base, instrument: undefined })).toBe(false);
    expect(isValidTuning({ ...base, instrument: 'piano' })).toBe(false);

    // Менять только open первой струны, не трогая число струн: иначе строка
    // отпадает по числу струн (#124) вместо проверяемой причины.
    const withString = (open: unknown) => ({
      ...base,
      strings: base.strings.map((s: Record<string, unknown>, i: number) => (i === 0 ? { ...s, open } : s)),
    });
    expect(isValidTuning(withString({ midi: 40, name: 'E', octave: 2 }))).toBe(true);
    expect(isValidTuning(withString({ midi: 40, octave: 2 }))).toBe(false);
    expect(isValidTuning(withString({ midi: 40, name: 'H', octave: 2 }))).toBe(false);
    expect(isValidTuning(withString({ midi: 40, name: 'E' }))).toBe(false);
    expect(isValidTuning(withString({ midi: 5, name: 'F', octave: -1 }))).toBe(false);
    expect(isValidTuning(withString({ midi: 120, name: 'C', octave: 9 }))).toBe(false);
    expect(isValidTuning(withString({ midi: 40.5, name: 'E', octave: 2 }))).toBe(false);
  });
});

describe('Валидация пользовательских строёв (#124)', () => {
  const base = JSON.parse(JSON.stringify(DEFAULT_TUNING));

  it('требует не менее 4 струн, как разбор ссылки и генератор в настройках', () => {
    for (const n of [1, 2, 3]) {
      expect(isValidTuning({ ...base, strings: base.strings.slice(0, n) })).toBe(false);
    }
    expect(isValidTuning({ ...base, strings: base.strings.slice(0, 4) })).toBe(true);
  });

  it('требует у каждой струны положительный целый уникальный stringNumber', () => {
    const mapFirst = (fn: (s: Record<string, unknown>) => Record<string, unknown>) => ({
      ...base,
      strings: base.strings.map((s: Record<string, unknown>, i: number) => (i === 0 ? fn(s) : s)),
    });

    // Нет stringNumber вовсе — в UI это `undefined-я струна` и коллизии ключей React.
    expect(isValidTuning(mapFirst(({ stringNumber: _omit, ...rest }) => rest))).toBe(false);
    expect(isValidTuning(mapFirst(s => ({ ...s, stringNumber: 5.5 })))).toBe(false);
    expect(isValidTuning(mapFirst(s => ({ ...s, stringNumber: 0 })))).toBe(false);
    expect(isValidTuning(mapFirst(s => ({ ...s, stringNumber: '6' })))).toBe(false);
    // Все струны с одним номером: findIndex по stringNumber всегда возвращает 0-ю.
    expect(isValidTuning({ ...base, strings: base.strings.map((s: Record<string, unknown>) => ({ ...s, stringNumber: 6 })) })).toBe(false);
  });

  it('требует у каждой струны целый index', () => {
    const mapFirst = (fn: (s: Record<string, unknown>) => Record<string, unknown>) => ({
      ...base,
      strings: base.strings.map((s: Record<string, unknown>, i: number) => (i === 0 ? fn(s) : s)),
    });
    expect(isValidTuning(mapFirst(({ index: _omit, ...rest }) => rest))).toBe(false);
    expect(isValidTuning(mapFirst(s => ({ ...s, index: 1.5 })))).toBe(false);
  });

  it('требует строковый category (обязательное поле Tuning)', () => {
    expect(isValidTuning({ ...base, category: undefined })).toBe(false);
    expect(isValidTuning({ ...base, category: 42 })).toBe(false);
  });

  it('сверяет open.name и open.octave с midiToPitch(open.midi)', () => {
    const withString = (open: unknown) => ({
      ...base,
      strings: base.strings.map((s: Record<string, unknown>, i: number) => (i === 0 ? { ...s, open } : s)),
    });
    // midi 40 — это E2; противоречивые имя/октава ломают подписи и расчёты.
    expect(isValidTuning(withString({ midi: 40, name: 'A', octave: 2 }))).toBe(false);
    expect(isValidTuning(withString({ midi: 40, name: 'E', octave: 3 }))).toBe(false);
    expect(isValidTuning(withString({ midi: 40, name: 'E', octave: 999.5 }))).toBe(false);
  });

  it('признаёт все пресеты — новый валидатор не отсеивает корректные строи', () => {
    for (const tuning of TUNING_PRESETS) {
      expect(isValidTuning(JSON.parse(JSON.stringify(tuning)))).toBe(true);
    }
  });
});
