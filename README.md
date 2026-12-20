# SFU Racerbot — Lap Timing System

A low-cost laser-beam lap timer for testing the SFU Racerbot autonomous RC vehicle. A laser beam crosses the track onto a digital receiver, a microcontroller timestamps every beam break in hardware, and a **browser dashboard** shows live timing, lap history, race standings, diagnostics and CSV export.

Two timer boards are supported from one codebase:

* **ESP32** (v3): times laps on the board and advertises a **Bluetooth LE** service. The dashboard connects to it straight from a laptop or phone with **Connect Bluetooth**: no Wi-Fi, no backend, no server. USB still works as the fallback.
* **Arduino UNO R3** (v1, unchanged): USB only, fully offline.

The dashboard is a static page. It can be served from the **Astro** website at `sfuracerbot.ca/lap-timer/` as plain files, from `localhost`, or from any static host. It makes no network requests of its own: the build fails if it would. See [docs/ASTRO_INTEGRATION.md](docs/ASTRO_INTEGRATION.md).

> **Hardware status:** the firmware and dashboard have been tested in software only (unit tests, an AVR emulator, an ESP32 compile, and end-to-end tests against a simulated Bluetooth peripheral). No ESP32 has been flashed and no real Bluetooth connection has been made yet. The receiver's output polarity, supply voltages and laser rating are **unverified**. Work through [docs/HARDWARE_TESTING.md](docs/HARDWARE_TESTING.md) before relying on any measurement.

## Platforms and connections

| | UNO R3 (fallback) | ESP32 (provisional target `esp32dev`) |
|---|---|---|
| Sensor input | D2 (INT0) | GPIO 27 (configurable) — **3.3 V logic** |
| Timestamp resolution | 4 µs | 1 µs |
| Dashboard over USB (Web Serial) | yes | yes |
| Dashboard over Bluetooth LE (Web Bluetooth) | no | yes ([docs/BLUETOOTH_PROTOCOL.md](docs/BLUETOOTH_PROTOCOL.md)) |
| Race formats (laps / time limit) | finish decided by the dashboard | finish decided on the timer |
| Laps recoverable after a link drop | last 16 | last 128 |
| Settings storage | EEPROM | NVS flash |

The ESP32 path is: timer → Bluetooth LE → dashboard in the browser (Chrome/Edge on a computer, Chrome on Android). The Bluetooth link carries exactly the same JSON messages as USB serial, split into small frames. All timing, including race finishes, is decided on the ESP32.

**Who can do what:** anyone connected can watch live timing and laps. Starting, stopping and resetting sessions, and changing sensor settings, over Bluetooth need the **race-control passcode**. It is set on the ESP32 over USB and is never part of the website or the dashboard build. Over USB everything is allowed (physical access). Details: [docs/BLUETOOTH_PROTOCOL.md](docs/BLUETOOTH_PROTOCOL.md#5-race-control-authorisation).

**Browser requirements:** Web Bluetooth needs a supported browser and a secure page (HTTPS or `http://localhost`). It works in Chrome and Edge on Windows, macOS and ChromeOS and in Chrome on Android. It does **not** work on iPhone or iPad (any browser), in Firefox or in Safari, so not every phone can connect. The dashboard detects this and says so. Web Serial (USB) needs Chrome or Edge on a computer.

The previous Wi-Fi design (ESP32 → HTTPS backend / Cloudflare Worker → dashboard) has been removed. It is preserved in git history at commit `7f2bd70` on `main`.

## Contents

```
lap-timer/
├── firmware/                 PlatformIO project
│   ├── platformio.ini        envs: uno, esp32dev (build/upload), simavr (unit tests)
│   ├── include/              FirmwareConfig.h (UNO), Esp32Config.h (pins, BLE UUIDs and limits)
│   ├── lib/LapCore/src/      shared timing core, command parser, race finish (RaceCore)
│   ├── lib/BleCore/src/      BLE framing, TX queue, JSON writer, SHA-256/HMAC/PBKDF2, unlock limiter (ESP32)
│   ├── src/main.cpp          UNO: ISR, serial protocol, EEPROM settings
│   ├── src/esp32/            ESP32: ISR, serial + Bluetooth LE (NimBLE) links, NVS
│   └── test/                 Unity tests (simavr emulator; also compile for ESP32)
├── dashboard/                React + TypeScript + Vite + Tailwind
│   ├── src/                  protocol, engine, transports (Web Serial, Web Bluetooth), race, simulator, views
│   ├── scripts/              build-for-astro.mjs (static build for sfuracerbot.ca/lap-timer/), check-no-backend.mjs
│   └── tests/                Vitest suites
└── docs/
    ├── WIRING.md             wiring + voltage setup (UNO and ESP32)
    ├── SERIAL_PROTOCOL.md    message reference
    ├── BLUETOOTH_PROTOCOL.md GATT service, framing, reconnect/recovery, race-control passcode, browser support
    ├── ESP32_SETUP.md        board identification, flashing, passcode, connecting over Bluetooth
    ├── RACE_FORMATS.md       race rules, single-beam limits, open questions
    ├── ASTRO_INTEGRATION.md  adding the static dashboard to the Astro site
    ├── HARDWARE_TESTING.md   physical validation checklist
    └── SYSTEM_ARCHITECTURE.md
```

## Hardware

* ELEGOO UNO R3 (ATmega328P) and a USB cable
* Laser emitter, powered from a buck converter set to its rated voltage (**not** directly from a 9 V battery)
* Digital laser receiver (VCC 2.5–5 V, GND, DOUT) → **D2**
* The team's 3D-printed adjustable stands

### Current wiring (unverified on the real parts)

| From | To | Notes |
|---|---|---|
| Receiver VCC | UNO **5V** | Stated range 2.5–5.0 V. Use 3.3V if the module's datasheet calls for it. |
| Receiver GND | UNO **GND** | |
| Receiver DOUT | UNO **D2** (INT0) | Hardware interrupt. Internal pull-up on by default. "Blocked" level defaults to LOW and can be changed in Settings. |
| Laser emitter | Buck converter output | Set the converter to the laser's rated voltage **before** connecting it. Never wire it straight to a 9 V battery. |
| UNO USB | Laptop | Data cable, 115200 baud. |

The full wiring guide, voltage setup steps and the optional 10 µF anti-reset capacitor are in [docs/WIRING.md](docs/WIRING.md).

### Serial protocol (summary)

Newline-delimited JSON over USB serial at **115200 baud, 8N1**, protocol version 1. Each line is one flat JSON object.

* **Dashboard → UNO:** commands such as `hello`, `start` (with a session id), `stop`, `reset`, `set_config`, `diag` and `sync`. Each gets exactly one `ack`.
* **UNO → dashboard:** `hello`, `cfg`, `hb` (1 s heartbeat), `status`, `state`, `first`, `lap`, `reject`, `beam`, `warn`, `err`, `ack`. Every message carries a `seq` number.
* All timestamps and lap durations are **Arduino `micros()` values** (4 µs resolution, extended to 64 bits). The browser never substitutes its own clock for an official lap time.

Example lap event: `{"type":"lap","seq":214,"sid":3141592653,"lap":4,"t":4296152331,"us":11873216}`

The full message reference is in [docs/SERIAL_PROTOCOL.md](docs/SERIAL_PROTOCOL.md).

## Software requirements

* Windows 11 (other OSes should work)
* [Git](https://git-scm.com/)
* [PlatformIO Core](https://platformio.org/) (VS Code extension or CLI). It downloads the AVR toolchain, Unity and simavr on first use.
* Node.js 20+ and npm (developed with Node 26.13 and npm 11.20)
* **Chrome or Edge** on desktop. Web Serial isn't available in Firefox or Safari.

If you installed PlatformIO through the VS Code extension, `pio` may not be on your PATH. Either use the **PlatformIO Core CLI** terminal inside VS Code, or call it directly: `%USERPROFILE%\.platformio\penv\Scripts\pio.exe` (Windows) or `~/.platformio/penv/bin/pio` (macOS/Linux).

## Getting started on a new laptop

### 0. Clone the repository

The official repository is https://github.com/sfu-racerbot/lap-timer. Pushing needs write access from a repository admin. After the initial upload, changes go in through branches and pull requests; don't push directly to `main`, and never force-push.

```powershell
git clone https://github.com/sfu-racerbot/lap-timer.git
cd lap-timer
```

Git will prompt you to sign in to GitHub the first time.

All commands below are run from the repository root.

### 1. Dashboard

```powershell
cd dashboard
npm install          # first time only (needs internet once; offline afterwards)
npm test             # optional: confirm everything works (146 tests)
npm run dev          # opens on http://localhost:5173
```

You don't need any hardware to try it. Click **Simulation** in the header (see [Simulation mode](#simulation-mode-no-hardware-needed)).

For a production build: `npm run build`, then `npm run preview` (http://localhost:4173). Web Serial and Web Bluetooth only work over `localhost` or HTTPS.

### 2. Firmware

You only need this if you're flashing a board. Building and testing never touch the board. For the ESP32 (build, flash, passcode), follow [docs/ESP32_SETUP.md](docs/ESP32_SETUP.md).

```powershell
cd firmware
pio run -e uno                       # compile (no upload)
pio test -e simavr --without-uploading   # optional: unit tests in the emulator
pio device list                      # find the UNO's COM port (e.g. COM4, VID:PID 2341:0043)
pio run -e uno -t upload --upload-port COM4
```

The COM port number differs between laptops, so check `pio device list` on yours. Close the dashboard connection or serial monitor first, because only one program can hold the port. To watch raw messages, run `pio device monitor -b 115200`.

### 3. Connect over USB

Open the dashboard, click **Connect USB**, and pick the UNO's (or ESP32's) port. The UNO resets when the port opens, and after about 2 s the link pill shows **Connected**.

### 4. Connect over Bluetooth (ESP32 only)

1. Once, over USB: **Settings → Bluetooth (ESP32)** → set the race-control passcode ([docs/ESP32_SETUP.md](docs/ESP32_SETUP.md) §3).
2. Power the ESP32 anywhere within radio range (a USB power bank is fine).
3. In Chrome/Edge on a computer or Chrome on Android, open the dashboard over HTTPS or `localhost`, click **Connect Bluetooth**, and choose **`RB-LapTimer-XXXX`**.
4. Live timing, laps and history appear at once. To start, stop or reset, enter the passcode under **Unlock race control**.
5. If the link drops, the dashboard reconnects by itself and fetches any laps it missed. The ESP32 keeps timing meanwhile.

## Configuring the sensor

1. Open **Diagnostics**. The dashboard turns on the device's 5 Hz diagnostic stream.
2. Align the beam. **Beam state** must read **CLEAR**. Block the beam by hand and it must read **BLOCKED**.
3. If that's inverted, go to **Settings** → *Beam blocked when D2 reads* → choose the other level → **Apply to device**.
4. Set the **minimum lap** comfortably below the fastest real lap (default 3000 ms). Leave the **debounce** at 1000 µs unless you see noise.

Settings are stored in the Arduino's EEPROM, and they can only change while no session is armed or running.

## Running a timing session

1. Enter a session name and driver/vehicle on the **Timing** view.
2. Click **Start**. The session becomes **ARMED**.
3. The first crossing starts the clock (**RUNNING**). Each later valid crossing completes a lap.
4. The large timer is a **live browser estimate**. Each lap's official time is measured by the timer and shown under *Last lap · Arduino measured* (or *ESP32 measured*), in the table and in the chart.
5. **Stop** ends the session and keeps the results. **Reset** asks for confirmation, then clears the board: you can keep the session in History or discard it.

Rules enforced on the Arduino:
* A vehicle sitting in the beam can't produce extra laps, because the beam must clear first.
* Glitches shorter than the debounce time are ignored.
* Crossings closer than the minimum lap interval are rejected and counted.

## Simulation mode (no hardware needed)

Click **Simulation** in the header. A hatched amber banner marks everything as simulated. The simulated device emulates the firmware, using a TypeScript port of the same timing core, and its output goes through the same parser and engine as real serial data. The simulation controls let you:

* trigger manual vehicle crossings, or continuous laps with a set mean and variation
* block the beam, inject noise bursts, and add "bounce" double-triggers
* drop and reconnect the USB link, or reset the device
* **generate an example session**, which runs on a fast-forwarded clock and is saved to History

Simulated sessions carry a **SIM** badge, are labelled `SIMULATION` in CSV, and never count toward real personal bests.

## Race heats

Tick **Race heat** on the Timing view and set a race name plus a lap count and/or time limit. The heat finishes by itself on the deciding crossing. Heats with the same race name and format are ranked in **History** (winner ★, DNF for heats that didn't finish). One beam can't tell cars apart, so each heat is **one car on track**. Rules, limits and open questions: [docs/RACE_FORMATS.md](docs/RACE_FORMATS.md).

## Exporting results

* On the Timing view, **Export CSV** exports the current session.
* On the History view, you can export one session or **Export all**.

There's one row per lap. Columns: `lap_time_ms` (3 decimals), exact `lap_time_us`, the device `crossing_timestamp_us`, `delta_to_best_ms` and `is_best`, plus the session name, driver, source, firmware and status.

History is kept in this browser's local storage, on this laptop only, so export anything you need to keep.

## Tests

None of these commands upload anything to a board.

```powershell
# Firmware: both builds, unit tests in the simavr emulator, and an ESP32 compile of every test suite
cd firmware
pio run -e uno -e esp32dev
pio test -e simavr --without-uploading
pio test -e esp32dev --without-uploading --without-testing

# Dashboard (npm run build also checks the bundle makes no network requests)
cd ..\dashboard
npm test
npm run build

# Dashboard build for the Astro website (sub-path /lap-timer/)
npm run build:astro -- --path /lap-timer/
```

Last run on 2026-12-19 (Windows 11, Node 26.13.1, PlatformIO espressif32 6.13.0, NimBLE-Arduino 1.4.3):

| Check | Result |
|---|---|
| `pio run -e uno` | Success. RAM 1,049 B (51.2%), flash 13,364 B (41.4%), unchanged from v1 |
| `pio run -e esp32dev` | Success. RAM 47,748 B (14.6%), flash 595,645 B (45.4% of the 1.25 MB app partition) |
| `pio test -e simavr` | 56/56 passed: `test_lapcore` 19, `test_command_parser` 6, `test_racecore` 8, `test_blecore_framing` 13, `test_blecore_crypto` 10 |
| `pio test -e esp32dev --without-testing` | All 5 suites compile for ESP32 (not run: no board) |
| dashboard `npm test` | 146/146 passed in 9 files (incl. 20 Bluetooth end-to-end, 11 framing, 6 auth, 43 no-backend) |
| dashboard `npm run build` / `build:astro` | Success / success, both verified to make no network requests |

These are software results only. They don't show that the physical sensor, wiring or timing accuracy work.

## Known limitations

* **No hardware validation yet.** Everything has been exercised only in unit tests, the simavr emulator and the dashboard simulation.
* **Receiver polarity and pull-up are unverified.** The firmware defaults to "blocked = LOW" with the pull-up on. Confirm this with the Diagnostics view.
* **Clock accuracy.** The UNO's ceramic resonator can be off by up to about ±0.5% (about 50 ms on a 10 s lap). No calibration factor is implemented.
* **Connecting resets the UNO.** Opening the serial port resets the board through DTR, so reconnecting mid-session marks the session *interrupted* (completed laps are kept). The optional 10 µF capacitor in WIRING.md avoids this.
* **Limited resync.** The UNO keeps only the last 16 crossings, so after a long link drop, older missed laps can't be recovered.
* **Single beam.** It can't identify which vehicle crossed or why the beam is blocked, so races run as one-car heats ([docs/RACE_FORMATS.md](docs/RACE_FORMATS.md)).
* **Bluetooth not yet tested on real hardware.** Range, throughput, the negotiated MTU and reconnect behaviour on real phones and laptops are unmeasured (HARDWARE_TESTING §11). The ESP32 board model and flash size and the receiver's 3.3 V behaviour are unconfirmed.
* **One Bluetooth client at a time.** Whoever connects first holds the timer's Bluetooth link; others can use USB.
* **Bluetooth is unencrypted by default.** Live timing can be overheard nearby. Race control is protected by the passcode challenge, but a weak passcode could be guessed offline from a recorded unlock, so use a long one ([BLUETOOTH_PROTOCOL.md](docs/BLUETOOTH_PROTOCOL.md) §5).
* **Browser limits.** Web Bluetooth needs Chrome/Edge on a computer or Chrome on Android; iPhone/iPad, Firefox and Safari can't connect. Web Serial needs Chrome or Edge on a computer. Both need `localhost` or HTTPS. Session history lives in that browser's local storage on that laptop only, so export CSVs to keep results.

## Remaining hardware validation tasks

None of these have been done yet. The full checklist with tables to fill in is [docs/HARDWARE_TESTING.md](docs/HARDWARE_TESTING.md).

- [ ] §1 Measure the laser rating, buck converter output, UNO 5V, receiver VCC and DOUT levels (before connecting to the Arduino)
- [ ] §2 Confirm the receiver's output polarity and whether it needs the pull-up
- [ ] §3 Alignment, track width and stand stability
- [ ] §4 False crossings under indoor light, sunlight and flicker sources
- [ ] §5 Repeated crossings, duplicate rejection and a vehicle parked in the beam
- [ ] §6 Detection at slow, racing and maximum vehicle speed
- [ ] §7 False positives from people, dust and motor/ESC noise, plus a 30-minute idle soak
- [ ] §8 Timing accuracy against a reference clock and 240 fps video
- [ ] §9 Connection reliability: long sessions, unplug/replug, sleep and power cycles
- [ ] §10 ESP32: 3.3 V receiver compatibility on GPIO 27, USB, reboot recovery, race finish
- [ ] §11 Bluetooth: discovery and connection per platform, passcode and unlock, range at the track, drop-out recovery, motor/ESC interference, 30-minute session
- [ ] Sign-off table filled in with the firmware version and dashboard commit tested

## Troubleshooting

| Symptom | Fix |
|---|---|
| **Connect USB** is greyed out | Use Chrome or Edge, and open the page over `http://localhost` or HTTPS. |
| **Connect Bluetooth** is greyed out | Hover it for the reason: needs Chrome/Edge (computer) or Chrome (Android), and HTTPS or `localhost`. iPhones can't use it. |
| Timer not in the Bluetooth chooser | Check it's powered and that no other phone/laptop is connected to it. Turn the computer's Bluetooth on. On Android, allow Nearby devices/Location for Chrome. |
| "Unlock race control" / start refused over Bluetooth | Enter the passcode. "No Bluetooth passcode is set": set one over USB (Settings → Bluetooth). "Locked": wait for the lockout after wrong passcodes. |
| Bluetooth keeps reconnecting | Move closer, away from metal and motor wiring. Diagnostics → Bluetooth shows drops and lost frames. USB always works. |
| The port can't be opened | Close the PlatformIO serial monitor, Arduino IDE or any other dashboard tab. |
| "No response from the device" | Check the firmware is uploaded (`pio run -e uno -t upload`) and the right port was chosen. Look at the Diagnostics log. |
| Session marked *interrupted* after reconnecting | Expected: opening the port resets the UNO. Completed laps are kept. See WIRING.md for the optional 10 µF capacitor. |
| Beam state inverted | Change the polarity in Settings (see "Configuring the sensor"). |
| Laps missing at speed | Check that *Detected* increments for each pass in Diagnostics. Lower the beam onto the solid body, or reduce the debounce. |
| Extra or false laps | Raise the minimum lap. Shield the receiver from sunlight. Raise the debounce. |
| "Beam blocked continuously" | Check in turn: something in the beam, emitter alignment, emitter power. A single receiver can't tell these apart. |
| Lap times differ slightly from a stopwatch | See HARDWARE_TESTING.md §8: the UNO's resonator can be off by up to about 0.5%. |

## Further reading

* [docs/SYSTEM_ARCHITECTURE.md](docs/SYSTEM_ARCHITECTURE.md): design and the timing-accuracy reasoning
* [docs/SERIAL_PROTOCOL.md](docs/SERIAL_PROTOCOL.md): the full protocol
* [docs/HARDWARE_TESTING.md](docs/HARDWARE_TESTING.md): validation checklist (§10: ESP32, §11: Bluetooth)
* [docs/BLUETOOTH_PROTOCOL.md](docs/BLUETOOTH_PROTOCOL.md), [docs/ESP32_SETUP.md](docs/ESP32_SETUP.md), [docs/RACE_FORMATS.md](docs/RACE_FORMATS.md), [docs/ASTRO_INTEGRATION.md](docs/ASTRO_INTEGRATION.md)
