// Fails if a dashboard build could talk to a server. The lap timer dashboard
// must work with only the timer (Web Bluetooth or Web Serial) and the
// browser's own storage, so the shipped JavaScript must not use any network
// API, and the page must not load anything from another origin.
//
//   node scripts/check-no-backend.mjs dist        (npm run build runs it)

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Network APIs as they appear in minified code (global names survive minification).
const JS_PATTERNS = [
  [/\bfetch\s*\(/, 'fetch()'],
  [/\bXMLHttpRequest\b/, 'XMLHttpRequest'],
  [/\bEventSource\b/, 'EventSource'],
  [/\bWebSocket\b/, 'WebSocket'],
  [/\bsendBeacon\b/, 'navigator.sendBeacon'],
  [/\/api\/v\d/, 'an /api/ URL'],
];
// Anything loaded from another origin (fonts, scripts, styles, images).
const ASSET_URL = /(?:src|href)\s*=\s*["']\s*(?:https?:)?\/\/|url\(\s*["']?(?:https?:)?\/\//i;

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Returns one line per problem found in the build directory. */
export function checkNoBackend(dir) {
  const problems = [];
  for (const file of walk(dir)) {
    const rel = relative(dir, file);
    if (/\.m?js$/.test(file)) {
      const text = readFileSync(file, 'utf8');
      for (const [re, what] of JS_PATTERNS) if (re.test(text)) problems.push(`${rel}: uses ${what}`);
    }
    if (/\.(html|css)$/.test(file)) {
      const text = readFileSync(file, 'utf8');
      if (ASSET_URL.test(text)) problems.push(`${rel}: loads a resource from another origin`);
    }
  }
  return problems;
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const dir = process.argv[2] || 'dist';
  const problems = checkNoBackend(dir);
  if (problems.length) {
    console.error(`Network use found in ${dir}:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`check-no-backend: ${dir} makes no network requests (no fetch/XHR/EventSource/WebSocket/beacon, no cross-origin assets).`);
}
