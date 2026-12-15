/** The physical, in-match representation of a player. Owned by GameEngine. */
export class Player {
  x: number;
  y: number;
  vx = 0;
  vy = 0;
  /** Facing angle in radians — last non-zero movement direction. */
  angle: number;
  /** Latest movement input from the client, clamped to the unit circle. */
  inputX = 0;
  inputY = 0;

  alive = true;
  connected = true;
  disconnectedAt: number | null = null;

  dashTimeLeft = 0; // seconds remaining in active dash
  dashCooldown = 0; // seconds until next dash allowed
  knockedTimeLeft = 0; // seconds of reduced control after being hit
  dashRequested = false;
  /** Players already hit during the current dash — one hit per target per dash. */
  hitThisDash = new Set<string>();

  lastHitBy: string | null = null;
  lastHitAt = 0;

  // Stats
  knockouts = 0;
  hitsLanded = 0;
  dashes = 0;
  eliminatedAtMs: number | null = null;
  placement = 0;
  /** Left the room mid-round (forfeit) — no placement points. */
  leftRoom = false;

  constructor(
    readonly id: string,
    x: number,
    y: number,
    angle: number,
  ) {
    this.x = x;
    this.y = y;
    this.angle = angle;
  }

  get isDashing(): boolean {
    return this.dashTimeLeft > 0;
  }

  get isKnocked(): boolean {
    return this.knockedTimeLeft > 0;
  }

  setInput(x: number, y: number): void {
    const len = Math.hypot(x, y);
    if (len > 1) {
      x /= len;
      y /= len;
    }
    this.inputX = x;
    this.inputY = y;
  }
}
