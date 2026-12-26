/**
 * Пользовательские строи в localStorage: проверка формы записи, чтение,
 * сохранение и удаление.
 *
 * Раньше это жило в `tunings.ts` рядом с данными пресетов, а проверка
 * `isValidTuning` — в `storage.ts`, который ради неё импортировал тип из
 * `tunings.ts`: два доменных модуля зависели друг от друга (#16). Теперь
 * `tunings.ts` — только данные и расчёты, `storage.ts` — только общий доступ
 * к хранилищу, а связывает их этот модуль.
 */
import type { Tuning } from './tunings';
import { midiToPitch } from './notes';
import { INSTRUMENT_TYPES, MAX_STRING_MIDI, MIN_STRING_MIDI, STORAGE_KEYS, tryReadSetting, writeSetting } from './storage';

/**
 * Проверка формы сохранённого строя: одна битая запись не должна ронять приложение.
 * Кроме формы сверяем инварианты грифа (#124): число струн (FretboardSVG делит
 * на numStrings-1), уникальные целые stringNumber (ключи React и поиск «В строе»)
 * и согласованность open.name/open.octave с midiToPitch(open.midi).
 */
export function isValidTuning(value: unknown): value is Tuning {
  if (typeof value !== 'object' || value === null) return false;
  const t = value as Record<string, unknown>;

  if (typeof t.id !== 'string' || t.id === '') return false;
  if (typeof t.name !== 'string') return false;
  if (typeof t.category !== 'string') return false;
  if (typeof t.instrument !== 'string' || !(INSTRUMENT_TYPES as readonly string[]).includes(t.instrument)) return false;
  // Тот же минимум 4 струны, что при разборе строя из ссылки (domain/deepLink)
  // и в генераторе настроек; меньше — деление на ноль в координатах грифа.
  if (!Array.isArray(t.strings) || t.strings.length < 4 || t.strings.length > 12) return false;

  const stringNumbers = new Set<number>();
  // Те же границы MIDI, что при разборе строя из ссылки (domain/deepLink).
  return t.strings.every(s => {
    if (typeof s !== 'object' || s === null) return false;
    const str = s as Record<string, unknown>;
    if (typeof str.index !== 'number' || !Number.isInteger(str.index) || str.index < 1) return false;
    const number = str.stringNumber;
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || stringNumbers.has(number)) return false;
    stringNumbers.add(number);

    const open = str.open as Record<string, unknown> | undefined;
    if (typeof open !== 'object' || open === null) return false;
    if (
      typeof open.midi !== 'number' ||
      !Number.isInteger(open.midi) ||
      open.midi < MIN_STRING_MIDI ||
      open.midi > MAX_STRING_MIDI ||
      typeof open.name !== 'string' ||
      typeof open.octave !== 'number' ||
      !Number.isInteger(open.octave)
    ) return false;
    // Противоречивые имя/октава (например midi 40 при имени 'A') доходят до UI
    // и расчётов — сверяем их с midi, как их создаёт midiToPitch.
    const expected = midiToPitch(open.midi);
    return open.name === expected.name && open.octave === expected.octave;
  });
}

/** Только отсутствие ключа даёт пустой список. При сбое запрещаем перезапись (#104). */
function readCustomTunings(): unknown[] | null {
  const raw = tryReadSetting(STORAGE_KEYS.customTunings);
  if (raw === undefined) return null;
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function loadSavedCustomTunings(): Tuning[] {
  return readCustomTunings()?.filter(isValidTuning) ?? [];
}

function updateCustomTuning(id: string, replacement?: Tuning): boolean {
  const current = readCustomTunings();
  if (current === null) return false;
  // Нераспознанные записи не показываем, но и не удаляем при изменении другого строя.
  const next = current.filter(t => !isValidTuning(t) || t.id !== id);
  if (replacement) next.push(replacement);
  return writeSetting(STORAGE_KEYS.customTunings, JSON.stringify(next));
}

export function saveCustomTuning(tuning: Tuning): boolean {
  return updateCustomTuning(tuning.id, tuning);
}

export function deleteCustomTuning(tuningId: string): boolean {
  return updateCustomTuning(tuningId);
}
