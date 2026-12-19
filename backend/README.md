# Lap timer reference backend

A small, dependency-free Node server that implements the lap timer's network contract ([../docs/NETWORK_API.md](../docs/NETWORK_API.md)). It:

* accepts HMAC-signed syncs from ESP32 timers and stores laps exactly once,
* relays dashboard commands to the timer and the timer's events to browsers (Server-Sent Events),
* keeps session history and race standings,
* serves the built dashboard on the same origin.

Two ways to run the same code:

* **Node** (`npm start`): local testing, trackside use on a laptop, and the test suite.
* **Cloudflare Workers** (`cloudflare/`): the prepared production option for sfuracerbot.ca, **pending approval**. `src/app.ts`, `auth.ts`, `access.ts`, `hub.ts` and `kvStore.ts` run unchanged inside a Worker and one Durable Object. See [../docs/ASTRO_INTEGRATION.md](../docs/ASTRO_INTEGRATION.md) §2 and §3.

## Requirements

Node.js ≥ 22.18. It runs the TypeScript sources directly, with no build step. Developed with Node 26.

## Quick start (local, with a simulated timer: no hardware)

```powershell
cd dashboard; npm install; npm run build; cd ..\backend
npm install                                  # dev tools only (tests, tsx)
npm run add-device -- sim-01 "Simulated"     # prints a net_config line with the key
$env:RB_OPERATOR_TOKEN = "<choose a long random token>"
npm start                                    # http://127.0.0.1:8787
```

In a second terminal, run the simulated ESP32. Its key is the `"key"` value from the `add-device` output:

```powershell
cd backend
$env:RB_SIM_SECRET = "<the 64-hex key>"
npm run sim:timer -- sim-01 http://127.0.0.1:8787 8     # a simulated lap every ~8 s while armed
```

Open http://127.0.0.1:8787. Under **Settings → Network timer**, set timer id `sim-01`, paste the operator token, choose **Save & list timers**, then **Use**. Start a session on the Timing view.

## With a real ESP32

1. `npm run add-device -- lt-01 "Track timer"`
2. Start the server so the timer can reach it on the LAN: `$env:RB_HOST="0.0.0.0"; npm start`. Allow Node through the Windows firewall for private networks only.
3. Provision the timer over USB with the printed `net_config` line, with your Wi-Fi and `http://<this-laptop-ip>:8787` filled in ([../docs/ESP32_SETUP.md](../docs/ESP32_SETUP.md) §3).

Plain HTTP is acceptable only on a trusted LAN. The HMAC signatures still stop forged laps and commands, but lap data is readable by anyone on the network. Use HTTPS for anything internet-facing.

## Configuration

Environment variables: see [../docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md#reference-backend-run-time-environment-variables). Secrets (`devices.json`) and data (`data/`) are gitignored.

To mirror production (anyone may watch, only the token holder may control), also set `$env:RB_PUBLIC_VIEW = "true"`. Viewers then need no token at all; `start`, `stop`, `reset`, settings and diagnostics still need `RB_OPERATOR_TOKEN`. Without that token nobody can control timers in this mode.

## Tests

```powershell
npm test          # 48 tests: auth, hub, HTTP API, Cloudflare pieces, end-to-end (virtual ESP32 + backend + dashboard)
npm run typecheck
cd cloudflare; npm ci; npm run check   # Worker typecheck + bundle (dry run, nothing deployed)
```

The end-to-end tests (`test/integration.test.ts`) drive the real dashboard controller and engine, this backend's HTTP handler, and `tools/virtualTimer.ts`. That last one is a TypeScript model of the ESP32's net task on top of the dashboard's port of the timing core. The tests cover race finish and winners, lost responses (no duplicate laps), offline buffering, a second browser spectating, a backend restart, and history import.

## Layout

| File | Role |
|---|---|
| `src/auth.ts` | HMAC-SHA256 request/response signing (WebCrypto) |
| `src/hub.ts` | Timer state: exactly-once events, command queue, sessions, browser fan-out, poll rate |
| `src/app.ts` | HTTP routes as a `fetch(Request) → Response` handler |
| `src/store.ts` | Memory and atomic-file persistence (Node) |
| `src/kvStore.ts` | Chunked, atomic persistence on Durable Object storage |
| `src/access.ts` | Cloudflare Access sign-in verification (optional) |
| `cloudflare/` | Worker + Durable Object wrapper, `wrangler.toml` |
| `src/server.ts` | Node HTTP adapter and static file serving |
| `src/cli.ts` | `add-device` |
| `tools/virtualTimer.ts`, `tools/simTimer.ts` | Simulated ESP32 for tests and demos |
