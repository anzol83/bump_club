import { DASH_COOLDOWN_MS } from './constants';

/**
 * Whether a dash press is worth sending. Gameplay-neutral: the server already ignores a dash while
 * the player's cooldown is running (GameEngine.requestDash), so we only drop presses it would
 * certainly refuse. That keeps button-mashing from tripping the server's rate limit.
 *
 * The newest snapshot tells us the cooldown left when it was sent. By the time our press reaches the
 * server, that cooldown has shrunk by the snapshot's age plus the network trip, so it is at most
 * `cooldown - age`. We skip a press only when that is still above DASH_GATE_MARGIN_MS: any press
 * the server could accept (round trip up to the margin) still goes out.
 */
export const DASH_GATE_MARGIN_MS = 300;
/** Never more than ~10 dash messages a second, whatever the input device does. */
export const DASH_MIN_INTERVAL_MS = 100;
/** Older than this, the snapshot says nothing reliable about now: let the server decide. */
const STALE_SNAPSHOT_MS = 1000;

export interface DashGateInput {
  now: number;
  /** When we last sent a dash (performance.now()), 0 if never. */
  lastSentAt: number;
  /** Our entry in the newest snapshot (`c` = cooldown fraction 0..1, `e` = still in the round). */
  me: { c: number; e: number | boolean } | null;
  /** Milliseconds since the newest snapshot arrived, or null if none. */
  snapshotAgeMs: number | null;
}

export function shouldSendDash({ now, lastSentAt, me, snapshotAgeMs }: DashGateInput): boolean {
  if (lastSentAt > 0 && now - lastSentAt < DASH_MIN_INTERVAL_MS) return false;
  if (!me || snapshotAgeMs === null || snapshotAgeMs > STALE_SNAPSHOT_MS) return true;
  if (!me.e) return false; // knocked out: out for the rest of the round
  const cooldownLeftAtServer = me.c * DASH_COOLDOWN_MS - snapshotAgeMs;
  return cooldownLeftAtServer <= DASH_GATE_MARGIN_MS;
}
