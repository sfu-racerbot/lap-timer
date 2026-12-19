# Integrating the Lap Timer into sfuracerbot.ca (Astro, static)

Bryan confirmed that sfuracerbot.ca is an Astro site with static hosting. This guide adds the lap timer **without rewriting the dashboard and without making the website dynamic**:

```
https://sfuracerbot.ca/                     Astro site (unchanged, static)
https://sfuracerbot.ca/lap-timer/           the dashboard: static files in the site's public/lap-timer/
https://sfuracerbot.ca/lap-timer/api/v1/*   lap timer API: a Cloudflare Worker on a route (PENDING APPROVAL)
```

* **The dashboard stays a separate app.** It's one `index.html` plus hashed assets, with no client router. Astro copies everything in `public/` to the output unchanged, so the dashboard needs no Astro components, adapters or rewrites. The same build also keeps working standalone (USB timing, simulation).
* **Same origin for page and API.** That means no CORS.
* **Public viewing, authenticated control** (approved by Bryan): anyone can watch; starting, stopping, resetting and changing settings need the operator token (section 3).
* **The website build stays fully static.** The only server-side piece is the Worker, which runs on its own route next to the site.

Status of each part:

| Part | State |
|---|---|
| Dashboard build for `/lap-timer/` + copy into an Astro project | Done and tested: a real Astro 5 static build served the dashboard and its assets at `/lap-timer/` |
| Worker + Durable Object (`backend/cloudflare/`) | Done and tested locally in the Workers runtime (`wrangler dev`) with a simulated ESP32. **Not deployed**: needs Bryan's approval and the Cloudflare account owner |
| Public viewing + operator token | Implemented and unit-tested (`RB_PUBLIC_VIEW`, on in `wrangler.toml`). Operator token secret not created yet |
| Cloudflare Access sign-in | Implemented and unit-tested; optional, not used in the approved setup |
| Website repository changes | Not made. This repo has no access to the website repository; the steps are below |

---

## 1. Put the dashboard into the website

### Option A (simplest): commit the built dashboard to the website repository

From a checkout of this repository, next to a checkout of the website:

```powershell
cd dashboard
npm ci
npm test
npm run build:astro -- --site ..\..\<website-repo> --path /lap-timer/ --timer lt-01
```

This builds the dashboard with:
* asset URLs under `/lap-timer/`,
* the API at `/lap-timer/api/v1` (override with `--api`),
* `lt-01` as the default timer (use the id registered with `add-device`).

It then copies the result to `<website-repo>/public/lap-timer/` and writes `.racerbot-lap-timer` there, recording the commit it was built from. It refuses to overwrite a folder it didn't create. Commit `public/lap-timer/` in the website repository. To update, run the command again.

Git Bash on Windows rewrites arguments that start with `/`. Run the command from PowerShell, or prefix it with `MSYS_NO_PATHCONV=1` and give `--site` as `C:/…`.

### Option B: build in the website's CI

So that build output isn't committed, add a step before `astro build` in the website's pipeline:

```yaml
# e.g. GitHub Actions in the website repository
- uses: actions/checkout@v4
  with: { repository: sfu-racerbot/lap-timer, ref: <tag or commit>, path: lap-timer }
- run: npm ci && npm run build:astro -- --site "$GITHUB_WORKSPACE" --path /lap-timer/ --timer lt-01
  working-directory: lap-timer/dashboard
- run: npm ci && npm run build   # the website's own astro build
```

Pin `ref` to a tag, so website builds are reproducible and don't change when this repo changes. Add `public/lap-timer/` to the website's `.gitignore` in this option.

### Link it from the site

The dashboard is a full-page app, so link to it rather than embedding it:

```astro
<!-- e.g. in the website's navigation component -->
<a href="/lap-timer/">Lap timer</a>
```

Embedding it in an Astro page with an `<iframe>` also works, but USB timing in an iframe needs `allow="serial"`, and the page then has two headers. A plain link is recommended.

### Things to check on the website side

* **Permissions-Policy.** If the site sends a `Permissions-Policy` header (e.g. in `public/_headers`), it must not disable `serial` for `/lap-timer/`, or **Connect USB** stops working. Network timing is unaffected.
* **Trailing slash.** Link to `/lap-timer/` with the slash. Cloudflare's static hosting serves `public/lap-timer/index.html` for it.
* **Shared storage.** The dashboard keeps history under `localStorage` keys prefixed `racerbot.` on the sfuracerbot.ca origin. No other site page should use that prefix.

---

## 2. API: Cloudflare Worker (pending approval)

`backend/cloudflare/` deploys the same backend code (`backend/src/app.ts`, `hub.ts`) as a Worker:
* One Durable Object holds all timer state, in its transactional storage (`KvStore`).
* The firmware needs no change.

### Why a route on the same hostname

A Worker route `sfuracerbot.ca/lap-timer/api/*` sends only API calls to the Worker. Everything else, including `/lap-timer/` itself, is still served by the static site. The dashboard's default API base is `/lap-timer/api/v1`, and `RB_BASE_PATH=/lap-timer` tells the Worker its prefix.

> Verify on a staging hostname first: Worker routes take precedence for their pattern on proxied hostnames in the zone, including the site's static hosting. This depends on how the Astro site is attached to the zone (Pages custom domain or Worker static assets). The account owner can confirm in the dashboard.

### Deploy steps (for the Cloudflare account owner, after approval)

```powershell
cd backend\cloudflare
npm ci
npm run check                       # typecheck + bundle (dry run, nothing deployed)
npx wrangler login                  # account that owns the sfuracerbot.ca zone

# Register timers with the Node CLI (writes the gitignored backend\devices.json),
# then store the whole file as a Worker secret, piped in so it never appears in the shell history:
cd ..; npm run add-device -- lt-01 "Track timer"; cd cloudflare
Get-Content ..\devices.json -Raw | npx wrangler secret put RB_DEVICES

# Operator token (section 3): generated locally and piped in, never typed into a file
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" | npx wrangler secret put RB_OPERATOR_TOKEN

# In wrangler.toml: uncomment `routes`. Keep RB_PUBLIC_VIEW = "true".
npm run deploy
curl https://sfuracerbot.ca/lap-timer/api/v1/health     # {"ok":true,...}
```

Then provision each ESP32 over USB with the URL **`https://sfuracerbot.ca/lap-timer`** (no `/api`; the firmware appends `/api/v1/device/sync`). Flash it with `firmware/include/RootCA.h` holding the root certificate(s) for the sfuracerbot.ca edge certificate ([ESP32_SETUP.md](ESP32_SETUP.md) §2). Cloudflare can issue edge certificates from several CAs, so include the roots of every CA it documents for the zone's certificate.

To try the Worker locally with no account: copy `.dev.vars.example` to `.dev.vars`, run `npm run dev`, and point `npm run sim:timer` (in `backend/`) at `http://127.0.0.1:8787/lap-timer`.

### Configuration (wrangler.toml `[vars]` and secrets)

| Name | Kind | Value |
|---|---|---|
| `RB_BASE_PATH` | var | `/lap-timer` |
| `RB_PUBLIC_VIEW` | var | `"true"`: anyone may view; control needs the operator token |
| `RB_ACCESS_TEAM_DOMAIN`, `RB_ACCESS_AUD` | var | empty in the approved setup; only for the team-only alternative (section 3) |
| `RB_OPERATOR_EMAILS` | var | with Access only: emails allowed to start/stop. Empty = everyone Access admits |
| `RB_CORS_ORIGINS` | var | empty (same origin); only for a different-origin setup |
| `RB_DEVICES` | **secret** | contents of `backend/devices.json` |
| `RB_OPERATOR_TOKEN` | **secret** | bearer token that controls timers. Without it (and without Access), nobody can control timers |
| `RB_VIEWER_TOKEN` | **secret** | leave unset: it can't be combined with `RB_PUBLIC_VIEW` |

`workers_dev = false` keeps the Worker off `*.workers.dev` (a second, unplanned hostname for the API).

---

## 3. Authentication

### Approved: public viewing, token to operate

Bryan approved public viewing (December 2026). `RB_PUBLIC_VIEW = "true"` is set in `wrangler.toml`.

* **Anyone** can open `sfuracerbot.ca/lap-timer/`, list timers, watch live laps, and read sessions and race standings. No sign-in, no token.
* **Operators** paste the operator token under Settings → Network timer (kept in `sessionStorage` for that tab only, never in the build). Only then are `start`, `stop`, `reset`, `set_config`, `diag`, `clear_counters` and `ping` accepted. Without the token the API answers `401 unauthorized` and the dashboard says so.
* **Fails closed:** if `RB_OPERATOR_TOKEN` isn't set, nobody can control timers.
* **ESP32 timers** authenticate every sync with their own HMAC key ([NETWORK_API.md](NETWORK_API.md) §1.1), as before.
* **No Cloudflare Access application** over `/lap-timer/`: it would make viewing team-only again.

Share the token only with the people who run sessions, and rotate it (`wrangler secret put RB_OPERATOR_TOKEN`) when that group changes. It's one shared secret, not individual accounts.

### Alternative (not chosen): team-only with Cloudflare Access

Kept for reference, in case viewing should become team-only later. Set `RB_PUBLIC_VIEW = "false"`, then:

1. **Access application "Lap timer"**: self-hosted, domain `sfuracerbot.ca`, path `lap-timer`. Policy: Allow, the team's emails or email domain. This covers the dashboard page **and** its API.
2. **Access application "Lap timer devices"**: path `lap-timer/api/v1/device`, policy **Bypass**, Everyone. The ESP32 can't sign in interactively.
3. Copy application 1's **AUD tag** and the team domain (`<team>.cloudflareaccess.com`) into `RB_ACCESS_AUD` and `RB_ACCESS_TEAM_DOMAIN`.
4. Optional: set `RB_OPERATOR_EMAILS` so only some members can start/stop timers. The others can still watch.

The Worker then checks the `Cf-Access-Jwt-Assertion` token on every browser request (signature, audience, issuer, expiry). When the sign-in expires, the dashboard shows *"Your sign-in has expired: reload the page to sign in again."*

---

## 4. Request budget and costs

The numbers in [NETWORK_API.md](NETWORK_API.md) §4 apply. Each timer makes about 17,280 requests/day idle and about 3,600/hour while active. Open dashboards hold an SSE connection to the Durable Object. Before deploying, check the current Workers and Durable Objects limits of the account's plan. The free plan's daily request allowance (100,000 requests/day at the time of writing) suits one or two timers.

## 5. Checklist

- [x] Auth model: public viewing, operator token to control (Bryan, December 2026)
- [ ] Bryan approves: Worker deployment on the sfuracerbot.ca Cloudflare account
- [ ] Account owner: staging test of the route next to the static site
- [ ] `RB_OPERATOR_TOKEN` secret set and shared with operators only; anonymous `POST …/commands` with `"cmd":"stop"` returns 401
- [ ] `RB_DEVICES` secret set; Worker deployed; `/lap-timer/api/v1/health` OK
- [ ] Dashboard built with `build:astro` and added to the website repository (Option A or B), linked from the navigation
- [ ] ESP32 flashed with `RootCA.h`, provisioned with `https://sfuracerbot.ca/lap-timer`; HARDWARE_TESTING §10.2 run against production
