// Runs a simulated ESP32 lap timer against a running backend, in real time.
// Lets you try the website dashboard end to end without hardware.
//
//   npm run add-device -- sim-01          (once; prints the secret)
//   RB_SIM_SECRET=<secret> npm run sim:timer -- sim-01 [http://127.0.0.1:8787] [lapSeconds]
//
// The secret comes from the environment (never a command-line argument, which
// other users could see in the process list). Laps are simulated vehicle
// passes every lapSeconds (default 8 s, +-10 %) while a session is armed or running.

import { VirtualTimer } from './virtualTimer.ts';

const [, , id = 'sim-01', baseUrl = 'http://127.0.0.1:8787', lapArg = '8'] = process.argv;
const secret = process.env.RB_SIM_SECRET ?? '';
if (!/^[0-9a-f]{64}$/i.test(secret)) {
  console.error('Set RB_SIM_SECRET to the 64-hex-digit secret printed by "npm run add-device".');
  process.exit(2);
}
const lapMs = Math.max(1, Number(lapArg)) * 1000;

const start = performance.now();
const clock = { now: () => performance.now() - start };
// Boot ids must never repeat for a device (the backend deduplicates events by
// (boot, eid)). The firmware keeps a counter in NVS; the simulator uses the
// start time, which increases across runs.
let bootSeq = Math.floor(Date.now() / 1000) % 2_000_000_000;
const timer = new VirtualTimer({
  id,
  secret,
  baseUrl: baseUrl.replace(/\/+$/, ''),
  fetch: (r) => fetch(r),
  clock,
  nextBoot: () => ++bootSeq,
});

let nextPass = 0;
let lastState = '';
setInterval(() => {
  timer.step();
  const st = timer.device.state;
  if (st !== lastState) {
    console.log(`[${(clock.now() / 1000).toFixed(1)} s] timer ${st}`);
    lastState = st;
  }
  if (st === 'armed' || st === 'running') {
    if (!nextPass) nextPass = clock.now() + 2000;
    if (clock.now() >= nextPass) {
      timer.device.vehiclePass();
      nextPass = clock.now() + lapMs * (0.9 + Math.random() * 0.2);
      console.log(`[${(clock.now() / 1000).toFixed(1)} s] vehicle pass`);
    }
  } else nextPass = 0;
}, 10);

async function loop(): Promise<void> {
  for (;;) {
    const ok = await timer.sync();
    const booting = !ok && timer.lastError === 'booting';
    if (!ok && !booting) console.warn(`sync failed: ${timer.lastError} (retrying)`);
    await new Promise((r) => setTimeout(r, ok ? timer.pollMs : booting ? 100 : 2000));
  }
}
console.log(`Simulated timer "${id}" -> ${baseUrl}`);
void loop();
