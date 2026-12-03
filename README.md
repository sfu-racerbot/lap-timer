# SFU Racerbot — Lap Timing System

A low-cost laser-beam lap timer for testing the SFU Racerbot autonomous RC vehicle. A laser beam crosses the track onto a digital receiver, an **Arduino UNO R3** timestamps every beam break in hardware, and a **browser dashboard** shows live timing, lap history, diagnostics and CSV export. It runs fully offline over USB.

> **Hardware status:** the firmware and dashboard have been tested in software only. No physical hardware validation has been done yet. The receiver's output polarity, supply voltages and laser rating are **unverified**. Work through [docs/HARDWARE_TESTING.md](docs/HARDWARE_TESTING.md) before relying on any measurement.

## Current platform: Arduino UNO R3 over USB serial

The current implementation targets **only the Arduino UNO R3 (ATmega328P)**, connected to the laptop by a **USB cable**. The dashboard talks to it over USB serial through the browser's Web Serial API. There is no wireless link.

> **ESP board: not started.** A teammate is bringing an ESP board for possible wireless integration later. Nothing in this repository supports an ESP board yet: no PlatformIO environment, no Wi-Fi or Bluetooth transport, and no protocol changes. Discuss the design with the team before adding any. The serial protocol ([docs/SERIAL_PROTOCOL.md](docs/SERIAL_PROTOCOL.md)) and the dashboard's transport layer (`dashboard/src/transport/`) are the natural integration points.

## Contents

```
Racerbot-Lap-Timing/
├── firmware/                 PlatformIO project (ATmega328P)
│   ├── platformio.ini        envs: uno (build/upload), simavr (unit tests, cannot upload)
│   ├── include/FirmwareConfig.h
│   ├── lib/LapCore/src/      hardware-independent timing core + command parser
│   ├── src/main.cpp          ISR, serial protocol, EEPROM settings
│   └── test/                 Unity tests (run in the simavr emulator)
├── dashboard/                React + TypeScript + Vite + Tailwind
│   ├── src/                  protocol, engine, transports, simulator, views
│   └── tests/                Vitest suites
└── docs/
    ├── WIRING.md             wiring + voltage setup
    ├── SERIAL_PROTOCOL.md    message reference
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

The repository is private, so you need to accept the collaborator invitation first (check your email or https://github.com/notifications).

```powershell
git clone https://github.com/<owner>/Racerbot-Lap-Timing.git
cd Racerbot-Lap-Timing
```

Replace `<owner>` with the GitHub account that hosts the repository. Git will prompt you to sign in to GitHub the first time.

All commands below are run from the repository root (the `Racerbot-Lap-Timing` folder).

### 1. Dashboard

```powershell
cd dashboard
npm install          # first time only (needs internet once; offline afterwards)
npm test             # optional: confirm everything works (53 tests)
npm run dev          # opens on http://localhost:5173
```

You don't need any hardware to try it. Click **Simulation** in the header (see [Simulation mode](#simulation-mode-no-hardware-needed)).

For a production build: `npm run build`, then `npm run preview` (http://localhost:4173). Web Serial only works over `localhost` or HTTPS.

### 2. Firmware

You only need this if you're flashing the UNO. Building and testing never touch the board.

```powershell
cd firmware
pio run -e uno                       # compile (no upload)
pio test -e simavr --without-uploading   # optional: unit tests in the emulator
pio device list                      # find the UNO's COM port (e.g. COM4, VID:PID 2341:0043)
pio run -e uno -t upload --upload-port COM4
```

The COM port number differs between laptops, so check `pio device list` on yours. Close the dashboard connection or serial monitor first, because only one program can hold the port. To watch raw messages, run `pio device monitor -b 115200`.

### 3. Connect

Open the dashboard, click **Connect Arduino**, and pick the UNO's port. The UNO resets when the port opens, and after about 2 s the link pill shows **Connected**.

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
4. The large timer is a **live browser estimate**. Each lap's official time is measured by the Arduino and shown under *Last lap · Arduino measured*, in the table and in the chart.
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

## Exporting results

* On the Timing view, **Export CSV** exports the current session.
* On the History view, you can export one session or **Export all**.

There's one row per lap. Columns: `lap_time_ms` (3 decimals), exact `lap_time_us`, the device `crossing_timestamp_us`, `delta_to_best_ms` and `is_best`, plus the session name, driver, source, firmware and status.

History is kept in this browser's local storage, on this laptop only, so export anything you need to keep.

## Tests

None of these commands upload anything to the Arduino.

```powershell
# Firmware build and unit tests (real AVR build run in the simavr emulator)
cd firmware
pio run -e uno
pio test -e simavr --without-uploading

# Dashboard
cd ..\dashboard
npm test
npm run build
```

Last run on 2026-12-03 (Windows 11, Node 26.13.1, npm 11.20.0):

| Check | Result |
|---|---|
| `pio run -e uno` | Success. RAM 1,049 B (51.2%), flash 13,364 B (41.4%) |
| `pio test -e simavr --without-uploading` | 25/25 passed (`test_command_parser`, `test_lapcore`) |
| `npm test` | 53/53 passed in 4 files |
| `npm run build` | Success |

These are software results only. They don't show that the physical sensor, wiring or timing accuracy work.

## Known limitations

* **No hardware validation yet.** Everything has been exercised only in unit tests, the simavr emulator and the dashboard simulation.
* **Receiver polarity and pull-up are unverified.** The firmware defaults to "blocked = LOW" with the pull-up on. Confirm this with the Diagnostics view.
* **Clock accuracy.** The UNO's ceramic resonator can be off by up to about ±0.5% (about 50 ms on a 10 s lap). No calibration factor is implemented.
* **Connecting resets the UNO.** Opening the serial port resets the board through DTR, so reconnecting mid-session marks the session *interrupted* (completed laps are kept). The optional 10 µF capacitor in WIRING.md avoids this.
* **Limited resync.** The UNO keeps only the last 16 crossings, so after a long link drop, older missed laps can't be recovered.
* **USB only, single beam.** There's no wireless link (see the ESP note above), and a single beam can't identify which vehicle crossed or why it is blocked.
* **Browser limits.** Web Serial needs Chrome or Edge on desktop, served over `localhost` or HTTPS. Session history lives in that browser's local storage on that laptop only, so export CSVs to keep results.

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
- [ ] Sign-off table filled in with the firmware version and dashboard commit tested

## Troubleshooting

| Symptom | Fix |
|---|---|
| **Connect Arduino** is greyed out | Use Chrome or Edge, and open the page over `http://localhost`. |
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
* [docs/HARDWARE_TESTING.md](docs/HARDWARE_TESTING.md): validation checklist
