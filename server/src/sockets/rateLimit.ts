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

/** Per-socket limits. Movement input is chatty by design; room actions are not. */
export function createLimits() {
  return {
    input: new TokenBucket(40, 40), // ~40 input updates / s (client sends ≤ 30)
    dash: new TokenBucket(4, 3),
    action: new TokenBucket(8, 2), // create / join / ready / start / rematch
    ping: new TokenBucket(5, 2),
    active: new TokenBucket(3, 1), // "I'm back" taps

    strikes: 0,
  };
}
