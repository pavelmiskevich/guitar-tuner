import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import type { Tuning, StringSpec } from '../../domain/tunings';
import { openStringRange } from '../../domain/tunings';
import {
  isOctaveGhostOfActive,
  resolveDisplayedString,
  resolveTuningTarget,
  selectManualStringIndex
} from '../../domain/tunerMode';
import type { NotationSystem } from '../../domain/notes';
import { midiToFrequency, calculateCents, formatNoteName } from '../../domain/notes';
import { sharedAudioEngine } from '../../audio/audioEngine';
import type { PitchEstimate } from '../../audio/dsp';
import { DEFAULT_MIN_RMS_DB, TUNER_MIN_RMS_DB } from '../../audio/dsp';
import { playGuitarString } from '../../audio/synth';
import { useMicrophone } from '../../audio/useMicrophone';
import { MicBar, MicErrorBanner } from '../../ui/MicBar';
import { InTuneHold, IN_TUNE_HYSTERESIS_CENTS, TunerPitchFilter } from '../../domain/tuneStability';
import { CentsScale } from './CentsScale';
import { TunerAura } from './TunerAura';
import { SpectrumCanvas } from './SpectrumCanvas';
import { StringChips } from './StringChips';
import type { SoundingState } from './StringChips';
import { DonateCard } from '../donate/DonateCard';
import { LiveRegion } from '../../ui/LiveRegion';
import { useThrottledAnnouncement } from '../../ui/useThrottledAnnouncement';
import { useLatest } from '../../ui/useLatest';
import { useTimeouts } from '../../ui/useTimeouts';
import { tunerAnnouncement } from '../../domain/announcements';
import './tuner.css';
import {
  Volume2,
  CheckCircle2,
  RotateCcw,
  RotateCw,
  Info,
  SlidersHorizontal,
  Compass,
  Lock,
  Music
} from 'lucide-react';

/**
 * Пауза перед автошагом мастера после того, как струна признана настроенной.
 * Вместе с удержанием (IN_TUNE_HOLD_MS) даёт прежние ~1.2 с от входа в допуск.
 */
const AUTO_ADVANCE_AFTER_STABLE_MS = 800;
const SOUND_DECAY_MS = 1200;
/** Как часто скринридер может зачитывать показания тюнера. */
const TUNER_ANNOUNCE_INTERVAL_MS = 1500;
/** Верхняя граница шкалы VU-метра, dBFS (пол — порог тишины тюнера). */
const VU_MAX_DB = -10;

/** Округление до шага отображения: равные значения React не перерисовывает. */
function roundTo(value: number, step: number): number {
  return Math.round(value / step) * step;
}

interface TunerScreenProps {
  tuning: Tuning;
  availableTunings: Tuning[];
  onTuningChange: (tuning: Tuning) => void;
  a4: number;
  notation: NotationSystem;
  inTuneThreshold: number;
  lockedStringIndex: number | null;
  onSelectString: (index: number | null) => void;
}

export const TunerScreen: React.FC<TunerScreenProps> = ({
  tuning,
  availableTunings,
  onTuningChange,
  a4,
  notation,
  inTuneThreshold,
  lockedStringIndex,
  onSelectString
}) => {
  const mic = useMicrophone();
  // На паузе микрофон захвачен, но оценок нет: показания просто не обновляются.
  const isListening = mic.isOn;
  const [measuredFreq, setMeasuredFreq] = useState(0);
  const [targetFreq, setTargetFreq] = useState(0);
  const [cents, setCents] = useState(0);
  const [activeString, setActiveString] = useState<StringSpec | null>(null);
  const [isSoundActive, setIsSoundActive] = useState(false);
  const [isStableTuned, setIsStableTuned] = useState(false);
  const [holdProgress, setHoldProgress] = useState(0);
  const [inputLevelDb, setInputLevelDb] = useState(-100);
  const [isClipping, setIsClipping] = useState(false);
  const [autoAdvance, setAutoAdvance] = useState(false);
  const [tunedStrings, setTunedStrings] = useState<Set<number>>(new Set());
  const [showSpectrum, setShowSpectrum] = useState(false);

  const stableTimerRef = useRef<number | null>(null);
  const smootherRef = useRef(new TunerPitchFilter());
  const holdRef = useRef(new InTuneHold());
  const soundDecayTimerRef = useRef<number | null>(null);
  const activeTrackRef = useRef<StringSpec | null>(null);
  const lastFreqRef = useRef(0);
  // Последний показанный уровень входа: VU-метр обновляется только на заметном
  // изменении, иначе шум в доли децибела перерисовывал весь экран на каждом кадре.
  const shownLevelDbRef = useRef(-100);

  const quietRange = React.useMemo(() => openStringRange(tuning, a4), [tuning, a4]);

  // Хранилище актуальных настроек для обработчика аудиопотока
  const latestConfigRef = useLatest({
    tuning,
    a4,
    quietRange,
    inTuneThreshold,
    lockedStringIndex,
    autoAdvance,
    onSelectString
  });

  // Смена строя или эталона A4 меняет целевые ноты: прежние отметки «настроено»,
  // последняя услышанная струна и её частоты относятся к старым целям и только
  // вводят в заблуждение. Ноты строя входят в ключ — пользовательский строй можно
  // пересохранить с тем же id, но другими струнами.
  const tuningResetKey = `${tuning.id}:${tuning.strings.map(s => s.open.midi).join(',')}@${a4}`;
  const lastResetKeyRef = useRef(tuningResetKey);
  useEffect(() => {
    if (lastResetKeyRef.current === tuningResetKey) return;
    lastResetKeyRef.current = tuningResetKey;

    setTunedStrings(new Set());
    setActiveString(null);
    setMeasuredFreq(0);
    setTargetFreq(0);
    setCents(0);
    setIsStableTuned(false);
    setHoldProgress(0);
    setIsSoundActive(false);
    activeTrackRef.current = null;
    lastFreqRef.current = 0;
    smootherRef.current.reset();
    holdRef.current.reset();
    if (stableTimerRef.current) {
      clearTimeout(stableTimerRef.current);
      stableTimerRef.current = null;
    }
  }, [tuningResetKey]);

  const lockedString = lockedStringIndex !== null ? tuning.strings[lockedStringIndex] ?? null : null;
  const isAutoDetect = lockedString === null;

  // Смена выбранной струны или переключение режима «Автоопределение» сбрасывают
  // прошлые показания сразу в рендере, чтобы цель и нота обновлялись мгновенно (#116).
  const [prevLockedIdx, setPrevLockedIdx] = useState(lockedStringIndex);
  if (prevLockedIdx !== lockedStringIndex) {
    setPrevLockedIdx(lockedStringIndex);
    setActiveString(null);
    setMeasuredFreq(0);
    setTargetFreq(0);
    setCents(0);
    setIsSoundActive(false);
    setIsStableTuned(false);
    setHoldProgress(0);
  }

  useEffect(() => {
    activeTrackRef.current = null;
    lastFreqRef.current = 0;
    smootherRef.current.reset();
    holdRef.current.reset();
    if (stableTimerRef.current) {
      clearTimeout(stableTimerRef.current);
      stableTimerRef.current = null;
    }
    if (soundDecayTimerRef.current) {
      clearTimeout(soundDecayTimerRef.current);
      soundDecayTimerRef.current = null;
    }
  }, [lockedStringIndex]);

  useEffect(() => {
    if (!autoAdvance && stableTimerRef.current) {
      clearTimeout(stableTimerRef.current);
      stableTimerRef.current = null;
    }
  }, [autoAdvance]);

  // Подписка на глобальный AudioEngine
  useEffect(() => {
    sharedAudioEngine.setMinRmsDb(TUNER_MIN_RMS_DB);
    let lastSignalAt = -Infinity;
    const unsubscribe = sharedAudioEngine.subscribe((estimate: PitchEstimate) => {
      // Порог в 1 дБ: на глаз шкала не меняется, а ререндеров становится в разы меньше.
      if (Math.abs(estimate.rms - shownLevelDbRef.current) >= 1) {
        shownLevelDbRef.current = estimate.rms;
        setInputLevelDb(estimate.rms);
      }
      setIsClipping(estimate.isClipping);

      // На тихом входе даже гул и высокие обертоны бывают периодическими.
      // Отсекаем их после определения частоты, до сглаживания и выбора струны.
      const { minFreq, maxFreq } = latestConfigRef.current.quietRange;
      const outsideQuietRange = estimate.rms < DEFAULT_MIN_RMS_DB &&
        (estimate.frequency < minFreq || estimate.frequency > maxFreq);
      const scheduleSoundDecay = () => {
        if (!soundDecayTimerRef.current) {
          soundDecayTimerRef.current = window.setTimeout(() => {
            setIsSoundActive(false);
            setIsStableTuned(false);
            setHoldProgress(0);
            soundDecayTimerRef.current = null;
          }, SOUND_DECAY_MS);
        }
      };

      // Порог чёткости 0.55 отсекает широкополосный щелчок медиатора и стук по корпусу,
      // но не обрывает удержание на обмоточной D3 при лёгком дребезге (#116).
      if (estimate.isSilent || estimate.frequency <= 0 || estimate.clarity < 0.55 || outsideQuietRange) {
        scheduleSoundDecay();
        return;
      }

      const {
        tuning: curTuning,
        a4: curA4,
        inTuneThreshold: curThreshold,
        lockedStringIndex: curLockedIdx,
        autoAdvance: curAutoAdvance
      } = latestConfigRef.current;

      // Октавный хвост продлевает звук, но не показание на экране (#113).
      // После паузы новый щипок оцениваем независимо от прошлой струны.
      const now = performance.now();
      if (now - lastSignalAt >= SOUND_DECAY_MS) {
        activeTrackRef.current = null;
        lastFreqRef.current = 0;
      }
      lastSignalAt = now;
      if (
        curLockedIdx === null &&
        isOctaveGhostOfActive(estimate.frequency, curTuning, curA4, activeTrackRef.current, lastFreqRef.current)
      ) {
        scheduleSoundDecay();
        return;
      }

      // Неподтверждённый призвук не меняет цель и не засчитывается в удержание.
      const freq = smootherRef.current.push(estimate.frequency, now, curLockedIdx === null);
      if (freq === null) {
        scheduleSoundDecay();
        return;
      }

      // Устойчивый звук есть — отменяем затухание
      if (soundDecayTimerRef.current) {
        clearTimeout(soundDecayTimerRef.current);
        soundDecayTimerRef.current = null;
      }
      setIsSoundActive(true);

      // Состояние меняется только сверх отображаемой точности (0,1 Гц, 0,1 цента):
      // дрожание в сотых долях перерисовывало весь экран на каждом кадре (#14).
      setMeasuredFreq(roundTo(freq, 0.1));

      const currentTargetStr = resolveTuningTarget(freq, curTuning, curA4, curLockedIdx);
      activeTrackRef.current = currentTargetStr;
      lastFreqRef.current = freq;
      setActiveString(currentTargetStr);

      const tFreq = midiToFrequency(currentTargetStr.open.midi, curA4);
      setTargetFreq(tFreq);

      const dCents = calculateCents(freq, tFreq);
      setCents(roundTo(dCents, 0.1));

      // Проверка удержания строя с небольшим гистерезисом на выходе (±2¢), чтобы
      // естественные колебания живой струны на границе ±5¢ не обнуляли прогресс (#116).
      const currentIdx = curTuning.strings.findIndex(s => s.stringNumber === currentTargetStr.stringNumber);
      const effectiveThreshold = holdRef.current.isHolding(currentIdx, now)
        ? curThreshold + IN_TUNE_HYSTERESIS_CENTS
        : curThreshold;
      const inTune = Math.abs(dCents) <= effectiveThreshold;
      const hold = holdRef.current.update(currentIdx, inTune, now);
      setIsStableTuned(hold.stable);
      setHoldProgress(roundTo(holdRef.current.getProgress(now), 0.05));

      if (hold.justBecameStable && currentIdx !== -1) {
        setTunedStrings(prev => (prev.has(currentIdx) ? prev : new Set(prev).add(currentIdx)));

        // Один раз на вход в строй: повторный вызов на каждом кадре отменял
        // предыдущий паттерн, и телефон жужжал непрерывно.
        if (typeof navigator !== 'undefined' && navigator.vibrate) {
          navigator.vibrate([35, 50, 35]);
        }
      }

      if (hold.stable && currentIdx !== -1) {
        // Автопереход к следующей струне в режиме мастера
        if (curAutoAdvance && !stableTimerRef.current) {
          stableTimerRef.current = window.setTimeout(() => {
            const latest = latestConfigRef.current;
            if (latest.autoAdvance && currentIdx < latest.tuning.strings.length - 1) {
              latest.onSelectString(currentIdx + 1);
            }
            stableTimerRef.current = null;
          }, AUTO_ADVANCE_AFTER_STABLE_MS);
        }
      } else if (!inTune && stableTimerRef.current) {
        clearTimeout(stableTimerRef.current);
        stableTimerRef.current = null;
      }
    });

    return () => {
      sharedAudioEngine.setMinRmsDb(undefined);
      unsubscribe();
      if (stableTimerRef.current) clearTimeout(stableTimerRef.current);
      if (soundDecayTimerRef.current) clearTimeout(soundDecayTimerRef.current);
    };
  }, [latestConfigRef]);

  const [isPlayingSample, setIsPlayingSample] = useState(false);
  const [isMicSuppressed, setIsMicSuppressed] = useState(false);
  const timeouts = useTimeouts();

  // Микрофон выключили — здесь, с другого экрана или из шапки — или поток
  // оборвался: последние показания больше не относятся к звуку, гасим их
  // синхронно до перерисовки. Сброс в эффекте, а не во время рендера, встаёт
  // в очередь строго после последних кадров audioEngine и не даёт
  // незакоммиченному кадру вернуть старый статус при быстром перезапуске.
  useLayoutEffect(() => {
    if (!isListening) {
      setIsSoundActive(false);
      setIsStableTuned(false);
      setHoldProgress(0);
      setIsMicSuppressed(false);
      setMeasuredFreq(0);
      setInputLevelDb(-100);
      setIsClipping(false);
      shownLevelDbRef.current = -100;
      activeTrackRef.current = null;
      lastFreqRef.current = 0;
      smootherRef.current.reset();
      holdRef.current.reset();
      // Струна засчитана, а мастер ещё не успел шагнуть: остановка или обрыв
      // потока отменяют отложенный автошаг — переключение при выключенном
      // микрофоне бессмысленно (#80).
      if (stableTimerRef.current) {
        clearTimeout(stableTimerRef.current);
        stableTimerRef.current = null;
      }
      if (soundDecayTimerRef.current) {
        clearTimeout(soundDecayTimerRef.current);
        soundDecayTimerRef.current = null;
      }
    }
  }, [isListening]);

  // Обработчики стабильны между кадрами: иначе мемоизированные чипы
  // перерисовывались бы вместе с экраном (#14).
  const playReferenceTone = useCallback((str: StringSpec, brief = false) => {
    const f = midiToFrequency(str.open.midi, a4);
    const { suppressMs } = brief
      ? playGuitarString(f, 0.85, 0.55, 200)
      : playGuitarString(f, 2.8);
    setIsPlayingSample(true);
    timeouts.set(() => setIsPlayingSample(false), brief ? 900 : 1200, 'sample');
    if (suppressMs > 0) {
      setIsMicSuppressed(true);
      timeouts.set(() => setIsMicSuppressed(false), suppressMs, 'suppress');
    }
  }, [a4, timeouts]);

  const handlePlayReference = useCallback((str: StringSpec) => {
    playReferenceTone(str, false);
  }, [playReferenceTone]);

  // Нажатие на чип выключает автоопределение, жёстко фиксирует выбранную струну
  // и сразу воспроизводит её эталонный звук (#116). При включённом микрофоне
  // эталон звучит коротко (~0,85 с вместо 2,8 с), чтобы не пропускать первые щипки.
  const handleChipClick = useCallback((idx: number) => {
    onSelectString(idx);
    const str = tuning.strings[idx];
    if (str) playReferenceTone(str, isListening);
  }, [onSelectString, tuning, playReferenceTone, isListening]);

  const handleAutoDetectChange = (enabled: boolean) => {
    if (enabled) {
      onSelectString(null);
    } else {
      onSelectString(selectManualStringIndex(tuning, activeString));
    }
  };

  const currentTargetStr = resolveDisplayedString(tuning, lockedStringIndex, activeString);
  const currentDisplayNote = currentTargetStr ? currentTargetStr.open : (tuning.strings[0]?.open || { name: 'E', octave: 2, midi: 40 });
  const displayNoteName = formatNoteName(currentDisplayNote.name, notation);
  const displayedTargetFreq = lockedString
    ? midiToFrequency(lockedString.open.midi, a4)
    : targetFreq;

  const handlePlayCurrentNote = () => {
    if (currentTargetStr) {
      handlePlayReference(currentTargetStr);
    } else {
      const f = midiToFrequency(currentDisplayNote.midi, a4);
      playGuitarString(f, 2.8);
      setIsPlayingSample(true);
      timeouts.set(() => setIsPlayingSample(false), 1200, 'sample');
    }
  };

  // Озвучка для скринридера (#11): смысл показаний, не чаще раза в полторы
  // секунды — иначе диктор не успевает договорить.
  const hasPitch = isListening && measuredFreq > 0 && isSoundActive;
  const announcement = useThrottledAnnouncement(
    tunerAnnouncement({
      hasPitch,
      noteLabel: `${displayNoteName}${currentDisplayNote.octave}`,
      cents,
      inTuneThreshold
    }),
    TUNER_ANNOUNCE_INTERVAL_MS
  );

  // Звучащая струна для чипов: меняется при смене струны или пересечении
  // порога, а не на каждом кадре.
  const soundingStringNumber = isSoundActive && activeString ? activeString.stringNumber : null;
  const soundingState: SoundingState | null =
    soundingStringNumber === null
      ? null
      : isStableTuned
        ? 'done'
        : Math.abs(cents) > inTuneThreshold
          ? 'off'
          : 'active';

  // Определение команды действия тюнера (FR-TN-18). Тон задаёт цвет плашки.
  let actionCommandText = lockedString
    ? `Сыграйте ${lockedString.stringNumber}-ю струну`
    : 'Сыграйте струну';
  let actionTone: 'idle' | 'ref' | 'in' | 'near' | 'off' = 'idle';
  let ActionIcon = Music;

  if (isListening && isMicSuppressed) {
    // Пока звучит эталон, микрофон приглушён — честно показываем это, чтобы
    // пользователь не дёргал струну в пустоту (#116).
    actionCommandText = 'Звучит эталон…';
    actionTone = 'ref';
    ActionIcon = Volume2;
  } else if (isListening && measuredFreq > 0 && isSoundActive) {
    if (Math.abs(cents) <= inTuneThreshold || isStableTuned) {
      actionCommandText = isStableTuned ? 'В СТРОЕ ✓' : 'В СТРОЕ';
      actionTone = 'in';
      ActionIcon = CheckCircle2;
    } else if (cents < 0) {
      actionCommandText = cents > -15 ? 'ЧУТЬ ПОДТЯНУТЬ' : 'ПОДТЯНУТЬ';
      actionTone = cents > -15 ? 'near' : 'off';
      ActionIcon = RotateCcw; // Натяжение колка
    } else {
      actionCommandText = cents < 15 ? 'ЧУТЬ ОСЛАБИТЬ' : 'ОСЛАБИТЬ';
      actionTone = cents < 15 ? 'near' : 'off';
      ActionIcon = RotateCw; // Спуск колка
    }
  }

  // Тон крупной ноты: по показаниям, пока микрофон слушает, частота есть и
  // звук не затух в тишину — иначе буква держала бы красный/жёлтый/зелёный
  // после того, как шкала, аура и плашка уже вернулись в нейтральное (#130).
  const noteTone =
    isListening && measuredFreq > 0 && isSoundActive
      ? (Math.abs(cents) <= inTuneThreshold ? 'in' : Math.abs(cents) <= 15 ? 'near' : 'off')
      : null;

  // Заполнение VU-метра и его цвет: перегрузка, громкий сигнал, обычный.
  // Пол шкалы совпадает с порогом тишины тюнера, чтобы фоновый шум не держал
  // полосу постоянно заполненной.
  const vuLevel = `${Math.max(
    0,
    Math.min(100, ((inputLevelDb - TUNER_MIN_RMS_DB) * 100) / (VU_MAX_DB - TUNER_MIN_RMS_DB))
  )}%`;
  const vuFillClass = isClipping
    ? 'tun-vu-fill tun-vu-fill--clip'
    : inputLevelDb > -25
      ? 'tun-vu-fill tun-vu-fill--loud'
      : 'tun-vu-fill';

  return (
    <div className="tun-screen">
      {/* Заголовок и селектор строя */}
      <div className="tun-header">
        <div>
          <span className="eyebrow">Настройка инструмента</span>
          <h2 className="tun-title">{tuning.name}</h2>
        </div>

        <div className="tun-header-actions">
          <select
            value={tuning.id}
            onChange={(e) => {
              const found = availableTunings.find(t => t.id === e.target.value);
              if (found) onTuningChange(found);
            }}
            name="tuning"
            data-testid="tuning-select"
            aria-label="Выбор строя гитары"
            className="tun-select"
          >
            {availableTunings.map(t => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
          </select>
        </div>
      </div>

      {/* Верхний блок микрофона: крупная кнопка ДО включения, компактная плашка ПОСЛЕ включения */}
      <MicBar mic={mic} testIds={{ start: 'mic-toggle', status: 'mic-status', stop: 'mic-stop' }}>
        {/* Компактный VU-индикатор входного уровня */}
        <div aria-hidden="true" className="tun-vu">
          <div className="tun-vu-track">
            <div
              className={vuFillClass}
              data-testid="tuner-vu-fill"
              style={{ '--tun-vu-level': vuLevel } as React.CSSProperties}
            />
          </div>
          {isClipping && <span className="tun-vu-max">MAX!</span>}
        </div>
      </MicBar>

      <LiveRegion text={announcement} testId="tuner-announcement" />


      {/* Ошибки микрофона: отказ в доступе, занятое устройство, обрыв потока */}
      <MicErrorBanner mic={mic} />

      {/* Интерактивные чипы струн (ровная сетка на всю ширину без полосы прокрутки) */}
      <StringChips
        tuning={tuning}
        notation={notation}
        a4={a4}
        lockedStringIndex={lockedStringIndex}
        tunedStrings={tunedStrings}
        soundingStringNumber={soundingStringNumber}
        soundingState={soundingState}
        onChipClick={handleChipClick}
        onPlayReference={handlePlayReference}
      />

      {/* Опции: Автоопределение струны и Мастер настройки */}
      <div className="tun-options">
        <div className="tun-mode-controls">
          <label
            className="tun-flag"
            title="Тюнер сам определяет, какую струну вы играете. Снимите галочку или нажмите на струну выше, чтобы настраивать только её"
          >
            <input
              type="checkbox"
              checked={isAutoDetect}
              onChange={(e) => handleAutoDetectChange(e.target.checked)}
              name="auto-detect"
              data-testid="auto-detect"
              className="tun-flag-input"
            />
            <span>Автоопределение струны</span>
          </label>

          <label
            className="tun-flag"
            title="После настройки струны автоматически переходить к следующей"
          >
            <input
              type="checkbox"
              checked={autoAdvance}
              onChange={(e) => setAutoAdvance(e.target.checked)}
              name="auto-advance"
              data-testid="master-mode"
              className="tun-flag-input"
            />
            <span>Мастер (автошаг)</span>
          </label>
        </div>

        <div
          className={isAutoDetect ? 'tun-mode' : 'tun-mode tun-mode--locked'}
          data-testid="tuner-mode-status"
        >
          {isAutoDetect ? (
            <>
              <Compass size={14} className="tun-mode-icon" aria-hidden="true" />
              <span>Сыграйте любую струну — или нажмите на нужную выше, чтобы настраивать только её</span>
            </>
          ) : (
            <>
              <Lock size={14} className="tun-mode-icon" aria-hidden="true" />
              <span>
                Настраивается {lockedString.stringNumber}-я струна ({displayNoteName}{currentDisplayNote.octave}) — тюнер не переключится на другие
              </span>
            </>
          )}
        </div>
      </div>

      {/* Центральный дисплей тюнера с нотой и аурой */}
      <div className="panel tun-display">
        <TunerAura cents={cents} isActive={isListening && measuredFreq > 0 && isSoundActive} inTuneThreshold={inTuneThreshold} />

        {/* Команда действия (FR-TN-18: Подтянуть / Ослабить / В строе) */}
        <div
          data-testid="tuner-action"
          className={actionTone === 'idle' ? 'tun-action' : `tun-action tun-action--${actionTone}`}
        >
          {actionTone === 'in' && holdProgress > 0 && (
            <span
              aria-hidden="true"
              className="tun-action-progress"
              style={{ '--tun-hold': `${Math.round(holdProgress * 100)}%` } as React.CSSProperties}
            />
          )}
          <ActionIcon size={16} />
          <span>{actionCommandText}</span>
          {isListening && !isMicSuppressed && measuredFreq > 0 && isSoundActive && Math.abs(cents) > inTuneThreshold && !isStableTuned && (
            <span className="mono tun-action-cents">
              ({cents > 0 ? `+${cents.toFixed(0)}` : cents.toFixed(0)}¢)
            </span>
          )}
        </div>

        {/* Крупная интерактивная нота (нажатие воспроизводит эталон) */}
        <button
          type="button"
          onClick={handlePlayCurrentNote}
          className={[
            'tuner-note-interactive tun-note',
            isPlayingSample && 'tuner-note-playing',
            !isSoundActive && !isPlayingSample && 'tun-note--dim'
          ].filter(Boolean).join(' ')}
          data-testid="tuner-note-button"
          aria-label={`${displayNoteName}${currentDisplayNote.octave} — прослушать эталон`}
          title="Нажмите на ноту, чтобы услышать эталонное звучание струны"
        >
          <span
            data-testid="tuner-note"
            className={noteTone ? `tun-note-name tun-note-name--${noteTone}` : 'tun-note-name'}
          >
            {displayNoteName}
          </span>
          <span className="tun-note-octave">
            {currentDisplayNote.octave}
          </span>

          {/* Иконка динамика на ноте */}
          <span aria-hidden="true" className="tun-note-speaker">
            <Volume2 size={13} />
          </span>
        </button>

        {/* Кнопка-подсказка под нотой */}
        <button
          onClick={handlePlayCurrentNote}
          className={`btn btn-ghost btn-sm tun-hint${isPlayingSample ? ' tun-hint--playing' : ''}`}
          title="Воспроизвести эталонный гитарный звук"
        >
          <Volume2 size={12} />
          {isPlayingSample ? 'Звучит эталон струны...' : 'Нажмите на ноту для примера'}
        </button>

        {/* Частоты: измеренная / целевая */}
        <div className={isSoundActive || lockedString !== null ? 'mono tun-freqs' : 'mono tun-freqs tun-freqs--dim'}>
          <span>Измерено: <strong data-testid="tuner-measured" className="tun-freq-value">{measuredFreq > 0 ? `${measuredFreq.toFixed(1)} Гц` : '—'}</strong></span>
          <span>Цель: <strong data-testid="tuner-target" className="tun-freq-value">{displayedTargetFreq > 0 ? `${displayedTargetFreq.toFixed(1)} Гц` : '—'}</strong></span>
        </div>

        {/* Нелинейная шкала центов */}
        <div className="tun-scale-wrap">
          <CentsScale cents={cents} inTuneThreshold={inTuneThreshold} isActive={isListening && measuredFreq > 0 && isSoundActive} />
        </div>
      </div>

      {/* Подсказка FR-TN-20: Подходите к ноте снизу при перетянутой струне */}
      {isListening && isSoundActive && cents > 15 && (
        <div data-testid="master-tip" className="banner tun-tip">
          <Info size={16} color="var(--sig-near)" />
          <div>
            <b>Совет мастера:</b> Ослабьте колок чуть ниже цели и плавно подтяните вверх, чтобы устранить люфт механики колка.
          </div>
        </div>
      )}

      {/* Мини-спектрограмма гармоник (сворачиваемая) */}
      <div className="tun-spectrum">
        <button
          className="btn btn-ghost btn-sm tun-spectrum-toggle"
          onClick={() => setShowSpectrum(!showSpectrum)}
          aria-expanded={showSpectrum}
          data-testid="spectrum-toggle"
        >
          <SlidersHorizontal size={13} /> {showSpectrum ? 'Скрыть спектр гармоник' : 'Показать спектр гармоник'}
        </button>

        {showSpectrum && (
          <div className="panel tun-spectrum-panel" aria-hidden="true">
            <SpectrumCanvas dimmed={!isListening} />
          </div>
        )}
      </div>

      {/* Заметный блок «Поддержать автора & развитие проекта» */}
      <DonateCard />
    </div>
  );
};
