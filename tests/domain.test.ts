import { describe, it, expect } from 'vitest';
import { midiToFrequency, calculateCents, formatNoteName, NOTE_NAMES } from '../src/domain/notes';
import { calculateFretDistance, getFretNote, physicalFret, fretFromCapo } from '../src/domain/fretboard';
import { DEFAULT_TUNING, createStringsFromMidi } from '../src/domain/tunings';
import { getScaleNotes } from '../src/domain/scales';
import { COMMON_VOICINGS, detectChordFromFrets, getTriadVoicings, getVoicingExpectedPitches } from '../src/domain/chords';

describe('Domain: Notes & Math Formulas', () => {
  it('should compute exact note frequencies: f(m) = A4 * 2^((m-69)/12)', () => {
    expect(midiToFrequency(69, 440)).toBeCloseTo(440.0, 3);
    expect(midiToFrequency(40, 440)).toBeCloseTo(82.407, 3); // E2
    expect(midiToFrequency(45, 440)).toBeCloseTo(110.0, 3);  // A2
    expect(midiToFrequency(50, 440)).toBeCloseTo(146.832, 3);// D3
    expect(midiToFrequency(55, 440)).toBeCloseTo(195.998, 3);// G3
    expect(midiToFrequency(59, 440)).toBeCloseTo(246.942, 3);// B3
    expect(midiToFrequency(64, 440)).toBeCloseTo(329.628, 3);// E4
  });

  it('should support non-standard A4 reference (e.g. 432 Hz)', () => {
    expect(midiToFrequency(69, 432)).toBeCloseTo(432.0, 3);
    expect(midiToFrequency(45, 432)).toBeCloseTo(108.0, 3);
  });

  it('should calculate cents difference accurately', () => {
    const fTarget = 440.0;
    const fUp100Cents = 440.0 * Math.pow(2, 100 / 1200); // 1 semitone up
    expect(calculateCents(fUp100Cents, fTarget)).toBeCloseTo(100.0, 2);

    const fDown50Cents = 440.0 * Math.pow(2, -50 / 1200);
    expect(calculateCents(fDown50Cents, fTarget)).toBeCloseTo(-50.0, 2);
  });

  it('should map note notation correctly (English, German, Solfege)', () => {
    expect(formatNoteName('B', 'english')).toBe('B');
    expect(formatNoteName('B', 'german')).toBe('H');
    expect(formatNoteName('A#', 'german')).toBe('B');
    expect(formatNoteName('C', 'solfege')).toBe('До');
    expect(formatNoteName('F#', 'solfege')).toBe('Фа♯');
  });
});

describe('Domain: Fretboard Geometry: d(n) = L * (1 - 2^(-n/12))', () => {
  it('should calculate precise fret positions', () => {
    const scaleLength = 648; // mm (Fender scale)
    expect(calculateFretDistance(0, scaleLength)).toBe(0);
    // 12th fret should be exactly at half scale length
    expect(calculateFretDistance(12, scaleLength)).toBeCloseTo(scaleLength / 2, 2);
  });

  it('should resolve note on string with capo', () => {
    // 6-я струна (E2), 3-й лад без капо -> G2
    const note1 = getFretNote(0, 3, DEFAULT_TUNING, null);
    expect(note1.name).toBe('G');
    expect(note1.octave).toBe(2);

    // 6-я струна с капо на 2-м ладу + 3-й лад -> A2
    const noteCapo = getFretNote(0, 3, DEFAULT_TUNING, 2);
    expect(noteCapo.name).toBe('A');
    expect(noteCapo.octave).toBe(2);
  });

  it('переводит лады от каподастра в физические и обратно (#26)', () => {
    // Без каподастра шкалы совпадают.
    expect(physicalFret(3, null)).toBe(3);
    expect(fretFromCapo(3, null)).toBe(3);

    // Капо на 2-м ладу: «открытая» струна стоит на 2-м ладу, форма Am — x.2.4.4.3.2.
    expect([0, 2, 2, 1, 0].map(f => physicalFret(f, 2))).toEqual([2, 4, 4, 3, 2]);
    expect(fretFromCapo(2, 2)).toBe(0);
    expect(fretFromCapo(5, 2)).toBe(3);

    // Лады за каподастром не играются.
    expect(fretFromCapo(0, 2)).toBeNull();
    expect(fretFromCapo(1, 2)).toBeNull();
  });

  it('на физическом ладу с каподастром звучит та же нота, что без него (#26)', () => {
    // 6-я струна, физический 3-й лад: G2 и с капо 2, и без него.
    const rel = fretFromCapo(3, 2)!;
    expect(getFretNote(0, rel, DEFAULT_TUNING, 2).name).toBe('G');
    expect(getFretNote(0, rel, DEFAULT_TUNING, 2).octave).toBe(2);
  });
});

describe('Domain: Scales & Chord Identification', () => {
  it('should return correct notes and degrees for A Minor Pentatonic', () => {
    const scale = getScaleNotes('A', 'pentatonic-minor');
    const noteNames = scale.map(s => s.note);
    expect(noteNames).toEqual(['A', 'C', 'D', 'E', 'G']);
    expect(scale[0].isRoot).toBe(true);
    expect(scale[1].degree).toBe('♭3');
  });

  it('should reverse detect chord from fretboard positions', () => {
    // Am chord: x 0 2 2 1 0
    const detectedAm = detectChordFromFrets(['x', 0, 2, 2, 1, 0], DEFAULT_TUNING);
    expect(detectedAm).toBe('Am');

    // C major chord: x 3 2 0 1 0
    const detectedC = detectChordFromFrets(['x', 3, 2, 0, 1, 0], DEFAULT_TUNING);
    expect(detectedC).toBe('C');

    // G major chord: 3 2 0 0 0 3
    const detectedG = detectChordFromFrets([3, 2, 0, 0, 0, 3], DEFAULT_TUNING);
    expect(detectedG).toBe('G');
  });

  it('различает add9 без квинты и доминантсептаккорд 9 (#132)', () => {
    // Cadd9(no5): x 3 2 x 3 0 → ноты C, E, D, септимы Bb нет — не C9
    expect(detectChordFromFrets(['x', 3, 2, 'x', 3, 0], DEFAULT_TUNING)).toBe('Cadd9');
    // Gadd9(no5): 3 2 x x x 5 → ноты G, B, A, септимы F нет — не G9
    expect(detectChordFromFrets([3, 2, 'x', 'x', 'x', 5], DEFAULT_TUNING)).toBe('Gadd9');
  });
});

describe('Domain: Triad voicings for ear training', () => {
  const major = getTriadVoicings('maj');
  const minor = getTriadVoicings('min');

  it('в каждом наборе только трезвучия своего наклонения', () => {
    expect(major.length).toBeGreaterThan(0);
    expect(minor.length).toBeGreaterThan(0);
    expect(major.every(v => v.type === 'maj')).toBe(true);
    expect(minor.every(v => v.type === 'min')).toBe(true);
  });

  it('мажорные септаккорды не попадают в минорный набор', () => {
    const minorIds = minor.map(v => v.id);
    for (const v of COMMON_VOICINGS.filter(c => c.type === 'maj7' || c.type === 'm7')) {
      expect(minorIds).not.toContain(v.id);
    }
  });

  it('мажорный набор включает A, B и F, а не только C/G/D/E', () => {
    const roots = major.map(v => v.root);
    for (const root of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) expect(roots).toContain(root);
  });

  it('звучащие ноты аппликатуры действительно дают заявленное трезвучие', () => {
    for (const [set, third] of [[major, 4], [minor, 3]] as const) {
      for (const v of set) {
        const rootPc = NOTE_NAMES.indexOf(v.root);
        const pcs = new Set(
          getVoicingExpectedPitches(v, DEFAULT_TUNING)
            .filter((p): p is NonNullable<typeof p> => p !== null)
            .map(p => (p.midi - rootPc + 120) % 12)
        );
        expect([...pcs].sort((a, b) => a - b), v.id).toEqual([0, third, 7]);
      }
    }
  });
});

describe('калибры струн по умолчанию (#135)', () => {
  it('не уходят в ноль и в минус на тонких струнах длинных строев', () => {
    // 12 струн: формула 0.050 − i·0.007 на 9–12-й струне давала отрицательные
    // значения — физически невозможный калибр в модели данных.
    const strings = createStringsFromMidi([40, 45, 50, 55, 59, 64, 67, 72, 76, 79, 84, 88]);
    for (const s of strings) {
      expect(s.gauge, `струна ${s.stringNumber}`).toBeGreaterThanOrEqual(0.008);
    }
    // Обычные гитарные струны формулы не касаются — запас только снизу.
    expect(strings[5].gauge).toBeCloseTo(0.050 - 5 * 0.007, 10);
  });
});
