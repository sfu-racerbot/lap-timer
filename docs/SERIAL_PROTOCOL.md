# Serial Protocol (v1)

Newline-delimited JSON over USB serial, **115200 baud, 8N1**. One JSON object per line, terminated by `\n` (the dashboard also accepts `\r\n`). Both directions use flat objects. There are no nested objects or arrays, and strings never contain escapes.

## Conventions

| Item | Rule |
|---|---|
| Timestamps (`t`, `up`, `start`) | **Device microseconds** from `micros()`. The firmware extends them to 64 bits so they stay monotonic across the 71.6-minute `micros()` rollover. They are authoritative, and the dashboard never substitutes browser arrival times. |
| Durations (`us`) | Integer microseconds, computed on the Arduino as the difference of two crossing timestamps. |
| Resolution | 4 µs (`micros()` at 16 MHz), reported as `res_us` in `hello`. |
| `seq` | Every device message carries a sequence number that increments per message and restarts at 1 after each boot. The dashboard uses it to drop duplicates and detect gaps. |
| `boot` | A boot counter stored in EEPROM and incremented on every power-up or reset. A change means the Arduino reset. |
| `sid` | A non-zero uint32 session id chosen by the dashboard in `start`. It's echoed in every session event. |
| Line length | Commands to the device must stay under 160 bytes, including the newline. Longer lines are discarded with `err line_too_long`. |

## Dashboard → device commands

Every command may include `"id"` (uint32). The device answers each command with exactly one `ack` that echoes `id` and `cmd`.

| Command | Fields | Effect |
|---|---|---|
| `hello` | – | Replies `hello`, `cfg`, `status`, `ack`. |
| `ping` | – | `ack` only. |
| `status` | – | Replies `status`. |
| `start` | `sid` (uint32 ≥ 1) | idle/stopped → **armed**. Clears the previous session's laps on the device. Rejected with `busy` while armed or running. |
| `stop` | – | armed/running → **stopped**, keeping laps. Rejected with `bad_state` otherwise. |
| `reset` | – | Any state → **idle**, clearing session data. Diagnostic counters are kept. |
| `get_config` | – | Replies `cfg`. |
| `set_config` | any of `blocked_level` (0/1), `pullup` (bool), `debounce_us` (0–50000), `min_lap_ms` (100–600000), `block_warn_ms` (100–60000) | Validates, saves to EEPROM, re-applies the sensor settings, then replies `cfg`. Rejected with `busy` while armed or running, or with `bad_value` if a field is out of range. Nothing changes when any field is invalid. |
| `diag` | `on` (bool) | Diagnostic stream: `status` every 200 ms, plus `noise` events (max 20/s). |
| `clear_counters` | – | Zeroes the edge, crossing and noise counters. |
| `sync` | `sid`, `from` (lap number) | Re-sends `lap` events with `"replay":true` for laps ≥ `from` that are still in the device's 16-entry crossing history. If `from` is older than the history, `err history_lost` comes first. Rejected with `sid_mismatch` if the device isn't holding that session. |

Example: `{"cmd":"start","sid":3141592653,"id":7}`

## Device → dashboard messages

All messages carry `type` and `seq`.

| `type` | Fields | When |
|---|---|---|
| `hello` | `dev`, `fw`, `proto`, `boot`, `board`, `res_us`, `hist` | At boot (after the bootloader) and in reply to `hello`. |
| `cfg` | `blocked_level`, `pullup`, `debounce_us`, `min_lap_ms`, `block_warn_ms` | At boot, on `get_config`/`hello`, and after `set_config`. |
| `hb` | `up`, `st`, `sid`, `laps`, `beam`, `raw`, `warn`, `diag` | Heartbeat every 1 s. |
| `status` | `up`, `st`, `sid`, `laps`, `start`?, `raw`, `beam`, `warn`, `edges`, `det`, `acc`, `rej`, `noise`, `ovf`, `since_us`?, `diag` | On request, and every 200 ms in diag mode. |
| `state` | `st`, `sid`, `laps`, `t` | On every session state change. |
| `first` | `sid`, `t` | The first valid crossing after arming. `t` is the session start. |
| `lap` | `sid`, `lap`, `t`, `us`, `replay`? | A completed lap. `t` is the crossing that completed it and `us` is the lap duration. |
| `reject` | `sid`, `lap`, `t`, `us`, `why`:`"min_lap"` | A crossing closer than `min_lap_ms` to the previous accepted one. `us` is that interval. |
| `beam` | `b` (1 = blocked), `t` | On every debounced beam state change. |
| `noise` | `b`, `t`, `us` | Diag mode only: a pulse shorter than the debounce time. |
| `warn` | `code`, `t`?, `ms`? | `beam_blocked` (continuous block longer than `block_warn_ms`), `beam_restored`, `edge_overflow` (ISR buffer overflowed). |
| `err` | `code`, … | `bad_json`, `missing_cmd`, `line_too_long`, `history_lost` (`from`, `oldest`). |
| `ack` | `id`, `cmd`, `ok`, `err`? | `err` is one of `busy`, `bad_state`, `bad_value`, `sid_mismatch`, `unknown_cmd`. |

`st` is one of `idle`, `armed`, `running`, `stopped`. `raw` is the electrical level on D2. `beam` is the debounced, polarity-corrected state.

Example lap event:

```json
{"type":"lap","seq":214,"sid":3141592653,"lap":4,"t":4296152331,"us":11873216}
```

## Session lifecycle

```
          start                first crossing            stop
  IDLE ─────────▶ ARMED ─────────────────────▶ RUNNING ─────────▶ STOPPED
   ▲                │                             │                  │
   └──── reset ─────┴──────────── reset ──────────┴──── reset ───────┘
                                              STOPPED ── start ──▶ ARMED (new sid)
```

## Robustness rules (dashboard side)

* **Fragmentation and batching.** Bytes are buffered until `\n`. One read may hold part of a message or several messages. Lines over 512 characters are dropped, and so is a newline-free stream past that size.
* **Malformed input.** Invalid JSON, unknown types, missing fields and wrong field types (including negative or fractional numbers) are logged and counted. They're never applied.
* **Duplicates.** A message whose `seq` is ≤ the last accepted `seq` is dropped. A lap whose number already exists in the session is dropped.
* **Gaps.** A `seq` jump, or a lap number above the next expected one, triggers `sync` from the first missing lap.
* **Connection loss.** No data for 3.5 s marks the link stale. A port error marks it disconnected. The session and its laps are kept. On reconnect, `hello` and `status` decide what happens next:
  * Same `boot`, same `sid`, still running: resync any missed laps.
  * Otherwise: the session is marked **interrupted**, and completed laps are kept.
* **Arduino reset.** A new `boot` in `hello` means the device reset. If `hello` was lost, a `hb`/`status` whose `seq` and `up` both went backwards also counts. Either way, the active session becomes **interrupted**.
* **Opening the port resets an UNO** through the DTR auto-reset circuit. Reconnecting therefore normally ends an active session on the device. See `WIRING.md` for the optional 10 µF capacitor that disables this.

## ESP32 additions (firmware 3.x)

The ESP32 speaks the same protocol v1. A dashboard that only knows the UNO messages keeps working. Differences:

| Item | ESP32 |
|---|---|
| `hello` | `board:"esp32"`, `res_us:1` (1 µs `esp_timer`), plus `race:1` and `ble:1` capability flags. Timestamps are 64-bit microseconds since boot and never roll over in practice. |
| Line length | Commands up to 256 bytes. |
| `boot` | Stored in NVS flash instead of EEPROM. |
| Sensor input | GPIO 27 by default instead of D2. `raw` is the level on that pin. |
| `start` | Optional `race_laps` (max 10000) and/or `race_ms` (max 86400000, i.e. 24 h). 0 or absent means no limit. Out of range → `bad_value`. See [RACE_FORMATS.md](RACE_FORMATS.md). |
| `finish` (new message) | `sid`, `laps`, `t` (finishing crossing), `us` (total time, start crossing → finish), `why` (`laps`/`time`). Sent right after the finishing `lap`, followed by `state stopped`. |
| History | The last 128 crossings are kept for `sync` (UNO: 16). |
| `ble_status`, `auth_begin`, `auth`, `ble_pass`, `ble_clear` (new commands), `ble` and `auth` (new messages) | Bluetooth link status and race-control authorisation. `ble_pass` and `ble_clear` are **USB only**. See [BLUETOOTH_PROTOCOL.md](BLUETOOTH_PROTOCOL.md) §5–6. |
| Over Bluetooth | `start`, `stop`, `reset`, `set_config`, `diag` and `clear_counters` need an unlocked connection, otherwise `ack err:"auth_required"` (or `"auth_unset"`). Over USB nothing changes. |

The UNO firmware ignores `race_laps`/`race_ms`, and the dashboard then decides the finish itself and sends `stop` (see RACE_FORMATS.md). Over Bluetooth LE, the same messages are carried unchanged, split into frames ([BLUETOOTH_PROTOCOL.md](BLUETOOTH_PROTOCOL.md)). Each link (USB, Bluetooth) has its own `seq`, and replies go only to the link that sent the command.
