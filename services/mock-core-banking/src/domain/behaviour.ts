/** How badly the legacy system behaves. Rates are probabilities per request. */
export interface Behaviour {
  readonly rateLimitPerSecond: number;
  readonly slowRate: number;
  readonly slowMinMs: number;
  readonly slowMaxMs: number;
  readonly faultRate: number;
}

/** What to do with one request that got past the rate limit. */
export type Disruption =
  | { readonly kind: 'none' }
  | { readonly kind: 'fault' }
  | { readonly kind: 'slow'; readonly delayMs: number };

/** mulberry32: a small seeded generator, so a run of faults can be replayed. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function chooseDisruption(behaviour: Behaviour, random: () => number): Disruption {
  const roll = random();
  if (roll < behaviour.faultRate) return { kind: 'fault' };
  if (roll < behaviour.faultRate + behaviour.slowRate) {
    const span = behaviour.slowMaxMs - behaviour.slowMinMs;
    return { kind: 'slow', delayMs: Math.round(behaviour.slowMinMs + random() * span) };
  }
  return { kind: 'none' };
}

/** A token bucket holding one second of requests, so short bursts up to the limit pass. */
export class RateLimiter {
  readonly #ratePerMs: number;
  readonly #capacity: number;
  readonly #now: () => number;
  #tokens: number;
  #updatedAt: number;

  constructor(perSecond: number, now: () => number) {
    this.#ratePerMs = perSecond / 1000;
    this.#capacity = perSecond;
    this.#now = now;
    this.#tokens = perSecond;
    this.#updatedAt = now();
  }

  /** Takes a token if one is free. Otherwise returns how long until one will be, in ms. */
  take(): { allowed: true } | { allowed: false; retryAfterMs: number } {
    const now = this.#now();
    this.#tokens = Math.min(
      this.#capacity,
      this.#tokens + (now - this.#updatedAt) * this.#ratePerMs,
    );
    this.#updatedAt = now;
    if (this.#tokens >= 1) {
      this.#tokens -= 1;
      return { allowed: true };
    }
    return { allowed: false, retryAfterMs: Math.ceil((1 - this.#tokens) / this.#ratePerMs) };
  }
}
