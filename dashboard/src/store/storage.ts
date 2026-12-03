// Local browser storage (localStorage). Data stays on this computer; nothing
// is sent anywhere.

import type { Session } from '../engine/session';

const SESSIONS_KEY = 'racerbot.sessions.v1';
const PREFS_KEY = 'racerbot.prefs.v1';

export interface Prefs {
  name: string;
  driver: string;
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
  try {
    const raw = storage()?.getItem(PREFS_KEY);
    const p = raw ? (JSON.parse(raw) as Partial<Prefs>) : {};
    return { name: typeof p.name === 'string' ? p.name : '', driver: typeof p.driver === 'string' ? p.driver : '' };
  } catch {
    return { name: '', driver: '' };
  }
}

export function savePrefs(p: Prefs): void {
  try {
    storage()?.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* non-critical */
  }
}
