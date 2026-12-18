import type { Command, DeviceMessage, MessageType } from './types';

export type ParseResult = { ok: true; msg: DeviceMessage } | { ok: false; error: string };

type FieldKind = 'uint' | 'int' | 'string' | 'bool' | 'bit' | 'state';
type Schema = Record<string, FieldKind>;

const STATES = new Set(['idle', 'armed', 'running', 'stopped']);

// Required fields per message type ('?' suffix = optional).
const SCHEMAS: Record<MessageType, Schema> = {
  hello: {
    dev: 'string', fw: 'string', proto: 'uint', boot: 'uint', board: 'string', res_us: 'uint', hist: 'uint',
    'race?': 'uint', 'net?': 'uint',
  },
  cfg: { blocked_level: 'bit', pullup: 'bool', debounce_us: 'uint', min_lap_ms: 'uint', block_warn_ms: 'uint' },
  hb: { up: 'uint', st: 'state', sid: 'uint', laps: 'uint', beam: 'bit', raw: 'bit', warn: 'bool', diag: 'bool' },
  status: {
    up: 'uint', st: 'state', sid: 'uint', laps: 'uint', 'start?': 'uint', raw: 'bit', beam: 'bit', warn: 'bool',
    edges: 'uint', det: 'uint', acc: 'uint', rej: 'uint', noise: 'uint', ovf: 'uint', 'since_us?': 'uint', diag: 'bool',
  },
  state: { st: 'state', sid: 'uint', laps: 'uint', t: 'uint' },
  first: { sid: 'uint', t: 'uint' },
  lap: { sid: 'uint', lap: 'uint', t: 'uint', us: 'uint', 'replay?': 'bool' },
  reject: { sid: 'uint', lap: 'uint', t: 'uint', us: 'uint', why: 'string' },
  beam: { b: 'bit', t: 'uint' },
  noise: { b: 'bit', t: 'uint', us: 'uint' },
  warn: { code: 'string', 't?': 'uint', 'ms?': 'uint' },
  err: { code: 'string', 'from?': 'uint', 'oldest?': 'uint' },
  ack: { id: 'uint', cmd: 'string', ok: 'bool', 'err?': 'string' },
  finish: { sid: 'uint', laps: 'uint', t: 'uint', us: 'uint', why: 'string' },
  net: {
    on: 'bool', wifi: 'string', ssid: 'string', ip: 'string', rssi: 'int', url: 'string', dev: 'string',
    key_set: 'bool', pass_set: 'bool', tls_ca: 'bool', pending: 'uint', dropped: 'uint', ok: 'uint', fail: 'uint',
    'since_ok_ms?': 'uint', err: 'string', poll_ms: 'uint', time: 'bool',
  },
};

function checkKind(value: unknown, kind: FieldKind): boolean {
  switch (kind) {
    case 'uint':
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    case 'int':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'string':
      return typeof value === 'string';
    case 'bool':
      return typeof value === 'boolean';
    case 'bit':
      return value === 0 || value === 1;
    case 'state':
      return typeof value === 'string' && STATES.has(value);
  }
}

export function parseDeviceLine(line: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, error: 'not a JSON object' };
  }
  const obj = data as Record<string, unknown>;
  const type = obj.type;
  if (typeof type !== 'string' || !(type in SCHEMAS)) {
    return { ok: false, error: `unknown message type ${JSON.stringify(type)}` };
  }
  if (!checkKind(obj.seq, 'uint')) return { ok: false, error: `${type}: missing or invalid seq` };
  const schema = SCHEMAS[type as MessageType];
  for (const [rawKey, kind] of Object.entries(schema)) {
    const optional = rawKey.endsWith('?');
    const key = optional ? rawKey.slice(0, -1) : rawKey;
    if (!(key in obj)) {
      if (optional) continue;
      return { ok: false, error: `${type}: missing field ${key}` };
    }
    if (!checkKind(obj[key], kind)) return { ok: false, error: `${type}: invalid field ${key}` };
  }
  return { ok: true, msg: obj as unknown as DeviceMessage };
}

export function encodeCommand(command: Command, id: number): string {
  return JSON.stringify({ ...command, id }) + '\n';
}
