import { describe, it, expect } from 'vitest';
import { applyChordTolerance, calculatePartials, type StringTuningStatus } from '../src/audio/chordAnalyzer';

describe('Polyphonic Chord Analyzer: Inharmonicity & Spectrum', () => {
  it('should calculate inharmonic partials: f_h = h * F0 * sqrt(1 + B * h^2)', () => {
    const f0 = 100.0;
    const b = 0.0001;
    const partials = calculatePartials(f0, b, 4);

    expect(partials).toHaveLength(4);
    // h=1: 1 * 100 * sqrt(1 + 0.0001 * 1) = 100.005
    expect(partials[0]).toBeCloseTo(100.005, 2);
    // h=2: 2 * 100 * sqrt(1 + 0.0001 * 4) = 200.04
    expect(partials[1]).toBeCloseTo(200.04, 2);
    // h=4: 4 * 100 * sqrt(1 + 0.0001 * 16) = 400.32
    expect(partials[3]).toBeCloseTo(400.32, 2);
  });

});

describe('applyChordTolerance (#76)', () => {
  it('меняет оценку только измеренных струн и сохраняет исходные данные', () => {
    const base: StringTuningStatus = {
      stringIndex: 0, targetMidi: 45, targetFreq: 110, measuredFreq: 0, cents: 0,
      status: 'pending', confidence: 'none', usedPartials: 0
    };
    const initial: StringTuningStatus[] = [
      { ...base, status: 'in-tune', measuredFreq: 110.45, cents: 7 },
      { ...base, status: 'in-tune', measuredFreq: 109.55, cents: -7 },
      { ...base, status: 'muted' },
      base,
      { ...base, status: 'unmeasured' }
    ];
    const strict = applyChordTolerance(initial, 3);
    expect(strict.map(s => s.status)).toEqual(['high', 'low', 'muted', 'pending', 'unmeasured']);
    expect(initial[0].status).toBe('in-tune');
    expect(initial[1].status).toBe('in-tune');
    expect(applyChordTolerance(strict, 7)).toEqual(initial);
  });
});
