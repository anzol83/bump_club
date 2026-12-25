import { INTERP_DELAY_MS } from './constants';
import { debugStats } from './debugStats';
import type { GameSocket } from '../services/socket';
import type { GameEvent, SnapPlayer, Snapshot } from '../types/protocol';

export interface InterpPlayer extends SnapPlayer {
  /** True when this frame's data came from a single snapshot (no neighbour to blend with). */
  stale?: boolean;
}

export interface InterpState {
  ph: Snapshot['ph'];
  m: Snapshot['m'];
  r0: number;
  r: number;
  tr: number;
  el: number;
  players: InterpPlayer[];
}

export interface TimedEvent {
  evt: GameEvent;
  /** performance.now() at which the effect should play, aligned with the interpolated view. */
  playAt: number;
}

type EventListener = (evt: GameEvent) => void;

const NO_EVENTS: readonly GameEvent[] = Object.freeze([]);

/**
 * Collects snapshots & events from the server at all times (even before the game view mounts),
 * and produces smoothly interpolated state for the renderer.
 */
class GameFeed {
  private snaps: Snapshot[] = [];
  private latestAt = 0; // performance.now() when the newest snapshot arrived
  private offset: number | null = null; // serverTime - performance.now()
  private events: TimedEvent[] = [];
  private immediateListeners = new Set<EventListener>();
  private attached = false;

  attach(socket: GameSocket): void {
    if (this.attached) return;
    this.attached = true;
    socket.on('game:snapshot', (s) => this.push(s));
    socket.on('game:event', (e) => {
      this.events.push({ evt: e, playAt: performance.now() + INTERP_DELAY_MS });
      if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
      this.immediateListeners.forEach((l) => l(e));
    });
  }

  /** Listen to events the moment they arrive (used for sounds tied to the local player). */
  onEvent(fn: EventListener): () => void {
    this.immediateListeners.add(fn);
    return () => this.immediateListeners.delete(fn);
  }

  reset(): void {
    this.snaps = [];
    this.events = [];
  }

  get latest(): Snapshot | null {
    return this.snaps[this.snaps.length - 1] ?? null;
  }

  /** Milliseconds since the newest snapshot arrived (null before the first). */
  latestAgeMs(now = performance.now()): number | null {
    return this.latest ? now - this.latestAt : null;
  }

  private push(s: Snapshot): void {
    const sample = s.t - performance.now();
    if (this.offset === null || Math.abs(sample - this.offset) > 400) this.offset = sample;
    else this.offset += (sample - this.offset) * 0.05; // smooth out network jitter

    const last = this.latest;
    if (last && s.t < last.t) return; // out of order
    this.snaps.push(s);
    this.latestAt = performance.now();
    debugStats.snapshot(this.latestAt);
    if (this.snaps.length > 40) this.snaps.splice(0, this.snaps.length - 40);
  }

  /** Pop events whose time has come. */
  drainEvents(now: number): readonly GameEvent[] {
    if (!this.events.length || this.events[0].playAt > now) return NO_EVENTS; // the usual case: no new array per frame
    const due: GameEvent[] = [];
    let i = 0;
    while (i < this.events.length && this.events[i].playAt <= now) due.push(this.events[i++].evt);
    if (i) this.events.splice(0, i);
    return due;
  }

  sample(now: number): InterpState | null {
    const n = this.snaps.length;
    if (!n || this.offset === null) return null;
    const renderT = now + this.offset - INTERP_DELAY_MS;
    debugStats.bufferAhead(this.snaps[n - 1].t - renderT);

    let a = this.snaps[0];
    let b = this.snaps[0];
    if (renderT >= this.snaps[n - 1].t) {
      a = b = this.snaps[n - 1];
    } else if (renderT > this.snaps[0].t) {
      for (let i = n - 1; i > 0; i--) {
        if (this.snaps[i - 1].t <= renderT) {
          a = this.snaps[i - 1];
          b = this.snaps[i];
          break;
        }
      }
    }

    const span = b.t - a.t;
    const k = span > 0 ? Math.min(1, Math.max(0, (renderT - a.t) / span)) : 1;
    // Snapshots list players in the same order, so match by index and only search if it differs.
    const players: InterpPlayer[] = b.p.map((pb, j) => {
      const pa = a.p[j]?.i === pb.i ? a.p[j] : a.p.find((q) => q.i === pb.i);
      if (!pa || a === b) return { ...pb, stale: a === b };
      return {
        ...pb,
        x: pa.x + (pb.x - pa.x) * k,
        y: pa.y + (pb.y - pa.y) * k,
        a: lerpAngle(pa.a, pb.a, k),
        c: pa.c + (pb.c - pa.c) * k,
        // Keep "alive" from the older snapshot so it lines up with delayed elimination effects.
        e: pa.e,
        d: k < 0.5 ? pa.d : pb.d,
        k: k < 0.5 ? pa.k : pb.k,
      };
    });

    return {
      ph: b.ph,
      m: b.m,
      r0: b.r0,
      r: a.r + (b.r - a.r) * k,
      tr: a.tr + (b.tr - a.tr) * k,
      el: a.el + (b.el - a.el) * k,
      players,
    };
  }
}

function lerpAngle(a: number, b: number, t: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

export const gameFeed = new GameFeed();
