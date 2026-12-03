# Hardware Validation Checklist

**Status: none of these checks have been carried out yet.** The firmware and dashboard have only been tested in software (unit tests in the simavr emulator, plus the dashboard simulation). Record the real results in the blank columns.

Equipment: a multimeter, the assembled stands, the vehicle or a cardboard "vehicle" of similar height and length, a phone that films at 240 fps (or a stopwatch), and a tape measure.

## 1. Power and voltage (before connecting to the Arduino)

| # | Check | Expected | Measured | Pass |
|---|---|---|---|---|
| 1.1 | Laser's rated voltage, from the label or datasheet | record it | | |
| 1.2 | Buck converter output, unloaded, set to the laser's rating | = 1.1 | | |
| 1.3 | Buck converter output with the laser connected | within ±5% of 1.1 | | |
| 1.4 | Laser current, if measurable | ≤ the module's rating | | |
| 1.5 | Battery voltage ≥ buck output + 1.5 V | yes | | |
| 1.6 | UNO 5V pin, with USB connected | 4.75–5.25 V | | |
| 1.7 | Receiver VCC–GND once wired | = 1.6 (or 3.3 V if chosen) | | |
| 1.8 | Receiver DOUT voltage, beam **on** the receiver | record it (≈0 V or ≈VCC) | | |
| 1.9 | Receiver DOUT voltage, beam **blocked** | the opposite of 1.8 | | |
| 1.10 | DOUT never exceeds 5.0 V | yes | | |

## 2. Output polarity and pull-up

1. Flash the firmware, connect the dashboard, and open **Diagnostics**.
2. With the beam aligned, *Raw pin D2* should match the logic level measured in 1.8.
3. Block the beam by hand. *Raw pin D2* should flip.
4. *Beam state* must read **CLEAR** when aligned and **BLOCKED** when blocked. If it's the other way round, open **Settings** and switch *Beam blocked when D2 reads* to the other level, then apply.
5. Turn the pull-up off and repeat. If the readings stay correct with it off, the output is push-pull. If the pin floats or reads wrong with it off, the output is open-collector, so keep the pull-up on.

| Result | Value |
|---|---|
| Blocked level (LOW/HIGH) | |
| Output type (push-pull / open-collector) | |
| Pull-up setting used | |

## 3. Alignment and track width

| # | Check | Result |
|---|---|---|
| 3.1 | Track width (emitter–receiver distance) | m |
| 3.2 | Beam stays CLEAR for 5 minutes with no vehicle, after counters are cleared (zero *Detected*) | |
| 3.3 | Beam height compared with the vehicle body, so the beam hits the solid body rather than gaps between wheels or wings | mm |
| 3.4 | Tap each stand: no false crossings (*Detected* stays 0) | |
| 3.5 | Maximum distance that still aligns reliably | m |

## 4. Ambient lighting

| # | Condition | False crossings in 5 min | Notes |
|---|---|---|---|
| 4.1 | Indoor lighting | | |
| 4.2 | Direct sunlight on the receiver | | |
| 4.3 | Sunlight from behind the emitter | | |
| 4.4 | Flicker sources (LED or fluorescent lights) | | |

If you see false crossings, shield the receiver with a short tube or hood, and raise the debounce in steps (1 → 2 → 5 ms). Watch *Rejected noise* in Diagnostics while doing it.

## 5. Repeated crossings and duplicate rejection

| # | Check | Expected | Result |
|---|---|---|---|
| 5.1 | 20 slow passes by hand, ≥ min-lap apart | 20 crossings and 19 laps in a session | |
| 5.2 | A vehicle with gaps (wings, wheels) passes once | 1 detected crossing. Extras show as *Rejected (min lap)*, not as laps | |
| 5.3 | Vehicle stops in the beam for 10 s | No extra laps, and the "Beam blocked" warning appears after `block_warn_ms` | |
| 5.4 | Two passes closer than min-lap | The second is rejected | |

## 6. Vehicle speed

| # | Speed | Passes | Detected | Missed | Notes |
|---|---|---|---|---|---|
| 6.1 | Slow (walking pace) | 10 | | | |
| 6.2 | Typical racing speed | 10 | | | |
| 6.3 | Maximum speed | 10 | | | |

A pass only counts if the beam stays blocked longer than the debounce time. At 10 m/s a 0.3 m body blocks it for about 30 ms, far above the 1 ms default, but check thin vehicles.

## 7. False positives

| # | Check | Result |
|---|---|---|
| 7.1 | People walking near (not through) the beam | |
| 7.2 | Dust, insects and spray, if outdoors | |
| 7.3 | Motor and ESC running next to the receiver wiring | |
| 7.4 | 30-minute idle soak: *Raw edges*, *Rejected noise* and *Detected* all 0 | |

## 8. Timing accuracy

The biggest expected error is the **ATmega328P clock**. UNO-class boards usually run it from a ceramic resonator, which can be off by up to about ±0.5% (≈5 ms per second, or 50 ms on a 10 s lap). The actual offset of this board is unknown until measured.

1. **Clock rate check.** Start a session. Make the first crossing while starting a reference timer: a phone stopwatch synchronised by eye, or better, a GPS or NTP-synced laptop clock. After about 10 minutes, make a second crossing. Compare the Arduino's lap time with the reference over a long interval, so that hand-reaction error (~0.1 s) is small relative to it.
   * Clock error (ppm) = (arduino − reference) / reference × 10⁶ = ______
2. **Short-lap agreement.** Film 10 passes at 240 fps with the beam line in frame. For each lap, compare the time between "nose at beam" frames (±4 ms) with the dashboard.

| Lap | Video (s) | Arduino (s) | Difference (ms) |
|---|---|---|---|
| 1 | | | |
| … | | | |

If the clock error is consistent and significant, a calibration factor can be added in firmware later. This hasn't been implemented.

## 9. Connection reliability

| # | Check | Expected | Result |
|---|---|---|---|
| 9.1 | 30-minute session, laptop on battery | No stale-link warnings and no sequence gaps (Diagnostics → Device) | |
| 9.2 | Unplug USB mid-session | Dashboard shows "Disconnected" and keeps its laps | |
| 9.3 | Plug back in and reconnect | The UNO resets, and the session is marked *interrupted* with its laps kept | |
| 9.4 | (With the 10 µF reset capacitor) repeat 9.2–9.3 | The session continues, and laps made during the outage are recovered | |
| 9.5 | Laptop sleep or lid close during a session | Behaves as in 9.2/9.3 | |
| 9.6 | Power-cycle the UNO | Boot # increments, and settings persist (EEPROM) | |

## Sign-off

| Tester | Date | Firmware | Dashboard commit | Notes |
|---|---|---|---|---|
| | | 1.0.0 | | |
