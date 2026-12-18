// Store on a transactional key-value API, such as a Cloudflare Durable
// Object's `ctx.storage`. The state is one JSON document, split into chunks
// because a single stored value is size-limited. All chunks and the manifest
// are written in one multi-key put, which Durable Objects apply atomically, so
// a reader never sees a mix of old and new chunks.

import type { PersistedState, Store } from './types.ts';

/** The subset of DurableObjectStorage used here. */
export interface KvStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
}

interface Manifest {
  chunks: number;
  gen: number;
}

/** 32 000 chars per chunk: at most 96 KB of UTF-8 (3 bytes per char), under
 *  the strictest Durable Object per-value limit (128 KiB). Capacity: about
 *  4 million chars of state (127 chunks), roughly 100 000 stored laps. */
const CHUNK = 32_000;
const MAX_KEYS_PER_PUT = 128; // Durable Object limit for one put()

export class KvStore implements Store {
  private chain: Promise<void> = Promise.resolve();
  private readonly storage: KvStorage;
  private readonly prefix: string;

  constructor(storage: KvStorage, prefix = 'state') {
    this.storage = storage;
    this.prefix = prefix;
  }

  async load(): Promise<PersistedState | null> {
    const m = await this.storage.get<Manifest>(`${this.prefix}:manifest`);
    if (!m) return null;
    const parts: string[] = [];
    for (let i = 0; i < m.chunks; i++) {
      const part = await this.storage.get<string>(`${this.prefix}:${m.gen}:${i}`);
      if (typeof part !== 'string') throw new Error(`KvStore: missing chunk ${i} of generation ${m.gen}`);
      parts.push(part);
    }
    const data = JSON.parse(parts.join('')) as PersistedState;
    return data && data.version === 1 && typeof data.timers === 'object' ? data : null;
  }

  save(state: PersistedState): Promise<void> {
    const text = JSON.stringify(state);
    this.chain = this.chain.then(async () => {
      const old = await this.storage.get<Manifest>(`${this.prefix}:manifest`);
      const gen = (old?.gen ?? 0) + 1;
      const chunks = Math.max(1, Math.ceil(text.length / CHUNK));
      if (chunks + 1 > MAX_KEYS_PER_PUT) throw new Error(`KvStore: state too large (${text.length} chars)`);
      const entries: Record<string, unknown> = {};
      for (let i = 0; i < chunks; i++) entries[`${this.prefix}:${gen}:${i}`] = text.slice(i * CHUNK, (i + 1) * CHUNK);
      entries[`${this.prefix}:manifest`] = { chunks, gen } satisfies Manifest;
      await this.storage.put(entries); // new generation + manifest, atomically
      if (old) {
        const stale: string[] = [];
        for (let i = 0; i < old.chunks; i++) stale.push(`${this.prefix}:${old.gen}:${i}`);
        await this.storage.delete(stale);
      }
    });
    return this.chain;
  }
}
