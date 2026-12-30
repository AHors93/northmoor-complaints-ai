import { describe, expect, it } from 'vitest';
import { chooseDisruption, RateLimiter, seededRandom } from '../src/domain/behaviour';

const behaviour = {
  rateLimitPerSecond: 5,
  slowRate: 0.02,
  slowMinMs: 2000,
  slowMaxMs: 5000,
  faultRate: 0.01,
};

const sequence =
  (...values: number[]) =>
  () =>
    values.shift() ?? 0.5;

describe('rate limiter', () => {
  it('allows a burst up to the limit, then refuses', () => {
    const limiter = new RateLimiter(5, () => 0);
    const results = Array.from({ length: 6 }, () => limiter.take().allowed);
    expect(results).toEqual([true, true, true, true, true, false]);
  });

  it('says how long until the next request is allowed', () => {
    const limiter = new RateLimiter(5, () => 0);
    for (let i = 0; i < 5; i++) limiter.take();
    expect(limiter.take()).toEqual({ allowed: false, retryAfterMs: 200 });
  });

  it('refills at the limit rate', () => {
    let now = 0;
    const limiter = new RateLimiter(5, () => now);
    for (let i = 0; i < 5; i++) limiter.take();
    now = 199;
    expect(limiter.take().allowed).toBe(false);
    now = 400;
    expect(limiter.take().allowed).toBe(true);
  });

  it('sustains the limit rate and no more over a long run', () => {
    let now = 0;
    const limiter = new RateLimiter(5, () => now);
    let allowed = 0;
    // 20 requests a second, from 0 s to 10 s inclusive.
    for (; now <= 10_000; now += 50) if (limiter.take().allowed) allowed++;
    // The initial burst of 5, then 5 a second for 10 seconds.
    expect(allowed).toBe(55);
  });
});

describe('disruptions', () => {
  it('faults when the roll is under the fault rate', () => {
    expect(chooseDisruption(behaviour, sequence(0.005))).toEqual({ kind: 'fault' });
  });

  it('is slow, between the bounds, when the roll is in the slow band', () => {
    expect(chooseDisruption(behaviour, sequence(0.02, 0))).toEqual({ kind: 'slow', delayMs: 2000 });
    expect(chooseDisruption(behaviour, sequence(0.029, 1))).toEqual({
      kind: 'slow',
      delayMs: 5000,
    });
  });

  it('is undisrupted otherwise', () => {
    expect(chooseDisruption(behaviour, sequence(0.03))).toEqual({ kind: 'none' });
  });

  it('matches the configured rates over many requests', () => {
    const random = seededRandom(7);
    const counts = { none: 0, fault: 0, slow: 0 };
    for (let i = 0; i < 100_000; i++) counts[chooseDisruption(behaviour, random).kind]++;
    expect(counts.fault / 100_000).toBeCloseTo(0.01, 2);
    expect(counts.slow / 100_000).toBeCloseTo(0.02, 2);
  });
});

describe('seeded random', () => {
  it('repeats for the same seed and differs for another', () => {
    const take = (seed: number) => Array.from({ length: 5 }, seededRandom(seed));
    expect(take(1)).toEqual(take(1));
    expect(take(1)).not.toEqual(take(2));
  });

  it('stays in [0, 1)', () => {
    const random = seededRandom(3);
    for (let i = 0; i < 10_000; i++) {
      const value = random();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});
