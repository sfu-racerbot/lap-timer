# Integrating the Lap Timer into sfuracerbot.ca (Astro, static)

sfuracerbot.ca is an Astro site with static hosting. The lap timer dashboard is a **static page with no backend**: the browser talks to the timer over Web Bluetooth (ESP32) or Web Serial (USB, ESP32 or UNO) and keeps session history in its own local storage. Adding it to the website therefore needs only static files:

```
https://sfuracerbot.ca/                 Astro site (unchanged, static)
https://sfuracerbot.ca/lap-timer/       the dashboard: static files in the site's public/lap-timer/
```

* **No server, API, Worker, database or secret.** Nothing is deployed besides the files. The build is checked automatically: it fails if the bundle contains `fetch`, XHR, EventSource, WebSocket, `sendBeacon`, an `/api/` URL or an asset from another origin (`dashboard/scripts/check-no-backend.mjs`).
* **The dashboard stays a separate app.** One `index.html` plus hashed assets, no client router. Astro copies `public/` to the output unchanged, so no Astro components, adapters or rewrites are needed.
* **HTTPS is required** for Web Bluetooth and Web Serial, which sfuracerbot.ca already provides. The same build also works from `http://localhost`.
* **Access model.** Anyone who opens the page can view; race control over Bluetooth needs the passcode stored on the ESP32 ([BLUETOOTH_PROTOCOL.md](BLUETOOTH_PROTOCOL.md) §5). No passcode or key is part of the website.

> The website has **not** been changed or deployed. This repository has no access to the website repository; the steps below are for whoever maintains it.

## 1. Put the dashboard into the website

### Option A (simplest): commit the built dashboard to the website repository

From a checkout of this repository, next to a checkout of the website:

```powershell
cd dashboard
npm ci
npm test
npm run build:astro -- --site ..\..\<website-repo> --path /lap-timer/
```

This builds the dashboard with asset URLs under `/lap-timer/`, checks that it makes no network requests, copies it to `<website-repo>/public/lap-timer/`, and writes `.racerbot-lap-timer` there recording the commit it was built from. It refuses to overwrite a folder it didn't create. Commit `public/lap-timer/` in the website repository. To update, run the command again.

Git Bash on Windows rewrites arguments that start with `/`. Run the command from PowerShell, or prefix it with `MSYS_NO_PATHCONV=1` and give `--site` as `C:/…`.

(`--api` and `--timer` from the earlier backend design are no longer accepted.)

### Option B: build in the website's CI

So that build output isn't committed, add a step before `astro build` in the website's pipeline:

```yaml
# e.g. GitHub Actions in the website repository
- uses: actions/checkout@v4
  with: { repository: sfu-racerbot/lap-timer, ref: <tag or commit>, path: lap-timer }
- run: npm ci && npm run build:astro -- --site "$GITHUB_WORKSPACE" --path /lap-timer/
  working-directory: lap-timer/dashboard
- run: npm ci && npm run build   # the website's own astro build
```

Pin `ref` to a tag so website builds are reproducible. Add `public/lap-timer/` to the website's `.gitignore` in this option.

### Link it from the site

The dashboard is a full-page app, so link to it rather than embedding it:

```astro
<a href="/lap-timer/">Lap timer</a>
```

An `<iframe>` is possible but not recommended: it would need `allow="bluetooth; serial"`, and browser support for Web Bluetooth inside iframes is limited.

### Things to check on the website side

* **Permissions-Policy.** If the site sends a `Permissions-Policy` header (e.g. in `public/_headers`), it must not disable `bluetooth` or `serial` for `/lap-timer/`, or **Connect Bluetooth** / **Connect USB** stop working.
* **Trailing slash.** Link to `/lap-timer/` with the slash.
* **Shared storage.** History is stored under `localStorage` keys prefixed `racerbot.` on the sfuracerbot.ca origin. No other page should use that prefix. History is per browser and per device: export CSVs to keep or share results.

## 2. Browser support on the website

| Visitor | Can do |
|---|---|
| Chrome / Edge on Windows, macOS, ChromeOS; Chrome on Android | Connect Bluetooth (ESP32), Connect USB (desktop only), simulation, history |
| iPhone / iPad (any browser), Firefox, Safari | View the page, simulation and local history only. A banner explains that Bluetooth and USB are not available |

Not every phone can connect. See [BLUETOOTH_PROTOCOL.md](BLUETOOTH_PROTOCOL.md) §7.

## 3. Checklist

- [ ] Dashboard built with `build:astro` and added to the website repository (Option A or B), linked from the navigation
- [ ] `https://sfuracerbot.ca/lap-timer/` loads; DevTools → Network shows only requests to sfuracerbot.ca for the page's own files
- [ ] **Connect Bluetooth** works from the live site on a laptop and an Android phone (HARDWARE_TESTING §11.1)
- [ ] **Connect USB** works from the live site

The previous plan (a Cloudflare Worker at `/lap-timer/api/v1`) is no longer needed. It is preserved in git history at commit `7f2bd70` on `main`.
