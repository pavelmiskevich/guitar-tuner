import { useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

/**
 * Ref со значением последнего рендера — для обработчиков, которые живут дольше
 * одного рендера (подписка на аудиодвижок, тикер метронома): замыкание на
 * состояние давало бы им устаревшие данные.
 *
 * Запись идёт в layout-эффекте, а не прямо в рендере: отброшенный рендер не
 * должен менять ref. При этом обычные эффекты, где заводят подписки, уже видят
 * свежее значение — layout-эффекты выполняются раньше них.
 */
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
