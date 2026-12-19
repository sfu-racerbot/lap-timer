// Node HTTP server for the reference backend: adapts node:http to the fetch
// handler in app.ts and, optionally, serves the built dashboard.
//
//   npm start                      (from backend/)
//   RB_HOST=0.0.0.0 npm start      listen on the LAN so a timer can reach it

import { createReadStream, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from './app.ts';
import { loadConfig, loadDevices } from './config.ts';
import { TimerHub } from './hub.ts';
import { FileStore } from './store.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
};

async function toRequest(req: IncomingMessage, origin: string): Promise<Request> {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v !== undefined) headers.set(k, v);
  }
  const controller = new AbortController();
  req.on('close', () => controller.abort());
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 256 * 1024) break; // the app applies its own, lower limits
      chunks.push(c as Buffer);
    }
    body = new Uint8Array(Buffer.concat(chunks));
  }
  return new Request(new URL(req.url ?? '/', origin), { method: req.method, headers, body, signal: controller.signal });
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((v, k) => res.setHeader(k, v));
  if (!response.body) {
    res.end();
    return;
  }
  res.flushHeaders();
  const reader = response.body.getReader();
  res.on('close', () => void reader.cancel().catch(() => undefined));
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch {
    /* client went away */
  }
  res.end();
}

function serveStatic(dir: string, urlPath: string, res: ServerResponse): boolean {
  const rel = normalize(decodeURIComponent(urlPath)).replace(/^([/\\])+/, '');
  let file = join(dir, rel);
  if (!file.startsWith(dir + sep) && file !== dir) return false;
  try {
    if (!statSync(file).isFile()) file = join(dir, 'index.html');
  } catch {
    file = join(dir, 'index.html'); // single-page app fallback
  }
  try {
    statSync(file);
  } catch {
    return false;
  }
  res.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream');
  res.setHeader('cache-control', file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
  Readable.from(createReadStream(file)).pipe(res);
  return true;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const devices = loadDevices(cfg.devicesFile);
  if (devices.length === 0) {
    console.warn(`No devices registered (${cfg.devicesFile}). Add one with: npm run add-device -- <id>`);
  }
  const hub = await TimerHub.create({ devices, store: new FileStore(cfg.dataFile) });
  const app = createApp({
    hub,
    operatorToken: cfg.operatorToken,
    viewerToken: cfg.viewerToken,
    publicView: cfg.publicView,
    corsOrigins: cfg.corsOrigins,
  });
  setInterval(() => hub.tick(), 1000).unref();

  const origin = `http://${cfg.host}:${cfg.port}`;
  const server = createServer(async (req, res) => {
    try {
      const path = (req.url ?? '/').split('?')[0];
      if (!path.startsWith('/api/') && cfg.staticDir && req.method === 'GET') {
        if (serveStatic(cfg.staticDir, path, res)) return;
      }
      await send(res, await app.fetch(await toRequest(req, origin)));
    } catch (err) {
      console.error(err);
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    }
  });
  server.listen(cfg.port, cfg.host, () => {
    console.log(`Lap timer reference backend on ${origin}`);
    console.log(`  devices: ${devices.map((d) => d.id).join(', ') || '(none)'}`);
    console.log(`  data:    ${cfg.dataFile}`);
    console.log(`  static:  ${cfg.staticDir ?? '(dashboard not built; API only)'}`);
    if (cfg.publicView) console.log(`  viewing: public${cfg.operatorToken ? '' : ' (no RB_OPERATOR_TOKEN set: timer control is disabled)'}`);
    else if (!cfg.operatorToken) console.log('  WARNING: no RB_OPERATOR_TOKEN set; anyone who can reach this server can control timers.');
  });
}

void main();
