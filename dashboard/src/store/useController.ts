import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { AppController, Snapshot } from './controller';

export const ControllerContext = createContext<AppController | null>(null);

export function useController(): AppController {
  const c = useContext(ControllerContext);
  if (!c) throw new Error('ControllerContext missing');
  return c;
}

export function useSnapshot(): Snapshot {
  const c = useController();
  return useSyncExternalStore(c.subscribe, c.getSnapshot);
}

/** Re-renders at roughly the given rate while enabled (for live timers). */
export function useFrameClock(enabled: boolean, intervalMs = 33): number {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (!enabled) return;
    let raf = 0;
    let last = 0;
    const loop = (t: number) => {
      if (t - last >= intervalMs) {
        last = t;
        setNow(t);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [enabled, intervalMs]);
  return now;
}
