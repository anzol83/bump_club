import { isIP } from 'node:net';

/**
 * Per-client limits, keyed on the client's real network address, so one machine can't fill every room
 * slot or hold thousands of idle connections. Sized for shared networks (a household, an office or a
 * university behind one public address): connections already playing in a room never count against
 * the connection limit, only idle ones (not in any room) do.
 */

export interface ClientLimitConfig {
  enabled: boolean;
  /**
   * A single-value header written by the edge proxy with the client's address (Render sits behind
   * Cloudflare, which sets CF-Connecting-IP). Used first when it holds a valid IP. '' = don't use one.
   */
  clientIpHeader: string;
  /** Proxies that append to X-Forwarded-For (Render: Cloudflare + Render's proxy = 2). */
  trustProxyHops: number;
  /** Connections not in any room, per client address. */
  maxIdleConnections: number;
  /** All connections per client address, a hard ceiling (also applied to raw connections that never join). */
  maxConnections: number;
  /** Rooms created from one address that still exist. */
  maxRoomsHeld: number;
  /** Room creations per address in any 60 s window. */
  maxCreatesPerMinute: number;
}

type Headers = Record<string, string | string[] | undefined>;

/** Where a client address came from (counted in metrics to check the proxy settings in production). */
export type ClientIpSource = 'header' | 'forwarded' | 'forwarded-short' | 'socket';

export interface ResolvedClient {
  key: string;
  via: ClientIpSource;
  /** With both the edge header and X-Forwarded-For present: whether they name the same client. */
  forwardedAgrees: boolean | null;
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() ?? '';

/**
 * The client's real address.
 * 1. The edge's own client-IP header (CF-Connecting-IP), when configured and valid. Cloudflare sets
 *    it itself on traffic it proxies, so a value sent by the client doesn't survive.
 * 2. Otherwise X-Forwarded-For: "client, proxy1, ...". Each proxy appends the address it received
 *    from, so with `hops` trusted proxies the client is the hops-th entry from the right; anything
 *    further left was supplied by the client. If the chain is shorter than expected, its left-most
 *    entry is used: a misconfiguration then costs some spoofing resistance, never every player being
 *    lumped together under one proxy address.
 * 3. No header: the socket's own address (local development, no proxy).
 * IPv6 addresses are grouped by their /64 prefix (one household or device usually owns a whole /64).
 */
export function resolveClient(headers: Headers, socketAddress: string, hops: number, ipHeader = ''): ResolvedClient {
  const raw = headers['x-forwarded-for'];
  const xff = (Array.isArray(raw) ? raw.join(',') : raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  let fwd: { ip: string; via: ClientIpSource } | null = null;
  if (hops > 0 && xff.length > 0) {
    fwd = xff.length >= hops ? { ip: xff[xff.length - hops], via: 'forwarded' } : { ip: xff[0], via: 'forwarded-short' };
  }
  const edge = ipHeader ? one(headers[ipHeader.toLowerCase()]) : '';
  if (edge && isIP(edge.replace(/^\[|\]$/g, ''))) {
    const key = normalise(edge);
    return { key, via: 'header', forwardedAgrees: fwd ? normalise(fwd.ip) === key : null };
  }
  if (fwd) return { key: normalise(fwd.ip), via: fwd.via, forwardedAgrees: null };
  return { key: normalise(socketAddress), via: 'socket', forwardedAgrees: null };
}

/** Just the key (see resolveClient). */
export function clientKey(headers: Headers, socketAddress: string, hops: number, ipHeader = ''): string {
  return resolveClient(headers, socketAddress, hops, ipHeader).key;
}

function normalise(ip: string): string {
  let a = ip.trim().toLowerCase();
  if (a.startsWith('::ffff:') && a.includes('.')) a = a.slice(7); // IPv4-mapped IPv6
  if (!a.includes(':')) return a || 'unknown'; // IPv4
  a = a.replace(/^\[|\]$/g, '').split('%')[0];
  // Expand "::" and keep the first four groups (/64).
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** Tracks open connections and recent room creations per client address. */
export class ClientLimits {
  private readonly sockets = new Map<string, Set<{ data: { roomCode: string | null } }>>();
  private readonly creates = new Map<string, number[]>();

  constructor(readonly cfg: ClientLimitConfig) {}

  /** Raw (Engine.IO) connections per key, including ones that never join; plus admitted-not-yet-open. */
  private readonly engines = new Map<string, number>();
  private readonly pending = new Map<string, number>();

  /**
   * Admission for a raw connection handshake. On success the slot is reserved until `engineOpened`
   * or `engineAbandoned` (so a burst of simultaneous handshakes can't all slip under the limit).
   */
  admitEngine(key: string): string | null {
    if (!this.cfg.enabled) return null;
    if ((this.engines.get(key) ?? 0) + (this.pending.get(key) ?? 0) >= this.cfg.maxConnections) {
      return 'Too many connections from your network — try again shortly';
    }
    this.bump(this.pending, key, 1);
    return null;
  }

  engineOpened(key: string): void {
    if (!this.cfg.enabled) return;
    this.bump(this.pending, key, -1);
    this.bump(this.engines, key, 1);
  }

  /** The reserved handshake never turned into a connection. */
  engineAbandoned(key: string): void {
    if (this.cfg.enabled) this.bump(this.pending, key, -1);
  }

  engineClosed(key: string): void {
    if (this.cfg.enabled) this.bump(this.engines, key, -1);
  }

  private bump(map: Map<string, number>, key: string, by: number): void {
    const n = (map.get(key) ?? 0) + by;
    if (n > 0) map.set(key, n);
    else map.delete(key);
  }

  /** Why a new connection from `key` should be refused, or null to accept it. */
  refuseConnection(key: string): string | null {
    if (!this.cfg.enabled) return null;
    const mine = this.sockets.get(key);
    if (!mine) return null;
    if (mine.size >= this.cfg.maxConnections) return 'Too many connections from your network — try again shortly';
    let idle = 0;
    for (const s of mine) if (!s.data.roomCode) idle++;
    if (idle >= this.cfg.maxIdleConnections) return 'Too many connections from your network — try again shortly';
    return null;
  }

  track(key: string, socket: { data: { roomCode: string | null } }): void {
    let set = this.sockets.get(key);
    if (!set) this.sockets.set(key, (set = new Set()));
    set.add(socket);
  }

  untrack(key: string, socket: { data: { roomCode: string | null } }): void {
    const set = this.sockets.get(key);
    if (!set) return;
    set.delete(socket);
    if (set.size === 0) this.sockets.delete(key);
  }

  /** Why `key` may not create another room right now, or null. Records nothing. */
  refuseCreate(key: string, roomsHeld: number, now = Date.now()): string | null {
    if (!this.cfg.enabled) return null;
    if (roomsHeld >= this.cfg.maxRoomsHeld) return 'Too many rooms open from your network — close one or try again later';
    const recent = this.recentCreates(key, now);
    if (recent.length >= this.cfg.maxCreatesPerMinute) return 'Too many new rooms from your network — try again in a minute';
    return null;
  }

  recordCreate(key: string, now = Date.now()): void {
    const recent = this.recentCreates(key, now);
    recent.push(now);
    this.creates.set(key, recent);
  }

  private recentCreates(key: string, now: number): number[] {
    const list = (this.creates.get(key) ?? []).filter((t) => now - t < 60_000);
    if (list.length) this.creates.set(key, list);
    else this.creates.delete(key);
    return list;
  }

  /** For metrics: distinct client addresses connected, and the most connections from one. */
  stats(): { clients: number; maxConnectionsFromOne: number; rawConnections: number; maxRawFromOne: number } {
    let max = 0;
    for (const s of this.sockets.values()) max = Math.max(max, s.size);
    let raw = 0;
    let maxRaw = 0;
    for (const n of this.engines.values()) {
      raw += n;
      maxRaw = Math.max(maxRaw, n);
    }
    return { clients: this.sockets.size, maxConnectionsFromOne: max, rawConnections: raw, maxRawFromOne: maxRaw };
  }
}
