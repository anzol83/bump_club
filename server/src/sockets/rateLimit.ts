/** Simple token bucket — `capacity` burst, refilled at `perSecond`. */
export class TokenBucket {
  private tokens: number;
  private last = Date.now();

  constructor(
    private readonly capacity: number,
    private readonly perSecond: number,
  ) {
    this.tokens = capacity;
  }

  take(cost = 1): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.perSecond);
    this.last = now;
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

/**
 * Strikes that drain over time (`perSecond`), so only sustained abuse adds up. A burst of
 * over-limit messages now and then (a fast tapper, a reconnect) never reaches the limit.
 */
export class StrikeCounter {
  private value = 0;
  private last = Date.now();

  constructor(private readonly perSecond: number) {}

  add(n = 1): number {
    const now = Date.now();
    this.value = Math.max(0, this.value - ((now - this.last) / 1000) * this.perSecond) + n;
    this.last = now;
    return this.value;
  }
}

/** Strikes drained per second (see StrikeCounter). */
export const STRIKE_DECAY_PER_SECOND = 1;

/** Per-socket limits. Movement input is chatty by design; room actions are not. */
export function createLimits() {
  return {
    input: new TokenBucket(40, 40), // ~40 input updates / s (client sends ≤ 30)
    dash: new TokenBucket(4, 3),
    action: new TokenBucket(8, 2), // create / join / ready / start / rematch
    ping: new TokenBucket(5, 2),
    active: new TokenBucket(3, 1), // "I'm back" taps
    /**
     * Every event together. An honest client peaks around 40/s (input ≤ 30 + heartbeat, dash, taps,
     * pings, actions), so only a flood gets near this; its overflow is what earns strikes.
     */
    any: new TokenBucket(120, 80),

    strikes: new StrikeCounter(STRIKE_DECAY_PER_SECOND),
  };
}
