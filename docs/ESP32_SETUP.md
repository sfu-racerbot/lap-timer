# ESP32 Timer: Build, Flash and Connect over Bluetooth

> **Status: compiled and tested in software only.** No ESP32 has been flashed yet. The board's manufacturer, USB-serial chip and flash size are **unconfirmed** (see §1). The receiver's 3.3 V compatibility is **unverified** (see [WIRING.md](WIRING.md)). Work through the ESP32 section of [HARDWARE_TESTING.md](HARDWARE_TESTING.md) before relying on it.

The ESP32 firmware (`firmware/src/esp32/`) uses the **same timing core** as the UNO (`lib/LapCore`: debounce, polarity, minimum lap, noise rejection, diagnostics) and the **same USB serial protocol**. It adds:

* 1 µs timestamps (`esp_timer`, crystal-derived), compared with the UNO's 4 µs resonator-derived `micros()`
* race formats with an on-device finish ([RACE_FORMATS.md](RACE_FORMATS.md))
* a **Bluetooth LE** service, so the dashboard can connect straight from a laptop or phone with Web Bluetooth: no Wi-Fi, no backend ([BLUETOOTH_PROTOCOL.md](BLUETOOTH_PROTOCOL.md))
* a 128-crossing history for recovering laps missed during a Bluetooth drop-out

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

* **Flash < 4 MB?** The current image uses 596 KB of the 1.25 MB app partition (45.4%). With 2 MB flash, add `board_upload.flash_size = 2MB` and a matching partition table to the `esp32dev` env.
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

## 3. Set the race-control passcode (USB, once)

Anyone near the timer can connect over Bluetooth and **watch**. Starting, stopping, resetting and changing settings over Bluetooth need a passcode, which is set **over USB only** and never compiled into the firmware or the dashboard.

1. Dashboard → **Connect USB** → pick the ESP32's port.
2. **Settings → Bluetooth (ESP32)**: enter the passcode twice and click **Save passcode on the ESP32**. 8–64 characters (letters, digits, spaces and punctuation except `"` and `\`). Use a long one, such as three or four random words. Takes about a second.
3. Share it only with the people who run sessions. To change it, set a new one: this also ends any current Bluetooth unlock. **Remove passcode** (or `{"cmd":"ble_clear","id":1}`) disables race control over Bluetooth entirely.

The ESP32 stores only a random salt and a PBKDF2-derived key in NVS flash, never the passcode itself. It cannot be read back, over USB or Bluetooth. Without a terminal you can send the same command by hand: `{"cmd":"ble_pass","pass":"three random words here","id":1}`.

## 4. Connect

**Over Bluetooth** (Chrome or Edge on Windows/macOS/ChromeOS, Chrome on Android; the page must be HTTPS or `http://localhost`):

1. Power the ESP32 (USB power bank or laptop). It advertises as **`RB-LapTimer-XXXX`**; the four characters come from its Bluetooth address and are shown in Diagnostics.
2. Open the dashboard (`https://sfuracerbot.ca/lap-timer/` once deployed, or `npm run dev` → `http://localhost:5173`).
3. Click **Connect Bluetooth** and choose the timer in the browser's chooser. On Android, allow the Bluetooth (and if asked, Location/Nearby devices) permission.
4. Live timing, laps and history appear. To control the timer, enter the passcode in **Unlock race control** on the Timing view.
5. If the link drops, the dashboard reconnects by itself and recovers missed laps. The timer keeps timing regardless; nothing is lost while the browser is away, up to 128 crossings.

iPhones and iPads cannot connect over Bluetooth (no browser there supports Web Bluetooth), nor can Firefox or desktop Safari. Use USB from a computer for those cases. The dashboard says so when it detects them.

**Over USB** (fallback, also for setup): **Connect USB** → pick the port. Everything is allowed over USB, no passcode needed. Most ESP32 dev boards reset when the port opens (auto-reset circuit), so treat a USB reconnect as a restart until HARDWARE_TESTING §10.2 shows otherwise. Bluetooth connections never reset the board. USB and Bluetooth can be connected at the same time; both see live events.

## 5. Behaviour summary

| Situation | What happens |
|---|---|
| Bluetooth drops mid-session | Timing continues on the ESP32. The dashboard reconnects automatically (0.5 s … 15 s backoff), unlocks again with the key held in memory, and requests missed laps with `sync`. |
| Dashboard closed during a session | Same: open it again and connect; the session continues if it was started from this browser, otherwise the laps of the device's session are shown from `sync`. |
| Power loss | The session in progress ends (`interrupted`). Laps already shown in the browser are kept in its history. |
| Second phone tries to connect | Refused while one client is connected (the timer stops advertising). USB still works. |
| Wrong passcodes | 5 free attempts, then 30 s lockout, doubling up to 10 min. |

## 6. Previous Wi-Fi firmware

The Wi-Fi + backend firmware (`2.0.0-esp32`, `net_config`, HTTPS sync) was replaced by Bluetooth. It is preserved in git history at commit `7f2bd70` on `main`, with its backend, Cloudflare Worker and documentation.
