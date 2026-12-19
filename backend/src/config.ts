// Reference backend configuration, from environment variables. Secrets (device
// keys, tokens) come from files/variables outside the repository; see
// backend/README.md and docs/DEPLOYMENT.md.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeviceCredential } from './types.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const BACKEND_DIR = resolve(here, '..');

export interface Config {
  host: string;
  port: number;
  devicesFile: string;
  dataFile: string;
  staticDir: string | null;
  operatorToken?: string;
  viewerToken?: string;
  publicView: boolean;
  corsOrigins: string[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const staticDefault = resolve(BACKEND_DIR, '../dashboard/dist');
  const staticDir = env.RB_STATIC_DIR === '' ? null : resolve(env.RB_STATIC_DIR ?? staticDefault);
  return {
    host: env.RB_HOST ?? '127.0.0.1',
    port: Number(env.RB_PORT ?? 8787),
    devicesFile: resolve(env.RB_DEVICES_FILE ?? resolve(BACKEND_DIR, 'devices.json')),
    dataFile: resolve(env.RB_DATA_FILE ?? resolve(BACKEND_DIR, 'data/state.json')),
    staticDir: staticDir && existsSync(staticDir) ? staticDir : null,
    operatorToken: env.RB_OPERATOR_TOKEN || undefined,
    viewerToken: env.RB_VIEWER_TOKEN || undefined,
    publicView: env.RB_PUBLIC_VIEW === 'true' || env.RB_PUBLIC_VIEW === '1',
    corsOrigins: (env.RB_CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

/** devices.json: [{ "id": "lt-01", "secret": "<64 hex>", "name": "Track timer" }] */
export function loadDevices(path: string): DeviceCredential[] {
  if (!existsSync(path)) return [];
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(data)) throw new Error(`${path}: expected an array of devices`);
  return data.map((d, i) => {
    const o = d as Record<string, unknown>;
    if (typeof o.id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(o.id)) throw new Error(`${path}[${i}]: bad id`);
    if (typeof o.secret !== 'string' || o.secret.length < 16) throw new Error(`${path}[${i}]: secret too short`);
    return { id: o.id, secret: o.secret, name: typeof o.name === 'string' ? o.name : undefined };
  });
}
