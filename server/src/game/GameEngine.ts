import { Arena } from './Arena';
import {
  COUNTDOWN_SECONDS,
  DASH_COOLDOWN,
  DASH_DURATION,
  DASH_IMPULSE,
  DISCONNECT_GRACE_MS,
  KO_CREDIT_MS,
  TICK_DT,
  profileFor,
  type MatchProfile,
} from './constants';
import { integrate, resolveCollisions } from './Physics';
import { Player } from './Player';
import type { GameEvent, MatchResults, PlayerStats, Snapshot } from '../types/protocol';

export interface EngineParticipant {
  id: string;
  name: string;
  color: string;
  shape: PlayerStats['shape'];
}

export interface EngineCallbacks {
  onEvent(evt: GameEvent): void;
  onFinished(results: MatchResults): void;
}

type EnginePhase = 'countdown' | 'playing' | 'finished';

/**
 * Server-authoritative simulation of a single match.
 * Advanced only through `step()` with a fixed timestep — clients never touch positions.
 */
export class GameEngine {
  readonly profile: MatchProfile;
  readonly arena: Arena;
  readonly players = new Map<string, Player>();
  private readonly order: Player[] = [];
  private readonly info = new Map<string, EngineParticipant>();
  private phase: EnginePhase = 'countdown';
  /** Simulated ms since match start. Negative during the countdown. */
  elapsedMs = -COUNTDOWN_SECONDS * 1000;
  private lastCountdownValue = COUNTDOWN_SECONDS + 1;
  private eliminationOrder = 0;

  constructor(
    participants: EngineParticipant[],
    private readonly cb: EngineCallbacks,
  ) {
    const n = participants.length;
    this.profile = profileFor(n);
    this.arena = new Arena(this.profile.keyframes);
    const spawnR = this.profile.startRadius * this.profile.spawnFactor;
    // Evenly spaced on a ring (for a 1v1 that means directly opposite each other, facing off).
    // Random rotation so spawn slots aren't always identical.
    const offset = Math.random() * Math.PI * 2;
    participants.forEach((p, idx) => {
      const theta = offset + (idx / n) * Math.PI * 2;
      const x = Math.cos(theta) * spawnR;
      const y = Math.sin(theta) * spawnR;
      const player = new Player(p.id, x, y, Math.atan2(-y, -x)); // face the centre
      this.players.set(p.id, player);
      this.order.push(player);
      this.info.set(p.id, p);
    });
  }

  get isFinished(): boolean {
    return this.phase === 'finished';
  }

  get isPlaying(): boolean {
    return this.phase === 'playing';
  }

  aliveCount(): number {
    let n = 0;
    for (const p of this.order) if (p.alive) n++;
    return n;
  }

  setInput(id: string, x: number, y: number): void {
    const p = this.players.get(id);
    if (!p || !p.alive) return;
    p.setInput(x, y);
  }

  /** Queue a dash. Cooldown is validated here and again on the tick it executes. */
  requestDash(id: string): void {
    const p = this.players.get(id);
    if (!p || !p.alive || this.phase !== 'playing') return;
    if (p.dashCooldown > 0 || p.isDashing) return;
    p.dashRequested = true;
  }

  setConnected(id: string, connected: boolean, nowMs: number): void {
    const p = this.players.get(id);
    if (!p) return;
    p.connected = connected;
    p.disconnectedAt = connected ? null : nowMs;
    if (!connected) p.setInput(0, 0);
  }

  /** Remove a player that left voluntarily mid-match: eliminate immediately. */
  forfeit(id: string): void {
    const p = this.players.get(id);
    if (!p || !p.alive || this.phase === 'finished') return;
    p.setInput(0, 0);
    this.eliminate([p]);
    this.checkWinner();
  }

  step(nowMs: number): void {
    if (this.phase === 'finished') return;
    this.elapsedMs += TICK_DT * 1000;

    if (this.phase === 'countdown') {
      const remaining = Math.ceil(-this.elapsedMs / 1000);
      if (remaining < this.lastCountdownValue && remaining > 0) {
        this.lastCountdownValue = remaining;
        this.cb.onEvent({ type: 'countdown', value: remaining });
      }
      if (this.elapsedMs >= 0) {
        this.elapsedMs = 0;
        this.phase = 'playing';
        this.cb.onEvent({ type: 'start' });
      }
      return;
    }

    const elapsedSec = this.elapsedMs / 1000;
    const warn = this.arena.update(elapsedSec);
    if (warn) this.cb.onEvent({ type: 'shrink', stage: warn.warnStage, seconds: warn.secondsUntil });

    // Timers, dash execution and disconnect grace.
    const toEliminate: Player[] = [];
    for (const p of this.order) {
      if (!p.alive) continue;
      if (p.dashCooldown > 0) p.dashCooldown = Math.max(0, p.dashCooldown - TICK_DT);
      if (p.dashTimeLeft > 0) {
        p.dashTimeLeft = Math.max(0, p.dashTimeLeft - TICK_DT);
        if (p.dashTimeLeft === 0) p.hitThisDash.clear();
      }
      if (p.knockedTimeLeft > 0) p.knockedTimeLeft = Math.max(0, p.knockedTimeLeft - TICK_DT);

      if (p.dashRequested) {
        p.dashRequested = false;
        if (p.dashCooldown === 0 && !p.isKnocked) {
          // Dash in the current movement direction, or the facing direction if idle.
          const hasInput = p.inputX !== 0 || p.inputY !== 0;
          const ang = hasInput ? Math.atan2(p.inputY, p.inputX) : p.angle;
          p.angle = ang;
          p.vx += Math.cos(ang) * DASH_IMPULSE;
          p.vy += Math.sin(ang) * DASH_IMPULSE;
          p.dashTimeLeft = DASH_DURATION;
          p.dashCooldown = DASH_COOLDOWN;
          p.hitThisDash.clear();
          p.dashes++;
          this.cb.onEvent({ type: 'dash', id: p.id });
        }
      }

      if (!p.connected && p.disconnectedAt !== null && nowMs - p.disconnectedAt >= DISCONNECT_GRACE_MS) {
        toEliminate.push(p);
      }
    }
    if (toEliminate.length) this.eliminate(toEliminate, nowMs);

    for (const p of this.order) if (p.alive) integrate(p, TICK_DT);

    const { hits, bumps } = resolveCollisions(this.order, nowMs);
    for (const h of hits) {
      this.cb.onEvent({ type: 'hit', x: round(h.x), y: round(h.y), by: h.attacker.id, target: h.target.id, power: Math.round(h.power) });
    }
    for (const b of bumps.slice(0, 3)) this.cb.onEvent({ type: 'bump', x: round(b.x), y: round(b.y) });

    // Boundary check — anyone whose centre leaves the safe zone is out.
    const out: Player[] = [];
    for (const p of this.order) {
      if (p.alive && !this.arena.contains(p.x, p.y)) out.push(p);
    }
    if (out.length) this.eliminate(out, nowMs);

    this.checkWinner();
  }

  private eliminate(list: Player[], nowMs = Date.now()): void {
    const alive = this.aliveCount();
    // If this would wipe out everyone left, the one closest to the centre survives the tie.
    if (list.length >= alive && alive > 0) {
      const sorted = [...list].sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y));
      const survivor = sorted[0];
      list = list.filter((p) => p !== survivor);
      // Pull the tie survivor back in-bounds so they aren't eliminated on the next tick.
      const d = Math.hypot(survivor.x, survivor.y);
      const safe = Math.max(0, this.arena.radius - 1);
      if (d > safe && d > 0) {
        survivor.x = (survivor.x / d) * safe;
        survivor.y = (survivor.y / d) * safe;
        survivor.vx = 0;
        survivor.vy = 0;
      }
    }

    // Farther-out players are considered eliminated first (worse placement).
    list.sort((a, b) => Math.hypot(b.x, b.y) - Math.hypot(a.x, a.y));
    let remaining = this.aliveCount();
    for (const p of list) {
      if (!p.alive) continue;
      p.alive = false;
      p.vx = 0;
      p.vy = 0;
      p.setInput(0, 0);
      p.placement = remaining;
      p.eliminatedAtMs = Math.max(0, this.elapsedMs);
      remaining--;
      this.eliminationOrder++;

      let by: string | null = null;
      if (p.lastHitBy && nowMs - p.lastHitAt <= KO_CREDIT_MS && p.lastHitBy !== p.id) {
        by = p.lastHitBy;
        const killer = this.players.get(by);
        if (killer) killer.knockouts++;
      }
      this.cb.onEvent({ type: 'eliminated', id: p.id, by, x: round(p.x), y: round(p.y), remaining });
    }
  }

  private checkWinner(): void {
    if (this.phase !== 'playing') return;
    const alive = this.order.filter((p) => p.alive);
    if (alive.length > 1) return;

    this.phase = 'finished';
    const winner = alive[0] ?? null;
    if (winner) winner.placement = 1;
    this.cb.onEvent({ type: 'winner', id: winner?.id ?? null });
    this.cb.onFinished(this.buildResults(winner?.id ?? null));
  }

  private buildResults(winnerId: string | null): MatchResults {
    const duration = Math.max(0, this.elapsedMs);
    const stats: PlayerStats[] = this.order.map((p) => {
      const info = this.info.get(p.id)!;
      return {
        id: p.id,
        name: info.name,
        color: info.color,
        shape: info.shape,
        placement: p.placement || 1,
        knockouts: p.knockouts,
        hitsLanded: p.hitsLanded,
        dashes: p.dashes,
        survivedMs: Math.round(p.alive ? duration : (p.eliminatedAtMs ?? duration)),
      };
    });
    stats.sort((a, b) => a.placement - b.placement);
    return { mode: this.profile.mode, winnerId, durationMs: Math.round(duration), stats };
  }

  snapshot(nowMs: number, phaseLabel: Snapshot['ph']): Snapshot {
    return {
      t: nowMs,
      ph: phaseLabel,
      m: this.profile.mode,
      r0: this.arena.startRadius,
      r: round(this.arena.radius),
      tr: round(this.arena.targetRadius),
      el: Math.round(this.elapsedMs),
      p: this.order.map((p) => ({
        i: p.id,
        x: round(p.x),
        y: round(p.y),
        a: Math.round(p.angle * 100) / 100,
        d: p.isDashing ? 1 : 0,
        k: p.isKnocked ? 1 : 0,
        c: Math.round((p.dashCooldown / DASH_COOLDOWN) * 100) / 100,
        e: p.alive ? 1 : 0,
        dc: p.connected ? 0 : 1,
      })),
    };
  }
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}
