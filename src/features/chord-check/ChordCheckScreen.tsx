import React, { useState, useEffect, useRef, useMemo } from 'react';
import type { Tuning } from '../../domain/tunings';
import type { NotationSystem } from '../../domain/notes';
import { formatNoteName, midiToPitch } from '../../domain/notes';
import { OPEN_STRINGS_ID, getVoicingsForTuning, voicingLibraryKind } from '../../domain/chords';
import { sharedAudioEngine } from '../../audio/audioEngine';
import { OctavePairCapture } from '../../audio/octavePair';
import type { PitchEstimate } from '../../audio/dsp';
import type { StringTuningStatus } from '../../audio/chordAnalyzer';
import {
  applyChordTolerance,
  initChordStatuses,
  evaluateArpeggioNote,
  analyzeChordStrum,
  chordProgress,
  octavePartners
} from '../../audio/chordAnalyzer';
import { ChordDiagramSVG } from './ChordDiagramSVG';
import { SteadyPitchGate } from '../../domain/tuneStability';
import { StrumCapture, STRUM_FILL_WAIT_MS, STRUM_SETTLE_MS, STRUM_WAIT_MS } from '../../audio/strumCapture';
import { useMicrophone } from '../../audio/useMicrophone';
import { MicBar, MicErrorBanner } from '../../ui/MicBar';
import { ArrowRight, RotateCcw, Play, CheckCircle2 } from 'lucide-react';
import { LiveRegion } from '../../ui/LiveRegion';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { useThrottledAnnouncement } from '../../ui/useThrottledAnnouncement';
import {
  chordStringStatusSpoken,
  chordStringStatusText,
  strumSummaryAnnouncement
} from '../../domain/announcements';
import './chordCheck.css';

/** Сколько после сброса не принимать оценки высоты тона (D-4, см. ignoreEstimatesUntilRef). */
const RESET_SETTLE_MS = 400;
/** Как часто скринридер может зачитывать статусы струн. */
const CHORD_ANNOUNCE_INTERVAL_MS = 1500;

interface ChordCheckScreenProps {
  tuning: Tuning;
  notation: NotationSystem;
  a4: number;
  inTuneThreshold: number;
  onGoTuneString: (stringIndex: number) => void;
}

export const ChordCheckScreen: React.FC<ChordCheckScreenProps> = ({
  tuning,
  notation,
  a4,
  inTuneThreshold,
  onGoTuneString
}) => {
  // Хранится id, а аппликатура берётся из библиотеки, пересчитанной под строй:
  // шестиструнная форма на басе или укулеле давала не тот аккорд (#5).
  const [selectedVoicingId, setSelectedVoicingId] = useState<string>(OPEN_STRINGS_ID);
  const voicings = useMemo(() => getVoicingsForTuning(tuning), [tuning]);
  const hasChordLibrary = voicingLibraryKind(tuning) !== null;
  const selectedVoicing = voicings.find(v => v.id === selectedVoicingId) ?? voicings[0];
  const [analysisMode, setAnalysisMode] = useState<'arpeggio' | 'strum'>('arpeggio');
  const mic = useMicrophone();
  /**
   * Захват удара (#4): ждём удар → пропускаем атаку и пишем окно → анализ.
   * timeout — удара не дождались, кнопку можно нажать снова.
   */
  const [strumPhase, setStrumPhase] = useState<'idle' | 'waiting' | 'recording' | 'timeout'>('idle');
  const [captureProgress, setCaptureProgress] = useState(0);
  const isCapturingStrum = strumPhase === 'waiting' || strumPhase === 'recording';
  const [analysisStatuses, setAnalysisStatuses] = useState<StringTuningStatus[]>(() =>
    initChordStatuses(selectedVoicing, tuning, a4)
  );
  const [lastMatchedIndex, setLastMatchedIndex] = useState<number | null>(null);
  const partners = useMemo(() => octavePartners(selectedVoicing, tuning), [selectedVoicing, tuning]);

  // Актуальные статусы для подписки перебора: вызывать evaluateArpeggioNote
  // внутри апдейтера setAnalysisStatuses нельзя — setLastMatchedIndex в нём
  // становится побочным эффектом апдейтера, а React вправе вызвать апдейтер
  // дважды (#127).
  const analysisStatusesRef = useRef(analysisStatuses);
  useEffect(() => {
    analysisStatusesRef.current = analysisStatuses;
  }, [analysisStatuses]);

  /**
   * До этого момента оценки после сброса игнорируются (D-4).
   *
   * AnalyserNode отдаёт валидные оценки ещё ~100–250 мс после того, как звук
   * стих: его окно анализа промывается новыми сэмплами не мгновенно. При живом
   * микрофоне такая «догоняющая» оценка перезаписывала только что сброшенный
   * статус, и он на мгновение мигал обратно в «В строе».
   */
  const ignoreEstimatesUntilRef = useRef(0);

  /**
   * В статус струны попадает только устоявшийся тон (#29). Раньше каждый кадр
   * перезаписывал статус: смесь нот на смене струны и дрейф затухания уводили
   * уже настроенную струну в «Высоко».
   */
  const steadyGateRef = useRef(new SteadyPitchGate());
  const pairsRef = useRef(new OctavePairCapture());

  /**
   * Отмена запоздалого ответа диалога разрешения (#127): запрос захвата
   * увеличивается при смене аккорда, строя, режима и сбросе — если ответ
   * пришёл после этого, захват удара уже не нужен. Увеличивает подпись
   * ниже (она перезапускается на те же изменения) и resetAnalysis.
   */
  const strumRequestRef = useRef(0);

  // Сброс статусов при смене аккорда или строя
  // Захват удара тоже прерывается: он записан под прежний аккорд. Раньше
  // интервал захвата убивался, а флаг оставался, и кнопка зависала (#4).
  // Сброс — прямо в рендере: эффект успевал показать кадр, где новый аккорд
  // стоит рядом со статусами прежнего. Ворота устойчивого тона сбрасывает
  // подписка ниже — она перезапускается на те же изменения.
  const [statusesFor, setStatusesFor] = useState({ selectedVoicing, tuning, a4 });
  if (
    statusesFor.selectedVoicing !== selectedVoicing ||
    statusesFor.tuning !== tuning ||
    statusesFor.a4 !== a4
  ) {
    setStatusesFor({ selectedVoicing, tuning, a4 });
    setAnalysisStatuses(initChordStatuses(selectedVoicing, tuning, a4));
    setLastMatchedIndex(null);
    setStrumPhase('idle');
    setCaptureProgress(0);
  }

  useEffect(() => {
    strumRequestRef.current += 1;
    const gate = steadyGateRef.current;
    gate.reset();
    const pairs = pairsRef.current;
    pairs.reset();
    const unsubscribe = sharedAudioEngine.subscribe((estimate: PitchEstimate) => {
      if (analysisMode !== 'arpeggio') return;
      const now = performance.now();
      if (now < ignoreEstimatesUntilRef.current) return;
      // Пропущенные кадры (тишина, низкая чёткость) рвут удержание сами:
      // после паузы дольше MAX_FRAME_GAP_MS ворота начинают отсчёт заново.
      if (estimate.isSilent || estimate.frequency <= 0 || estimate.clarity < 0.50) return;
      const steadyFrequency = gate.push(estimate.frequency, now);
      if (steadyFrequency === null) return;

      const res = evaluateArpeggioNote(
        steadyFrequency, selectedVoicing, tuning, analysisStatusesRef.current, inTuneThreshold, a4
      );
      if (res.matchedIndex === null) return;
      const partner = partners.get(res.matchedIndex);
      // Апдейтер здесь не нужен: кадры приходят не чаще кадра, статусы
      // всегда читаем из актуального ref (см. analysisStatusesRef).
      analysisStatusesRef.current = partner === undefined ? res.updatedStatuses : pairs.refine(
        res.updatedStatuses, res.matchedIndex, partner, tuning, inTuneThreshold, now, sharedAudioEngine
      );
      setLastMatchedIndex(res.matchedIndex);
      setAnalysisStatuses(analysisStatusesRef.current);
    });

    return unsubscribe;
  }, [analysisMode, selectedVoicing, tuning, inTuneThreshold, a4, partners]);

  // Захват удара: подписка живёт, пока идёт захват. Таймер нужен, чтобы
  // сдаться по таймауту, даже когда кадры не приходят (вкладка в фоне).
  useEffect(() => {
    if (!isCapturingStrum) return;
    const capture = new StrumCapture(performance.now(), sharedAudioEngine.getCaptureWindowMs());
    let finished = false;
    let fillDeadline: number | null = null;
    let onsetStreamMs: number | null = null;

    const advance = (rmsDb: number | null) => {
      if (finished) return;
      const state = capture.update(rmsDb, performance.now());
      setCaptureProgress(Math.round(state.progress * 100));
      if (state.phase === 'recording') {
        if (onsetStreamMs === null) onsetStreamMs = sharedAudioEngine.getCaptureStreamMs();
        setStrumPhase('recording');
      } else if (state.phase === 'timeout') {
        finished = true;
        setStrumPhase('timeout');
      } else if (state.phase === 'ready') {
        // Часы говорят «окно заполнено», но под нагрузкой устройство отстаёт
        // от реального времени, и удар ещё не лёг в кольцо целиком. Окно
        // считается заполненным, когда в потоке после удара прошло settle +
        // окно; иначе ждём до STRUM_FILL_WAIT_MS, а не молча сбрасываем
        // результат (#74, ревью #107).
        const streamMs = sharedAudioEngine.getCaptureStreamMs();
        const filled =
          streamMs === null || onsetStreamMs === null
            ? true
            : streamMs - onsetStreamMs >= STRUM_SETTLE_MS + sharedAudioEngine.getCaptureWindowMs();
        const captured = filled ? sharedAudioEngine.getRecentSamples() : null;
        if (captured) {
          finished = true;
          const result = analyzeChordStrum(
            captured.samples, captured.sampleRate, selectedVoicing, tuning, inTuneThreshold, a4
          );
          analysisStatusesRef.current = result;
          setAnalysisStatuses(result);
          setStrumPhase('idle');
        } else if (fillDeadline === null) {
          fillDeadline = performance.now() + STRUM_FILL_WAIT_MS;
        } else if (performance.now() >= fillDeadline) {
          finished = true;
          setStrumPhase('idle');
        }
      }
    };

    const unsubscribe = sharedAudioEngine.subscribe((estimate: PitchEstimate) => advance(estimate.rms));
    const timer = window.setInterval(() => advance(null), 250);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
    // Фаза waiting → recording не перезапускает захват: зависимость — только
    // сам факт захвата, а смена аккорда или строя его отменяет выше.
  }, [isCapturingStrum, selectedVoicing, tuning, inTuneThreshold, a4]);

  // Микрофон выключили (здесь, из шапки) или поток оборвался посреди захвата
  // удара: дожидаться незачем — сигнала всё равно не будет.
  // Реагируем на само выключение, а не на «микрофон не включён»: сразу после
  // mic.start() фаза ожидания может прийти раньше, чем обновится mic.isOn.
  const [wasMicOn, setWasMicOn] = useState(mic.isOn);
  if (wasMicOn !== mic.isOn) {
    setWasMicOn(mic.isOn);
    if (!mic.isOn && isCapturingStrum) setStrumPhase('idle');
  }

  /**
   * Захват удара для полифонического анализа (Режим B). Запись начинается не по
   * кнопке, а по самому удару, и длится, пока окно не заполнится звуком (#4).
   */
  const handleStartStrumCapture = async () => {
    const request = ++strumRequestRef.current;
    if (!sharedAudioEngine.isRunning()) {
      // Раньше отказ в доступе уходил только в console.error, и кнопка просто
      // «не нажималась». Теперь причину показывает MicErrorBanner.
      await mic.start();
      // Пока человек отвечал на диалог разрешения, аккорд или режим могли
      // сменить (сброс выше увеличивает счётчик). Поздний ответ включает
      // микрофон — в переборе он полезен, — но захват удара уже не нужен (#127).
      if (request !== strumRequestRef.current) return;
      if (!sharedAudioEngine.isRunning()) return;
    }
    setCaptureProgress(0);
    setStrumPhase('waiting');
  };

  const resetAnalysis = () => {
    strumRequestRef.current += 1;
    // Запас над наблюдавшимися 250 мс: за это время окно анализатора полностью
    // промывается, а для нового щипка пауза всё равно неощутима.
    ignoreEstimatesUntilRef.current = performance.now() + RESET_SETTLE_MS;
    steadyGateRef.current.reset();
    pairsRef.current.reset();
    const initial = initChordStatuses(selectedVoicing, tuning, a4);
    analysisStatusesRef.current = initial;
    setAnalysisStatuses(initial);
    setLastMatchedIndex(null);
    setCaptureProgress(0);
    setStrumPhase('idle');
  };

  const stringStatuses = useMemo(
    () => applyChordTolerance(analysisStatuses, inTuneThreshold),
    [analysisStatuses, inTuneThreshold]
  );
  const { complete: isChordComplete, unmeasured: unmeasuredCount } = chordProgress(stringStatuses);
  // Озвучка для скринридера (#11): итог аккорда, иначе — последняя услышанная
  // струна в переборе или разбор удара.
  const announcementText = (() => {
    if (isChordComplete) return `Аккорд ${selectedVoicing.name} звучит безупречно`;
    if (analysisMode === 'strum') {
      if (strumPhase === 'waiting') return 'Жду удар по струнам';
      if (strumPhase === 'recording') return 'Слушаю удар';
      if (strumPhase === 'timeout') return 'Удар не услышан';
      const analyzed = stringStatuses.some(s => s.status !== 'pending' && s.status !== 'muted');
      return analyzed ? strumSummaryAnnouncement(stringStatuses, tuning.strings.map(s => s.stringNumber)) : '';
    }
    if (lastMatchedIndex === null) return '';
    const status = stringStatuses[lastMatchedIndex];
    const spoken = status ? chordStringStatusSpoken(status) : '';
    const stringNumber = tuning.strings[lastMatchedIndex]?.stringNumber;
    return spoken && stringNumber ? `${stringNumber}-я струна: ${spoken}` : '';
  })();
  const announcement = useThrottledAnnouncement(announcementText, CHORD_ANNOUNCE_INTERVAL_MS);

  return (
    <div className="chk-screen">
      {/* Заголовок */}
      <div className="chk-header">
        <div>
          <span className="eyebrow">Проверка аккорда</span>
          <h2 className="chk-title">Анализ строя в аккорде</h2>
        </div>

        {/* Переключатель режимов: Арпеджио / Один удар */}
        <SegmentedControl
          label="Режим анализа"
          value={analysisMode}
          onChange={(mode) => {
            setAnalysisMode(mode);
            resetAnalysis();
          }}
          options={[
            { value: 'arpeggio', label: 'Режим A: Перебор', testId: 'cc-mode-arpeggio' },
            { value: 'strum', label: 'Режим B: Удар (Спектр)', testId: 'cc-mode-strum' }
          ]}
        />
      </div>

      {/* Верхний блок микрофона: крупная кнопка ДО включения, минимизированный статус ПОСЛЕ */}
      {analysisMode === 'arpeggio' ? (
        <MicBar
          mic={mic}
          startLabel="Включить микрофон (Перебор)"
          activeLabel="Слушаю перебор струн..."
          testIds={{ start: 'cc-mic-toggle', stop: 'cc-mic-toggle' }}
        />
      ) : (
        <button
          className="btn btn-primary chk-strum-btn"
          data-testid="cc-strum-start"
          onClick={handleStartStrumCapture}
          disabled={isCapturingStrum || mic.isRequesting}
        >
          <Play size={18} />{' '}
          {strumPhase === 'waiting'
            ? 'Жду удар по струнам…'
            : strumPhase === 'recording'
              ? `Слушаю струны (${captureProgress}%)...`
              : 'Ударьте по всем струнам'}
        </button>
      )}

      <MicErrorBanner mic={mic} />

      <LiveRegion text={announcement} testId="cc-announcement" />

      {/* Быстрый выбор аккорда */}
      <div className="panel chk-picker">
        <div className="chk-picker-head">
          <span className="eyebrow">Быстрый выбор аккорда</span>
          <button className="btn btn-ghost btn-sm" data-testid="cc-reset" onClick={resetAnalysis} title="Сбросить статус">
            <RotateCcw size={14} /> Сбросить
          </button>
        </div>

        <div className="chk-voicings">
          {voicings.map(v => (
            <button
              key={v.id}
              className={`btn btn-sm ${selectedVoicing.id === v.id ? 'btn-primary' : 'btn-ghost'} chk-voicing`}
              aria-pressed={selectedVoicing.id === v.id}
              data-testid={`cc-voicing-${v.id}`}
              onClick={() => setSelectedVoicingId(v.id)}
              title={v.shape ? `Форма ${v.shape}, пересчитанная под строй` : undefined}
            >
              {v.name}
            </button>
          ))}
        </div>

        {!hasChordLibrary && (
          <span data-testid="cc-no-chords" className="chk-note">
            Для этого строя библиотеки аккордов нет — можно проверить открытые струны.
          </span>
        )}
        {voicings.some(v => v.shape) && (
          <span data-testid="cc-transposed-hint" className="chk-note">
            Аппликатуры пересчитаны под строй: название — то, что звучит на самом деле.
          </span>
        )}
        {analysisMode === 'strum' && (
          <span data-testid="cc-strum-hint" className="chk-note">
            Струну, которая звучит октавой к другой струне аккорда, в ударе отдельно не измерить: все её
            обертоны совпадают с чужими. Такие струны проверьте в тюнере или перебором.
          </span>
        )}
        {partners.size > 0 && analysisMode === 'arpeggio' && (
          <span data-testid="cc-octave-hint" className="chk-note">
            Дайте октавной паре прозвучать около секунды. Если вторая струна не измеряется отдельно,
            проверьте её в тюнере, приглушив соседнюю.
          </span>
        )}
      </div>

      {/* Индикатор захвата удара (Режим B). Баннеры относятся к удару и в
          режиме перебора показывать нечего не должны (#127). */}
      {analysisMode === 'strum' && strumPhase === 'timeout' && (
        <div className="banner warn" data-testid="cc-strum-timeout">
          <div>
            <b>Удар не услышан.</b>
            <span> Нажмите кнопку и в течение {STRUM_WAIT_MS / 1000} секунд ударьте по всем струнам.</span>
          </div>
        </div>
      )}
      {analysisMode === 'strum' && strumPhase === 'waiting' && (
        <div className="panel chk-strum-waiting" data-testid="cc-strum-waiting">
          Ударьте по всем струнам — запись начнётся сама
        </div>
      )}
      {analysisMode === 'strum' && strumPhase === 'recording' && (
        <div className="panel chk-strum-recording">
          <div className="chk-strum-recording-title">
            Слушаю удар по струнам... {captureProgress}%
          </div>
          <div className="chk-progress">
            {/* Ширина — от прогресса захвата, поэтому инлайном. */}
            <div className="chk-progress-fill" style={{ width: `${captureProgress}%` }} />
          </div>
          <span className="chk-note">
            Дайте струнам звенеть, пока полоса не заполнится
          </span>
        </div>
      )}

      {/* Поздравление при успешной проверке всех струн */}
      {isChordComplete && (
        <div className="banner ok chk-complete">
          <div className="chk-complete-body">
            <CheckCircle2 size={20} color="var(--sig-in)" />
            <div>
              <b>Аккорд звучит безупречно!</b>
              <span>Все звучащие струны аккорда {selectedVoicing.name} идеально настроены (погрешность ≤ ±{inTuneThreshold}¢).</span>
              {unmeasuredCount > 0 && (
                <span data-testid="cc-unmeasured-note">
                  {' '}Струны, звучащие октавой к другим ({unmeasuredCount}), отдельно не измерялись — проверьте их в тюнере.
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Сетка: Картинка-схема аккорда + Список струн */}
      <div className="chk-grid">
        {/* Картинка-схема аппликатуры */}
        <ChordDiagramSVG
          voicing={selectedVoicing}
          tuning={tuning}
          notation={notation}
          a4={a4}
        />

        {/* Индикаторы струн аккорда */}
        <div className="chk-strings">
          {tuning.strings.map((str, idx) => {
            const status = stringStatuses[idx];
            const fret = selectedVoicing.frets[idx];
            const isMuted = fret === 'x' || fret === undefined;
            const isSounding = lastMatchedIndex === idx;

            const badgeText = chordStringStatusText(status, isMuted);
            const badgeColor = isMuted
              ? 'var(--ink-700)'
              : status?.status === 'in-tune'
                ? 'var(--sig-in)'
                : status?.status === 'low' || status?.status === 'high'
                  ? 'var(--sig-off)'
                  : 'var(--ink-300)';

            const targetPitch = status && status.targetMidi > 0 ? midiToPitch(status.targetMidi) : str.open;
            const displayTargetName = formatNoteName(targetPitch.name, notation);

            return (
              <div
                key={str.stringNumber}
                data-testid={`cc-string-${str.stringNumber}`}
                className={`chk-string${isSounding ? ' chk-string--sounding' : ''}`}
              >
                {/* Номер струны и лад */}
                <div className="chk-string-info">
                  <span className="mono chk-string-num">
                    {str.stringNumber}
                  </span>

                  <div>
                    <div className="chk-string-target">
                      {displayTargetName}{targetPitch.octave}
                      <span className="chk-string-fret">
                        ({isMuted ? 'глушить' : fret === 0 ? 'открытая' : `лад ${fret}`})
                      </span>
                    </div>
                    {!isMuted && status?.targetFreq ? (
                      <div className="mono chk-string-freq">
                        Цель: {status.targetFreq.toFixed(1)} Гц {status.measuredFreq > 0 ? `| Изм: ${status.measuredFreq.toFixed(1)} Гц` : ''}
                      </div>
                    ) : null}
                  </div>
                </div>

                {/* Статус и кнопка перейти к настройке */}
                <div className="chk-string-actions">
                  {/* Цвет плашки зависит от статуса — передаётся переменной. */}
                  <span
                    data-testid={`cc-status-${str.stringNumber}`}
                    className="chk-badge"
                    style={{ '--chk-badge': badgeColor } as React.CSSProperties}
                  >
                    {badgeText}
                  </span>

                  {!isMuted && status && status.status !== 'in-tune' && (
                    <button
                      className="btn btn-ghost btn-sm chk-tune-btn"
                      data-testid={`cc-tune-${str.stringNumber}`}
                      onClick={() => onGoTuneString(idx)}
                      title={`Перейти в тюнер для ${str.stringNumber}-й струны`}
                    >
                      Настроить <ArrowRight size={11} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
