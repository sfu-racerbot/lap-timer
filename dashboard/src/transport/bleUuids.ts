// GATT layout of the ESP32 lap timer (docs/BLUETOOTH_PROTOCOL.md). Must match
// firmware/include/Esp32Config.h. Web Bluetooth requires lower-case UUIDs.

export const BLE_SERVICE_UUID = 'b5d10001-8c3e-4f6a-9e21-6a7c3f0d2b14';
/** Dashboard -> timer: command frames (write with response). */
export const BLE_RX_CHAR_UUID = 'b5d10002-8c3e-4f6a-9e21-6a7c3f0d2b14';
/** Timer -> dashboard: event frames (notify). */
export const BLE_TX_CHAR_UUID = 'b5d10003-8c3e-4f6a-9e21-6a7c3f0d2b14';
/** Advertised name prefix; the timer appends the end of its Bluetooth address. */
export const BLE_NAME_PREFIX = 'RB-LapTimer';
