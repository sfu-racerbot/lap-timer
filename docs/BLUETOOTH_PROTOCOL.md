# Bluetooth LE Link (ESP32 ↔ dashboard)

The ESP32 timer advertises a Bluetooth Low Energy GATT service. The dashboard connects to it straight from a laptop or phone with **Web Bluetooth** (**Connect Bluetooth**, next to **Connect USB**). There is no Wi-Fi, no backend and no server in between. The link carries **exactly the USB serial protocol** ([SERIAL_PROTOCOL.md](SERIAL_PROTOCOL.md)): the same newline-delimited JSON messages, split into frames small enough for BLE.

All timing is decided on the ESP32. Lap times, start crossings and race finishes are device timestamps taken in the sensor interrupt, so Bluetooth latency or drop-outs never change a result.

> **Status:** implemented and tested in software (firmware unit tests in the simavr emulator, ESP32 compile, and dashboard end-to-end tests against a simulated peripheral). **Not yet tested on a real ESP32 or with real phones and laptops.** See [HARDWARE_TESTING.md](HARDWARE_TESTING.md) §11.

## 1. GATT layout

| Item | UUID | Properties | Direction |
|---|---|---|---|
| Service | `b5d10001-8c3e-4f6a-9e21-6a7c3f0d2b14` | primary, advertised | |
| RX characteristic | `b5d10002-8c3e-4f6a-9e21-6a7c3f0d2b14` | write, write without response | dashboard → timer (commands) |
| TX characteristic | `b5d10003-8c3e-4f6a-9e21-6a7c3f0d2b14` | notify | timer → dashboard (events, replies) |

* **Advertising:** flags plus the 128-bit service UUID in the advertisement, and the name `RB-LapTimer-XXXX` (the last two bytes of the Bluetooth address) in the scan response. The browser's chooser lists timers that advertise the service or have that name prefix, so several timers at one track can be told apart.
* **One client at a time.** While a dashboard is connected the timer stops advertising, and it advertises again as soon as that client disconnects.
* **MTU:** the timer offers an ATT MTU of 247. Notifications use whatever the client negotiated (`MTU − 3` bytes per frame), and never less than the default 20. The dashboard always writes 20-byte frames, because Web Bluetooth does not expose the negotiated MTU.
* **Radio:** NimBLE stack, +9 dBm. Wi-Fi is never initialised.
* Constants: `firmware/include/Esp32Config.h` and `dashboard/src/transport/bleUuids.ts`. Changing a UUID breaks every deployed dashboard.

## 2. Framing

One ATT write or notification carries at most `ATT_MTU − 3` bytes: **20 bytes with the default MTU**. Messages are often longer (a `status` is about 200 bytes), so each message is the JSON line *without* its newline, split into frames:

```
byte 0     header   bit 7  START  first frame of a message
                    bit 6  END    last frame of a message
                    bits 5..0     frame counter, +1 per frame (mod 64)
byte 1..   payload  the next part of the message (UTF-8)
```

* A message that fits in one frame has both START and END set.
* Each direction has its own counter, starting at 0 on every new connection.
* Example: `{"cmd":"ping","id":1}` (21 bytes) at the 20-byte payload size is sent as `80 7b 22 63 …` (START, counter 0, 19 bytes), then `41 31 7d` (END, counter 1, `1}`).

The receiver (`FrameAssembler`, same rules in C++ and TypeScript):

| Situation | Action |
|---|---|
| Counter is not the expected one (frame lost, duplicated or reordered) | Discard the partial message, count `lost`, resynchronise on the next START |
| START while a message is open | Discard the open message (`malformed`), start the new one |
| Continuation without START, or an empty frame | Ignore (`malformed`) |
| Message longer than the buffer (1024 B dashboard, 256 B timer) | Drop it whole (`oversize`), skip to its END |

A damaged message is therefore **dropped, never mis-joined**. The protocol layer then recovers it (§4).

Implementations: `firmware/lib/BleCore/src/BleFraming.*` and `dashboard/src/protocol/bleFraming.ts`. Tests check the same byte-level format on both sides, plus random-loss fuzzing.

## 3. Message routing on the ESP32

The ESP32 has two links: USB serial (always on) and Bluetooth. They use the same command handler.

* **Events** (`lap`, `first`, `state`, `reject`, `finish`, `warn`, `beam`, `noise`, `hb`, diagnostic `status`, and `cfg` after a change) go to **both** links.
* **Replies** (`ack`, the `hello`/`cfg`/`status` answering `hello`, `sync` replays, `err`, `ble`, `auth`) go only to **the link that sent the command**. A USB dashboard and a Bluetooth dashboard can therefore use the same command ids without confusing each other's acks.
* **Each link has its own `seq` counter**, so `seq` stays contiguous on each link, and a gap really means a lost message.
* Outgoing Bluetooth messages wait in an 8 KB queue of whole messages (`TxQueue`). The timing loop hands at most 8 frames per pass to the stack. If the stack has no buffer free, the frame is retried on the next pass. If the queue is full, the new message is **dropped whole** and counted (`tx_drop`), and its `seq` number is still used, so the dashboard sees the gap.
* Bluetooth callbacks run in the NimBLE host task on core 0. They only post to a FreeRTOS queue. All protocol state lives in `loop()` on core 1, so the sensor interrupt and the timing code are never blocked by the radio.

## 4. Connection, reconnect and recovery

1. **Discovery.** **Connect Bluetooth** calls `navigator.bluetooth.requestDevice` with the service UUID and name prefix as filters. The browser shows its own chooser; the page cannot scan by itself.
2. **Connect.** GATT connect (15 s timeout), get the service and both characteristics, subscribe to TX notifications, then send `hello`. Connecting over Bluetooth **never resets the ESP32**: a session in progress carries on.
3. **Synchronise.** `hello` → `hello` + `cfg` + `status`. If the timer is still running this browser's session (same `boot` and `sid`), the session continues; heartbeats then report the device's lap count, and any lap the browser lacks is requested with `sync` (`from` = first missing lap). The ESP32 keeps the last **128 crossings** for this (`LAPCORE_HISTORY`), about 25 minutes of 12-second laps. Older ones are reported with `err history_lost`.
4. **Drop-out.** On `gattserverdisconnected` the dashboard marks the link lost (the session stays active, with a note), then reconnects automatically after 0.5, 1, 2, 4, 8, then every 15 s, without a user gesture, until it succeeds or the user clicks **Stop reconnecting**. The ESP32 keeps timing throughout. After reconnecting, it unlocks race control again with the key kept in memory (§5) and recovers the missed laps as in step 3.
5. **Lost or duplicated messages while connected.** A `seq` gap triggers `sync` at once. Duplicate `seq` numbers and duplicate lap numbers are ignored and counted (Diagnostics → Link).
6. **Malformed input** (bad frames, invalid JSON, unknown fields) is counted and logged, and never closes the link.

## 5. Race-control authorisation

Anyone in radio range can connect and **watch** (live timing, laps, status, configuration, `sync`). Commands that change what the timer does need an **unlocked connection**:

| Over Bluetooth | Commands |
|---|---|
| Always allowed | `hello`, `ping`, `status`, `get_config`, `sync`, `ble_status`, `auth_begin`, `auth` |
| Need an unlocked connection | `start`, `stop`, `reset`, `set_config`, `diag`, `clear_counters` → otherwise `ack err:"auth_required"` (or `"auth_unset"` if no passcode is configured) |
| USB only | `ble_pass`, `ble_clear` → `ack err:"forbidden"` over Bluetooth |

Over USB everything is allowed: USB needs physical access to the timer.

**Passcode.** An operator passcode (8–64 printable ASCII characters, not `"` or `\`) is set **over USB**, from Settings → Bluetooth or with `{"cmd":"ble_pass","pass":"…","id":1}`. The ESP32 stores only a random 16-byte salt and `key = PBKDF2-HMAC-SHA256(passcode, salt, 10000 iterations, 32 bytes)` in NVS, never the passcode. **No secret is part of the dashboard build or the public website.** The operator types the passcode when unlocking.

**Unlock (challenge–response):**

```
dashboard → {"cmd":"auth_begin","id":7}
timer     → {"type":"auth","seq":…,"salt":"<32 hex>","iter":10000,"nonce":"<32 hex, fresh random>"}
timer     → {"type":"ack","seq":…,"id":7,"cmd":"auth_begin","ok":true}
dashboard   key = PBKDF2-HMAC-SHA256(passcode, salt, iter, 32)   (WebCrypto, non-extractable)
            mac = hex HMAC-SHA256(key, "rb-ble-auth-v1\n" + nonce)
dashboard → {"cmd":"auth","mac":"<64 hex>","id":8}
timer     → {"type":"ack",…,"cmd":"auth","ok":true}         or err "auth_failed" / "locked" / "no_challenge"
```

* The passcode never crosses the link, and a nonce is valid for one attempt only, so a recorded exchange cannot be replayed.
* Authorisation belongs to the connection and ends when it disconnects. The dashboard keeps the derived key **in memory only** (not in local storage) so it can unlock again after a reconnect. **Forget it** in Settings drops it, and so does closing the tab.
* **Brute force:** after 5 wrong answers, each further failure locks unlocking for 30 s, doubling up to 10 minutes (`ble_status.lock_ms`). A reboot clears the counter.
* Setting a new passcode, or `ble_clear`, revokes the current Bluetooth client's authorisation. Without a passcode, race control over Bluetooth is disabled (fail closed).

**Limits, stated plainly:**

* By default the link is **not encrypted**. Anyone nearby with a BLE sniffer can read live timing, which is public anyway, and could record an unlock exchange and try to guess a *weak* passcode offline. PBKDF2 slows guessing, but a long passcode (three or four random words) is what makes it impractical. Building with `-DBLE_REQUIRE_ENCRYPTION=1` additionally requires an encrypted, bonded link (LE Secure Connections, "Just Works") for commands. That makes the operating system show a pairing prompt, and behaviour varies by platform, so it stays off until tested (HARDWARE_TESTING §11).
* "Just Works" pairing does not protect against an active man-in-the-middle during pairing. The timer has no display or keypad for numeric comparison.
* The timer accepts **one** Bluetooth client at a time. Someone who connects first, even just to watch, keeps the operator off Bluetooth until they disconnect. USB always works as the fallback and does not need the radio.

## 6. Commands and messages added for Bluetooth

| Command | Reply |
|---|---|
| `ble_status` | `ble` message: `name`, `addr`, `conn`, `sub`, `mtu`, `pass_set`, `authed`, `lock_ms`, `enc`, `connects`, `tx_q`, `tx_drop`, `rx_lost`, `rx_bad`, `rx_big`, `notify_err`. Never contains the passcode or key. |
| `auth_begin` | `auth` message (`salt`, `iter`, `nonce`) + ack. Over USB: `ack err:"not_needed"`. |
| `auth` `mac` | ack ok, or `auth_failed`, `locked`, `no_challenge`, `bad_value` |
| `ble_pass` `pass` (USB) | ack ok + `ble`; `bad_value` for an unacceptable passcode; `busy` while a session is armed or running (derivation takes ~0.5 s) |
| `ble_clear` (USB) | ack ok + `ble` |

`hello` from the ESP32 includes `ble:1`.

## 7. Browser and platform support

Web Bluetooth needs a **supported browser** and a **secure context**: the page must come from `https://` (as `sfuracerbot.ca/lap-timer/` does) or from `http://localhost`. Plain `http://` on a LAN address does not work.

| Platform | Web Bluetooth |
|---|---|
| Chrome / Edge on Windows 10+, macOS, ChromeOS | Supported |
| Chrome on Android 6+ | Supported (Bluetooth and, on older Android versions, Location must be on) |
| Chrome / Edge on Linux | Often behind a browser flag; not something to rely on at the track |
| Any browser on iPhone or iPad (Safari, Chrome, Edge, Firefox all use WebKit) | **Not supported** |
| Firefox, Safari (desktop) | **Not supported** |
| Brave | Off by default |

The dashboard detects this and explains it (a banner, and a tooltip on the disabled button). **Not every phone can connect:** in practice, Android phones with Chrome can, and iPhones cannot. USB (Web Serial) needs Chrome or Edge on a computer.

Support changes over time. Check the browser's current documentation before relying on a particular device, and record what was actually tested in HARDWARE_TESTING §11.
