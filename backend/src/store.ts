// Persistence for the reference backend. The production host will replace
// this with its own storage (e.g. Durable Object SQLite); only load/save of
// one JSON document is assumed.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { PersistedState } from './types.ts';

export interface Store {
  load(): Promise<PersistedState | null>;
  save(state: PersistedState): Promise<void>;
}

export class MemoryStore implements Store {
  state: PersistedState | null = null;
  saves = 0;
  async load(): Promise<PersistedState | null> {
    return this.state ? structuredClone(this.state) : null;
  }
  async save(state: PersistedState): Promise<void> {
    this.saves++;
    this.state = structuredClone(state);
  }
}

/** One JSON file, replaced atomically (write temp file, then rename). */
export class FileStore implements Store {
  private chain: Promise<void> = Promise.resolve();
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async load(): Promise<PersistedState | null> {
    try {
      const data = JSON.parse(await readFile(this.path, 'utf8')) as PersistedState;
      return data && data.version === 1 && typeof data.timers === 'object' ? data : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  save(state: PersistedState): Promise<void> {
    const text = JSON.stringify(state);
    // Serialise writes so an older snapshot never overwrites a newer one.
    this.chain = this.chain.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      await writeFile(tmp, text, 'utf8');
      await rename(tmp, this.path);
    });
    return this.chain;
  }
}
