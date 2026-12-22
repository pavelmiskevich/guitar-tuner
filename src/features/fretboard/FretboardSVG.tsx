import React, { useRef, useState } from 'react';
import type { Tuning } from '../../domain/tunings';
import type { NotationSystem } from '../../domain/notes';
import { formatNoteName, midiToFrequency } from '../../domain/notes';
import type { FretboardCell } from '../../domain/fretboard';
import {
  STANDARD_FRET_MARKERS,
  getFretRelativePositions,
  getFretNote,
  fretFromCapo,
  fretboardKeyMove,
  clampFretboardCell
} from '../../domain/fretboard';
import { playGuitarString } from '../../audio/synth';

export interface HighlightedNote {
  stringIndex: number; // 0 = 6-я струна
  fret: number;
  label?: string;
  isRoot?: boolean;
  color?: string;
  /** Цвет подписи; задаётся вместе с заливкой color, иначе — основной текст темы. */
  textColor?: string;
}

interface FretboardSVGProps {
  tuning: Tuning;
  visibleFrets?: { from: number; to: number };
  capo?: number | null;
  leftHanded?: boolean;
  orientation?: 'horizontal' | 'vertical';
  notation?: NotationSystem;
  labelMode?: 'note' | 'degree' | 'fret' | 'none';
  /** Лады подсветки, звучащей ноты и щелчка отсчитаны от каподастра, как в ссылке. */
  highlightedNotes?: HighlightedNote[];
  activeSoundingNote?: { stringIndex: number; fret: number } | null;
  onFretClick?: (stringIndex: number, fret: number) => void;
  a4?: number;
  ref?: React.Ref<SVGSVGElement>;
  /** id подсказки об управлении с клавиатуры (aria-describedby). */
  describedBy?: string;
}

export const FretboardSVG: React.FC<FretboardSVGProps> = ({
  tuning,
  visibleFrets = { from: 0, to: 15 },
  capo = null,
  leftHanded = false,
  orientation = 'horizontal',
  notation = 'english',
  labelMode = 'note',
  highlightedNotes = [],
  activeSoundingNote = null,
  onFretClick,
  a4 = 440,
  ref,
  describedBy
}) => {
  const fromFret = visibleFrets.from;
  const toFret = visibleFrets.to;
  const numFrets = toFret - fromFret;
  const numStrings = tuning.strings.length;

  const width = 860;
  const height = numStrings * 38 + 32;
  const nutWidth = fromFret === 0 ? 14 : 0;
  const playableWidth = width - nutWidth - 24;

  // Рассчитываем физически корректные координаты ладов
  const relativeFretPositions = getFretRelativePositions(fromFret, toFret);

  const getStringY = (strIndex: number) => {
    // 0 = 6-я струна (сверху в горизонтальном виде)
    const padding = 26;
    const spacing = (height - padding * 2) / (numStrings - 1);
    return padding + strIndex * spacing;
  };

  const getFretX = (fretNum: number) => {
    // Лады ниже диапазона прижаты к краю, с которого гриф начинается: у левши — к правому.
    if (fretNum < fromFret) return leftHanded ? width : 0;
    const relIdx = fretNum - fromFret;
    const relPos = relativeFretPositions[relIdx] || 0;
    let posX = nutWidth + relPos * playableWidth;
    if (leftHanded) {
      posX = width - posX;
    }
    return posX;
  };

  const getFretMidX = (fretNum: number) => {
    if (fretNum === 0) return nutWidth / 2;
    const currentX = getFretX(fretNum);
    const prevX = getFretX(fretNum - 1);
    return (currentX + prevX) / 2;
  };

  // fret — от каподастра, как в состоянии экрана.
  const handleCellClick = (strIdx: number, fret: number) => {
    const note = getFretNote(strIdx, fret, tuning, capo);
    const freq = midiToFrequency(note.midi, a4);
    playGuitarString(freq, 2.2);
    onFretClick?.(strIdx, fret);
  };

  // Управление с клавиатуры (#11): на грифе одна точка входа по Tab (roving
  // tabindex), дальше — стрелки. Ячейки за каподастром не звучат и фокус
  // не получают.
  const keyBounds = {
    numStrings,
    // Без верхнего порожка лад начала диапазона приходится на край грифа
    // и ячейки не имеет — первая видимая ячейка следующая.
    minFret: Math.max(fromFret === 0 ? 0 : fromFret + 1, capo ?? 0),
    maxFret: toFret,
    leftHanded
  };
  const [focusCell, setFocusCell] = useState<FretboardCell>({ stringIndex: 0, fret: fromFret });
  // Строй, диапазон или каподастр могли смениться — точка входа остаётся на грифе.
  const tabCell = clampFretboardCell(focusCell, keyBounds);
  const cellRefs = useRef(new Map<string, SVGGElement>());
  const cellKey = (strIdx: number, fretNum: number) => `${strIdx}-${fretNum}`;

  const handleCellKeyDown = (e: React.KeyboardEvent, strIdx: number, fretNum: number, fret: number) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleCellClick(strIdx, fret);
      return;
    }
    const next = fretboardKeyMove({ stringIndex: strIdx, fret: fretNum }, e.key, keyBounds);
    if (!next) return;
    e.preventDefault();
    setFocusCell(next);
    cellRefs.current.get(cellKey(next.stringIndex, next.fret))?.focus();
  };

  // Ячейки ниже каподастра не звучат — затеняем их до лада перед ним.
  const behindCapoTo = capo !== null && capo > fromFret ? capo - 1 : null;
  const capoShadeEdge = leftHanded ? width : 0;

  return (
    <div style={{ width: '100%', overflowX: 'auto', padding: '8px 0' }}>
      <svg
        ref={ref}
        data-testid="fretboard-svg"
        // <svg> не заменить на <fieldset>: группа ячеек-кнопок с подписью.
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
        role="group"
        aria-label={`Гриф, строй ${tuning.name}`}
        aria-describedby={describedBy}
        // Верхние 12 единиц оставлены подписи CAPO N: базовая линия текста на
        // y = 4 без запаса обрезала бы верх букв (#129).
        viewBox={`0 -12 ${width} ${height + 12}`}
        style={{
          width: '100%',
          minWidth: orientation === 'horizontal' ? '700px' : '320px',
          height: 'auto',
          background: 'linear-gradient(180deg, var(--board-bg-top) 0%, var(--board-bg-bottom) 100%)',
          borderRadius: 'var(--r-md)',
          boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
          border: '1px solid var(--ink-700)',
          display: 'block'
        }}
      >
        <defs>
          {/* Яркий хромированный/никелевый металлический ладовый порожек */}
          <linearGradient id="fretWireMetal" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#4B4868" />
            <stop offset="35%" stopColor="#CDC9EE" />
            <stop offset="50%" stopColor="#FFFFFF" />
            <stop offset="70%" stopColor="#CDC9EE" />
            <stop offset="100%" stopColor="#363354" />
          </linearGradient>

          {/* Тень за ладовым порожком для объемности */}
          <linearGradient id="fretWireShadow" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="rgba(0,0,0,0.6)" />
            <stop offset="100%" stopColor="transparent" />
          </linearGradient>

          <linearGradient id="woundString" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#C2B79B" />
            <stop offset="50%" stopColor="#FFF2D6" />
            <stop offset="100%" stopColor="#7E7257" />
          </linearGradient>
          <linearGradient id="steelString" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#AAA9C8" />
            <stop offset="50%" stopColor="#FFFFFF" />
            <stop offset="100%" stopColor="#6C6990" />
          </linearGradient>
        </defs>

        {/* Маркеры ладов (точки инкрустации) */}
        {STANDARD_FRET_MARKERS.filter(m => m.fret >= fromFret && m.fret <= toFret).map((marker) => {
          const midX = getFretMidX(marker.fret);
          const midY = height / 2;

          if (marker.type === 'double') {
            return (
              <g key={`marker-${marker.fret}`} opacity="0.45">
                <circle cx={midX} cy={midY - 28} r="5" fill="#FAF8FF" />
                <circle cx={midX} cy={midY + 28} r="5" fill="#FAF8FF" />
              </g>
            );
          }

          return (
            <circle
              key={`marker-${marker.fret}`}
              cx={midX}
              cy={midY}
              r="5"
              fill="#FAF8FF"
              opacity="0.4"
            />
          );
        })}

        {/* Номера ладов снизу */}
        {Array.from({ length: numFrets + 1 }).map((_, i) => {
          const f = fromFret + i;
          if (f === 0) return null;
          const midX = getFretMidX(f);
          return (
            <text
              aria-hidden="true"
              key={`fret-num-${f}`}
              x={midX}
              y={height - 4}
              textAnchor="middle"
              fill="var(--board-label)"
              fontSize="11"
              fontFamily="var(--font-num)"
              fontWeight="700"
            >
              {f}
            </text>
          );
        })}

        {/* Металлические ладовые порожки (более четкие и объемные) */}
        {Array.from({ length: numFrets + 1 }).map((_, i) => {
          const f = fromFret + i;
          const posX = getFretX(f);
          if (f === 0 && fromFret === 0) return null;

          return (
            <g key={`fret-group-${f}`}>
              {/* Темная тень слева от лада */}
              <line
                x1={posX - 2}
                y1={10}
                x2={posX - 2}
                y2={height - 16}
                stroke="rgba(0,0,0,0.55)"
                strokeWidth="2"
              />
              {/* Металлическое тело лада */}
              <line
                x1={posX}
                y1={10}
                x2={posX}
                y2={height - 16}
                stroke="url(#fretWireMetal)"
                strokeWidth="3.5"
                strokeLinecap="round"
              />
              {/* Яркий световой блик по центру */}
              <line
                x1={posX}
                y1={12}
                x2={posX}
                y2={height - 18}
                stroke="#FFFFFF"
                strokeWidth="1"
                opacity="0.8"
              />
            </g>
          );
        })}

        {/* Верхний порожек (Nut) из кости/графита */}
        {fromFret === 0 && (
          <g>
            <rect
              x={leftHanded ? width - nutWidth : 0}
              y={8}
              width={nutWidth}
              height={height - 18}
              fill="#F5F0DC"
              stroke="#A89E7E"
              strokeWidth="1.5"
              rx="3"
            />
            {/* Текстура прорезей верхнего порожка */}
            {tuning.strings.map((_, strIdx) => (
              <line
                key={`nut-slot-${strIdx}`}
                x1={leftHanded ? width - nutWidth : 0}
                y1={getStringY(strIdx)}
                x2={leftHanded ? width : nutWidth}
                y2={getStringY(strIdx)}
                stroke="#686045"
                strokeWidth="1.2"
              />
            ))}
          </g>
        )}

        {behindCapoTo !== null && (
          <rect
            data-testid="fb-behind-capo"
            x={Math.min(capoShadeEdge, getFretX(behindCapoTo))}
            y={8}
            width={Math.abs(getFretX(behindCapoTo) - capoShadeEdge)}
            height={height - 18}
            fill="rgba(0,0,0,0.45)"
          />
        )}

        {/* Каподастр (если установлен) */}
        {capo !== null && capo >= fromFret && capo <= toFret && (
          <g>
            <rect
              x={getFretX(capo) - 6}
              y={6}
              width="12"
              height={height - 14}
              fill="var(--brand)"
              stroke="#FFFFFF"
              strokeWidth="1.5"
              rx="4"
              opacity="0.95"
            />
            <text
              aria-hidden="true"
              data-testid="fb-capo-label"
              x={getFretX(capo)}
              y={4}
              // Цвет из палитры порожков, а не var(--ink-050): фон грифа
              // остаётся тёмным и в дневной теме, где тот токен чёрный (#129).
              fill="#CDC9EE"
              fontSize="9"
              fontWeight="900"
              textAnchor="middle"
            >
              CAPO {capo}
            </text>
          </g>
        )}

        {/* Струны с текстурой и толщиной */}
        {tuning.strings.map((str, strIdx) => {
          const y = getStringY(strIdx);
          const isWound = strIdx < 3; // 6, 5, 4 струны в оплётке
          const stringThickness = Math.max(1.4, 4.2 - strIdx * 0.55);

          return (
            <g key={`string-${str.stringNumber}`}>
              {/* Тень от струны на накладку грифа */}
              <line
                x1={0}
                y1={y + 1.5}
                x2={width}
                y2={y + 1.5}
                stroke="rgba(0,0,0,0.4)"
                strokeWidth={stringThickness}
              />
              {/* Сама струна */}
              <line
                x1={0}
                y1={y}
                x2={width}
                y2={y}
                stroke={isWound ? 'url(#woundString)' : 'url(#steelString)'}
                strokeWidth={stringThickness}
              />
            </g>
          );
        })}

        {/* Интерактивные кликабельные зоны и ноты */}
        {tuning.strings.map((_, strIdx) => {
          const y = getStringY(strIdx);

          return Array.from({ length: numFrets + 1 }).map((_, fIdx) => {
            // fretNum — физический лад (его номер подписан под грифом),
            // fret — тот же лад от каподастра, в шкале подсветки и щелчка.
            const fretNum = fromFret + fIdx;
            const fret = fretFromCapo(fretNum, capo);
            if (fret === null) {
              return (
                <g
                  key={`cell-${strIdx}-${fretNum}`}
                  data-testid={`fb-cell-${strIdx}-${fretNum}`}
                  data-behind-capo="true"
                />
              );
            }
            const midX = getFretMidX(fretNum);
            const note = getFretNote(strIdx, fret, tuning, capo);

            const hl = highlightedNotes.find(
              h => h.stringIndex === strIdx && h.fret === fret
            );
            const isLiveSounding =
              activeSoundingNote?.stringIndex === strIdx && activeSoundingNote?.fret === fret;

            const isRoot = hl?.isRoot;
            const noteText =
              labelMode === 'degree' && hl?.label
                ? hl.label
                : formatNoteName(note.name, notation);

            const isTabStop = tabCell.stringIndex === strIdx && tabCell.fret === fretNum;
            const place = fretNum === 0 ? 'открытая' : `${fretNum}-й лад`;
            const mark = hl
              ? `${isRoot ? ', тоника' : ', отмечена'}${labelMode === 'degree' && hl.label ? `, ступень ${hl.label}` : ''}`
              : '';
            const cellLabel = `${tuning.strings[strIdx].stringNumber}-я струна, ${place}: ${formatNoteName(note.name, notation)}${note.octave}${mark}`;

            return (
              <g
                key={`cell-${strIdx}-${fretNum}`}
                ref={(el) => {
                  if (el) cellRefs.current.set(cellKey(strIdx, fretNum), el);
                  else cellRefs.current.delete(cellKey(strIdx, fretNum));
                }}
                className="fb-cell"
                // В SVG нет <button>: ячейке нужны роль кнопки и фокус вручную.
                // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
                role="button"
                tabIndex={isTabStop ? 0 : -1}
                aria-label={cellLabel}
                data-testid={`fb-cell-${strIdx}-${fretNum}`}
                onClick={() => handleCellClick(strIdx, fret)}
                onKeyDown={(e) => handleCellKeyDown(e, strIdx, fretNum, fret)}
                onFocus={() => setFocusCell({ stringIndex: strIdx, fret: fretNum })}
                style={{ cursor: 'pointer' }}
              >
                {/* Невидимая область для легкого нажатия пальцем; она же рисует рамку фокуса */}
                <rect
                  className="fb-cell-hit"
                  x={fretNum === 0 ? (leftHanded ? width - nutWidth - 16 : 0) : Math.min(getFretX(fretNum - 1), getFretX(fretNum))}
                  y={y - 16}
                  width={fretNum === 0 ? nutWidth + 16 : Math.abs(getFretX(fretNum) - getFretX(fretNum - 1))}
                  height={32}
                  fill="transparent"
                />

                {/* Подсветка ноты (если активна или найдена в гамме/аккорде) */}
                {(hl || isLiveSounding) && (
                  <g data-highlighted={hl ? 'true' : 'false'}>
                    {isLiveSounding && (
                      <circle
                        cx={midX}
                        cy={y}
                        r="16"
                        fill="var(--sig-in)"
                        opacity="0.45"
                        filter="blur(4px)"
                      />
                    )}

                    <circle
                      cx={midX}
                      cy={y}
                      r={isLiveSounding ? 13 : 11}
                      fill={isLiveSounding ? 'var(--sig-in)' : isRoot ? 'var(--brand-strong)' : hl?.color || 'var(--ink-800)'}
                      stroke={isLiveSounding ? '#FFFFFF' : isRoot ? '#FFFFFF' : 'var(--ink-300)'}
                      strokeWidth="1.5"
                    />

                    <text
                      x={midX}
                      y={y + 3.5}
                      textAnchor="middle"
                      // Белый текст на ночном --sig-in (бирюза) давал контраст ~1.4 — у звучащей
                      // ноты свой цвет текста, тёмный ночью и белый днём.
                      fill={isLiveSounding ? 'var(--on-sig-in)' : isRoot ? 'var(--on-brand)' : hl?.textColor || 'var(--ink-050)'}
                      fontSize="10"
                      fontFamily="var(--font-ui)"
                      fontWeight="700"
                    >
                      {noteText}
                    </text>
                  </g>
                )}
              </g>
            );
          });
        })}
      </svg>
    </div>
  );
};
