import React, { useState, useEffect, useCallback, useRef } from 'react';
import type { Tuning } from '../../domain/tunings';
import type { NotationSystem } from '../../domain/notes';
import { formatNoteName, midiToFrequency, frequencyToMidi, midiToPitch, calculateCents } from '../../domain/notes';
import { sharedAudioEngine } from '../../audio/audioEngine';
import type { PitchEstimate } from '../../audio/dsp';
import { playGuitarString, type PlayedNote } from '../../audio/synth';
import { useMicrophone } from '../../audio/useMicrophone';
import { MicErrorBanner } from '../../ui/MicBar';
import {
  Volume2,
  Trophy,
  Flame,
  Award,
  Sparkles,
  HelpCircle,
  Play
} from 'lucide-react';
import { STORAGE_KEYS, readNumberSetting, writeSetting } from '../../domain/storage';
import { LiveRegion } from '../../ui/LiveRegion';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { useLatest } from '../../ui/useLatest';
import { useTimeouts } from '../../ui/useTimeouts';
import type { EarGameMode, EarQuestion } from '../../domain/earTraining';
import { generateEarQuestion } from '../../domain/earTraining';
import './earTraining.css';

interface EarTrainingScreenProps {
  tuning: Tuning;
  notation: NotationSystem;
  a4: number;
}

type AnswerMode = 'buttons' | 'guitar';

/** Пауза перед автопереходом: хватает прочитать разбор, но не заставляет ждать. */
const AUTO_NEXT_MS = 3000;
/** Насколько близко сыгранная нота должна лечь к струне, чтобы считаться ею. */
const STRING_MATCH_CENTS = 120;
/** Сколько тишины считать паузой между щипками. */
const SILENCE_BEFORE_PLUCK_MS = 250;

export const EarTrainingScreen: React.FC<EarTrainingScreenProps> = ({
  tuning,
  notation,
  a4
}) => {
  const [gameMode, setGameMode] = useState<EarGameMode>('note');
  const [score, setScore] = useState(0);
  const [totalAttempts, setTotalAttempts] = useState(0);
  const [streak, setStreak] = useState(0);
  // Через readNumberSetting: мусор в хранилище давал NaN, и рекорд больше не обновлялся.
  const [bestStreak, setBestStreak] = useState(
    () => Math.floor(readNumberSetting(STORAGE_KEYS.earBestStreak, { fallback: 0, min: 0, max: 1_000_000 }))
  );
  const [selectedOption, setSelectedOption] = useState<number | null>(null);
  const [isAnswered, setIsAnswered] = useState(false);
  const [question, setQuestion] = useState<EarQuestion | null>(null);
  const [isPlayingSound, setIsPlayingSound] = useState(false);
  const [answerMode, setAnswerMode] = useState<AnswerMode>('buttons');
  const mic = useMicrophone();
  // Ошибку микрофона показываем, только если её вызвал этот экран: тому, кто
  // отвечает кнопками, чужой обрыв на тюнере не интересен.
  const [guitarRequested, setGuitarRequested] = useState(false);

  const timeouts = useTimeouts();

  // Источники звука текущего вопроса: снять неотстрелявшие таймеры мало —
  // уже запущенную ноту нужно оборвать при замене вопроса, повторе и уходе
  // с экрана, иначе она доспевает поверх нового звука (#86).
  const activeNotesRef = useRef<PlayedNote[]>([]);
  const playNote = useCallback((freq: number, durationSec: number) => {
    activeNotesRef.current.push(playGuitarString(freq, durationSec));
  }, []);
  const stopActiveNotes = useCallback(() => {
    activeNotesRef.current.forEach((note) => note.stop());
    activeNotesRef.current = [];
  }, []);

  // Следующий ответ принимаем только после нового щипка: иначе непрерывно
  // звучащая струна отвечала бы снова сразу после автоперехода к следующему вопросу.
  const awaitingPluckRef = useRef(false);
  /** Когда в последний раз слышали звук: блокировку снимает устойчивая пауза. */
  const lastSoundAtRef = useRef(0);

  // Воспроизведение звука текущего вопроса
  const playCurrentSound = useCallback((notes: { freq: number; delay: number }[]) => {
    // Ни повтор, ни автозапуск нового вопроса не должны наслаиваться на ещё
    // звучащее: снимаем отложенные ноты и обрываем запущенные (#86).
    timeouts.clearAll();
    stopActiveNotes();
    setIsPlayingSound(true);
    let maxDelay = 0;
    notes.forEach(({ freq, delay }) => {
      maxDelay = Math.max(maxDelay, delay);
      timeouts.set(() => {
        playNote(freq, 2.2);
      }, delay);
    });

    timeouts.set(() => {
      setIsPlayingSound(false);
    }, maxDelay + 500);
  }, [timeouts, stopActiveNotes, playNote]);

  // Новый вопрос в текущем режиме; сам генератор — в domain/earTraining.ts.
  const generateNewQuestion = useCallback(() => {
    timeouts.clearAll();
    stopActiveNotes();
    setIsPlayingSound(false);
    setIsAnswered(false);
    setSelectedOption(null);
    const q = generateEarQuestion(gameMode, tuning, notation, a4);
    setQuestion(q);
    timeouts.set(() => playCurrentSound(q.notesToPlay), 150);
  }, [gameMode, tuning, notation, a4, playCurrentSound, stopActiveNotes, timeouts]);

  // Уход с экрана: звучащий вопрос обязан замолчать вместе с ним (#86).
  useEffect(
    () => () => {
      stopActiveNotes();
    },
    [stopActiveNotes],
  );

  // Запуск игры при смене режима
  useEffect(() => {
    // Вопрос случайный и сразу ставит в очередь свой звук — это действие, а не
    // вычисление из пропсов: в рендере ему не место.
    // oxlint-disable-next-line react/set-state-in-effect
    generateNewQuestion();
  }, [generateNewQuestion]);

  const handleSelectOption = (index: number) => {
    if (isAnswered || !question) return;

    setSelectedOption(index);
    setIsAnswered(true);
    setTotalAttempts(prev => prev + 1);

    const isCorrect = question.correctIndices.includes(index);
    if (isCorrect) {
      setScore(prev => prev + 1);
      const newStreak = streak + 1;
      setStreak(newStreak);
      if (newStreak > bestStreak) {
        setBestStreak(newStreak);
        writeSetting(STORAGE_KEYS.earBestStreak, String(newStreak));
      }
      // Победный звук (пентатоника вверх)
      timeouts.set(() => {
        playNote(523.25, 0.4); // C5
        timeouts.set(() => playNote(659.25, 0.4), 80); // E5
        timeouts.set(() => playNote(783.99, 0.8), 160); // G5
      }, 200);
    } else {
      setStreak(0);
    }
  };

  // Автопереход к следующему вопросу: экран тренажёра рассчитан на серию
  // ответов подряд, и ручное нажатие после каждого сбивает ритм занятия.
  useEffect(() => {
    if (!isAnswered) return;
    const t = window.setTimeout(() => generateNewQuestion(), AUTO_NEXT_MS);
    return () => window.clearTimeout(t);
  }, [isAnswered, generateNewQuestion]);

  // Актуальные значения для обработчика аудиопотока: подписка живёт дольше
  // одного рендера, и замыкание на состояние давало бы устаревшие данные.
  const latestRef = useLatest({ isAnswered, question, gameMode, a4, notation, tuning, handleSelectOption });

  // Ответ игрой на инструменте. Режим «Мажор/минор» сюда не попадает:
  // характер аккорда одной струной не сыграть, переключатель там скрыт.
  useEffect(() => {
    if (answerMode !== 'guitar' || gameMode === 'chord_quality') return;

    const unsubscribe = sharedAudioEngine.subscribe((estimate: PitchEstimate) => {
      // Блокировку снимает УСТОЙЧИВАЯ пауза, а не одиночный тихий кадр:
      // при кратковременном провале громкости затухающая струна иначе
      // засчиталась бы как новый щипок.
      if (estimate.isSilent || estimate.frequency <= 0 || estimate.clarity < 0.5) {
        if (performance.now() - lastSoundAtRef.current >= SILENCE_BEFORE_PLUCK_MS) {
          awaitingPluckRef.current = false;
        }
        return;
      }
      lastSoundAtRef.current = performance.now();
      const latest = latestRef.current;
      const q = latest.question;
      if (latest.isAnswered || !q || awaitingPluckRef.current) return;

      const freq = estimate.frequency;
      let matched = -1;

      if (latest.gameMode === 'note') {
        // Вопрос про ноту, а не про октаву: E2 и E4 одинаково засчитываются за E.
        const name = midiToPitch(frequencyToMidi(freq, latest.a4)).name;
        matched = q.options.indexOf(formatNoteName(name, latest.notation));
      } else {
        // Ищем ближайшую открытую струну и требуем попадания в узкий допуск,
        // иначе случайный звук засчитался бы за ответ.
        let best = -1;
        let bestCents = Infinity;
        latest.tuning.strings.forEach((str, i) => {
          const d = Math.abs(calculateCents(freq, midiToFrequency(str.open.midi, latest.a4)));
          if (d < bestCents) { bestCents = d; best = i; }
        });
        if (bestCents <= STRING_MATCH_CENTS) matched = best;
      }

      // Посторонний звук просто игнорируется — он не должен обнулять серию.
      if (matched >= 0) {
        awaitingPluckRef.current = true;
        latest.handleSelectOption(matched);
      }
    });

    return unsubscribe;
  }, [answerMode, gameMode, latestRef]);

  /**
   * Отменяет незавершённый запрос микрофона: если человек передумал (вернулся
   * на кнопки, сменил режим игры) или экран размонтирован, поздний ответ
   * getUserMedia не должен сам включать «Игру на гитаре».
   */
  const guitarRequest = useRef(0);

  useEffect(() => {
    guitarRequest.current += 1;
  }, [gameMode]);

  useEffect(
    () => () => {
      guitarRequest.current += 1;
    },
    [],
  );

  const enableGuitarAnswers = async () => {
    setGuitarRequested(true);
    const request = ++guitarRequest.current;
    if (!(await mic.start())) return;
    // Ответ пришёл, только если за время диалога разрешения ничего не изменили.
    if (guitarRequest.current !== request) return;
    setAnswerMode('guitar');
  };

  // Микрофон выключили из шапки или поток оборвался: ответ игрой больше
  // невозможен, и подсказка «Сыграйте ноту» вводила бы в заблуждение.
  const [wasMicOn, setWasMicOn] = useState(mic.isOn);
  if (wasMicOn !== mic.isOn) {
    setWasMicOn(mic.isOn);
    if (!mic.isOn) setAnswerMode('buttons');
  }

  const handleNext = () => {
    generateNewQuestion();
  };

  const isCorrectAnswer = question !== null && selectedOption !== null && question.correctIndices.includes(selectedOption);

  // Итог ответа для скринридера (#11): карточка с разбором появляется вместе
  // с текстом, и без постоянной live-области её бы не озвучили.
  const feedbackAnnouncement =
    isAnswered && question
      ? `${isCorrectAnswer ? 'Правильно!' : 'Не совсем точно.'} ${question.explanation}`
      : '';

  const accuracy = totalAttempts > 0 ? Math.round((score / totalAttempts) * 100) : 100;

  return (
    <div className="ear-screen">
      {/* Заголовок и выбор режима */}
      <div className="ear-header">
        <div>
          <span className="eyebrow">Обучение и слух</span>
          <h2 className="ear-title">Тренажер музыкального слуха</h2>
        </div>

        {/* Переключатель режимов игры */}
        <SegmentedControl
          label="Режим тренажёра"
          value={gameMode}
          onChange={setGameMode}
          options={[
            { value: 'note', label: 'Ноты', testId: 'et-mode-note' },
            { value: 'string', label: 'Струны', testId: 'et-mode-string' },
            { value: 'chord_quality', label: 'Мажор/Минор', testId: 'et-mode-quality' }
          ]}
        />
      </div>

      {/* Статистика игрока (Очки, Стрик, Точность) */}
      <div className="ear-stats">
        <div>
          <div className="ear-stat-label ear-stat-label--score">
            <Award size={14} /> Очки
          </div>
          <div className="ear-stat-value" data-testid="et-score">
            {score} / {totalAttempts}
          </div>
        </div>

        <div>
          <div className={streak > 2 ? 'ear-stat-label ear-stat-label--hot' : 'ear-stat-label'}>
            <Flame size={14} /> Серия
          </div>
          <div className={streak > 2 ? 'ear-stat-value ear-stat-value--hot' : 'ear-stat-value'} data-testid="et-streak">
            {streak} 🔥
          </div>
        </div>

        <div>
          <div className="ear-stat-label ear-stat-label--best">
            <Trophy size={14} /> Рекорд
          </div>
          <div className="ear-stat-value" data-testid="et-best">
            {bestStreak} ({accuracy}%)
          </div>
        </div>
      </div>

      {/* Способ ответа. В режиме «Мажор/минор» скрыт: характер аккорда
          одной струной не сыграть. */}
      {gameMode !== 'chord_quality' && (
        <div className="ear-answer-mode">
          <span>Отвечать:</span>
          <SegmentedControl
            label="Способ ответа"
            value={answerMode}
            onChange={(mode) => {
              // Отменяем незавершённый запрос микрофона до смены способа ответа.
              guitarRequest.current += 1;
              if (mode === 'guitar') void enableGuitarAnswers();
              else setAnswerMode('buttons');
            }}
            options={[
              { value: 'buttons', label: 'Кнопками', testId: 'et-input-buttons' },
              { value: 'guitar', label: 'Игрой на гитаре', testId: 'et-input-guitar' }
            ]}
          />
          {answerMode === 'guitar' && mic.isOn && !mic.isPaused && (
            <span data-testid="et-guitar-hint" className="ear-guitar-hint">
              {gameMode === 'string' ? 'Сыграйте открытую струну' : 'Сыграйте услышанную ноту'}
            </span>
          )}
          {answerMode === 'guitar' && mic.isPaused && (
            <span className="ear-guitar-hint ear-guitar-hint--paused" data-testid="et-mic-paused">
              Микрофон на паузе — игра не засчитывается
              <button
                className="btn btn-ghost btn-sm"
                data-testid="et-mic-resume"
                onClick={() => void mic.start()}
                title="Продолжить анализ"
              >
                <Play size={14} /> Продолжить
              </button>
            </span>
          )}
        </div>
      )}

      {gameMode !== 'chord_quality' && guitarRequested && <MicErrorBanner mic={mic} testId="et-mic-error" />}

      {/* Центральная карточка вопроса с большой кнопкой прослушивания */}
      <div className="panel ear-question-panel">
        <span className="eyebrow ear-question">
          {gameMode === 'note' ? 'Какая нота звучит?' : gameMode === 'string' ? 'Какая струна прозвучала?' : 'Какой характер у аккорда?'}
        </span>

        {/* Большая интерактивная кнопка повтора звука */}
        <button
          className="btn btn-primary ear-play"
          onClick={() => question && playCurrentSound(question.notesToPlay)}
          disabled={isPlayingSound}
          data-testid="et-play"
          aria-label="Прослушать ещё раз"
          title="Нажмите, чтобы прослушать ещё раз"
        >
          <Volume2 size={30} />
        </button>

        <span className="ear-play-hint">
          {isPlayingSound ? 'Звучит инструмент...' : 'Нажмите на кнопку с динамиком, чтобы повторить звук'}
        </span>
      </div>

      <LiveRegion text={feedbackAnnouncement} testId="et-announcement" />

      {/* Варианты ответов */}
      {question && (
        <div className="ear-answers">
          {question.options.map((opt, idx) => {
            const isCorrect = question.correctIndices.includes(idx);
            const isChosen = idx === selectedOption;

            // После ответа верные варианты — зелёные, выбранный неверный — красный.
            let answerClass = 'ear-answer';
            if (isAnswered) {
              if (isCorrect) answerClass += ' ear-answer--correct';
              else if (isChosen) answerClass += ' ear-answer--wrong';
            }

            return (
              <button
                key={idx}
                className={answerClass}
                onClick={() => handleSelectOption(idx)}
                // aria-disabled, а не disabled: отключённая кнопка теряет фокус, и после
                // ответа с клавиатуры пришлось бы снова идти Tab с начала страницы (#11).
                aria-disabled={isAnswered}
                data-testid={`et-answer-${idx}`}
              >
                <span>{opt}</span>
                {/* Верный и выбранный ответ отличаются цветом — для скринридера словами. */}
                {isAnswered && isCorrect && <span className="sr-only">, верный ответ</span>}
                {isAnswered && isChosen && !isCorrect && <span className="sr-only">, ваш ответ</span>}
              </button>
            );
          })}
        </div>
      )}

      {/* Пояснение и кнопка «Следующий вопрос» */}
      {isAnswered && question && (
        <div
          className={`banner ear-feedback ${isCorrectAnswer ? 'ok' : 'err'}`}
          data-testid="et-feedback"
        >
          <div className="ear-feedback-body">
            {isCorrectAnswer ? (
              <Sparkles size={22} color="var(--sig-in)" />
            ) : (
              <HelpCircle size={22} color="var(--sig-off)" />
            )}
            <div>
              <b>{isCorrectAnswer ? 'Правильно! Отличный слух!' : 'Не совсем точно'}</b>
              <span>{question.explanation}</span>
            </div>
          </div>

          <button
            className="btn btn-primary ear-next"
            onClick={handleNext}
            data-testid="et-next"
          >
            Следующий вопрос →
          </button>
        </div>
      )}
    </div>
  );
};
