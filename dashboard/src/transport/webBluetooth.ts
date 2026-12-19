// Bluetooth LE link to the ESP32 timer via the Web Bluetooth API
// (docs/BLUETOOTH_PROTOCOL.md). Carries exactly the USB serial protocol:
// newline-delimited JSON, split into frames that fit the ATT payload.
// Received messages are handed to the TimingEngine as text lines, so parsing,
// deduplication, gap detection and lap recovery are the same as over USB.

import { DEFAULT_ATT_PAYLOAD, FrameAssembler, FrameEncoder, type FrameStats } from '../protocol/bleFraming';
import { BLE_NAME_PREFIX, BLE_RX_CHAR_UUID, BLE_SERVICE_UUID, BLE_TX_CHAR_UUID } from './bleUuids';
import type { Transport, TransportCallbacks } from './types';

// ---------------------------------------------------------------- minimal Web Bluetooth types
// (only what is used; lets tests substitute a simulated peripheral)

export interface BleCharacteristic {
  readonly value?: DataView | null;
  startNotifications(): Promise<unknown>;
  stopNotifications?(): Promise<unknown>;
  writeValueWithResponse(data: Uint8Array<ArrayBuffer>): Promise<void>;
  addEventListener(type: 'characteristicvaluechanged', listener: (e: Event) => void): void;
  removeEventListener(type: 'characteristicvaluechanged', listener: (e: Event) => void): void;
}

export interface BleService {
  getCharacteristic(uuid: string): Promise<BleCharacteristic>;
}

export interface BleServer {
  readonly connected: boolean;
  connect(): Promise<BleServer>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<BleService>;
}

export interface BleDevice {
  readonly id: string;
  readonly name?: string | null;
  readonly gatt?: BleServer;
  addEventListener(type: 'gattserverdisconnected', listener: (e: Event) => void): void;
  removeEventListener(type: 'gattserverdisconnected', listener: (e: Event) => void): void;
}

export interface BluetoothApi {
  requestDevice(options: {
    filters: ({ services: string[] } | { namePrefix: string })[];
    optionalServices?: string[];
  }): Promise<BleDevice>;
  getAvailability?(): Promise<boolean>;
}

function navigatorBluetooth(): BluetoothApi | undefined {
  return typeof navigator !== 'undefined' ? (navigator as Navigator & { bluetooth?: BluetoothApi }).bluetooth : undefined;
}

// ---------------------------------------------------------------- browser support

export type BleSupport = { ok: true } | { ok: false; reason: 'insecure' | 'unsupported'; message: string };

/** Whether this page can use Web Bluetooth, with a message for the operator if not. */
export function webBluetoothSupport(
  env: { secure?: boolean; hasApi?: boolean; userAgent?: string } = {},
): BleSupport {
  const secure = env.secure ?? (typeof window === 'undefined' || window.isSecureContext !== false);
  const hasApi = env.hasApi ?? !!navigatorBluetooth();
  const ua = env.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  if (!secure) {
    return {
      ok: false,
      reason: 'insecure',
      message: 'Bluetooth needs the dashboard to be opened over HTTPS (or from localhost). This page was loaded over plain HTTP.',
    };
  }
  if (hasApi) return { ok: true };
  let message: string;
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && /Mobile/.test(ua))) {
    message =
      'Browsers on iPhone and iPad do not support Web Bluetooth. Use Chrome or Edge on Android, Windows, macOS or ChromeOS, or connect over USB from a computer.';
  } else if (/Firefox\//.test(ua)) {
    message = 'Firefox does not support Web Bluetooth. Use Chrome or Edge, or connect over USB.';
  } else if (/Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua)) {
    message = 'Safari does not support Web Bluetooth. Use Chrome or Edge, or connect over USB.';
  } else {
    message =
      'This browser does not offer Web Bluetooth (it may be turned off, as in Brave or on Linux without the flag). Use a current Chrome or Edge, or connect over USB.';
  }
  return { ok: false, reason: 'unsupported', message };
}

export function webBluetoothSupported(): boolean {
  return webBluetoothSupport().ok;
}

// ---------------------------------------------------------------- transport

export const BLE_CONNECT_TIMEOUT_MS = 15000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

export class BleTransport implements Transport {
  readonly kind = 'bluetooth' as const;
  /** BLE round trips are slower than USB; the timer may also be busy notifying a backlog. */
  readonly ackTimeoutMs = 6000;
  readonly label: string;
  readonly stats: FrameStats & { framesRx: number; framesTx: number } = {
    lostFrames: 0,
    malformed: 0,
    oversize: 0,
    framesRx: 0,
    framesTx: 0,
  };
  private cb: TransportCallbacks | null = null;
  private rx: BleCharacteristic | null = null;
  private tx: BleCharacteristic | null = null;
  private encoder = new FrameEncoder();
  private assembler = new FrameAssembler(1024);
  private writeChain: Promise<void> = Promise.resolve();
  private closing = false;
  private open_ = false;
  private readonly decoder = new TextDecoder();
  private readonly utf8 = new TextEncoder();

  constructor(readonly device: BleDevice) {
    this.label = `Bluetooth ${device.name || 'lap timer'}`;
  }

  /** Must be called from a user gesture: shows the browser's device chooser. */
  static async request(bt: BluetoothApi | undefined = navigatorBluetooth()): Promise<BleTransport> {
    const support = webBluetoothSupport(bt ? { hasApi: true } : {});
    if (!support.ok || !bt) throw new Error(support.ok ? 'Web Bluetooth is not available.' : support.message);
    if (bt.getAvailability && !(await bt.getAvailability().catch(() => true))) {
      throw new Error('Bluetooth is turned off or this computer has no Bluetooth adapter.');
    }
    const device = await bt.requestDevice({
      filters: [{ services: [BLE_SERVICE_UUID] }, { namePrefix: BLE_NAME_PREFIX }],
      optionalServices: [BLE_SERVICE_UUID],
    });
    return new BleTransport(device);
  }

  get isOpen(): boolean {
    return this.open_;
  }

  private readonly onNotify = (e: Event) => {
    const v = (e.target as BleCharacteristic | null)?.value;
    if (!v || !this.cb) return;
    this.stats.framesRx++;
    const before = { ...this.assembler.stats };
    const r = this.assembler.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    const s = this.assembler.stats;
    if (s.lostFrames !== before.lostFrames || s.malformed !== before.malformed || s.oversize !== before.oversize) {
      Object.assign(this.stats, s);
      this.cb.onLog?.('Bluetooth frame lost or damaged; the message was discarded and will be resynchronised', true);
    }
    if (r.kind === 'complete') {
      // The engine's LineBuffer and parser handle the rest, as for USB.
      this.cb.onData(this.decoder.decode(r.message) + '\n');
    }
  };

  private readonly onDisconnected = () => {
    if (this.closing || !this.open_) return;
    void this.fail('Bluetooth connection lost');
  };

  /** Connects (or reconnects) to the chosen timer. Reconnecting needs no user gesture. */
  async open(cb: TransportCallbacks): Promise<void> {
    const gatt = this.device.gatt;
    if (!gatt) throw new Error('This Bluetooth device has no GATT server');
    this.closing = false;
    this.encoder.reset();
    this.assembler.reset();
    this.writeChain = Promise.resolve();
    try {
      const server = await withTimeout(gatt.connect(), BLE_CONNECT_TIMEOUT_MS, 'Bluetooth connection');
      const svc = await server.getPrimaryService(BLE_SERVICE_UUID);
      this.rx = await svc.getCharacteristic(BLE_RX_CHAR_UUID);
      this.tx = await svc.getCharacteristic(BLE_TX_CHAR_UUID);
      this.tx.addEventListener('characteristicvaluechanged', this.onNotify);
      this.device.addEventListener('gattserverdisconnected', this.onDisconnected);
      this.cb = cb;
      await this.tx.startNotifications();
      this.open_ = true;
    } catch (err) {
      this.cleanup();
      try {
        gatt.disconnect();
      } catch {
        /* not connected */
      }
      throw err;
    }
  }

  /** Sends newline-delimited commands, one framed message per line. */
  write(text: string): Promise<void> {
    const lines = text.split('\n').filter((l) => l.trim().length > 0);
    const run = async () => {
      for (const line of lines) {
        const rx = this.rx;
        if (!rx || !this.open_) throw new Error('Bluetooth link is not open');
        // 20-byte frames: the browser does not expose the negotiated MTU, and
        // every peer supports the default.
        for (const frame of this.encoder.encode(this.utf8.encode(line), DEFAULT_ATT_PAYLOAD)) {
          await rx.writeValueWithResponse(frame);
          this.stats.framesTx++;
        }
      }
    };
    // GATT allows one operation at a time: serialise writes.
    const p = this.writeChain.then(run);
    this.writeChain = p.catch(() => undefined);
    return p;
  }

  private cleanup(): void {
    this.tx?.removeEventListener('characteristicvaluechanged', this.onNotify);
    this.device.removeEventListener('gattserverdisconnected', this.onDisconnected);
    this.open_ = false;
    this.rx = null;
    this.tx = null;
    this.cb = null;
  }

  private async fail(reason: string): Promise<void> {
    const cb = this.cb;
    this.cleanup();
    cb?.onClose(reason, true);
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const tx = this.tx;
    this.cleanup();
    try {
      await tx?.stopNotifications?.();
    } catch {
      /* already disconnected */
    }
    try {
      this.device.gatt?.disconnect();
    } catch {
      /* already disconnected */
    }
  }
}
