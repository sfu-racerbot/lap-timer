# ESP32 Timer: Build, Flash and Provision

> **Status: compiled and tested in software only.** No ESP32 has been flashed yet. The board's manufacturer, USB-serial chip and flash size are **unconfirmed** (see §1). The receiver's 3.3 V compatibility is **unverified** (see [WIRING.md](WIRING.md)). Work through the ESP32 section of [HARDWARE_TESTING.md](HARDWARE_TESTING.md) before relying on it.

The ESP32 firmware (`firmware/src/esp32/`) uses the **same timing core** as the UNO (`lib/LapCore`: debounce, polarity, minimum lap, noise rejection, diagnostics, 16-crossing history) and the **same USB serial protocol**. It adds:

* 1 µs timestamps (`esp_timer`, crystal-derived), compared with the UNO's 4 µs resonator-derived `micros()`
* race formats with an on-device finish ([RACE_FORMATS.md](RACE_FORMATS.md))
* Wi-Fi station mode and an authenticated, buffered link to the website backend ([NETWORK_API.md](NETWORK_API.md))

The UNO firmware is unchanged and remains the fallback. Both are built from the same PlatformIO project.

## 1. Identify the board (do this once, record the results)

The provisional target is PlatformIO's generic `esp32dev` (ESP32-WROOM-32, 4 MB flash). Confirm what we actually have:

```powershell
cd firmware
pio device list                       # note the COM port and VID:PID
pio pkg exec -p tool-esptoolpy -- esptool.py --port COM5 chip_id
pio pkg exec -p tool-esptoolpy -- esptool.py --port COM5 flash_id
```

| Item | How to tell | Result |
|---|---|---|
| Module | Printed on the metal can (e.g. ESP32-WROOM-32, -32E, -32UE) | |
| Chip | `chip_id` output (must be ESP32, not S2/S3/C3, which need a different env) | |
| Flash size | `flash_id` → "Detected flash size" | |
| USB-serial chip | VID:PID: `10C4:EA60` = CP2102, `1A86:7523`/`1A86:55D4` = CH340/CH9102 | |
| Board vendor / listing | | |

* **Flash < 4 MB?** The current image uses 922 KB of the 1.25 MB app partition (70.3%). With 2 MB flash, add `board_upload.flash_size = 2MB` and a matching partition table to the `esp32dev` env.
* **Not a classic ESP32** (S3/C3, etc.)? The timing code uses classic-ESP32 GPIO registers (`GPIO.in`, `GPIO.status`), so a new env and small changes are needed. Ask before buying a different board.
* Windows needs the driver for the USB-serial chip (Silicon Labs CP210x or WCH CH34x) if the board doesn't show up as a COM port.

## 2. Build and flash

```powershell
cd firmware
pio run -e esp32dev                          # compile only
pio run -e esp32dev -t upload --upload-port COM5
pio device monitor -b 115200 -p COM5         # raw JSON messages
```

* If the upload stalls at "Connecting…", hold **BOOT**, tap **EN/RST**, then release BOOT.
* `upload_speed` is 460800. Drop it to 115200 in `platformio.ini` if uploads fail on a long or poor cable.
* `pio run` (no `-e`) builds both `uno` and `esp32dev`.

### Sensor pin

The default is **GPIO 27**, which is provisional until Shaunak confirms the wiring. To change it, edit the `esp32dev` env:

```ini
build_flags = -DSENSOR_PIN=27 -DCORE_DEBUG_LEVEL=0
```

The build **fails on purpose** (static_assert) for GPIO 6–11 (connected to flash) and the strapping pins 0, 2, 5, 12 and 15. GPIO 34–39 are allowed but have no internal pull-up, so the firmware rejects `pullup:true` for them.

### HTTPS root certificate (production only)

For an `https://` backend, copy `firmware/include/RootCA.example.h` to `firmware/include/RootCA.h`, paste the root CA certificate(s) of the production host, and rebuild. `RootCA.h` is gitignored. It holds only public certificates, but they are deployment-specific. Without it the firmware refuses `https://` URLs (`tls_ca_missing`) and never falls back to unverified TLS. Plain `http://` works for the local reference backend on a trusted LAN.

## 3. Provision Wi-Fi and backend credentials (USB only)

Secrets are **never compiled in** and never stored in the repository. They are sent once over USB serial and stored in the ESP32's NVS flash.

1. On the backend machine: `cd backend`, then `npm run add-device -- lt-01 "Track timer"`. It prints one `net_config` line containing a fresh 256-bit key. The key is written only to the gitignored `backend/devices.json`.
2. Fill in your Wi-Fi name and password and the backend URL the timer can reach (a LAN IP, not `localhost`).
3. Send the line over USB. Use `pio device monitor -b 115200`, paste it and press Enter (or any serial terminal that sends a newline):

```json
{"cmd":"net_config","ssid":"TrackWiFi","pass":"…","url":"http://192.168.1.20:8787","dev":"lt-01","key":"<64 hex>","on":true,"id":1}
```

4. The timer answers `ack` and a `net` message. Watch `wifi` go `connecting` → `connected`, and `ok` count up. The **Diagnostics → Network link** panel shows the same once the dashboard is connected over USB.

| Command (USB only) | Effect |
|---|---|
| `net_config` | Any subset of `ssid`, `pass`, `url`, `dev`, `key` (≥16 chars), `on`. Values cannot contain `"` or `\`. Lines up to 400 bytes. |
| `net_status` | Replies `net`: Wi-Fi state, IP, RSSI, URL, device id, `key_set`/`pass_set` (never the values), `tls_ca`, pending/dropped events, sync counters, last error, `poll_ms`, clock synced. |
| `net_clear` | Erases all network settings and secrets from NVS. Do this before giving the board away. |

From the network, all three are refused with `forbidden`. A compromised backend can therefore neither read nor change the Wi-Fi password or key.

**Rotating a key**: delete the device from `backend/devices.json`, run `add-device` again, and send the new `net_config` line.

**Wi-Fi notes**: the ESP32 supports 2.4 GHz only, with WPA2-Personal (SSID + password). WPA2-Enterprise networks (e.g. eduroam / SFU) are **not supported** by this firmware. Use a phone hotspot or a dedicated router at the track.

## 4. Use it

* **Over USB** (no Wi-Fi needed): Dashboard → **Connect USB** → pick the ESP32's port. It behaves like the UNO, plus race formats. Most ESP32 dev boards also reset when the port opens (auto-reset circuit), so treat a reconnect as a restart until §10 of the hardware checklist shows otherwise.
* **Over the network**: run the backend (see `backend/README.md`), open the dashboard it serves, set **Settings → Network timer**, then click **Network timer**. Timing continues on the ESP32 whether or not a browser is connected.
* USB serial stays active while the network link is up, so you can diagnose a networked timer by plugging in a laptop.

## 5. Behaviour summary

| Situation | What happens |
|---|---|
| Wi-Fi drops mid-session | Timing continues. Laps are buffered (64 events, persisted to flash) and delivered on reconnect without duplicates. |
| Backend down | Same as above, with retry backoff up to 30 s. |
| Power loss | The session in progress ends (`interrupted` on the website). Laps already delivered are safe. Buffered laps written to flash (≤3 s old at most missing) are sent after reboot. |
| Two browsers | Both see live laps. Only operators (token) can start or stop. |
