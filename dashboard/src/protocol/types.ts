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
  /** 1 when the device decides race completion itself (ESP32 firmware). */
  race?: number;
  /** 1 when the device has the Bluetooth LE link and the ble_* / auth commands (ESP32 firmware). */
  ble?: number;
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

/** ESP32: a heat reached its race format's finish (docs/RACE_FORMATS.md). */
export interface FinishMsg extends Base {
  type: 'finish';
  sid: number;
  laps: number;
  t: number;
  us: number; // finishing crossing minus start crossing
  why: string; // 'laps' | 'time'
}

/** ESP32: Bluetooth link status, in reply to ble_status / ble_pass / ble_clear. Never contains the passcode. */
export interface BleMsg extends Base {
  type: 'ble';
  name: string; // advertised name, e.g. RB-LapTimer-3F2A
  addr: string;
  conn: boolean;
  sub: boolean; // a client is subscribed to notifications
  mtu: number;
  pass_set: boolean; // race-control passcode configured
  authed: boolean; // the connected Bluetooth client may control the timer
  lock_ms: number; // unlock attempts blocked for this long after repeated failures
  enc: number; // 1 = encrypted link required (BLE_REQUIRE_ENCRYPTION)
  connects: number;
  tx_q: number; // bytes waiting to be notified
  tx_drop: number; // messages dropped because the queue was full
  rx_lost: number; // command frames lost (counter gaps)
  rx_bad: number;
  rx_big: number;
  notify_err: number;
}

/** ESP32: race-control challenge, in reply to auth_begin over Bluetooth. */
export interface AuthMsg extends Base {
  type: 'auth';
  salt: string; // hex
  iter: number; // PBKDF2 iterations
  nonce: string; // hex, single use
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
  | AckMsg
  | FinishMsg
  | BleMsg
  | AuthMsg;

export type MessageType = DeviceMessage['type'];

// Dashboard -> device commands.
export type Command =
  | { cmd: 'hello' }
  | { cmd: 'ping' }
  | { cmd: 'status' }
  | { cmd: 'start'; sid: number; race_laps?: number; race_ms?: number }
  | { cmd: 'stop' }
  | { cmd: 'reset' }
  | { cmd: 'get_config' }
  | ({ cmd: 'set_config' } & Partial<DeviceConfig>)
  | { cmd: 'diag'; on: boolean }
  | { cmd: 'clear_counters' }
  | { cmd: 'sync'; sid: number; from: number }
  | { cmd: 'ble_status' }
  | { cmd: 'auth_begin' }
  | { cmd: 'auth'; mac: string }
  | { cmd: 'ble_pass'; pass: string }
  | { cmd: 'ble_clear' };

export type CommandName = Command['cmd'];
