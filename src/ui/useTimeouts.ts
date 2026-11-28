import { useEffect, useState } from 'react';
import type { Timeouts } from './timeouts';
import { createTimeouts } from './timeouts';

/** Таймеры компонента: снимаются при размонтировании. Объект стабилен между рендерами. */
export function useTimeouts(): Timeouts {
  const [timeouts] = useState(createTimeouts);
  useEffect(() => () => timeouts.clearAll(), [timeouts]);
  return timeouts;
}
