# Deployment on sfuracerbot.ca

> **Status: ready to deploy, not deployed.** Bryan confirmed that sfuracerbot.ca is a **static Astro site**. The dashboard can be added to it as static files (tested with a real Astro build). A Cloudflare Workers backend is prepared and tested locally (`backend/cloudflare/`), **pending Bryan's approval** to deploy it on the team's Cloudflare account. This repository contains no production account, endpoint secret or token. Step-by-step integration: **[ASTRO_INTEGRATION.md](ASTRO_INTEGRATION.md)**.

## What is known about the website

* **Confirmed by Bryan:** `sfuracerbot.ca` is built with Astro and hosted statically.
* **Observed, not yet confirmed by the site's maintainers:** the site is served through Cloudflare. The team's separate robot dashboard at `dashboard.sfuracerbot.ca` runs on Cloudflare Workers with Durable Objects, behind **Cloudflare Access** (team emails).

## Production design

```
                       https://sfuracerbot.ca
 browser ─────────────▶ /               Astro static site (unchanged)
   │                    /lap-timer/     dashboard: static files in the site's public/lap-timer/
   └─ same origin ────▶ /lap-timer/api/v1/...  ──▶ Worker route ──▶ Durable Object "hub"
 ESP32 ──HTTPS, HMAC──▶ /lap-timer/api/v1/device/sync ─┘            (timer state, sessions,
                                                                     SSE fan-out; KvStore)
```

* **Dashboard:** `npm run build:astro` (see ASTRO_INTEGRATION §1). The dashboard code wasn't rewritten. It just gets a base path and an API URL at build time.
* **API:** `backend/cloudflare/` runs the unchanged `backend/src/app.ts` and `hub.ts` in a Worker with one Durable Object. Persistence goes through `KvStore` (atomic, chunked). Cloudflare Access sign-in is verified by `backend/src/access.ts`.
* **ESP32:** no firmware change. URL `https://sfuracerbot.ca/lap-timer`, plus `RootCA.h` for the edge certificate.
* The Node reference backend (`backend/`, `npm start`) is kept for local and trackside use and for tests.

## Outstanding deployment requirements

| # | Item | Owner / who to ask | Status |
|---|---|---|---|
| D1 | **Write access** to `sfu-racerbot/lap-timer`. The repo is public and empty; a dry-run push as `AdeebTarzi` was refused (HTTP 403) on 2026-12-17. | repo admin | **blocking the push** |
| D2 | Approval to deploy the Worker on the Cloudflare account that serves sfuracerbot.ca | Bryan | pending |
| D3 | Dashboard URL. Prepared for `sfuracerbot.ca/lap-timer/` (any path works via `--path`). | Bryan / website maintainer | proposed |
| D4 | Staging test that the Worker route `sfuracerbot.ca/lap-timer/api/*` takes precedence over the static site for that path | Cloudflare admin | pending |
| D5 | Sign-in model: Cloudflare Access (team only, recommended) or public viewing with an operator token (ASTRO_INTEGRATION §3) | Bryan | decision needed |
| D6 | Access applications: main app plus a **Bypass** app for `/lap-timer/api/v1/device` | Cloudflare admin | after D5 |
| D7 | Who may register timers (holds `RB_DEVICES`), and the operator email list | Bryan | pending |
| D8 | Plan limits. Idle ≈ 17,280 requests/day per timer, active ≈ 3,600/hour (NETWORK_API §4). Verify the account's current Workers and Durable Objects limits. | Cloudflare admin | pending |
| D9 | Data retention, and whether results are public | Bryan | pending |
| D10 | Root CA(s) of the sfuracerbot.ca edge certificate for `RootCA.h` | Cloudflare admin | pending |
| D11 | Trackside Wi-Fi: 2.4 GHz WPA2-Personal with internet access. eduroam/WPA2-Enterprise is not supported. | team | pending |
| D12 | Access to the website repository, to add `public/lap-timer/` (or the CI step) and a navigation link | website maintainer | pending |

## Configuration reference

### Dashboard (build time)

| Variable | Default | Meaning |
|---|---|---|
| `BASE_PATH` | `/` | URL path the dashboard is served from, e.g. `/lap-timer/` |
| `VITE_API_BASE` | `/api/v1` | API base. Use a same-origin path when the backend serves the dashboard, or a full `https://…/api/v1` URL (then add the dashboard's origin to the backend's CORS list). |
| `VITE_TIMER_ID` | empty | Default timer id (editable in Settings; the **Network timer** button stays disabled until one is set) |

For the website, use `npm run build:astro -- --path /lap-timer/ --timer lt-01 [--site <astro-repo>]`. It sets `BASE_PATH` and `VITE_API_BASE` (default `<path>api/v1`) for you ([ASTRO_INTEGRATION.md](ASTRO_INTEGRATION.md) §1). A plain `npm run build` (base `/`) is still used when the Node backend serves the dashboard.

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

### Cloudflare Worker (wrangler.toml vars and secrets)

`RB_BASE_PATH`, `RB_ACCESS_TEAM_DOMAIN`, `RB_ACCESS_AUD`, `RB_OPERATOR_EMAILS`, `RB_CORS_ORIGINS`, plus the secrets `RB_DEVICES` and the optional `RB_OPERATOR_TOKEN`/`RB_VIEWER_TOKEN`. All are described in [ASTRO_INTEGRATION.md](ASTRO_INTEGRATION.md) §2. Local testing uses `backend/cloudflare/.dev.vars` (gitignored; copy `.dev.vars.example`).

### Firmware

| Setting | Where | Notes |
|---|---|---|
| Sensor pin | `platformio.ini` → `-DSENSOR_PIN=27` | build time |
| Root CA | `firmware/include/RootCA.h` (gitignored) | build time, HTTPS only |
| Wi-Fi, URL, device id, key | `net_config` over USB → NVS | never compiled in |
| Sensor settings | dashboard Settings → NVS | same as the UNO |

## Secrets checklist

* `backend/devices.json`, `backend/data/`, `backend/cloudflare/.dev.vars`, `firmware/include/RootCA.h`, `.env*` are gitignored. In production, device keys live only in the Worker secret `RB_DEVICES`.
* `npm run add-device` writes secrets with file mode 600 and prints the key once.
* The firmware never echoes the Wi-Fi password or key (`net_status` reports only `key_set`/`pass_set`) and accepts them only over USB.
* The dashboard keeps operator tokens in `sessionStorage` (cleared when the tab closes), never in `localStorage` or the build.
* The backend logs no secrets or signatures. A smoke test checked that the stored data and logs do not contain the device key.
