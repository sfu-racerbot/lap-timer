# Deployment on sfuracerbot.ca

> **Status: not deployed.** The production hosting details for the lap timer have **not** been confirmed, so this repository contains no production endpoint, account or secret. What exists and is tested: a **reference backend** (`backend/`) that runs locally or on any Node host, and a dashboard whose API location is configurable. The production backend must implement the device contract in [NETWORK_API.md](NETWORK_API.md).

## What is known about the website (to confirm with its maintainers)

Observed from the public site in December 2026. None of this has been confirmed by the people who run it:

* `sfuracerbot.ca` is a static site (Astro build) served through Cloudflare.
* The team already runs a separate live robot dashboard at `dashboard.sfuracerbot.ca` on Cloudflare (a Worker with Durable Objects), behind a **Cloudflare Access** application that admits a list of team emails.

That existing pattern suits the lap timer. The recommended production design follows it, but it needs the account owner's agreement.

## Recommended production design

```
ESP32 ──HTTPS──▶ Cloudflare Worker  /api/v1/device/sync   (HMAC, Access bypass for this path)
                        │
                        ▼
                Durable Object per timer (SQLite storage): watermarks, commands, sessions
                        ▲
browser ──HTTPS──▶ Worker /api/v1/timers/...  (behind Cloudflare Access: team login)
   │                                            SSE stream from the Durable Object
   └─ dashboard static files (e.g. sfuracerbot.ca/lap-timer/ or timing.sfuracerbot.ca)
```

Porting effort: `backend/src/app.ts` and `auth.ts` are already Web-standard (`Request`/`Response`, WebCrypto) and run unchanged in a Worker. `hub.ts` becomes the Durable Object's logic, with `FileStore` replaced by Durable Object storage. Only `server.ts` (Node HTTP adapter) and `cli.ts` are Node-specific. The device side needs **no change**: only the URL, the device secret and the root CA.

## Outstanding deployment requirements (need answers or access)

| # | Item | Owner / who to ask | Blocks |
|---|---|---|---|
| D1 | Write access to the official repo `sfu-racerbot/lap-timer` (it returned 404 to us, so it is private or doesn't exist yet) | repo admin | merging this branch |
| D2 | Which host serves the API: extend the existing Cloudflare account, or another server? | Bryan / website maintainer | everything below |
| D3 | Public URL for the dashboard (sub-path `sfuracerbot.ca/lap-timer/` or a subdomain) | website maintainer | dashboard build (`BASE_PATH`, `VITE_API_BASE`) |
| D4 | Public HTTPS URL for the device endpoint, and its certificate's **root CA(s)** | website maintainer | `RootCA.h`, provisioning |
| D5 | Login for operators and viewers: Cloudflare Access (recommended, reuses team emails) or the reference bearer tokens | Bryan | browser endpoints |
| D6 | Access **bypass** for `/api/v1/device/*` (the device cannot do interactive login; it authenticates with HMAC) | Cloudflare admin | device connectivity |
| D7 | Where device secrets live (Worker secrets / KV) and who may register timers | Bryan | provisioning |
| D8 | Plan limits: idle ≈ 17,280 requests/day per timer, active ≈ 3,600/hour (see NETWORK_API §4). Fits the free Workers allowance (100,000 requests/day at the time of writing) for one or two timers; verify current limits. | Cloudflare admin | number of timers, poll rates |
| D9 | Data retention: how long sessions are kept, and whether results are public | Bryan | storage, privacy |
| D10 | Trackside Wi-Fi: a 2.4 GHz WPA2-Personal network with internet access. eduroam/WPA2-Enterprise is not supported. | team | any networked use |

## Configuration reference

### Dashboard (build time)

| Variable | Default | Meaning |
|---|---|---|
| `BASE_PATH` | `/` | URL path the dashboard is served from, e.g. `/lap-timer/` |
| `VITE_API_BASE` | `/api/v1` | API base. Use a same-origin path when the backend serves the dashboard, or a full `https://…/api/v1` URL (then add the dashboard's origin to the backend's CORS list). |
| `VITE_TIMER_ID` | empty | Default timer id (editable in Settings; the **Network timer** button stays disabled until one is set) |

```powershell
cd dashboard
$env:BASE_PATH="/lap-timer/"; $env:VITE_API_BASE="https://<api-host>/api/v1"; npm run build
```

USB (Web Serial) still works from the hosted dashboard in Chrome or Edge, because the site is HTTPS.

### Reference backend (run time; environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `RB_HOST` | `127.0.0.1` | Listen address. Use `0.0.0.0` so a timer on the LAN can reach it. |
| `RB_PORT` | `8787` | Port |
| `RB_DEVICES_FILE` | `backend/devices.json` | Registered timers and secrets (gitignored, mode 600) |
| `RB_DATA_FILE` | `backend/data/state.json` | Sessions and watermarks (gitignored, atomic writes) |
| `RB_STATIC_DIR` | `dashboard/dist` | Serves the built dashboard on the same origin |
| `RB_OPERATOR_TOKEN` | unset (= no operator check) | Bearer token required to control timers. **Set it** on any shared network. |
| `RB_VIEWER_TOKEN` | unset (= public read) | Bearer token required to view |
| `RB_CORS_ORIGINS` | empty | Comma-separated origins allowed cross-origin |

### Firmware

| Setting | Where | Notes |
|---|---|---|
| Sensor pin | `platformio.ini` → `-DSENSOR_PIN=27` | build time |
| Root CA | `firmware/include/RootCA.h` (gitignored) | build time, HTTPS only |
| Wi-Fi, URL, device id, key | `net_config` over USB → NVS | never compiled in |
| Sensor settings | dashboard Settings → NVS | same as the UNO |

## Secrets checklist

* `backend/devices.json`, `backend/data/`, `firmware/include/RootCA.h`, `.env*` are gitignored.
* `npm run add-device` writes secrets with file mode 600 and prints the key once.
* The firmware never echoes the Wi-Fi password or key (`net_status` reports only `key_set`/`pass_set`) and accepts them only over USB.
* The dashboard keeps operator tokens in `sessionStorage` (cleared when the tab closes), never in `localStorage` or the build.
* The backend logs no secrets or signatures. A smoke test checked that the stored data and logs do not contain the device key.
