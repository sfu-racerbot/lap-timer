// Device -> dashboard messages. Mirrors docs/SERIAL_PROTOCOL.md (protocol v1).
// All timestamps are device microseconds on the firmware's extended (64-bit)
// timeline; they are authoritative. Browser receive times are never used as
// lap timestamps.

export const PROTOCOL_VERSION = 1;

export type DeviceState = 'idle' | 'armed' | 'running' | 'stopped';
export type Bit = 0 | 1;

interface Base {
  seq: number;
}

export interface HelloMsg extends Base {
  type: 'hello';
  dev: string;
  fw: string;
  proto: number;
  boot: number;
  board: string;
  res_us: number;
  hist: number;
}

export interface DeviceConfig {
  blocked_level: Bit;
  pullup: boolean;
  debounce_us: number;
  min_lap_ms: number;
  block_warn_ms: number;
}

export interface CfgMsg extends Base, DeviceConfig {
  type: 'cfg';
}

export interface HeartbeatMsg extends Base {
  type: 'hb';
  up: number;
  st: DeviceState;
  sid: number;
  laps: number;
  beam: Bit;
  raw: Bit;
  warn: boolean;
  diag: boolean;
}

export interface StatusMsg extends Base {
  type: 'status';
  up: number;
  st: DeviceState;
  sid: number;
  laps: number;
  start?: number;
  raw: Bit;
  beam: Bit;
  warn: boolean;
  edges: number;
  det: number;
  acc: number;
  rej: number;
  noise: number;
  ovf: number;
  since_us?: number;
  diag: boolean;
}

export interface StateMsg extends Base {
  type: 'state';
  st: DeviceState;
  sid: number;
  laps: number;
  t: number;
}

export interface FirstMsg extends Base {
  type: 'first';
  sid: number;
  t: number;
}

export interface LapMsg extends Base {
  type: 'lap';
  sid: number;
  lap: number;
  t: number;
  us: number;
  replay?: boolean;
}

export interface RejectMsg extends Base {
  type: 'reject';
  sid: number;
  lap: number;
  t: number;
  us: number;
  why: string;
}

export interface BeamMsg extends Base {
  type: 'beam';
  b: Bit;
  t: number;
}

export interface NoiseMsg extends Base {
  type: 'noise';
  b: Bit;
  t: number;
  us: number;
}

export interface WarnMsg extends Base {
  type: 'warn';
  code: string;
  t?: number;
  ms?: number;
}

export interface ErrMsg extends Base {
  type: 'err';
  code: string;
  from?: number;
  oldest?: number;
}

export interface AckMsg extends Base {
  type: 'ack';
  id: number;
  cmd: string;
  ok: boolean;
  err?: string;
}

export type DeviceMessage =
  | HelloMsg
  | CfgMsg
  | HeartbeatMsg
  | StatusMsg
  | StateMsg
  | FirstMsg
  | LapMsg
  | RejectMsg
  | BeamMsg
  | NoiseMsg
  | WarnMsg
  | ErrMsg
  | AckMsg;

export type MessageType = DeviceMessage['type'];

// Dashboard -> device commands.
export type Command =
  | { cmd: 'hello' }
  | { cmd: 'ping' }
  | { cmd: 'status' }
  | { cmd: 'start'; sid: number }
  | { cmd: 'stop' }
  | { cmd: 'reset' }
  | { cmd: 'get_config' }
  | ({ cmd: 'set_config' } & Partial<DeviceConfig>)
  | { cmd: 'diag'; on: boolean }
  | { cmd: 'clear_counters' }
  | { cmd: 'sync'; sid: number; from: number };

export type CommandName = Command['cmd'];
