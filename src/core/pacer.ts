/**
 * Keeps a run gentle on Skool: requests go out one at a time, with a
 * pause between them, and never more than a fixed number per run.
 *
 * This is about load, not disguise: nothing here randomises timing or
 * pretends to be a person. A run that needs more requests than its budget
 * stops, says so, and continues on the next run.
 */

export interface PacerOptions {
  /** Minimum time between the start of two requests (ms) */
  minGapMs?: number;
  /** Most requests allowed in this run */
  budget?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export const DEFAULT_MIN_GAP_MS = 1500;
export const DEFAULT_BUDGET = 40;

export class Pacer {
  private readonly minGapMs: number;
  private readonly budget: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private lastStart = -Infinity;
  private chain: Promise<unknown> = Promise.resolve();
  /** Requests started so far */
  used = 0;

  constructor(options: PacerOptions = {}) {
    this.minGapMs = options.minGapMs ?? DEFAULT_MIN_GAP_MS;
    this.budget = options.budget ?? DEFAULT_BUDGET;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = options.now ?? Date.now;
  }

  get remaining(): number {
    return Math.max(0, this.budget - this.used);
  }

  /**
   * Run one request when its turn comes. Returns `onExhausted()` without
   * calling `fn` when the run has no budget left.
   */
  run<T>(fn: () => Promise<T>, onExhausted: () => T): Promise<T> {
    const next = this.chain.then(async () => {
      if (this.used >= this.budget) return onExhausted();
      const wait = this.lastStart + this.minGapMs - this.now();
      if (wait > 0) await this.sleep(wait);
      this.used += 1;
      this.lastStart = this.now();
      return fn();
    });
    // One failed request must not break the queue for the ones behind it
    this.chain = next.catch(() => undefined);
    return next;
  }
}
