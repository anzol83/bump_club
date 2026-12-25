/**
 * Server health numbers: one `[metrics]` log line per interval (default every 60 s) and, with a
 * token, `/health?details=1`. Counters are incremented where things happen; the sample turns them
 * into per-interval figures alongside event-loop delay, CPU and memory.
 */
import { timingSafeEqual } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { errorCount } from './errors';

/** Incremented in place by the code that sees each event (cheap: plain additions). */
export const counters = {
  /** Snapshot copies handed to a connection. */
  snapshotDeliveries: 0,
  /** Snapshots a player missed because their connection was still busy with the previous one. */
  snapshotBacklogSkips: 0,
  /** Over-limit gameplay messages dropped (movement, dash, taps, pings): harmless by design. */
  gameplayDrops: 0,
  /** Messages over the all-events flood guard. */
  floodDrops: 0,
  /** Connections dropped for sustained flooding. */
  floodDisconnects: 0,
  /** Connections refused by the per-client limit. */
  refusedConnections: 0,
  /** Room creations refused by the per-client limits. */
  refusedCreates: 0,
  /** Lobbies removed because nobody came back in time. */
  abandonedLobbies: 0,
  /** Rooms closed because they hit an error. */
  failedRooms: 0,
  /** Where each connection attempt's client address came from (checks the proxy settings; no addresses kept). */
  clientIp: { header: 0, forwarded: 0, 'forwarded-short': 0, socket: 0 },
  /** Connections where the edge header and X-Forwarded-For named different clients. */
  clientIpHeaderMismatch: 0,
};

type Counters = typeof counters;

function snapshotCounters(): Counters {
  return { ...counters, clientIp: { ...counters.clientIp } };
}

function diffCounters(now: Counters, before: Counters): Counters {
  const out = {} as Record<string, unknown>;
  for (const [k, v] of Object.entries(now)) {
    const b = (before as Record<string, unknown>)[k];
    if (typeof v === 'number') out[k] = v - (b as number);
    else out[k] = Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, (vv as number) - (b as Record<string, number>)[kk]]));
  }
  return out as Counters;
}

export interface MetricsSources {
  rooms(): { total: number; byPhase: Record<string, number>; members: number; connected: number; inRound: number };
  sockets(): number;
  clients(): { clients: number; maxConnectionsFromOne: number };
}

export interface MetricsSample {
  at: string;
  intervalS: number;
  uptimeS: number;
  rooms: ReturnType<MetricsSources['rooms']>;
  sockets: number;
  clients: ReturnType<MetricsSources['clients']>;
  /** Event-loop delay over the interval (the game loop wants under ~10 ms). */
  eventLoopMs: { p50: number; p99: number; max: number };
  /** CPU used over the interval, % of one core. */
  cpuPct: number;
  memoryMB: { rss: number; heap: number };
  /** Counts during the interval. */
  counts: Counters & { errors: number };
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const EL_RESOLUTION_MS = 10;
/** Node's readings include the sampling interval itself (an idle loop reads ~10 ms): report only the delay. */
const delay = (ns: number) => r1(Math.max(0, ns / 1e6 - EL_RESOLUTION_MS));

export class ServerMetrics {
  private readonly el = monitorEventLoopDelay({ resolution: EL_RESOLUTION_MS });
  private prevAt = performance.now();
  private prevCpu = process.cpuUsage();
  private prevCounts: Counters = snapshotCounters();
  private prevErrors = errorCount();
  latest: MetricsSample | null = null;

  constructor(private readonly src: MetricsSources) {
    this.el.enable();
  }

  /** Figures since the previous sample, then start a new interval. */
  sample(): MetricsSample {
    const now = performance.now();
    const secs = Math.max(0.001, (now - this.prevAt) / 1000);
    const cpu = process.cpuUsage(this.prevCpu);
    const mem = process.memoryUsage();
    const counts = diffCounters(counters, this.prevCounts) as Counters & { errors: number };
    counts.errors = errorCount() - this.prevErrors;
    const s: MetricsSample = {
      at: new Date().toISOString(),
      intervalS: r1(secs),
      uptimeS: Math.round(process.uptime()),
      rooms: this.src.rooms(),
      sockets: this.src.sockets(),
      clients: this.src.clients(),
      eventLoopMs: { p50: delay(this.el.percentile(50)), p99: delay(this.el.percentile(99)), max: delay(this.el.max) },
      cpuPct: r1(((cpu.user + cpu.system) / 1000 / (secs * 1000)) * 100),
      memoryMB: { rss: r1(mem.rss / 1048576), heap: r1(mem.heapUsed / 1048576) },
      counts,
    };
    this.el.reset();
    this.prevAt = now;
    this.prevCpu = process.cpuUsage();
    this.prevCounts = snapshotCounters();
    this.prevErrors = errorCount();
    this.latest = s;
    return s;
  }

  /** Log a sample every `intervalMs` (0 = never). Returns a stop function. */
  startLogging(intervalMs: number, log: (line: string) => void = (l) => console.log(l)): () => void {
    if (!intervalMs) return () => {};
    const t = setInterval(() => log(`[metrics] ${JSON.stringify(this.sample())}`), intervalMs);
    t.unref();
    return () => clearInterval(t);
  }
}

/**
 * Detailed health for operators: only with `Authorization: Bearer <METRICS_TOKEN>`. Without a token
 * configured, or with a wrong one, the answer is null and /health stays exactly as before.
 */
export function detailsAllowed(authorization: string | undefined, token: string): boolean {
  if (!token || !authorization?.startsWith('Bearer ')) return false;
  const given = Buffer.from(authorization.slice(7));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}
