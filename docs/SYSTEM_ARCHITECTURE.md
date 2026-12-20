# System Architecture

```
Laser emitter ──beam──▶ Receiver ──DOUT──▶ UNO R3 (D2/INT0) ──USB serial──▶ Browser dashboard (Web Serial)
                                                                                 └─▶ localStorage (sessions)
```

With the **UNO** the system runs fully offline. The dashboard is a static site served from the laptop (`npm run dev` or `npm run preview`), and it talks to the Arduino directly through the Web Serial API in Chrome or Edge.

The **ESP32** (v3) adds a Bluetooth LE path. The USB path above still works with either board:

```
Receiver ──DOUT──▶ ESP32 (GPIO 27 ISR, core 1: timing) ──Bluetooth LE (GATT, Web Bluetooth)──▶ dashboard on a laptop or phone
                         core 0: NimBLE host task                                                  (served from sfuracerbot.ca/lap-timer/,
                         USB serial: same protocol as the UNO ─────────(Web Serial)────────────▶    localhost or any static host)
```

There is **no Wi-Fi, no backend and no server-side code**. The website only serves static files; the browser talks to the timer directly and keeps history in its own local storage.

* The same `LapCore` timing code runs on both boards. On the ESP32 the edge ISR lives in IRAM and timestamps with the 1 µs `esp_timer`. The timing loop runs on core 1 and the NimBLE host on core 0. Bluetooth callbacks only post to a FreeRTOS queue that `loop()` drains, so radio activity can't delay or alter a timestamp.
* The Bluetooth link carries the **same JSON messages** as USB, split into frames of at most `MTU − 3` bytes (20 by default) with a small header ([BLUETOOTH_PROTOCOL.md](BLUETOOTH_PROTOCOL.md) §2). Each link has its own `seq`; events go to both links and replies only to the link that asked.
* Recovery reuses the serial protocol: a `seq` gap or a reconnect makes the dashboard request missing laps with `sync`. The ESP32 keeps the last 128 crossings for this.
* Race control over Bluetooth needs a passcode set over USB (PBKDF2 key on the device, challenge–response unlock); watching needs nothing ([BLUETOOTH_PROTOCOL.md](BLUETOOTH_PROTOCOL.md) §5).
* The dashboard's `BleTransport` presents the notifications as text, so the same parser, engine, views and tests serve USB, Bluetooth and simulation.

The earlier Wi-Fi design (ESP32 → HTTPS backend / Cloudflare Worker → dashboard) is preserved in git history: commit `7f2bd70` on `main`.

Details: [BLUETOOTH_PROTOCOL.md](BLUETOOTH_PROTOCOL.md), [ESP32_SETUP.md](ESP32_SETUP.md), [RACE_FORMATS.md](RACE_FORMATS.md), [ASTRO_INTEGRATION.md](ASTRO_INTEGRATION.md).

## Firmware (`firmware/`)

| Layer | File | Responsibility |
|---|---|---|
| ISR | `src/main.cpp` `sensorIsr()` | Reads the D2 level and `micros()`, and pushes them into a 32-entry ring buffer. Nothing else runs in the ISR: no Serial, no JSON, no blocking calls. |
| Loop | `src/main.cpp` `loop()` | Drains edges into LapCore, polls, handles commands, and sends the heartbeat and diagnostics. Never blocks, apart from Serial writes waiting for buffer space (see below). |
| Core | `lib/LapCore/src/LapCore.*` | A hardware-independent state machine covering timestamp extension, debounce, crossings, the minimum lap interval, obstruction warnings, session states and lap history. |
| Parser | `lib/LapCore/src/CommandParser.*` | Extracts fields from flat JSON command lines without heap allocation. |
| Config | `include/FirmwareConfig.h` | Version, pin, factory defaults and limits. Runtime settings live in EEPROM. |

### Timing path

1. The receiver output changes, and the INT0 ISR captures `micros()` within a few µs. Resolution is 4 µs.
2. LapCore extends the 32-bit timestamp to 64 bits using the signed distance from the newest value seen. That makes laps and session times correct across the 71.6-minute rollover. `poll()` runs every loop iteration, well inside the required 35-minute bound.
3. **Debounce without timing error.** A level change becomes a *candidate*. It's committed only if the level holds for `debounce_us`, and then it's committed at the candidate's **leading-edge timestamp**. Loop latency and debounce length therefore never shift the measured time.
4. **No overtaking.** `loop()` checks atomically that the ISR ring is empty, and that no INT0 flag is pending, together with the pin level and `micros()`. If edges are still queued, debounce decisions wait. Without this, a late glitch edge could be ignored.
5. **Missed-edge safety net.** If the pin level disagrees with the believed state and no edge is pending (for example after a ring overflow), a level change is synthesised at the poll time. An `edge_overflow` warning is also reported.
6. A blocked commit is a crossing:
   * `armed` → `running`, with the start timestamp set.
   * `running` → a lap, if the gap since the last accepted crossing is ≥ `min_lap`. Otherwise it's a reject.
   * The beam must clear (a debounced clear commit) before another crossing can happen. A vehicle sitting in the beam produces exactly one crossing.

### Memory (ATmega328P, 2 KB RAM)

| Use | Bytes |
|---|---|
| Ring buffer | 32 × 5 |
| Lap history | 16 × 8 (enough for resync after a short link loss) |
| Command line buffer | 160 |
| Serial TX buffer | 128 (raised from 64 via `-DSERIAL_TX_BUFFER_SIZE`) |

No dynamic allocation is used, and JSON is written straight to Serial with flash-resident strings. The build reports **1,049 B RAM (51.2%)** and **13,364 B flash (41.4%)**.

`Serial.print` waits whenever the 128-byte TX buffer is full. At 115200 baud that's at most a few ms, for example during a `sync` replay. Crossing timestamps come from the ISR, so this can delay messages but never changes measured times.

## Dashboard (`dashboard/`)

```
WebSerialTransport ─┐                          ┌─▶ React views (Timing, Diagnostics, History, Settings)
BleTransport ───────┤ (frames → FrameAssembler)│
                    ├─ text chunks ─▶ TimingEngine ─▶ AppController ──▶ localStorage
SimTransport ◀── VirtualDevice ─┘   (LineBuffer → parse → sequence → session)
     (random fragmentation)       ▲
                                  └── LapCore TS port (same rules as firmware)
```

| Module | Role |
|---|---|
| `protocol/` | Message types, `LineBuffer` (framing), `parseDeviceLine` (schema validation), command encoding. |
| `engine/engine.ts` | **The single event path for real and simulated data.** It handles sequence dedup and gap detection, reset detection, session state, lap dedup, resync requests, stale-link detection, and the message and error log. |
| `engine/clock.ts` | Estimates device time from heartbeats (the minimum offset over the last 10 samples). It's used **only** for the live, estimated timer. |
| `engine/stats.ts`, `format.ts`, `csv.ts` | Best, average and deltas. Display in ms (truncated). CSV keeps the exact µs. |
| `transport/` | Web Serial (port picker, read loop, unplug detection), Web Bluetooth (device chooser, GATT, framing, reconnect, unlock key derivation) and the simulated transport. |
| `sim/` | `VirtualDevice` emulates the firmware on top of a TypeScript port of `LapCore`; `VirtualBlePeripheral` emulates the ESP32's GATT service (with fault injection) for tests; plus the example-session generator. |
| `store/controller.ts` | Commands with acks and timeouts, connection handshake, Bluetooth auto-reconnect and unlock, session start/stop/reset, persistence, toasts. |

The dashboard makes **no network requests**: `npm run build` fails if the bundle contains `fetch`, XHR, EventSource, WebSocket, `sendBeacon` or an API URL (`scripts/check-no-backend.mjs`), and `tests/noBackend.test.ts` runs a whole Bluetooth race with those APIs trapped.

### Official versus estimated time

* **Official:** every lap time, crossing timestamp and session start shown on the board, in the table, chart, history and CSV comes from the Arduino.
* **Estimated:** the large live timer and the elapsed time while running. They're the device time estimated from heartbeats minus the last official crossing, and they're labelled *Live · browser estimate*. Once the lap completes, the official value replaces them.

### Data separation

Simulated sessions are tagged `source: "simulation"`. They're shown with an amber **SIM** badge and the hatched banner, and exported with `SIMULATION` in each row and `-SIMULATED` in the file name. They're never mixed into a driver's personal best with real data.
