/**
 * Deep link грифа (FR-FB-18): полное состояние схемы кодируется в URL Hash,
 * чтобы ссылкой можно было поделиться и получатель увидел ровно ту же картинку.
 *
 * Формат: #tab=fretboard&mode=…&root=…&scale=…&voicing=…&frets=…&capo=…&left=1&range=0-15&labels=…&tuning=…
 * Значения по умолчанию не пишутся — ссылка остаётся читаемой.
 */
import type { NoteName } from './notes';
import { NOTE_NAMES } from './notes';
import { SCALES } from './scales';
import { ALL_VOICING_IDS } from './chords';
import type { InstrumentType, Tuning } from './tunings';
import { createStringsFromMidi } from './tunings';
import { INSTRUMENT_TYPES, MAX_STRING_MIDI, MIN_STRING_MIDI } from './storage';

type FretboardViewMode = 'explore' | 'scales' | 'chords';
type LabelMode = 'note' | 'degree';
export type TabId = 'tuner' | 'fretboard' | 'chord-check' | 'metronome' | 'ear-training';

export interface FretboardShareState {
  mode: FretboardViewMode;
  root: NoteName;
  scaleId: string;
  voicingId: string;
  customFrets: (number | 'x')[];
  capo: number | null;
  leftHanded: boolean;
  fretRange: { from: number; to: number };
  labelMode: LabelMode;
  tuning: Tuning;
}

/** Разобранное состояние: присутствуют только те поля, что корректно прочитались. */
export type DecodedFretboardState = Partial<Omit<FretboardShareState, 'tuning'>>;

const TAB_IDS: TabId[] = ['tuner', 'fretboard', 'chord-check', 'metronome', 'ear-training'];
const VIEW_MODES: FretboardViewMode[] = ['explore', 'scales', 'chords'];

const MAX_FRET = 24;
const DEFAULT_FRET_RANGE = { from: 0, to: 15 };

/**
 * Диапазоны ладов, доступные на экране грифа (#129). Селектор «Лады» и разбор
 * ссылки берут этот же список: ссылка не может принести диапазон, который
 * получатель не увидел бы в интерфейсе.
 */
export const FRET_RANGE_PRESETS: { from: number; to: number; label: string }[] = [
  { from: 0, to: 12, label: '0–12 лады' },
  { from: 0, to: 15, label: '0–15 лады' },
  { from: 0, to: 24, label: '0–24 лада (Полный)' },
  { from: 5, to: 12, label: '5–12 лады (Боксы)' },
];

/** Ссылки старого формата всегда несли mode= — по нему узнаём гриф без tab=. */
const LEGACY_FRETBOARD_KEY = 'mode';

function toParams(hash: string): URLSearchParams {
  return new URLSearchParams(hash.replace(/^#/, ''));
}

function parseIntStrict(raw: string | null): number | null {
  if (raw === null || !/^-?\d+$/.test(raw.trim())) return null;
  return Number(raw);
}

export function encodeFretboardHash(state: FretboardShareState): string {
  const params = new URLSearchParams();
  params.set('tab', 'fretboard');
  params.set('mode', state.mode);
  params.set('root', state.root);

  if (state.mode === 'scales') params.set('scale', state.scaleId);
  if (state.mode === 'chords') params.set('voicing', state.voicingId);
  if (state.mode === 'explore' && state.customFrets.some(f => f !== 'x')) {
    params.set('frets', state.customFrets.join('.'));
  }

  if (state.capo !== null) params.set('capo', String(state.capo));
  if (state.leftHanded) params.set('left', '1');
  if (state.fretRange.from !== DEFAULT_FRET_RANGE.from || state.fretRange.to !== DEFAULT_FRET_RANGE.to) {
    params.set('range', `${state.fretRange.from}-${state.fretRange.to}`);
  }
  if (state.labelMode !== 'note') params.set('labels', state.labelMode);

  params.set('tuning', state.tuning.id);
  // Пользовательский строй у получателя не сохранён — передаём сами струны,
  // иначе ноты на его грифе не совпадут с отправленной схемой.
  if (state.tuning.isCustom) {
    params.set('strings', state.tuning.strings.map(s => s.open.midi).join('.'));
    params.set('inst', state.tuning.instrument);
  }

  return params.toString();
}

export function decodeFretboardHash(hash: string): DecodedFretboardState {
  const params = toParams(hash);
  const state: DecodedFretboardState = {};

  const mode = params.get('mode');
  if (mode && (VIEW_MODES as string[]).includes(mode)) state.mode = mode as FretboardViewMode;

  const root = params.get('root');
  if (root && (NOTE_NAMES as string[]).includes(root)) state.root = root as NoteName;

  const scale = params.get('scale');
  if (scale && SCALES.some(s => s.id === scale)) state.scaleId = scale;

  const voicing = params.get('voicing');
  if (voicing && ALL_VOICING_IDS.has(voicing)) state.voicingId = voicing;

  const frets = parseFrets(params.get('frets'));
  if (frets) state.customFrets = frets;

  const range = parseRange(params.get('range'));
  if (range) state.fretRange = range;

  const capoRaw = params.get('capo');
  if (capoRaw === 'none') {
    state.capo = null;
  } else {
    const capo = parseIntStrict(capoRaw);
    // Капо за последним видимым ладом (#129): за ним нет ни одной ячейки —
    // гриф теряет клавиатурную точку входа, а затенение сворачивает к порожку.
    // Такое капо отбрасываем; диапазон до начала остаётся допустим (капо просто
    // не рисуется).
    const toFret = range?.to ?? DEFAULT_FRET_RANGE.to;
    if (capo !== null && capo >= 0 && capo <= toFret) state.capo = capo === 0 ? null : capo;
  }

  const left = params.get('left');
  if (left === '1' || left === '0') state.leftHanded = left === '1';

  const labels = params.get('labels');
  if (labels === 'note' || labels === 'degree') state.labelMode = labels;

  return state;
}

function parseFrets(raw: string | null): (number | 'x')[] | null {
  if (!raw) return null;
  const parts = raw.split('.');
  if (parts.length < 4 || parts.length > 12) return null;

  const frets: (number | 'x')[] = [];
  for (const part of parts) {
    if (part === 'x') {
      frets.push('x');
      continue;
    }
    const fret = parseIntStrict(part);
    if (fret === null || fret < 0 || fret > MAX_FRET) return null;
    frets.push(fret);
  }
  return frets;
}

function parseRange(raw: string | null): { from: number; to: number } | null {
  if (!raw) return null;
  // Строго два сегмента: «0-15-garbage» — некорректный ввод, а не диапазон.
  const parts = raw.split('-');
  if (parts.length !== 2) return null;
  const from = parseIntStrict(parts[0]);
  const to = parseIntStrict(parts[1]);
  if (from === null || to === null) return null;
  // Только диапазоны из списка селектора — иначе ссылка рисует гриф,
  // который нечем показать в интерфейсе (#129).
  const preset = FRET_RANGE_PRESETS.find((p) => p.from === from && p.to === to);
  return preset ? { from: preset.from, to: preset.to } : null;
}

/** Вкладка из ссылки. Ссылки старого формата (без tab=) означают гриф. */
export function parseTabFromHash(hash: string): TabId | null {
  const params = toParams(hash);
  const tab = params.get('tab');
  if (tab && (TAB_IDS as string[]).includes(tab)) return tab as TabId;
  const legacyMode = params.get(LEGACY_FRETBOARD_KEY);
  if (legacyMode && (VIEW_MODES as string[]).includes(legacyMode)) return 'fretboard';
  return null;
}

function parseStrings(raw: string | null): number[] | null {
  if (!raw) return null;
  const parts = raw.split('.');
  if (parts.length < 4 || parts.length > 12) return null;

  const midi: number[] = [];
  for (const part of parts) {
    const note = parseIntStrict(part);
    if (note === null || note < MIN_STRING_MIDI || note > MAX_STRING_MIDI) return null;
    midi.push(note);
  }
  return midi;
}

/** Префикс id строя, собранного из ссылки, — по нему его не спутать с сохранённым. */
const SHARED_TUNING_ID_PREFIX = 'shared-';

/**
 * Строй из ссылки: сперва ищем среди доступных получателю (пресеты + его
 * сохранённые), иначе собираем на лету из переданных струн.
 *
 * Если ссылка несёт струны, найденный по id строй берётся только при
 * совпадении струн: id пользовательских строёв у разных людей могут совпасть,
 * а схема должна звучать так, как у отправителя.
 */
export function resolveSharedTuning(hash: string, availableTunings: Tuning[]): Tuning | null {
  const params = toParams(hash);
  const id = params.get('tuning');
  const midi = parseStrings(params.get('strings'));

  if (id) {
    const known = availableTunings.find(t => t.id === id);
    if (known && (!midi || sameStrings(known, midi))) return known;
  }
  if (!midi) return null;

  const sameAsKnown = availableTunings.find(t => sameStrings(t, midi));
  if (sameAsKnown) return sameAsKnown;

  const instRaw = params.get('inst');
  const instrument = instRaw && (INSTRUMENT_TYPES as readonly string[]).includes(instRaw)
    ? (instRaw as InstrumentType)
    : 'guitar';

  return {
    // id из ссылки не берём: это произвольная строка извне. Собираем свой —
    // детерминированный, чтобы одна и та же ссылка давала один и тот же строй.
    id: `${SHARED_TUNING_ID_PREFIX}${instrument}-${midi.join('-')}`,
    name: 'Строй из ссылки',
    category: 'Из ссылки',
    instrument,
    strings: createStringsFromMidi(midi),
    isCustom: true,
    isEphemeral: true
  };
}

function sameStrings(tuning: Tuning, midi: number[]): boolean {
  return tuning.strings.length === midi.length && tuning.strings.every((s, i) => s.open.midi === midi[i]);
}

/**
 * Адрес с новым хэшем без потери пути и query-строки (`?utm_source=…`):
 * раньше replaceState собирал адрес только из pathname.
 */
export function urlWithHash(location: { pathname: string; search: string }, hash: string): string {
  return `${location.pathname}${location.search}${hash ? `#${hash}` : ''}`;
}

export function buildShareUrl(baseUrl: string, pathname: string, state: FretboardShareState): string {
  const origin = baseUrl.replace(/\/$/, '');
  const path = pathname === '/' ? '/' : pathname;
  return `${origin}${path}#${encodeFretboardHash(state)}`;
}
