// Cloudflare Workers deployment of the lap timer backend.
//
// The HTTP handler (../../src/app.ts) and timer logic (../../src/hub.ts) are
// the same code the Node reference backend runs. Everything is routed into
// ONE Durable Object, so all syncs, commands and browser streams for all
// timers share one consistent in-memory hub, persisted in the object's
// transactional storage (KvStore). The ESP32 firmware needs no change: point
// its URL at https://<host><RB_BASE_PATH>.
//
// Configuration: wrangler.toml [vars] and secrets (see docs/DEPLOYMENT.md).

import { DurableObject } from 'cloudflare:workers';
import { AccessVerifier } from '../../src/access.ts';
import { createApp } from '../../src/app.ts';
import { TimerHub } from '../../src/hub.ts';
import { KvStore } from '../../src/kvStore.ts';
import type { DeviceCredential } from '../../src/types.ts';

export interface Env {
  LAP_TIMER: DurableObjectNamespace<LapTimerHub>;
  /** Secret: JSON array [{"id":"lt-01","secret":"<64 hex>","name":"…"}] (npm run add-device output). */
  RB_DEVICES?: string;
  /** Path prefix of the API, e.g. "/lap-timer" for https://sfuracerbot.ca/lap-timer/api/v1. */
  RB_BASE_PATH?: string;
  /** Comma-separated browser origins allowed cross-origin (not needed when same-origin). */
  RB_CORS_ORIGINS?: string;
  /** Cloudflare Access: team domain (e.g. "sfuracerbot.cloudflareaccess.com") and application AUD tag. */
  RB_ACCESS_TEAM_DOMAIN?: string;
  RB_ACCESS_AUD?: string;
  /** With Access: comma-separated emails allowed to start/stop timers (empty = all signed-in users). */
  RB_OPERATOR_EMAILS?: string;
  /** Secrets, alternative or addition to Access (bearer tokens). */
  RB_OPERATOR_TOKEN?: string;
  RB_VIEWER_TOKEN?: string;
  /** "true": anyone may view; control still needs RB_OPERATOR_TOKEN or an Access operator. */
  RB_PUBLIC_VIEW?: string;
}

const list = (s: string | undefined) =>
  (s ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

export function parseDevices(raw: string | undefined): DeviceCredential[] {
  if (!raw) return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error('RB_DEVICES must be a JSON array');
  return parsed.map((d, i) => {
    const o = d as Record<string, unknown>;
    if (typeof o.id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(o.id)) throw new Error(`RB_DEVICES[${i}]: bad id`);
    if (typeof o.secret !== 'string' || o.secret.length < 16) throw new Error(`RB_DEVICES[${i}]: bad secret`);
    return { id: o.id, secret: o.secret, ...(typeof o.name === 'string' ? { name: o.name } : {}) };
  });
}

export class LapTimerHub extends DurableObject<Env> {
  private app: ReturnType<typeof createApp> | null = null;
  private hub: TimerHub | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // No request is handled until the hub has loaded its state.
    void ctx.blockConcurrencyWhile(async () => {
      const env = this.env;
      this.hub = await TimerHub.create({ devices: parseDevices(env.RB_DEVICES), store: new KvStore(ctx.storage) });
      const access =
        env.RB_ACCESS_TEAM_DOMAIN && env.RB_ACCESS_AUD
          ? new AccessVerifier({ teamDomain: env.RB_ACCESS_TEAM_DOMAIN, audience: env.RB_ACCESS_AUD })
          : undefined;
      this.app = createApp({
        hub: this.hub,
        basePath: env.RB_BASE_PATH,
        corsOrigins: list(env.RB_CORS_ORIGINS),
        operatorToken: env.RB_OPERATOR_TOKEN || undefined,
        viewerToken: env.RB_VIEWER_TOKEN || undefined,
        publicView: env.RB_PUBLIC_VIEW === 'true',
        access,
        operatorEmails: list(env.RB_OPERATOR_EMAILS),
      });
    });
  }

  async fetch(req: Request): Promise<Response> {
    this.hub!.tick(); // expire unanswered commands (the Node server does this on a 1 s timer)
    return this.app!.fetch(req);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const stub = env.LAP_TIMER.get(env.LAP_TIMER.idFromName('hub'));
    return stub.fetch(req);
  },
} satisfies ExportedHandler<Env>;
