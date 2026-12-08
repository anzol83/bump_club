import { SHRINK_WARNING_LEAD, type MatchProfile } from './constants';

/** A circular arena centred at (0,0) whose radius follows a fixed, server-side schedule (per match profile). */
export class Arena {
  readonly startRadius: number;
  radius: number;
  /** The radius at the end of the current (or next) shrink stage — drawn as a warning ring. */
  targetRadius: number;
  private warnedStages = new Set<number>();

  constructor(private readonly keyframes: MatchProfile['keyframes']) {
    this.startRadius = keyframes[0][1];
    this.radius = this.startRadius;
    this.targetRadius = this.startRadius;
  }

  /** Update radius for a given elapsed match time (seconds). Returns a stage index if a warning should fire now. */
  update(elapsed: number): { warnStage: number; secondsUntil: number } | null {
    const frames = this.keyframes;
    let radius = frames[frames.length - 1][1];
    let target = radius;

    for (let i = 0; i < frames.length - 1; i++) {
      const [t0, r0] = frames[i];
      const [t1, r1] = frames[i + 1];
      if (elapsed <= t1) {
        const span = t1 - t0;
        const p = span <= 0 ? 1 : Math.min(1, Math.max(0, (elapsed - t0) / span));
        radius = r0 + (r1 - r0) * p;
        if (r1 !== r0) {
          target = r1; // currently shrinking — show where it is heading
        } else if (frames[i + 2] && elapsed >= t1 - SHRINK_WARNING_LEAD) {
          target = frames[i + 2][1]; // stable, but the next shrink is imminent
        } else {
          target = radius;
        }
        break;
      }
    }

    this.radius = Math.max(0, radius);
    this.targetRadius = Math.max(0, Math.min(this.radius, target));

    // Fire a warning shortly before each shrinking stage begins.
    for (let i = 0; i < frames.length - 1; i++) {
      const [t0, r0] = frames[i];
      const r1 = frames[i + 1][1];
      if (r1 >= r0 || this.warnedStages.has(i)) continue;
      if (elapsed >= t0 - SHRINK_WARNING_LEAD) {
        this.warnedStages.add(i);
        return { warnStage: i, secondsUntil: Math.max(0, Math.ceil(t0 - elapsed)) };
      }
    }
    return null;
  }

  /** Is a point (player centre) inside the safe zone? */
  contains(x: number, y: number): boolean {
    return Math.hypot(x, y) <= this.radius;
  }
}
