// A simulated ESP32 Bluetooth peripheral with the Web Bluetooth object shape
// (BluetoothDevice / GATT server / service / characteristics), backed by a
// VirtualDevice. It frames and reassembles messages exactly as the firmware
// does (default 20-byte ATT payload unless an MTU is set), so BleTransport
// and the whole dashboard can be tested without a radio. Faults can be
// injected: lost or duplicated notifications, damaged frames, link drops and
// failed reconnects.

import { FrameAssembler, FrameEncoder } from '../protocol/bleFraming';
import { BLE_RX_CHAR_UUID, BLE_SERVICE_UUID, BLE_TX_CHAR_UUID } from '../transport/bleUuids';
import type { BleCharacteristic, BleDevice, BleServer, BleService, BluetoothApi } from '../transport/webBluetooth';
import type { VirtualDevice } from './virtualDevice';

type Listener = (e: Event) => void;

class Emitter {
  private listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, l: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(l);
  }
  removeEventListener(type: string, l: Listener): void {
    this.listeners.get(type)?.delete(l);
  }
  dispatch(type: string, target: unknown): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) l({ type, target } as unknown as Event);
  }
  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

export class VirtualBlePeripheral extends Emitter implements BleDevice {
  readonly id = 'virtual-ble-timer';
  readonly name = 'RB-LapTimer-51A0';
  readonly gatt: BleServer;

  /** ATT_MTU; frames carry MTU - 3 bytes. */
  mtu = 23;
  connected = false;
  subscribed = false;
  /** Fault injection. */
  faults = { dropNotifications: 0, duplicateNotifications: 0, corruptNotifications: 0, failConnects: 0 };
  /** Every notification frame delivered, for assertions. */
  readonly sentFrames: Uint8Array[] = [];
  readonly receivedFrames: Uint8Array[] = [];

  private encoder = new FrameEncoder();
  private assembler = new FrameAssembler(512);
  private readonly txChar: VirtualCharacteristic;
  private readonly rxChar: VirtualCharacteristic;

  constructor(readonly device: VirtualDevice) {
    super();
    const self = this;
    this.txChar = new VirtualCharacteristic(this, 'tx');
    this.rxChar = new VirtualCharacteristic(this, 'rx');
    const service: BleService = {
      async getCharacteristic(uuid: string) {
        if (!self.connected) throw new DOMException('GATT Server is disconnected.', 'NetworkError');
        if (uuid === BLE_TX_CHAR_UUID) return self.txChar;
        if (uuid === BLE_RX_CHAR_UUID) return self.rxChar;
        throw new DOMException(`No characteristic ${uuid}`, 'NotFoundError');
      },
    };
    this.gatt = {
      get connected() {
        return self.connected;
      },
      async connect() {
        await Promise.resolve();
        if (self.faults.failConnects > 0) {
          self.faults.failConnects--;
          throw new DOMException('Connection attempt failed.', 'NetworkError');
        }
        self.onConnect();
        return this;
      },
      disconnect() {
        if (self.connected) self.linkDown();
      },
      async getPrimaryService(uuid: string) {
        if (!self.connected) throw new DOMException('GATT Server is disconnected.', 'NetworkError');
        if (uuid !== BLE_SERVICE_UUID) throw new DOMException(`No service ${uuid}`, 'NotFoundError');
        return service;
      },
    };
  }

  /** A navigator.bluetooth stand-in whose chooser always picks this timer. */
  api(): BluetoothApi & { requests: number } {
    const self = this;
    return {
      requests: 0,
      async requestDevice() {
        this.requests++;
        return self;
      },
      async getAvailability() {
        return true;
      },
    };
  }

  private onConnect(): void {
    this.connected = true;
    this.subscribed = false;
    this.encoder.reset();
    this.assembler.reset();
    this.device.setBleConnected(true);
    this.device.onOutput = (text) => this.notifyText(text);
  }

  /** Radio link lost (out of range, timer power-cycled, ...). */
  dropLink(): void {
    if (this.connected) this.linkDown();
  }

  private linkDown(): void {
    this.connected = false;
    this.subscribed = false;
    this.device.setBleConnected(false);
    this.device.onOutput = null;
    this.dispatch('gattserverdisconnected', this);
  }

  subscribe(on: boolean): void {
    this.subscribed = on;
  }

  private notifyText(text: string): void {
    if (!this.connected || !this.subscribed) return;
    for (const line of text.split('\n')) {
      if (!line) continue;
      for (const frame of this.encoder.encode(new TextEncoder().encode(line), this.mtu - 3)) {
        // Delivered asynchronously, like real notifications.
        setTimeout(() => this.deliver(frame), 0);
      }
    }
  }

  private deliver(frame: Uint8Array): void {
    if (!this.connected || !this.subscribed) return;
    if (this.faults.dropNotifications > 0) {
      this.faults.dropNotifications--;
      return;
    }
    if (this.faults.corruptNotifications > 0) {
      this.faults.corruptNotifications--;
      this.emitNotification(new Uint8Array(0)); // empty, malformed frame
      return;
    }
    this.emitNotification(frame);
    if (this.faults.duplicateNotifications > 0) {
      this.faults.duplicateNotifications--;
      this.emitNotification(frame);
    }
  }

  /** Frames and notifies an arbitrary message, as if the timer had sent it (duplicates, bad JSON...). */
  injectMessage(text: string): void {
    for (const frame of this.encoder.encode(new TextEncoder().encode(text), this.mtu - 3)) {
      setTimeout(() => this.deliver(frame), 0);
    }
  }

  /** Delivers raw bytes as a notification (tests use this for malformed input). */
  emitNotification(frame: Uint8Array): void {
    this.sentFrames.push(frame);
    this.txChar.setValue(frame);
    this.txChar.dispatch('characteristicvaluechanged', this.txChar);
  }

  receiveFrame(frame: Uint8Array): void {
    this.receivedFrames.push(frame);
    const r = this.assembler.push(frame);
    if (r.kind === 'complete') {
      const text = new TextDecoder().decode(r.message);
      setTimeout(() => this.device.receive(text, 'ble'), 2);
    }
  }
}

class VirtualCharacteristic extends Emitter implements BleCharacteristic {
  value: DataView | null = null;

  constructor(
    private readonly peripheral: VirtualBlePeripheral,
    private readonly role: 'tx' | 'rx',
  ) {
    super();
  }

  setValue(bytes: Uint8Array): void {
    const copy = bytes.slice();
    this.value = new DataView(copy.buffer);
  }

  async startNotifications(): Promise<this> {
    if (this.role !== 'tx') throw new DOMException('Not supported', 'NotSupportedError');
    if (!this.peripheral.connected) throw new DOMException('GATT Server is disconnected.', 'NetworkError');
    this.peripheral.subscribe(true);
    return this;
  }

  async stopNotifications(): Promise<this> {
    this.peripheral.subscribe(false);
    return this;
  }

  async writeValueWithResponse(data: Uint8Array): Promise<void> {
    if (this.role !== 'rx') throw new DOMException('Not supported', 'NotSupportedError');
    if (!this.peripheral.connected) throw new DOMException('GATT Server is disconnected.', 'NetworkError');
    if (data.length > this.peripheral.mtu - 3) throw new DOMException('Value too long', 'InvalidModificationError');
    await Promise.resolve();
    this.peripheral.receiveFrame(new Uint8Array(data));
  }
}
