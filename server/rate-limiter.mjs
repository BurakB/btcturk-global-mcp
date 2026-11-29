/**
 * Sliding-window rate limiter matching BtcTurk Global API limits:
 * - 3 requests per 500 ms
 * - 60 requests per 10 seconds
 * - Minimum 200 ms spacing (per documented recommendation)
 */
export class SlidingWindowRateLimiter {
  /**
   * @param {{
   *   shortWindowMs?: number,
   *   shortMax?: number,
   *   longWindowMs?: number,
   *   longMax?: number,
   *   minSpacingMs?: number,
   *   nowFn?: () => number,
   *   sleepFn?: (ms: number) => Promise<void>
   * }} [options]
   */
  constructor(options = {}) {
    this.shortWindowMs = options.shortWindowMs ?? 500;
    this.shortMax = options.shortMax ?? 3;
    this.longWindowMs = options.longWindowMs ?? 10000;
    this.longMax = options.longMax ?? 60;
    this.minSpacingMs = options.minSpacingMs ?? 200;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    /** @type {number[]} */
    this.timestamps = [];
    this.lastRequestAt = -Infinity;
    this.queue = Promise.resolve();
  }

  /**
   * Waits until a request slot is available under all rate-limit windows.
   * Serializes callers so concurrent requests never burst past the sliding windows.
   * @returns {Promise<void>}
   */
  acquire() {
    const task = this.queue.then(() => this.#waitForSlot());
    // Ensure queue does not stay rejected if a caller rejects unexpectedly.
    this.queue = task.catch(() => {});
    return task;
  }

  async #waitForSlot() {
    // Loop until all three constraints (min spacing, 500ms window, 10s window) are satisfied.
    for (;;) {
      const now = this.nowFn();
      // Prune entries older than the long window.
      while (this.timestamps.length > 0 && now - this.timestamps[0] >= this.longWindowMs) {
        this.timestamps.shift();
      }

      let waitMs = 0;

      if (this.minSpacingMs > 0 && this.lastRequestAt !== -Infinity) {
        const sinceLast = now - this.lastRequestAt;
        if (sinceLast < this.minSpacingMs) {
          waitMs = Math.max(waitMs, this.minSpacingMs - sinceLast);
        }
      }

      const shortCutoff = now - this.shortWindowMs;
      const shortCount = this.timestamps.filter((t) => t > shortCutoff).length;
      if (shortCount >= this.shortMax) {
        const oldestInShort = this.timestamps.find((t) => t > shortCutoff);
        if (oldestInShort !== undefined) {
          waitMs = Math.max(waitMs, oldestInShort + this.shortWindowMs - now + 1);
        }
      }

      if (this.timestamps.length >= this.longMax) {
        const oldestInLong = this.timestamps[0];
        waitMs = Math.max(waitMs, oldestInLong + this.longWindowMs - now + 1);
      }

      if (waitMs <= 0) {
        const recordedAt = this.nowFn();
        this.lastRequestAt = recordedAt;
        this.timestamps.push(recordedAt);
        return;
      }

      await this.sleepFn(waitMs);
    }
  }
}
