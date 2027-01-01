/**
 * Shared Rate Limiter (v1.8 §7)
 *
 * Coordinates all parallel lanes around one provider/API budget:
 *  - lane start staggering per `(modelId, prefixHash)` so Lane 2 lets Lane 1
 *    warm the prompt cache first;
 *  - a shared token bucket (`maxRequestsPerWindow` / `windowMs`);
 *  - a shared HTTP 429 exponential-backoff cooldown.
 *
 * Clock (`now`) and `sleep` are injectable for fast deterministic tests.
 */

export interface SharedRateLimiterOptions {
  /** Delay before another lane may issue the first request for the same key. */
  laneStartStaggerMs?: number;
  /** Token bucket capacity / requests per window. */
  maxRequestsPerWindow?: number;
  /** Window duration in milliseconds. */
  windowMs?: number;
  /** Base 429 exponential-backoff delay. */
  baseBackoffMs?: number;
  /** Maximum 429 backoff delay. */
  maxBackoffMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface AcquireRequest {
  modelId: string;
  prefixHash: string;
  /** Optional lane identifier; the lane that warmed the key skips its own stagger. */
  laneId?: string;
}

interface StaggerEntry {
  firstAt: number;
  ownerLane?: string;
}

export const DEFAULT_LANE_START_STAGGER_MS = 3000;
export const DEFAULT_MAX_REQUESTS_PER_WINDOW = 60;
export const DEFAULT_WINDOW_MS = 60_000;
export const DEFAULT_BASE_BACKOFF_MS = 1000;
export const DEFAULT_MAX_BACKOFF_MS = 60_000;

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class SharedRateLimiter {
  private readonly laneStartStaggerMs: number;
  private readonly maxRequestsPerWindow: number;
  private readonly windowMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private readonly staggerByKey = new Map<string, StaggerEntry>();
  private tokens: number;
  private lastRefillAt: number;
  private cooldownUntil = 0;
  private consecutiveRateLimits = 0;

  constructor(options: SharedRateLimiterOptions = {}) {
    this.laneStartStaggerMs = Math.max(
      0,
      options.laneStartStaggerMs ?? DEFAULT_LANE_START_STAGGER_MS,
    );
    this.maxRequestsPerWindow = Math.max(
      1,
      Math.floor(
        options.maxRequestsPerWindow ?? DEFAULT_MAX_REQUESTS_PER_WINDOW,
      ),
    );
    this.windowMs = Math.max(1, options.windowMs ?? DEFAULT_WINDOW_MS);
    this.baseBackoffMs = Math.max(
      0,
      options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS,
    );
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    );
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.tokens = this.maxRequestsPerWindow;
    this.lastRefillAt = this.now();
  }

  private async waitUntil(targetTime: number): Promise<void> {
    // Allow one pass when target is already reached.
    while (this.now() < targetTime) {
      const remaining = targetTime - this.now();
      await this.sleep(Math.max(1, remaining));
    }
  }

  private staggerKey(modelId: string, prefixHash: string): string {
    return `${modelId}\u0000${prefixHash}`;
  }

  /** Drop lane-start entries whose stagger window has already elapsed. */
  private pruneStaggerEntries(): void {
    if (this.laneStartStaggerMs <= 0) return;
    const current = this.now();
    for (const [key, entry] of this.staggerByKey) {
      if (current - entry.firstAt >= this.laneStartStaggerMs) {
        this.staggerByKey.delete(key);
      }
    }
  }

  private async respectLaneStagger(request: AcquireRequest): Promise<void> {
    if (this.laneStartStaggerMs <= 0) return;
    const key = this.staggerKey(request.modelId, request.prefixHash);
    const existing = this.staggerByKey.get(key);
    if (!existing) {
      this.staggerByKey.set(key, {
        firstAt: this.now(),
        ownerLane: request.laneId,
      });
      return;
    }
    if (request.laneId !== undefined && request.laneId === existing.ownerLane) {
      return;
    }
    await this.waitUntil(existing.firstAt + this.laneStartStaggerMs);
  }

  private async respectCooldown(): Promise<void> {
    if (this.cooldownUntil <= this.now()) return;
    await this.waitUntil(this.cooldownUntil);
  }

  private refillTokens(): void {
    const current = this.now();
    const elapsed = Math.max(0, current - this.lastRefillAt);
    if (elapsed === 0) return;
    const refillRate = this.maxRequestsPerWindow / this.windowMs;
    this.tokens = Math.min(
      this.maxRequestsPerWindow,
      this.tokens + elapsed * refillRate,
    );
    this.lastRefillAt = current;
  }

  private async consumeToken(): Promise<void> {
    for (;;) {
      // Admission is re-checked against the shared cooldown on every pass:
      // a sibling lane may have recorded a 429 while this caller was parked in
      // lane stagger or a token-refill sleep, and that must still block us.
      if (this.cooldownUntil > this.now()) {
        await this.waitUntil(this.cooldownUntil);
        continue;
      }
      this.refillTokens();
      if (this.tokens >= 1) {
        // Close the window between the refill and the decrement: a cooldown
        // recorded during that gap must not be admitted past.
        if (this.cooldownUntil > this.now()) continue;
        this.tokens -= 1;
        return;
      }
      const refillRate = this.maxRequestsPerWindow / this.windowMs;
      const deficit = 1 - this.tokens;
      const waitMs = Math.max(1, Math.ceil(deficit / refillRate));
      await this.sleep(waitMs);
    }
  }

  /**
   * Acquire permission for one provider request. Pauses for shared cooldown,
   * lane stagger, and token-bucket capacity before consuming a token.
   */
  async acquire(request: AcquireRequest): Promise<void> {
    this.pruneStaggerEntries();
    await this.respectCooldown();
    await this.respectLaneStagger(request);
    await this.consumeToken();
  }

  /**
   * Record a shared HTTP 429. All lanes pause for the exponential backoff
   * (or `retryAfterMs` when it is larger), capped at `maxBackoffMs`.
   */
  recordRateLimit(retryAfterMs?: number): number {
    this.consecutiveRateLimits = Math.min(this.consecutiveRateLimits + 1, 30);
    const exponent = this.consecutiveRateLimits - 1;
    const exponential = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** exponent,
    );
    const retryAfter =
      typeof retryAfterMs === 'number' &&
      Number.isFinite(retryAfterMs) &&
      retryAfterMs > 0
        ? retryAfterMs
        : 0;
    // Exponential backoff is capped at maxBackoffMs; an explicit provider
    // Retry-After that is larger is still respected.
    const delay = Math.max(exponential, retryAfter);
    const nextCooldown = this.now() + delay;
    if (nextCooldown > this.cooldownUntil) {
      this.cooldownUntil = nextCooldown;
    }
    return delay;
  }

  /** Remaining shared 429 cooldown at the current injected clock time. */
  getCooldownRemainingMs(): number {
    return Math.max(0, this.cooldownUntil - this.now());
  }

  /** Reset exponential backoff after a stable non-429 interval. */
  resetBackoff(): void {
    this.consecutiveRateLimits = 0;
    // Never wipe a cooldown that is still in the future: a fresh 429 must keep
    // pausing every lane until it expires.
    if (this.cooldownUntil <= this.now()) {
      this.cooldownUntil = 0;
    }
  }
}
