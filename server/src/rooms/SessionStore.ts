import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Where room snapshots live between server restarts.
 *
 *   memory  — nothing survives a restart (tests, or when you don't care)
 *   file    — a JSON file on local disk. Survives a crash/restart on the same machine, but NOT a
 *             redeploy on hosts with ephemeral disks (Render free web services, most PaaS).
 *   upstash — Upstash Redis over its REST API. Survives restarts and redeploys.
 *
 * Snapshots contain hashed seat tokens only, never the raw tokens.
 */
export interface SessionStore {
  readonly kind: 'memory' | 'file' | 'upstash';
  load(): Promise<unknown | null>;
  save(data: unknown): Promise<void>;
}

export class MemoryStore implements SessionStore {
  readonly kind = 'memory' as const;
  private data: unknown = null;
  async load() {
    return this.data;
  }
  async save(data: unknown) {
    this.data = JSON.parse(JSON.stringify(data));
  }
}

export class FileStore implements SessionStore {
  readonly kind = 'file' as const;
  constructor(private readonly file: string) {}

  async load(): Promise<unknown | null> {
    try {
      return JSON.parse(await readFile(this.file, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      console.warn('[bump-club] could not read session file — starting fresh:', (e as Error).message);
      return null;
    }
  }

  /** Atomic: write a temp file then rename, so a crash mid-write never leaves a corrupt file. */
  async save(data: unknown): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data), 'utf8');
    await rename(tmp, this.file);
  }
}

const UPSTASH_KEY = 'bump-club:rooms:v2';
const UPSTASH_TTL_S = 60 * 60; // a snapshot older than an hour is useless anyway

export class UpstashStore implements SessionStore {
  readonly kind = 'upstash' as const;
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(url)) throw new Error('UPSTASH_REDIS_REST_URL must be an https:// URL');
    if (!token) throw new Error('UPSTASH_REDIS_REST_TOKEN is missing');
  }

  private async command(cmd: unknown[]): Promise<unknown> {
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(5000),
    });
    // Never log the token or the response body (it may contain player data).
    if (!res.ok) throw new Error(`Upstash request failed (HTTP ${res.status})`);
    const body = (await res.json()) as { result?: unknown; error?: string };
    if (body.error) throw new Error('Upstash returned an error');
    return body.result;
  }

  async load(): Promise<unknown | null> {
    const raw = await this.command(['GET', UPSTASH_KEY]);
    if (typeof raw !== 'string') return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async save(data: unknown): Promise<void> {
    await this.command(['SET', UPSTASH_KEY, JSON.stringify(data), 'EX', UPSTASH_TTL_S]);
  }
}

export function createStore(cfg: { sessionStore: 'file' | 'upstash' | 'memory'; sessionStoreFile: string; upstashUrl: string; upstashToken: string }): SessionStore {
  if (cfg.sessionStore === 'memory') return new MemoryStore();
  if (cfg.sessionStore === 'upstash') {
    try {
      return new UpstashStore(cfg.upstashUrl, cfg.upstashToken);
    } catch (e) {
      console.warn(`[bump-club] SESSION_STORE=upstash but ${(e as Error).message} — sessions will NOT survive restarts (using memory).`);
      return new MemoryStore();
    }
  }
  return new FileStore(path.resolve(cfg.sessionStoreFile));
}
