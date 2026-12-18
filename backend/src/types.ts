// Shapes shared by the reference backend's modules. ServerSession matches the
// dashboard's Session (dashboard/src/engine/session.ts), so the dashboard can
// import server history without conversion. Contract: docs/NETWORK_API.md.

import type { Finish, RaceInfo } from '../../dashboard/src/race/race.ts';

export interface DeviceCredential {
  id: string;
  secret: string;
  name?: string;
}

export interface Lap {
  lap: number;
  t: number;
  us: number;
}

export type SessionStatus = 'armed' | 'running' | 'stopped' | 'interrupted';

export interface DeviceConfig {
  blocked_level: 0 | 1;
  pullup: boolean;
  debounce_us: number;
  min_lap_ms: number;
  block_warn_ms: number;
}

export interface ServerSession {
  id: string; // `${timerId}-${sid}`
  sid: number;
  timerId: string;
  name: string;
  driver: string;
  source: 'remote';
  createdAt: number; // server wall clock, ms
  endedAt?: number;
  fw?: string;
  boot?: number;
  board?: string;
  config?: DeviceConfig;
  status: SessionStatus;
  startT: number | null;
  laps: Lap[];
  rejected: number;
  notes: string[];
  race?: RaceInfo;
  finish?: Finish;
}

/** Body of POST /api/v1/device/sync, as sent by the firmware. */
export interface SyncBody {
  proto: number;
  dev: string;
  fw: string;
  board: string;
  boot: number;
  res_us: number;
  hist: number;
  epoch: number;
  cmd_done: number;
  rssi?: number;
  status: Record<string, unknown>;
  cfg: DeviceConfig;
  dropped?: number;
  events: DeviceEvent[];
}

export interface DeviceEvent {
  type: string;
  eid: number;
  boot: number;
  [k: string]: unknown;
}

/** Persistence of the hub's state (one JSON document). Implementations:
 *  MemoryStore/FileStore (store.ts, Node) and KvStore (kvStore.ts, Workers). */
export interface Store {
  load(): Promise<PersistedState | null>;
  save(state: PersistedState): Promise<void>;
}

/** A message for browsers, in device-protocol shape minus `seq`. */
export type BrowserMessage = { type: string } & Record<string, unknown>;

export interface PersistedTimer {
  acked: Record<string, number>; // boot -> highest stored eid
  nextCseq: number;
  sessions: ServerSession[];
}

export interface PersistedState {
  version: 1;
  timers: Record<string, PersistedTimer>;
}
