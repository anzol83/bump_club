import type { MatchMode, PlayerShape } from '../types/protocol';

/** Simulation tick rate (Hz) and how often we broadcast snapshots. */
export const TICK_RATE = 60;
export const TICK_DT = 1 / TICK_RATE;
export const BROADCAST_EVERY = 2; // 60 / 2 = 30 snapshots per second

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 8;

export const PLAYER_RADIUS = 28;

/** Movement — units are world units per second. */
export const MOVE_ACCEL = 2000;
export const FRICTION = 6.5; // walk terminal speed ≈ ACCEL / FRICTION ≈ 308
export const KNOCKED_FRICTION = 2.4;
export const DASH_FRICTION = 2.2;
export const KNOCKED_CONTROL = 0.25;

/** Dash / bump. */
export const DASH_IMPULSE = 980;
export const DASH_DURATION = 0.2; // seconds of "dashing" state
export const DASH_COOLDOWN = 2.0; // seconds
export const DASH_KNOCKBACK_BASE = 560;
export const DASH_KNOCKBACK_SCALE = 0.55; // extra knockback per unit of closing speed
export const DASH_KNOCKBACK_MAX = 1250;
export const KNOCKED_DURATION = 0.38;
export const ATTACKER_RECOIL = 0.25; // attacker keeps this share of velocity after a hit
export const BODY_RESTITUTION = 0.45;
export const MAX_SPEED = 1500;

/**
 * Knockout credit window (ms). A player who leaves the arena within this time of being hit by a dash
 * (directly, or by a body that dash sent flying) is credited to the dasher as an elimination.
 * 1s comfortably covers a real knock-off: knockback decays with KNOCKED_FRICTION 2.4, so about 90% of
 * the slide distance is travelled inside the first second.
 * Known limitation: a player who walks off on their own within 1s of being hit still credits the dasher.
 */
export const KO_CREDIT_MS = 1000;

/** Scoring (per round): +1 per credited elimination, +3 for 1st place, +2 for 2nd, nothing else. */
export const POINTS_PER_ELIMINATION = 1;
export const PLACEMENT_POINTS: Readonly<Record<number, number>> = { 1: 3, 2: 2 };

/** Arena + match pacing, chosen per match from the number of players. */
export interface MatchProfile {
  mode: MatchMode;
  startRadius: number;
  /** Spawn ring radius as a fraction of the start radius. */
  spawnFactor: number;
  /**
   * Arena radius keyframes [seconds since match start, radius]. Linear interpolation between them.
   * The last keyframe is radius 0, so a match can never stall.
   */
  keyframes: ReadonlyArray<readonly [number, number]>;
}

/** 3–8 players: big arena, shrink starts at 30s, fully closed by ~125s (matches usually end 90–120s). */
export const FFA_PROFILE: MatchProfile = {
  mode: 'ffa',
  startRadius: 560,
  spawnFactor: 0.58,
  keyframes: [
    [0, 560],
    [30, 560],
    [75, 330],
    [105, 170],
    [125, 0],
  ],
};

/** 1v1: smaller arena so players meet fast, shrink starts at 20s, fully closed by 88s, so even a passive duel ends inside 60–90s. */
export const DUEL_PROFILE: MatchProfile = {
  mode: 'duel',
  startRadius: 400,
  spawnFactor: 0.5,
  keyframes: [
    [0, 400],
    [20, 400],
    [55, 250],
    [75, 130],
    [88, 0],
  ],
};

export function profileFor(playerCount: number): MatchProfile {
  return playerCount <= 2 ? DUEL_PROFILE : FFA_PROFILE;
}
export const SHRINK_WARNING_LEAD = 3; // seconds of warning before each shrink stage

export const COUNTDOWN_SECONDS = 3;

export const PLAYER_COLORS = ['#D9FF63', '#5CC8FF', '#FF6FB5', '#FF9F43', '#A98BFF', '#2EE6C5', '#F4F5EF', '#FFD447'] as const;
export const PLAYER_SHAPES: readonly PlayerShape[] = ['circle', 'square', 'triangle', 'diamond', 'hexagon', 'pentagon', 'star', 'octagon'];
