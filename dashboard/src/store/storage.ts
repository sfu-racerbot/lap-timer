// Local browser storage (localStorage). In USB and simulation mode, data
// stays on this computer. With a network timer, sessions are also stored by
// the backend and can be re-imported from there.

import { DEFAULT_API_BASE, DEFAULT_TIMER_ID } from '../config';
import type { Session } from '../engine/session';

const SESSIONS_KEY = 'racerbot.sessions.v1';
const PREFS_KEY = 'racerbot.prefs.v1';

export interface Prefs {
  name: string;
  driver: string;
  /** Race mode: sessions are heats of the named race with this format. */
  raceMode: boolean;
  raceName: string;
  raceLaps: number; // 0 = no lap target
  raceTimeLimitS: number; // 0 = no time limit
  /** Network timer settings. */
  apiBase: string;
  timerId: string;
}

export function defaultPrefs(): Prefs {
  return {
    name: '',
    driver: '',
    raceMode: false,
    raceName: '',
    raceLaps: 5,
    raceTimeLimitS: 0,
    apiBase: DEFAULT_API_BASE,
    timerId: DEFAULT_TIMER_ID,
  };
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function isSession(v: unknown): v is Session {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Partial<Session>;
  return (
    typeof s.id === 'string' &&
    typeof s.sid === 'number' &&
    Array.isArray(s.laps) &&
    s.laps.every((l) => typeof l?.lap === 'number' && typeof l?.us === 'number' && typeof l?.t === 'number')
  );
}

export function loadSessions(): Session[] {
  try {
    const raw = storage()?.getItem(SESSIONS_KEY);
    if (!raw) return [];
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    return data.filter(isSession).map((s) => ({ ...s, notes: Array.isArray(s.notes) ? s.notes : [] }));
  } catch {
    return [];
  }
}

/** Returns false if the browser refused the write (e.g. quota exceeded). */
export function saveSessions(sessions: readonly Session[]): boolean {
  try {
    storage()?.setItem(SESSIONS_KEY, JSON.stringify(sessions));
    return true;
  } catch {
    return false;
  }
}

export function loadPrefs(): Prefs {
  const d = defaultPrefs();
  try {
    const raw = storage()?.getItem(PREFS_KEY);
    const p = raw ? (JSON.parse(raw) as Partial<Prefs>) : {};
    const str = (v: unknown, fb: string) => (typeof v === 'string' ? v : fb);
    const num = (v: unknown, fb: number, max: number) =>
      typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : fb;
    return {
      name: str(p.name, d.name),
      driver: str(p.driver, d.driver),
      raceMode: typeof p.raceMode === 'boolean' ? p.raceMode : d.raceMode,
      raceName: str(p.raceName, d.raceName),
      raceLaps: num(p.raceLaps, d.raceLaps, 10000),
      raceTimeLimitS: num(p.raceTimeLimitS, d.raceTimeLimitS, 86400),
      apiBase: str(p.apiBase, d.apiBase) || d.apiBase,
      timerId: str(p.timerId, d.timerId),
    };
  } catch {
    return d;
  }
}

export function savePrefs(p: Prefs): void {
  try {
    storage()?.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* non-critical */
  }
}
