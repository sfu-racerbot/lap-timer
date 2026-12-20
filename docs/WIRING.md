# Wiring

> **None of the electrical details below have been verified on the purchased parts.** The receiver figures come from the team discussion (VCC 2.5–5.0 V, GND, DOUT), and the laser's rating is unknown. Do the measurements in [HARDWARE_TESTING.md](HARDWARE_TESTING.md) §1 before connecting anything to the Arduino.

## Overview

```
 TRACK SIDE A                                   TRACK SIDE B
┌─────────────────┐     laser beam      ┌──────────────────┐        USB        ┌────────┐
│ Laser emitter   │ ──────────────────▶ │ Laser receiver   │──DOUT──▶ D2  UNO ──┤ Laptop │
│ (own supply via │                     │ VCC ◀── 5V  UNO  │                    └────────┘
│  buck converter)│                     │ GND ─── GND UNO  │
└─────────────────┘                     └──────────────────┘
```

The emitter and receiver are linked only optically, so they don't need a common ground.

## Receiver → Arduino UNO R3

| Receiver pin | UNO pin | Notes |
|---|---|---|
| VCC | **5V** | The stated range is 2.5–5.0 V, so 5 V is at the top of it. Confirm the module's rating, and use 3.3V instead if the board's markings or datasheet call for it. |
| GND | **GND** | |
| DOUT | **D2** | D2 is INT0, the hardware interrupt. The internal pull-up is on by default and can be changed in Settings. |

* Keep the receiver wire short, or use twisted pair (DOUT twisted with GND) for runs over about 1 m. Route it away from motor and ESC wiring.
* A 100 nF ceramic capacitor across VCC–GND at the receiver module is cheap insurance against supply noise.
* **Never** let DOUT exceed 5 V. If the receiver is ever powered from more than 5 V, its output needs a level shifter or divider.

## Laser emitter power

**Don't connect the laser straight to a 9 V battery.** Most small laser diode modules are rated for 3–5 V, and over-voltage destroys them quickly.

1. Find the emitter's rated voltage on its label, listing or datasheet. If it can't be confirmed, treat it as **unknown** and start at the lowest plausible value, 3.0 V.
2. Connect the buck converter **input** to the battery or supply, with **nothing on the output**.
3. Use a multimeter on the converter output, and turn the trim pot until the output matches the laser's rated voltage.
4. Check that the battery's voltage is at least about 1.5 V above the output voltage. Most buck converters need that headroom.
5. Switch off, connect the laser with the correct polarity, switch on, and measure again under load. Also measure the current with the meter in series if possible. Compare it with the module's rating.
6. Lock the trim pot, or mark its position, so it can't drift during transport.

A 5 V laser module could also run from the UNO's 5 V pin if the receiver and laser sit on the same side of the track. The design above uses a separate supply because the emitter sits across the track.

## Optional: stop the UNO resetting when the dashboard connects

On Windows, opening the serial port pulses DTR, which resets the UNO. Each connection therefore starts a fresh boot, and any session the device was timing ends (the dashboard keeps the laps it already received and marks the session interrupted).

To let the dashboard reconnect mid-session and recover missed laps:

* Fit a **10 µF electrolytic capacitor between RESET (+) and GND (−)** on the UNO header.
* **Remove it before uploading firmware**, because uploads need the auto-reset.

This is optional, and the system works without it.

## Receiver → ESP32 (provisional, Shaunak to confirm)

> The ESP32's GPIO pins are **3.3 V only and not 5 V tolerant.** A receiver powered from 5 V can drive DOUT to 5 V and damage the ESP32.

| Receiver pin | ESP32 pin | Notes |
|---|---|---|
| VCC | **3V3** | The stated receiver range (2.5–5.0 V) includes 3.3 V. Powering it from 3V3 keeps DOUT within the ESP32's limits. Verify detection at 3.3 V (HARDWARE_TESTING §10.1). |
| GND | **GND** | |
| DOUT | **GPIO 27** | Provisional default, configurable at build time (`-DSENSOR_PIN`, see ESP32_SETUP.md). Internal pull-up on by default. Avoid GPIO 0, 2, 5, 12, 15 (boot strapping) and 6–11 (flash). |

* If the receiver must run at 5 V, put a level shifter or a resistor divider (e.g. 10 kΩ / 20 kΩ) between DOUT and GPIO 27, and re-check the timing in HARDWARE_TESTING §8, because a divider slows the edges slightly.
* The same notes on short or twisted wiring and the 100 nF decoupling capacitor apply.
* Power the ESP32 from USB (laptop, or a USB power bank at the track). Bluetooth LE draws far less than Wi-Fi did, but some power banks switch off below about 50–100 mA, so check that the bank stays on with the timer idle (HARDWARE_TESTING §11).
* Keep the board out of metal enclosures and away from the motor/ESC wiring: the Bluetooth antenna is the PCB trace at the end of the module.
* The laser emitter wiring doesn't change.

## Laptop side

* Use a known-good USB data cable. Charge-only cables aren't detected.
* This UNO currently enumerates as **USB VID:PID 2341:0043** (COM4 at the time of writing). Some ELEGOO boards use a CH340 chip (VID 1A86) instead.
* Close the PlatformIO serial monitor before connecting the dashboard. Only one program can hold the COM port at a time.
