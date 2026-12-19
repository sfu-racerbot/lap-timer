// Build-time constants for the ESP32 (esp32dev) firmware. Runtime sensor
// settings are changed from the dashboard (set_config) and stored in NVS.
// The Bluetooth race-control passcode is NOT here: it is set over USB serial
// (ble_pass) and only a salted PBKDF2 key derived from it is stored in NVS,
// so no secret is ever compiled in or committed. See docs/ESP32_SETUP.md.
#pragma once

#define FW_VERSION "3.0.0-esp32-ble"
#define PROTOCOL_VERSION 1
#define DEVICE_NAME "sfu-racerbot-laptimer"
#define BOARD_NAME "esp32"

// Receiver DOUT. PROVISIONAL: GPIO 27 pending Shaunak's wiring. Override with
// build_flags = -DSENSOR_PIN=<n> in platformio.ini. Allowed: an input-capable
// GPIO that is not a strapping pin (0, 2, 5, 12, 15) and not wired to the
// module's flash (6-11). GPIO 34-39 work but have no internal pull-up.
#ifndef SENSOR_PIN
#define SENSOR_PIN 27
#endif

// Factory defaults (same as the UNO). UNVERIFIED for the purchased receiver.
#define DEFAULT_BLOCKED_LEVEL 0
#define DEFAULT_PULLUP 1
#define DEFAULT_DEBOUNCE_US 1000UL
#define DEFAULT_MIN_LAP_MS 3000UL
#define DEFAULT_BLOCK_WARN_MS 2000UL

#define DEBOUNCE_US_MAX 50000UL
#define MIN_LAP_MS_MIN 100UL
#define MIN_LAP_MS_MAX 600000UL
#define BLOCK_WARN_MS_MIN 100UL
#define BLOCK_WARN_MS_MAX 60000UL

// Race formats accepted in `start` (0 = off).
#define RACE_LAPS_MAX 10000UL
#define RACE_MS_MAX 86400000UL  // 24 h

#define HEARTBEAT_INTERVAL_MS 1000UL
#define DIAG_INTERVAL_MS 200UL
#define DIAG_NOISE_EVENTS_PER_S 20

#define EDGE_RING_SIZE 64  // power of two
#define CMD_LINE_MAX 256   // longest command (ble_pass with a 64-char passcode) is ~110

// ------------------------------------------------------------ Bluetooth LE
// GATT layout (docs/BLUETOOTH_PROTOCOL.md). Changing a UUID breaks every
// deployed dashboard: keep these in step with dashboard/src/transport/bleUuids.ts.
#define BLE_NAME_PREFIX "RB-LapTimer"  // advertised as RB-LapTimer-XXXX (end of the BT MAC)
#define BLE_SERVICE_UUID "b5d10001-8c3e-4f6a-9e21-6a7c3f0d2b14"
#define BLE_RX_CHAR_UUID "b5d10002-8c3e-4f6a-9e21-6a7c3f0d2b14"  // dashboard -> timer: write
#define BLE_TX_CHAR_UUID "b5d10003-8c3e-4f6a-9e21-6a7c3f0d2b14"  // timer -> dashboard: notify

#define BLE_PREFERRED_MTU 247  // offered to the client; 23 (20-byte payload) always works
#define BLE_FRAME_MAX 244      // largest ATT payload handled (MTU 247 - 3)
#define BLE_RX_QUEUE_LEN 32    // frames/events from the BLE host task to loop()
#define BLE_TX_QUEUE_BYTES 8192  // whole messages waiting to be notified
#define BLE_NOTIFY_BURST 8     // frames handed to the stack per loop() pass
#define BLE_TX_POWER_DBM 9     // +9 dBm, the ESP32 maximum

// PBKDF2 iterations for the race-control passcode. Derivation runs once, on
// the device when the passcode is set (~0.5 s) and in the browser on unlock.
#define BLE_AUTH_ITERATIONS 10000UL

// 1: also require an encrypted (LE Secure Connections, "Just Works") link for
// the timing characteristics. Protects against passive eavesdropping but
// makes the operating system show a pairing prompt, and support differs
// between browsers and platforms, so it is off until tested on the club's
// laptops and phones (docs/HARDWARE_TESTING.md §11).
#ifndef BLE_REQUIRE_ENCRYPTION
#define BLE_REQUIRE_ENCRYPTION 0
#endif
