import { MAX_PLAYERS, MIN_PLAYERS } from './game/constants';

function int(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

const rawOrigins = process.env.CLIENT_URL ?? 'http://localhost:5173';
const store = (process.env.SESSION_STORE ?? 'file').trim().toLowerCase();

export const config = {
  port: int(process.env.PORT, 3001),
  /** Comma separated list of allowed browser origins. Use "*" only for local experiments. */
  clientOrigins: rawOrigins
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean),
  /** Minimum connected players required to start (2 = 1v1 allowed). Can be raised via MIN_PLAYERS, never below 2. */
  minPlayers: Math.min(MAX_PLAYERS, Math.max(MIN_PLAYERS, int(process.env.MIN_PLAYERS, MIN_PLAYERS))),
  maxRooms: int(process.env.MAX_ROOMS, 500),
  isProduction: process.env.NODE_ENV === 'production',

  /** Between-round results screen. The next round starts automatically after this. */
  roundResultsMs: clamp(int(process.env.ROUND_RESULTS_MS, 5_000), 200, 60_000),
  /** 3-2-1 before each round. */
  countdownMs: clamp(int(process.env.COUNTDOWN_MS, 3_000), 500, 10_000),
  /** How long a disconnected player's seat (and score) is held. */
  reconnectGraceMs: clamp(int(process.env.RECONNECT_GRACE_MS, 300_000), 2_000, 3_600_000),
  /** How long the host has to come back before someone else becomes acting host. */
  hostHandoffMs: clamp(int(process.env.HOST_HANDOFF_MS, 60_000), 1_000, 600_000),
  /** No meaningful input for this long → shown as AFK (informational only). */
  afkAfterMs: clamp(int(process.env.AFK_AFTER_MS, 120_000), 2_000, 3_600_000),
  /** A lobby with no session started and nobody connected is removed after this. */
  abandonedLobbyMs: clamp(int(process.env.ABANDONED_LOBBY_MS, 120_000), 5_000, 3_600_000),
  /** A connection that isn't in any room for this long is closed (the client reconnects when used). 0 = never. */
  idleSocketMs: Math.max(0, int(process.env.IDLE_SOCKET_MS, 300_000)),
  /** How often a `[metrics]` line is logged. 0 = never. */
  metricsLogMs: Math.max(0, int(process.env.METRICS_LOG_MS, 60_000)),
  /** Bearer token for /health?details=1. Empty = details off (plain /health unchanged either way). */
  metricsToken: process.env.METRICS_TOKEN?.trim() ?? '',

  /** Per-client limits, keyed on the real client address (see sockets/clientLimits.ts). */
  clientLimits: {
    enabled: (process.env.CLIENT_LIMITS ?? 'on').trim().toLowerCase() !== 'off',
    /** Proxies that append to X-Forwarded-For in front of the server. Render: 1 (matches `trust proxy`). */
    clientIpHeader: (process.env.CLIENT_IP_HEADER ?? 'cf-connecting-ip').trim().toLowerCase(),
    trustProxyHops: clamp(int(process.env.TRUST_PROXY_HOPS, 2), 0, 5),
    maxIdleConnections: clamp(int(process.env.MAX_IDLE_CONNECTIONS_PER_CLIENT, 20), 1, 10_000),
    maxConnections: clamp(int(process.env.MAX_CONNECTIONS_PER_CLIENT, 100), 1, 10_000),
    maxRoomsHeld: clamp(int(process.env.MAX_ROOMS_PER_CLIENT, 10), 1, 10_000),
    maxCreatesPerMinute: clamp(int(process.env.MAX_ROOM_CREATES_PER_MINUTE, 6), 1, 10_000),
  },

  /** Where room/session snapshots are kept so a server restart doesn't wipe sessions. */
  sessionStore: (store === 'upstash' || store === 'memory' ? store : 'file') as 'file' | 'upstash' | 'memory',
  sessionStoreFile: process.env.SESSION_STORE_FILE ?? './data/sessions.json',
  upstashUrl: (process.env.UPSTASH_REDIS_REST_URL ?? '').trim().replace(/\/$/, ''),
  upstashToken: (process.env.UPSTASH_REDIS_REST_TOKEN ?? '').trim(),
};
