# System Architecture

```
Laser emitter ──beam──▶ Receiver ──DOUT──▶ UNO R3 (D2/INT0) ──USB serial──▶ Browser dashboard (Web Serial)
                                                                                 └─▶ localStorage (sessions)
```

With the **UNO** the system runs fully offline. The dashboard is a static site served from the laptop (`npm run dev` or `npm run preview`), and it talks to the Arduino directly through the Web Serial API in Chrome or Edge.

The **ESP32** (v2) adds a network path. The UNO path above still works with either board:

```
Receiver ──DOUT──▶ ESP32 (GPIO 27 ISR, core 1: timing) ──Wi-Fi, HMAC-signed HTTPS──▶ backend ──SSE──▶ dashboard (any browser)
                         core 0: net task, NVS outbox                     (stores results,     sfuracerbot.ca (planned)
                         USB serial: same protocol as the UNO               relays commands)
```

* The same `LapCore` timing code runs on both boards. On the ESP32 the edge ISR lives in IRAM and timestamps with the 1 µs `esp_timer`. The timing loop runs on core 1 and the Wi-Fi/HTTP task on core 0. They share data only through a mutex-protected outbox and a command queue, so network stalls can't delay or alter a timestamp.
* Events carry a permanent identity (boot counter, event id) and are acknowledged only after the backend has stored them, which gives exactly-once delivery over lost responses, outages and reboots.
* The dashboard's `RemoteTransport` turns the backend's SSE stream back into serial-protocol lines, so the same parser, engine, views and tests serve USB, network and simulation.

Details: [NETWORK_API.md](NETWORK_API.md), [ESP32_SETUP.md](ESP32_SETUP.md), [RACE_FORMATS.md](RACE_FORMATS.md), [DEPLOYMENT.md](DEPLOYMENT.md).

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
| `transport/` | Web Serial (port picker, read loop, unplug detection) and the simulated transport. |
| `sim/` | `VirtualDevice` emulates `main.cpp` on top of a TypeScript port of `LapCore`, plus the example-session generator. |
| `store/controller.ts` | Commands with acks and timeouts, connection handshake, session start/stop/reset, persistence, toasts. |

### Official versus estimated time

* **Official:** every lap time, crossing timestamp and session start shown on the board, in the table, chart, history and CSV comes from the Arduino.
* **Estimated:** the large live timer and the elapsed time while running. They're the device time estimated from heartbeats minus the last official crossing, and they're labelled *Live · browser estimate*. Once the lap completes, the official value replaces them.

### Data separation

Simulated sessions are tagged `source: "simulation"`. They're shown with an amber **SIM** badge and the hatched banner, and exported with `SIMULATION` in each row and `-SIMULATED` in the file name. They're never mixed into a driver's personal best with real data.
