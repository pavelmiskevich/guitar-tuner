import { expect, it } from 'vitest';
import { formatNoteName } from '../src/domain/notes';

it('различает си-бемоль и си в доступных системах нотации', () => {
  expect(formatNoteName('A#')).toBe('A#');
  expect(formatNoteName('B', 'english')).toBe('B');
  expect(formatNoteName('A#', 'german')).toBe('B');
  expect(formatNoteName('B', 'german')).toBe('H');
  expect(formatNoteName('A#', 'solfege')).toBe('Ля♯');
  expect(formatNoteName('B', 'solfege')).toBe('Си');
});
