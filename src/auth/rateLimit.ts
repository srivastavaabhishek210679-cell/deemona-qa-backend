/** Counts events per key in a fixed window, in memory. Enough to slow down guessing on one server. */
export class RateLimiter {
  private hits = new Map<string, { n: number; resetAt: number }>();
  constructor(private readonly max: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}

  /** Records one attempt. Returns false once the key has used up its attempts in this window. */
  take(key: string): boolean {
    const t = this.now();
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (v.resetAt <= t) this.hits.delete(k);
    const cur = this.hits.get(key);
    if (!cur || cur.resetAt <= t) {
      this.hits.set(key, { n: 1, resetAt: t + this.windowMs });
      return true;
    }
    cur.n++;
    return cur.n <= this.max;
  }

  /** Forget a key, e.g. after a successful sign-in. */
  clear(key: string) {
    this.hits.delete(key);
  }
}
