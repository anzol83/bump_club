/**
 * Live performance numbers for the ?debug=1 overlay (and window.__bumpclub.debug()). Off by default
 * and free when off: every recorder returns at once. Turned on with ?debug=1 (kept for this tab, so
 * it survives moving into a room) and off again with ?debug=0.
 */

const KEY = 'bump-club:debug';
const WINDOW_MS = 10_000; // stats cover the last 10 s

function readEnabled(): boolean {
  try {
    const p = new URLSearchParams(typeof location === 'undefined' ? '' : location.search).get('debug');
    if (p === '1') sessionStorage.setItem(KEY, '1');
    if (p === '0') sessionStorage.removeItem(KEY);
    return sessionStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export interface DebugSummary {
  /** Frames drawn per second. */
  fps: number;
  /** 95th percentile time between drawn frames (16.7 ms = smooth 60 fps). */
  frameP95Ms: number;
  /** Share of frames that came more than 25 ms after the previous one (a dropped frame). */
  longFramesPct: number;
  /** 95th percentile time spent drawing one frame. */
  drawP95Ms: number;
  /** Share of frames where players had to be drawn frozen: no newer snapshot had arrived yet. */
  staleFramesPct: number;
  /** Time between snapshot arrivals (33 ms = perfect): latest, 95th percentile, worst. */
  snapGapLastMs: number | null;
  snapGapP95Ms: number | null;
  snapGapMaxMs: number | null;
  /** How far the newest snapshot runs ahead of what is drawn (negative = the buffer ran dry). */
  bufferAheadMs: number | null;
  /** Round trip to the server. */
  rttMs: number | null;
  transport: string | null;
}

type Sample = { at: number; v: number };

function pct(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

export class DebugStats {
  readonly enabled: boolean;
  private frames: Sample[] = []; // interval since previous drawn frame
  private draws: Sample[] = []; // draw cost
  private stale: Sample[] = []; // 1 = drawn frozen
  private gaps: Sample[] = [];
  private lastFrameAt = 0;
  private lastSnapAt = 0;
  private ahead: number | null = null;
  rttMs: number | null = null;
  transport: string | null = null;

  constructor(enabled = readEnabled()) {
    this.enabled = enabled;
  }

  /** A drawn game frame: when, how long drawing took, and whether players were frozen. */
  frame(now: number, drawMs: number, stale: boolean): void {
    if (!this.enabled) return;
    if (this.lastFrameAt && now - this.lastFrameAt < 1000) this.push(this.frames, now, now - this.lastFrameAt);
    this.lastFrameAt = now;
    this.push(this.draws, now, drawMs);
    this.push(this.stale, now, stale ? 1 : 0);
  }

  /** A snapshot arrived. */
  snapshot(now: number): void {
    if (!this.enabled) return;
    if (this.lastSnapAt && now - this.lastSnapAt < 5000) this.push(this.gaps, now, now - this.lastSnapAt);
    this.lastSnapAt = now;
  }

  /** Newest snapshot time minus the time being drawn (server clock). */
  bufferAhead(ms: number): void {
    if (this.enabled) this.ahead = ms;
  }

  /** Between rounds: forget frame timing so the next round starts clean. */
  pause(): void {
    this.lastFrameAt = 0;
    this.lastSnapAt = 0;
  }

  summary(now = performance.now()): DebugSummary {
    const since = now - WINDOW_MS;
    const vals = (list: Sample[]) => list.filter((s) => s.at >= since).map((s) => s.v);
    const frames = vals(this.frames);
    const draws = vals(this.draws);
    const stale = vals(this.stale);
    const gaps = vals(this.gaps);
    const span = Math.min(WINDOW_MS, frames.reduce((a, b) => a + b, 0)) || 1;
    return {
      fps: Math.round((frames.length / span) * 1000),
      frameP95Ms: round(pct(frames, 0.95)),
      longFramesPct: frames.length ? round((100 * frames.filter((f) => f > 25).length) / frames.length) : 0,
      drawP95Ms: round(pct(draws, 0.95)),
      staleFramesPct: stale.length ? round((100 * stale.reduce((a, b) => a + b, 0)) / stale.length) : 0,
      snapGapLastMs: this.gaps.length ? round(this.gaps[this.gaps.length - 1].v) : null,
      snapGapP95Ms: gaps.length ? round(pct(gaps, 0.95)) : null,
      snapGapMaxMs: gaps.length ? round(Math.max(...gaps)) : null,
      bufferAheadMs: this.ahead === null ? null : round(this.ahead),
      rttMs: this.rttMs === null ? null : round(this.rttMs),
      transport: this.transport,
    };
  }

  private push(list: Sample[], at: number, v: number): void {
    list.push({ at, v });
    // Drop samples older than the window (keep the arrays small).
    if (list.length > 64 && list[0].at < at - WINDOW_MS) {
      let i = 0;
      while (i < list.length && list[i].at < at - WINDOW_MS) i++;
      list.splice(0, i);
    }
  }
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

export const debugStats = new DebugStats();
