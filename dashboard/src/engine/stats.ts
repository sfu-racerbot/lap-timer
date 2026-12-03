import type { Lap, Session } from './session';

export interface LapStats {
  count: number;
  best: Lap | null;
  last: Lap | null;
  averageUs: number | null;
  totalUs: number;
  /** Last lap minus the best lap set before it; negative = new best. */
  lastDeltaUs: number | null;
}

export function computeStats(laps: readonly Lap[]): LapStats {
  if (laps.length === 0) {
    return { count: 0, best: null, last: null, averageUs: null, totalUs: 0, lastDeltaUs: null };
  }
  let best = laps[0];
  let totalUs = 0;
  for (const l of laps) {
    totalUs += l.us;
    if (l.us < best.us) best = l;
  }
  const last = laps[laps.length - 1];
  let lastDeltaUs: number | null = null;
  if (laps.length > 1) {
    let prevBest = Infinity;
    for (let i = 0; i < laps.length - 1; i++) prevBest = Math.min(prevBest, laps[i].us);
    lastDeltaUs = last.us - prevBest;
  }
  return { count: laps.length, best, last, averageUs: totalUs / laps.length, totalUs, lastDeltaUs };
}

/** Best lap by the same driver across stored sessions of the same source. */
export function driverBestUs(history: readonly Session[], driver: string, source: Session['source']): number | null {
  const name = driver.trim().toLowerCase();
  if (!name) return null;
  let best: number | null = null;
  for (const s of history) {
    if (s.source !== source || s.driver.trim().toLowerCase() !== name) continue;
    for (const l of s.laps) if (best === null || l.us < best) best = l.us;
  }
  return best;
}
