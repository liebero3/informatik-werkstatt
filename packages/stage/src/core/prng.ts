/**
 * Deterministic seedable PRNG (Mulberry32) for 100% reproducible stage runs
 * across browser WebWorkers and headless Node 26 graders.
 */

export class StagePrng {
  private state: number;
  readonly initialSeed: number;

  constructor(seed: number = 0x5eed1234) {
    const normalized = (seed >>> 0) || 1;
    this.initialSeed = normalized;
    this.state = normalized;
  }

  /**
   * Returns a deterministic unsigned 32-bit integer in `[0, 0xFFFFFFFF]`.
   */
  nextUint32(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  }

  /**
   * Returns a deterministic float uniformly distributed in `[0, 1)`.
   */
  nextFloat(): number {
    return this.nextUint32() / 0x100000000;
  }

  /**
   * Returns a deterministic integer in `[min, max]` (inclusive).
   */
  nextInt(min: number, max: number): number {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    const span = hi - lo + 1;
    if (span <= 1) return lo;
    return lo + Math.floor(this.nextFloat() * span);
  }

  /**
   * Returns a deterministic float in `[min, max)`.
   */
  nextRange(min: number, max: number): number {
    return min + this.nextFloat() * (max - min);
  }

  /**
   * Returns a deterministic boolean with probability `p` (default 0.5).
   */
  nextBool(p = 0.5): boolean {
    return this.nextFloat() < p;
  }

  /**
   * Picks a deterministic element from a non-empty readonly array.
   */
  pick<T>(items: readonly T[]): T | undefined {
    if (items.length === 0) return undefined;
    return items[this.nextInt(0, items.length - 1)];
  }

  /**
   * Resets the PRNG to its initial seed (or a new seed if provided).
   */
  reset(seed?: number): void {
    this.state = seed !== undefined ? ((seed >>> 0) || 1) : this.initialSeed;
  }

  /**
   * Snapshots internal 32-bit state for Time-Travel checkpoints.
   */
  getState(): number {
    return this.state >>> 0;
  }

  /**
   * Restores internal 32-bit state from a Time-Travel checkpoint.
   */
  setState(state: number): void {
    this.state = state >>> 0;
  }
}
