// Builds the dashboard for the static Astro website (sfuracerbot.ca) and,
// optionally, copies it into the Astro project's public/ folder.
//
//   npm run build:astro -- --site ../../website --path /lap-timer/ --api /lap-timer/api/v1 --timer lt-01
//
//   --path   URL path the dashboard is served from (default /lap-timer/)
//   --api    API base the browser calls (default <path>api/v1, same origin)
//   --timer  timer id offered by default (optional)
//   --site   Astro project root; output goes to <site>/public<path>. Without
//            it, the build is left in dashboard/dist-astro/ to copy by hand
//            or from CI.
//
// The dashboard is a single static page plus hashed assets, with no client
// router, so Astro serves it from public/ unchanged (no Astro rewrite needed).
// The script never overwrites a folder it did not create: it writes a
// marker file and refuses a non-empty target without that marker.

import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MARKER = '.racerbot-lap-timer';
const dashboardDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
}

const basePath = arg('path', '/lap-timer/');
if (!/^\/([a-z0-9][a-z0-9-]*\/)+$/.test(basePath)) {
  console.error(`--path must look like /lap-timer/ (lowercase, leading and trailing slash); got "${basePath}"`);
  process.exit(2);
}
const apiBase = arg('api', `${basePath}api/v1`);
const timerId = arg('timer', '');
const site = arg('site', '');

let commit = 'unknown';
try {
  commit = execSync('git rev-parse --short HEAD', { cwd: dashboardDir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
} catch {
  /* not a git checkout */
}

process.env.BASE_PATH = basePath;
process.env.VITE_API_BASE = apiBase;
if (timerId) process.env.VITE_TIMER_ID = timerId;

const outDir = join(dashboardDir, 'dist-astro');
const { build } = await import('vite');
await build({ root: dashboardDir, base: basePath, logLevel: 'warn', build: { outDir, emptyOutDir: true } });
writeFileSync(
  join(outDir, MARKER),
  JSON.stringify({ app: 'racerbot-lap-timer', commit, basePath, apiBase, builtAt: new Date().toISOString() }, null, 2) + '\n',
);
console.log(`Built dashboard for ${basePath} (API ${apiBase}, commit ${commit}) -> ${outDir}`);

if (site) {
  const siteRoot = resolve(site);
  if (!existsSync(join(siteRoot, 'public')) || !readdirSync(siteRoot).some((f) => /^astro\.config\.(m?js|ts|mts)$/.test(f))) {
    console.error(`${siteRoot} does not look like an Astro project (needs astro.config.* and public/).`);
    process.exit(1);
  }
  const target = join(siteRoot, 'public', ...basePath.split('/').filter(Boolean));
  if (existsSync(target) && readdirSync(target).length > 0 && !existsSync(join(target, MARKER))) {
    console.error(`Refusing to overwrite ${target}: it exists and was not created by this script.`);
    process.exit(1);
  }
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  cpSync(outDir, target, { recursive: true });
  console.log(`Copied into ${target}. Commit it in the website repository, or rebuild it in the website's CI.`);
}
