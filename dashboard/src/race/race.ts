// Race formats, heat completion and winner detection.
//
// A single laser beam cannot tell vehicles apart, so a race is run as a
// series of HEATS: one vehicle on track per heat, each heat timed as its own
// session. Heats that share a race name and format are ranked against each
// other. Running several vehicles in one heat is NOT supported: the beam would
// count every vehicle's crossings as laps of one session.
// Rules and limitations: docs/RACE_FORMATS.md.
//
// This file has no imports, so it stays a pure, self-contained rule set.

export interface RaceFormat {
  /** Heat finishes on the crossing that completes this lap. 0 = off. */
  laps: number;
  /** Heat finishes on the first lap completed at or after this time from
   * the start crossing. 0 = off. */
  timeLimitMs: number;
}

export interface RaceInfo extends RaceFormat {
  name: string;
}

export type FinishReason = 'laps' | 'time';

export interface Finish {
  laps: number;
  /** Finishing crossing minus start crossing, device microseconds. */
  us: number;
  /** Device time of the finishing crossing. */
  t: number;
  why: FinishReason;
}

export const OPEN_FORMAT: RaceFormat = { laps: 0, timeLimitMs: 0 };

export function isRaceFormat(f: RaceFormat | null | undefined): f is RaceFormat {
  return !!f && (f.laps > 0 || f.timeLimitMs > 0);
}

export function formatKey(f: RaceFormat): string {
  return `${f.laps}L/${f.timeLimitMs}ms`;
}

export function describeFormat(f: RaceFormat): string {
  if (!isRaceFormat(f)) return 'Open session (best lap)';
  const parts: string[] = [];
  if (f.laps > 0) parts.push(`${f.laps} lap${f.laps === 1 ? '' : 's'}`);
  if (f.timeLimitMs > 0) {
    const s = f.timeLimitMs / 1000;
    parts.push(s >= 60 && s % 60 === 0 ? `${s / 60} min` : `${s} s`);
  }
  return parts.join(' or ') + (f.laps > 0 && f.timeLimitMs > 0 ? ', whichever first' : '');
}

interface LapLike {
  lap: number;
  us: number;
  t?: number;
}

/**
 * The device's finish rule (firmware lib/LapCore/src/RaceCore.cpp), applied
 * to a lap list. Used for boards without on-device race support (UNO) and to
 * double-check results. Returns null while the heat is unfinished. Laps must
 * be contiguous from 1; a missing lap makes the finish undeterminable.
 */
export function detectFinish(format: RaceFormat, laps: readonly LapLike[]): Finish | null {
  if (!isRaceFormat(format)) return null;
  const sorted = [...laps].sort((a, b) => a.lap - b.lap);
  const limitUs = format.timeLimitMs * 1000;
  let total = 0;
  for (let i = 0; i < sorted.length; i++) {
    const l = sorted[i];
    if (l.lap !== i + 1) return null;
    total += l.us;
    const byLaps = format.laps > 0 && l.lap >= format.laps;
    const byTime = format.timeLimitMs > 0 && total >= limitUs;
    if (byLaps || byTime) return { laps: l.lap, us: total, t: l.t ?? 0, why: byLaps ? 'laps' : 'time' };
  }
  return null;
}

export interface HeatInput {
  id: string;
  driver: string;
  name?: string;
  laps: readonly LapLike[];
  /** Device-reported finish, if any (preferred over recomputation). */
  finish?: Finish | null;
  status?: string;
}

export interface Standing {
  rank: number | null; // null = not classified (DNF / incomplete)
  id: string;
  driver: string;
  finished: boolean;
  laps: number; // laps counted toward the result
  totalUs: number; // sum of counted laps
  bestLapUs: number | null;
  gapUs: number | null; // to the leader (same lap count), null otherwise
  tied: boolean;
}

export interface RaceResult {
  format: RaceFormat;
  standings: Standing[];
  /** Ids of the winning heat(s): more than one on an exact tie, empty if none. */
  winners: string[];
}

function bestLap(laps: readonly LapLike[]): number | null {
  return laps.length ? Math.min(...laps.map((l) => l.us)) : null;
}

/**
 * Ranks heats run under the same format.
 *  - Race formats: finished heats first, by more laps then lower total time
 *    (for a pure lap-count race every finisher has the same laps, so this is
 *    lowest total time). Unfinished heats follow unranked, by the same order.
 *  - Open format: by best single lap.
 * Exactly equal results share a rank. Times are device microseconds, so a
 * tie means equal to the timer's resolution (1 us ESP32, 4 us UNO).
 */
export function rankHeats(format: RaceFormat, heats: readonly HeatInput[]): RaceResult {
  const race = isRaceFormat(format);
  const rows: Standing[] = heats.map((h) => {
    const sorted = [...h.laps].sort((a, b) => a.lap - b.lap);
    const finish = race ? (h.finish ?? detectFinish(format, sorted)) : null;
    let counted = sorted;
    if (finish) counted = sorted.filter((l) => l.lap <= finish.laps);
    else {
      // Contiguous laps only: a gap means later totals are unknown.
      let n = 0;
      while (n < sorted.length && sorted[n].lap === n + 1) n++;
      counted = sorted.slice(0, n);
    }
    const totalUs = finish ? finish.us : counted.reduce((s, l) => s + l.us, 0);
    return {
      rank: null,
      id: h.id,
      driver: h.driver,
      finished: !!finish,
      laps: finish ? finish.laps : counted.length,
      totalUs,
      bestLapUs: bestLap(race ? counted : sorted),
      gapUs: null,
      tied: false,
    };
  });

  const byResult = (a: Standing, b: Standing) => b.laps - a.laps || a.totalUs - b.totalUs;
  const byBest = (a: Standing, b: Standing) => (a.bestLapUs ?? Infinity) - (b.bestLapUs ?? Infinity);
  const same = (a: Standing, b: Standing) =>
    race ? a.laps === b.laps && a.totalUs === b.totalUs : a.bestLapUs === b.bestLapUs;

  let ranked: Standing[];
  let rest: Standing[];
  if (race) {
    ranked = rows.filter((r) => r.finished).sort(byResult);
    rest = rows.filter((r) => !r.finished).sort(byResult);
  } else {
    ranked = rows.filter((r) => r.bestLapUs !== null).sort(byBest);
    rest = rows.filter((r) => r.bestLapUs === null);
  }
  ranked.forEach((r, i) => {
    const prev = ranked[i - 1];
    r.rank = prev && same(prev, r) ? prev.rank : i + 1;
  });
  for (const r of ranked) r.tied = ranked.some((o) => o !== r && o.rank === r.rank);
  const leader = ranked[0];
  if (leader) {
    for (const r of ranked) {
      if (race) r.gapUs = r.laps === leader.laps ? r.totalUs - leader.totalUs : null;
      else r.gapUs = (r.bestLapUs ?? 0) - (leader.bestLapUs ?? 0);
    }
  }
  const winners = ranked.filter((r) => r.rank === 1).map((r) => r.id);
  return { format, standings: [...ranked, ...rest], winners };
}

/** Groups heats into races by race name + format. */
export function groupRaces<T extends { race?: RaceInfo | null }>(
  sessions: readonly T[],
): { key: string; race: RaceInfo; heats: T[] }[] {
  const map = new Map<string, { key: string; race: RaceInfo; heats: T[] }>();
  for (const s of sessions) {
    if (!s.race || !s.race.name.trim()) continue;
    const key = `${s.race.name.trim().toLowerCase()}|${formatKey(s.race)}`;
    let g = map.get(key);
    if (!g) {
      g = { key, race: { ...s.race, name: s.race.name.trim() }, heats: [] };
      map.set(key, g);
    }
    g.heats.push(s);
  }
  return [...map.values()];
}
