import type { DeviceConfig } from '../protocol/types';
import type { Finish, RaceInfo } from '../race/race';

/**
 * serial = USB (Web Serial), bluetooth = ESP32 over Web Bluetooth.
 * 'remote' only appears in sessions recorded by the retired Wi-Fi/backend
 * version (git history before feature/esp32-bluetooth); kept so they still load.
 */
export type DataSource = 'serial' | 'bluetooth' | 'simulation' | 'remote';
export type SessionStatus = 'armed' | 'running' | 'stopped' | 'interrupted';

/** A lap as measured by the timer device. All times are device microseconds. */
export interface Lap {
  lap: number;
  t: number; // crossing timestamp that completed the lap
  us: number; // lap duration
}

export interface Session {
  id: string;
  sid: number; // session id sent to the device in the start command
  name: string;
  driver: string;
  source: DataSource;
  createdAt: number; // wall clock (ms since epoch), informational only
  endedAt?: number;
  fw?: string;
  boot?: number; // device boot counter when the session was started
  config?: DeviceConfig;
  status: SessionStatus;
  startT: number | null; // device time of the first crossing
  laps: Lap[];
  rejected: number; // crossings rejected by the minimum lap interval
  notes: string[]; // resets, connection loss, history gaps
  race?: RaceInfo; // set when the session is a heat of a race
  finish?: Finish; // set when the heat reached its race format's finish
  timerId?: string; // legacy: network timer id of 'remote' sessions
  board?: string; // device board reported in hello
}

export function isActive(s: Session | null | undefined): s is Session {
  return !!s && (s.status === 'armed' || s.status === 'running');
}

export function newSessionId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Random non-zero uint32 for the device session id. */
export function newDeviceSid(): number {
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf);
  while (buf[0] === 0);
  return buf[0];
}
