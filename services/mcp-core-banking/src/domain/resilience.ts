import { AppError } from '@northmoor/shared';

export type Sleep = (ms: number) => Promise<unknown>;

/** A core banking failure. retryAfterMs is the legacy system's hint, when it gives one. */
export class CoreBankingError extends AppError {
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    options: { code: string; retryable: boolean; retryAfterMs?: number; cause?: unknown },
  ) {
    super(message, options);
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** Errors a caller may retry later, but that retrying straight away here can't fix. */
const NOT_RETRIED_HERE = new Set(['CORE_BANKING_CIRCUIT_OPEN', 'CORE_BANKING_BUSY']);

/** Failures that say the legacy system is unwell, as opposed to busy or refusing the request. */
const UNHEALTHY = new Set(['CORE_BANKING_UNAVAILABLE', 'CORE_BANKING_TIMEOUT']);
const isUnhealthy = (error: unknown) => error instanceof AppError && UNHEALTHY.has(error.code);

export interface RetryOptions {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly random: () => number;
  readonly sleep: Sleep;
  /** Called before each retry, for metrics. */
  readonly onRetry?: (error: AppError, attempt: number) => void;
}

/**
 * Retries retryable AppErrors with exponential backoff and full jitter, waiting at least as long as
 * the legacy system asked. Anything else is rethrown at once.
 */
export async function withRetry<T>(run: () => Promise<T>, options: RetryOptions): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const retryable =
        error instanceof AppError && error.retryable && !NOT_RETRIED_HERE.has(error.code);
      if (!retryable || attempt >= options.maxAttempts) throw error;
      const ceiling = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** (attempt - 1));
      const hint = error instanceof CoreBankingError ? (error.retryAfterMs ?? 0) : 0;
      options.onRetry?.(error, attempt);
      await options.sleep(Math.max(hint, Math.round(options.random() * ceiling)));
    }
  }
}

export interface CircuitBreakerOptions {
  /** Consecutive unhealthy failures that open the circuit. */
  readonly failureThreshold: number;
  /** How long it stays open before letting one trial request through. */
  readonly openMs: number;
  readonly now: () => number;
}

export type CircuitState = 'closed' | 'open' | 'half_open';

/**
 * Stops calling the legacy system while it's failing, so callers fail fast and it can recover.
 * Only unavailability and timeouts count: a rate limit or a refused request means it's working.
 */
export class CircuitBreaker {
  readonly #options: CircuitBreakerOptions;
  #failures = 0;
  #openedAt: number | null = null;
  #trialInFlight = false;

  constructor(options: CircuitBreakerOptions) {
    this.#options = options;
  }

  get state(): CircuitState {
    if (this.#openedAt === null) return 'closed';
    return this.#options.now() - this.#openedAt >= this.#options.openMs ? 'half_open' : 'open';
  }

  async run<T>(call: () => Promise<T>): Promise<T> {
    const state = this.state;
    if (state === 'open' || (state === 'half_open' && this.#trialInFlight)) {
      throw new CoreBankingError('Core banking is failing; not calling it for now', {
        code: 'CORE_BANKING_CIRCUIT_OPEN',
        retryable: true,
      });
    }
    const trial = state === 'half_open';
    if (trial) this.#trialInFlight = true;
    try {
      const result = await call();
      this.#failures = 0;
      this.#openedAt = null;
      return result;
    } catch (error) {
      if (isUnhealthy(error)) {
        this.#failures++;
        if (trial || this.#failures >= this.#options.failureThreshold) {
          this.#openedAt = this.#options.now();
        }
      } else if (trial) {
        // The system answered, so it's up, even though this request was refused.
        this.#failures = 0;
        this.#openedAt = null;
      }
      throw error;
    } finally {
      if (trial) this.#trialInFlight = false;
    }
  }
}

export interface PacerOptions {
  readonly perSecond: number;
  /** A request that would wait longer than this is refused, so callers aren't held forever. */
  readonly maxWaitMs: number;
  readonly now: () => number;
  readonly sleep: Sleep;
}

/**
 * Spaces requests evenly at no more than perSecond, so we stay inside the legacy system's rate
 * limit instead of tripping it.
 */
export class Pacer {
  readonly #options: PacerOptions;
  readonly #intervalMs: number;
  #nextSlot = 0;

  constructor(options: PacerOptions) {
    this.#options = options;
    this.#intervalMs = 1000 / options.perSecond;
  }

  async wait(): Promise<void> {
    const now = this.#options.now();
    const slot = Math.max(now, this.#nextSlot);
    if (slot - now > this.#options.maxWaitMs) {
      throw new CoreBankingError('Too many core banking requests queued', {
        code: 'CORE_BANKING_BUSY',
        retryable: true,
      });
    }
    this.#nextSlot = slot + this.#intervalMs;
    if (slot > now) await this.#options.sleep(slot - now);
  }
}

export interface CacheOptions {
  readonly ttlMs: number;
  /** Cases kept; the least recently used case is dropped first. */
  readonly maxCases: number;
  readonly now: () => number;
}

/**
 * Responses kept per case, so one case's data is never served to another. Concurrent requests for
 * the same thing share one call. Failures aren't cached.
 */
export class CaseCache {
  readonly #options: CacheOptions;
  readonly #cases = new Map<string, Map<string, { value: unknown; expiresAt: number }>>();
  readonly #inFlight = new Map<string, Promise<unknown>>();

  constructor(options: CacheOptions) {
    this.#options = options;
  }

  async get<T>(
    caseId: string,
    key: string,
    load: () => Promise<T>,
  ): Promise<{ value: T; cached: boolean }> {
    const entries = this.#touch(caseId);
    const hit = entries?.get(key);
    if (hit && hit.expiresAt > this.#options.now()) return { value: hit.value as T, cached: true };

    const flightKey = JSON.stringify([caseId, key]);
    const pending = this.#inFlight.get(flightKey);
    if (pending) return { value: (await pending) as T, cached: true };

    const loading = load();
    this.#inFlight.set(flightKey, loading);
    try {
      const value = await loading;
      this.#store(caseId, key, value);
      return { value, cached: false };
    } finally {
      this.#inFlight.delete(flightKey);
    }
  }

  #touch(caseId: string) {
    const entries = this.#cases.get(caseId);
    if (entries) {
      // Map order is insertion order, so re-inserting marks the case as most recently used.
      this.#cases.delete(caseId);
      this.#cases.set(caseId, entries);
    }
    return entries;
  }

  #store(caseId: string, key: string, value: unknown) {
    let entries = this.#touch(caseId);
    if (!entries) {
      entries = new Map();
      this.#cases.set(caseId, entries);
      for (const oldest of this.#cases.keys()) {
        if (this.#cases.size <= this.#options.maxCases) break;
        this.#cases.delete(oldest);
      }
    }
    entries.set(key, { value, expiresAt: this.#options.now() + this.#options.ttlMs });
  }
}
