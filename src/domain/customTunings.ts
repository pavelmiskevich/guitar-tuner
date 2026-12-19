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
import { NOTE_NAMES } from './notes';
import { INSTRUMENT_TYPES, MAX_STRING_MIDI, MIN_STRING_MIDI, STORAGE_KEYS, tryReadSetting, writeSetting } from './storage';

/** Проверка формы сохранённого строя: одна битая запись не должна ронять приложение. */
export function isValidTuning(value: unknown): value is Tuning {
  if (typeof value !== 'object' || value === null) return false;
  const t = value as Record<string, unknown>;

  if (typeof t.id !== 'string' || t.id === '') return false;
  if (typeof t.name !== 'string') return false;
  if (typeof t.instrument !== 'string' || !(INSTRUMENT_TYPES as readonly string[]).includes(t.instrument)) return false;
  if (!Array.isArray(t.strings) || t.strings.length < 1 || t.strings.length > 12) return false;

  // Те же границы, что при разборе строя из ссылки (domain/deepLink).
  return t.strings.every(s => {
    if (typeof s !== 'object' || s === null) return false;
    const str = s as Record<string, unknown>;
    const open = str.open as Record<string, unknown> | undefined;
    if (typeof open !== 'object' || open === null) return false;
    return (
      typeof open.midi === 'number' &&
      Number.isInteger(open.midi) &&
      open.midi >= MIN_STRING_MIDI &&
      open.midi <= MAX_STRING_MIDI &&
      typeof open.name === 'string' &&
      (NOTE_NAMES as string[]).includes(open.name) &&
      typeof open.octave === 'number' &&
      Number.isFinite(open.octave)
    );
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
