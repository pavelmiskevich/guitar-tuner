import { describe, expect, it } from 'vitest';
import { DEFAULT_TUNING, TUNING_PRESETS } from '../src/domain/tunings';
import { midiToFrequency } from '../src/domain/notes';
import {
  isOctaveGhostOfActive,
  resolveDisplayedString,
  resolveTuningTarget,
  selectManualStringIndex
} from '../src/domain/tunerMode';

describe('tunerMode — автоопределение и жёсткая фиксация струны (#116)', () => {
  const e2 = DEFAULT_TUNING.strings[0]; // 6-я струна E2 (82.4 Гц)
  const d3 = DEFAULT_TUNING.strings[2]; // 4-я струна D3 (146.8 Гц)
  const g3 = DEFAULT_TUNING.strings[3]; // 3-я струна G3 (196.0 Гц)
  const e4 = DEFAULT_TUNING.strings[5]; // 1-я струна E4 (329.6 Гц)

  describe('resolveTuningTarget', () => {
    it('в режиме автоопределения выбирает ближайшую по высоте струну', () => {
      const target = resolveTuningTarget(midiToFrequency(e4.open.midi, 440), DEFAULT_TUNING, 440, null);
      expect(target.stringNumber).toBe(1);
    });

    it('при выключенном автоопределении строго держит 6-ю струну даже на частоте 1-й (E4)', () => {
      const e4Freq = midiToFrequency(e4.open.midi, 440);
      const target = resolveTuningTarget(e4Freq, DEFAULT_TUNING, 440, 0);
      expect(target.stringNumber).toBe(6);
      expect(target.open.midi).toBe(e2.open.midi);
    });

    it('при выключенном автоопределении держит выбранную струну при сильной расстройке (> 250 центов)', () => {
      // 6-я струна спущена на 7 полутонов вниз (~55 Гц) и задрана на 6 полутонов вверх (~116.5 Гц).
      expect(resolveTuningTarget(55, DEFAULT_TUNING, 440, 0).stringNumber).toBe(6);
      expect(resolveTuningTarget(116.5, DEFAULT_TUNING, 440, 0).stringNumber).toBe(6);
      // 3-я струна G3, хотя частота 330 Гц ровно на 1-й струне E4.
      expect(resolveTuningTarget(329.63, DEFAULT_TUNING, 440, 3).stringNumber).toBe(3);
    });

    it('при выходе индекса за пределы строя безопасно возвращается к ближайшей струне', () => {
      const bass = TUNING_PRESETS.find(t => t.id === 'bass-4')!;
      const target = resolveTuningTarget(midiToFrequency(bass.strings[1].open.midi, 440), bass, 440, 5);
      expect(target.stringNumber).toBe(bass.strings[1].stringNumber);
    });
  });

  describe('resolveDisplayedString', () => {
    it('в ручном режиме всегда показывает выбранную струну, игнорируя прежнюю звучавшую', () => {
      expect(resolveDisplayedString(DEFAULT_TUNING, 5, e2).stringNumber).toBe(1);
      expect(resolveDisplayedString(DEFAULT_TUNING, 0, e4).stringNumber).toBe(6);
    });

    it('в авторежиме показывает последнюю услышанную струну, а до звука — первую в строе', () => {
      expect(resolveDisplayedString(DEFAULT_TUNING, null, g3).stringNumber).toBe(3);
      expect(resolveDisplayedString(DEFAULT_TUNING, null, null).stringNumber).toBe(6);
    });
  });

  describe('selectManualStringIndex', () => {
    it('при выключении автоопределения фиксирует текущую звучавшую струну', () => {
      expect(selectManualStringIndex(DEFAULT_TUNING, d3)).toBe(2);
      expect(selectManualStringIndex(DEFAULT_TUNING, e4)).toBe(5);
    });

    it('если звука ещё не было, начинает с 6-й (первой в списке) струны', () => {
      expect(selectManualStringIndex(DEFAULT_TUNING, null)).toBe(0);
    });

    it('если активная струна не принадлежит текущему строю, возвращает 0', () => {
      const bass = TUNING_PRESETS.find(t => t.id === 'bass-4')!;
      expect(selectManualStringIndex(bass, e2)).toBe(0);
    });
  });

  describe('isOctaveGhostOfActive', () => {
    const a2 = DEFAULT_TUNING.strings[1]; // 5-я струна A2 (110 Гц)
    const b3 = DEFAULT_TUNING.strings[4]; // 2-я струна B3 (246.9 Гц)
    const twelve = TUNING_PRESETS.find(t => t.id === '12-string-std')!;

    it('отсекает октавный хвост 220 Гц у A2, 164.8 Гц у E2 и субоктаву 123.5 Гц у B3', () => {
      expect(isOctaveGhostOfActive(220, DEFAULT_TUNING, 440, a2)).toBe(true);
      expect(isOctaveGhostOfActive(164.8, DEFAULT_TUNING, 440, e2)).toBe(true);
      expect(isOctaveGhostOfActive(123.5, DEFAULT_TUNING, 440, b3)).toBe(true);
    });

    it('отсекает октавный хвост спущенной A2 (105 → 210 Гц), не блокируя G3 (196 Гц)', () => {
      expect(isOctaveGhostOfActive(210, DEFAULT_TUNING, 440, a2, 105)).toBe(true);
      expect(isOctaveGhostOfActive(196, DEFAULT_TUNING, 440, a2, 105)).toBe(false);
    });

    it('не блокирует реальный переход на G3, B3 или октавную пару 12-струнной гитары', () => {
      expect(isOctaveGhostOfActive(196, DEFAULT_TUNING, 440, a2)).toBe(false);
      expect(isOctaveGhostOfActive(246.9, DEFAULT_TUNING, 440, a2)).toBe(false);
      expect(isOctaveGhostOfActive(164.8, twelve, 440, twelve.strings[0])).toBe(false);
      expect(isOctaveGhostOfActive(220, DEFAULT_TUNING, 440, null)).toBe(false);
    });
  });
});
