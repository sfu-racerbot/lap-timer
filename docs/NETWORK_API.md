# Network API (v1)

This is the contract between the **ESP32 lap timer**, the **website backend** and the **dashboard**. The reference implementation is in `backend/` (Node, Web-standard `fetch` handler). Any production backend for sfuracerbot.ca must implement the device endpoint exactly as described here, because the firmware depends on it. The browser endpoints may change if the dashboard changes with them.

```
 ESP32 timer ──HTTPS POST /api/v1/device/sync──▶ backend ◀──SSE + POST── dashboard (browser)
  (times laps)      every 0.25–5 s, HMAC-signed      (stores results,       sfuracerbot.ca
                                                      relays commands)
```

* **Timing never depends on the network.** Laps are timestamped on the ESP32 by a GPIO interrupt (1 µs `esp_timer`), and the network runs on the other CPU core. A slow or broken network delays *delivery* of laps, never their *values*.
* **The timer only ever makes outgoing requests.** It needs no open port, port forwarding or public IP, which suits campus and phone-hotspot Wi-Fi.
* **The serial protocol is reused unchanged.** Commands and events are the JSON objects in [SERIAL_PROTOCOL.md](SERIAL_PROTOCOL.md), so the dashboard uses one parser for USB and network.

---

## 1. Device endpoint: `POST /api/v1/device/sync`

The device sends one request per poll. Each request carries unsent events and receives queued commands. HTTP/1.1, `Content-Type: application/json`, body ≤ 6 KB (backend limit 64 KB).

### 1.1 Authentication (HMAC-SHA256, per-device secret)

Each timer has a **device id** (`[A-Za-z0-9_-]{1,32}`) and a **256-bit shared secret** (64 hex characters). `npm run add-device` creates both. The secret is provisioned to the ESP32 over USB serial, stored in its NVS flash, never echoed, and never sent over the network.

Request headers:

| Header | Value |
|---|---|
| `X-RB-Device` | device id |
| `X-RB-Timestamp` | Unix time in seconds (decimal) |
| `X-RB-Signature` | lowercase hex `HMAC-SHA256(secret, "POST\n/api/v1/device/sync\n" + timestamp + "\n" + hex(SHA256(body)))` |

* The signed path is always `/api/v1/device/sync`, even if a proxy mounts the API under another prefix.
* The backend rejects timestamps more than **±300 s** from its clock. It compares signatures in constant time. Replays inside the window are harmless, because event ids are deduplicated and the request carries no new authority.
* **The response is signed too.** `X-RB-Signature: hex(HMAC-SHA256(secret, "RESP\n" + requestSignature + "\n" + hex(SHA256(responseBody))))`. The device discards any response whose signature fails, including its commands. A man-in-the-middle can therefore neither inject commands nor fake acks, even over plain HTTP. Plain HTTP still exposes lap data to eavesdroppers, so production must use HTTPS (§5).

Test vector, shared by the firmware tests (`test_netcore_crypto`) and the backend tests (`auth.test.ts`): secret `test-device-secret`, body `{"dev":"lt-01","events":[]}`, timestamp `1765900000` → signature beginning `43b093e8` and ending `579288`. See the test files for the full values.

### 1.2 Request body

```json
{
  "proto": 1, "dev": "lt-01", "fw": "2.0.0-esp32", "board": "esp32",
  "boot": 17, "res_us": 1, "hist": 16,
  "epoch": 2396855699, "cmd_done": 41,
  "rssi": -61, "dropped": 0,
  "status": { "up": 812345678, "st": "running", "sid": 3141592653, "laps": 4, "raw": 1, "beam": 0, "warn": false,
              "edges": 20, "det": 10, "acc": 5, "rej": 1, "noise": 0, "ovf": 0, "diag": false },
  "cfg": { "blocked_level": 0, "pullup": true, "debounce_us": 1000, "min_lap_ms": 3000, "block_warn_ms": 2000 },
  "events": [
    { "eid": 57, "boot": 17, "type": "lap", "sid": 3141592653, "lap": 4, "t": 812001234, "us": 11873216 },
    { "eid": 58, "boot": 17, "type": "ack", "id": 41, "cmd": "stop", "ok": true }
  ]
}
```

| Field | Meaning |
|---|---|
| `boot` | Boot counter, persisted in NVS and incremented on every boot. Together with `eid` it identifies an event uniquely and permanently. |
| `events[]` | Unacknowledged events in order, up to 16 per request and all from one boot. Each event has a serial-protocol message shape (without `seq`) plus `eid` (1, 2, 3… per boot) and `boot`. Types: `first`, `lap`, `reject`, `state`, `finish`, `warn`, `err`, `beam`, `ack`. |
| `epoch`, `cmd_done` | Command watermark (§1.4). |
| `status`, `cfg` | Current snapshot, not events. The backend overwrites its copy on every sync. |
| `dropped` | Events lost because the outbox (64 entries) overflowed during a long outage. When full, the oldest non-result event is dropped first, so laps are the last thing lost. |

### 1.3 Exactly-once events

The backend keeps a watermark `acked[boot] = highest eid stored`. On every request it:

1. applies each event whose `eid` is above the watermark, in order, and stores the result **before** replying (an atomic file write in the reference backend);
2. answers `ack_boot`/`ack_eid` with the new watermark.

The device deletes events only when it has seen a *verified* ack. If the response is lost, the device resends, and the backend skips the duplicates. If the device reboots mid-outage, its unsent events survive in NVS (the outbox image is written at most every 3 s while it has changed, so events from the last ≤3 s before a power cut can be lost) and are sent after reboot under their original boot id. The integration test *"never duplicates a lap when a response is lost…"* exercises this path.

### 1.4 Response (NDJSON, `application/x-ndjson`)

```
{"type":"sync","ok":true,"epoch":2396855699,"ack_boot":17,"ack_eid":58,"time":1797554671,"poll_ms":1000}
{"cmd":"start","sid":3141592654,"race_laps":5,"id":42}
```

* **Line 1 (header)**: `epoch` identifies the backend's command numbering. `time` is the server's Unix time. `poll_ms` is the delay before the next request (250–30000; see §4).
* **Later lines**: queued commands in serial-protocol form, with `id` = the backend's command sequence number (`cseq`, increasing). The device runs every command with `id > cmd_done`, then sets `cmd_done = id`. If `epoch` differs from the device's stored epoch (backend restarted with new numbering), the device resets `cmd_done` to 0 first.
* **Errors**: a non-200 status with one line `{"type":"error","error":"<code>","time":<unix s>}`, unsigned. Codes: `bad_signature`, `unknown_device`, `clock_skew`, `missing_headers`, `bad_body`, `bad_event`, `too_many_events`, `device_mismatch`, `body_too_large`, `bad_json`. On `clock_skew` the device adopts `time` as its clock and retries. It has no RTC; it also tries NTP (`pool.ntp.org`, `time.google.com`) when the network allows it.

**Allowed remote commands**: `hello`, `ping`, `status`, `start` (`sid`, optional `race_laps`, `race_ms`), `stop`, `reset`, `get_config`, `set_config`, `diag`, `clear_counters`, `sync`. The backend rebuilds each command from an allow-list of numeric and boolean fields, so a device never receives strings from the network. `net_config`, `net_status` and `net_clear` are **refused by the firmware** when they arrive over the network (`forbidden`). Wi-Fi and secrets can be changed only over USB.

### 1.5 Device behaviour on failure

| Situation | Device behaviour |
|---|---|
| Wi-Fi down | Reconnects automatically. Timing and serial continue. Events buffer in the outbox. |
| Backend unreachable, 5xx, timeout | Exponential backoff with jitter, 0.5 s doubling to 30 s. Events stay queued. |
| Response signature wrong | Response discarded (`bad_response_sig`), retried like a failure. |
| `https://` URL but firmware built without a root CA | Refuses to connect (`tls_ca_missing`). There is **no** silent fallback to unverified TLS. |
| Reboot or power loss | Persisted outbox is restored. A running session on the device ends (as on the UNO), and the backend marks it `interrupted`. |

---

## 2. Browser endpoints

Base `/api/v1`. JSON responses. CORS is allowed only for origins in `RB_CORS_ORIGINS`.

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /health` | none | `{"ok":true,"epoch":…,"api":1}` |
| `GET /timers` | viewer | List of timers: `id`, `name`, `online`, `lastSeenMs`, `fw`, `board`, `state`, `sid`, `laps`, `rssi`, `viewers`. |
| `GET /timers/:id/stream?client=<id>` | viewer | **Server-Sent Events**. Each `data:` line is one serial-protocol message (`hello`, `cfg`, `status`/`hb`, `state`, `first`, `lap`, `finish`, `ack`, …) with a per-connection `seq` starting at 1. `: keepalive` comments every 15 s. `client` is a random id (8–64 chars) chosen by the browser; acks for its commands go only to it. |
| `POST /timers/:id/commands` | viewer for `hello`, `status`, `get_config`, `sync`; operator for every other command | Body `{"client":"…","line":{<serial command with id>},"meta":{"name","driver","race"}?}`. `202 {"ok":true,"queued":true,"cseq":n}` once queued for the device. The device's `ack` arrives on the stream. `hello`, `status`, `get_config` and `sync` are answered from the backend's copy (`200`, not queued). Errors: `401 unauthorized`, `400 bad_command`/`bad_field_*`/`bad_meta`/`bad_client`, `404 unknown_timer`, `409 timer_offline`. |
| `GET /timers/:id/sessions` | viewer | All stored sessions (same shape as the dashboard's `Session`, `source:"remote"`). |
| `GET /timers/:id/sessions/:sid` | viewer | One session. |
| `GET /timers/:id/races` | viewer | Heats grouped by race name and format, ranked: `[{name, heats, format, standings[], winners[]}]`. See [RACE_FORMATS.md](RACE_FORMATS.md). |

**Command lifetime**: a queued command that the device has not acknowledged within **8 s** fails with an ack `{"ok":false,"err":"timeout"}`. Commands also fail (`err:"device_restarted"`) if the device reboots before running them. The dashboard waits 10 s for an ack over the network (2.5 s over USB).

**Access**: `RB_OPERATOR_TOKEN` (start/stop/reset/config and every other command that reaches the timer) and either `RB_PUBLIC_VIEW=true` (anyone may view) or an optional `RB_VIEWER_TOKEN` (read access). Tokens are sent as `Authorization: Bearer …`. The dashboard keeps the token in `sessionStorage` for the current tab only. Production on sfuracerbot.ca uses public viewing with the operator token, as approved by Bryan. With `RB_PUBLIC_VIEW` and no operator token, nobody can control timers. See [DEPLOYMENT.md](DEPLOYMENT.md#access-model).

---

## 3. What the backend stores

Per timer: the event watermarks, the command sequence, and every session (laps, rejects, finish, race format, name and driver taken from the `start` command's `meta`, config at start, firmware, boot). The lap values come from the device and are never recomputed. Rankings are recomputed on demand from stored laps and the device's `finish` event.

## 4. Poll rate and request budget

The backend sets `poll_ms` per reply:

| Condition | `poll_ms` |
|---|---|
| Someone is watching and diagnostics are on | 250 |
| Someone is watching, a session is armed/running, or a command is waiting | 1000 |
| Otherwise | 5000 |

The poll interval bounds **command** latency (Start pressed on the website → timer armed). **Events are not held back by it**: when the outbox has something new, the device sends it as soon as 50 ms have passed since the previous request, so a lap reaches the backend within about 50 ms plus one HTTP round trip. Either way, the lap's measured value is unaffected. Requests per timer: 17,280/day if idle all day, about 3,600/hour while active, plus roughly one extra request per burst of events (crossings, state changes). Weigh this against the hosting plan's limits (DEPLOYMENT.md). Latency could be cut further with a persistent connection (WebSocket from the device), but it isn't needed for timing accuracy, and polling keeps the firmware and the hosting simple.

## 5. Transport security requirements for production

* Use **HTTPS**, and build the firmware with the issuing root CA(s) of the production host in `firmware/include/RootCA.h` (copy `RootCA.example.h`). Without it, the firmware refuses `https://` URLs.
* The device endpoint must not sit behind interactive SSO. Exempt `/api/v1/device/*` from the SSO login, because the device authenticates itself with HMAC.
* Keep device secrets only in the backend's secret store (`devices.json`, gitignored, in the reference backend; e.g. Worker secrets or KV in production). Never put them in the repository or the dashboard.
