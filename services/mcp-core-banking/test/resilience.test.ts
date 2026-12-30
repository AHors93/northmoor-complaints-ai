import { AppError } from '@northmoor/shared';
import { describe, expect, it } from 'vitest';
import {
  CaseCache,
  CircuitBreaker,
  CoreBankingError,
  Pacer,
  withRetry,
  type RetryOptions,
} from '../src/domain/resilience';

const error = (code: string, retryable = true, retryAfterMs?: number) =>
  new CoreBankingError(code, {
    code,
    retryable,
    ...(retryAfterMs !== undefined && { retryAfterMs }),
  });

/** A function that fails with each given error in turn, then succeeds. */
function failing(...errors: Error[]) {
  let calls = 0;
  const run = () => {
    calls++;
    const next = errors.shift();
    return next ? Promise.reject(next) : Promise.resolve('ok');
  };
  return { run, calls: () => calls };
}

function retryOptions(overrides: Partial<RetryOptions> = {}) {
  const delays: number[] = [];
  const options: RetryOptions = {
    maxAttempts: 4,
    baseDelayMs: 100,
    maxDelayMs: 1000,
    random: () => 1,
    sleep: (ms) => Promise.resolve(delays.push(ms)),
    ...overrides,
  };
  return { options, delays };
}

describe('retry', () => {
  it('retries retryable failures with exponential backoff', async () => {
    const { run, calls } = failing(
      error('CORE_BANKING_UNAVAILABLE'),
      error('CORE_BANKING_TIMEOUT'),
    );
    const { options, delays } = retryOptions();
    await expect(withRetry(run, options)).resolves.toBe('ok');
    expect(calls()).toBe(3);
    expect(delays).toEqual([100, 200]);
  });

  it('caps the backoff', async () => {
    const { run } = failing(...Array.from({ length: 5 }, () => error('CORE_BANKING_UNAVAILABLE')));
    const { options, delays } = retryOptions({ maxAttempts: 6, maxDelayMs: 300 });
    await withRetry(run, options);
    expect(delays).toEqual([100, 200, 300, 300, 300]);
  });

  it('jitters each wait between zero and the backoff', async () => {
    const { run } = failing(error('CORE_BANKING_UNAVAILABLE'), error('CORE_BANKING_UNAVAILABLE'));
    const { options, delays } = retryOptions({ random: () => 0.25 });
    await withRetry(run, options);
    expect(delays).toEqual([25, 50]);
  });

  it('waits at least as long as the legacy system asked', async () => {
    const { run } = failing(error('CORE_BANKING_RATE_LIMITED', true, 700));
    const { options, delays } = retryOptions();
    await withRetry(run, options);
    expect(delays).toEqual([700]);
  });

  it('gives up after the last attempt with the last error', async () => {
    const { run, calls } = failing(
      ...Array.from({ length: 4 }, (_, i) => error(`CORE_BANKING_UNAVAILABLE_${i}`)),
    );
    const { options } = retryOptions();
    await expect(withRetry(run, options)).rejects.toMatchObject({
      code: 'CORE_BANKING_UNAVAILABLE_3',
    });
    expect(calls()).toBe(4);
  });

  it.each([
    ['a non-retryable error', error('CORE_BANKING_NOT_FOUND', false)],
    ['an open circuit', error('CORE_BANKING_CIRCUIT_OPEN')],
    ['a full queue', error('CORE_BANKING_BUSY')],
    ['an unexpected error', new TypeError('bug')],
  ])('does not retry %s', async (_, failure) => {
    const { run, calls } = failing(failure);
    await expect(withRetry(run, retryOptions().options)).rejects.toBe(failure);
    expect(calls()).toBe(1);
  });
});

describe('circuit breaker', () => {
  const setup = () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 3, openMs: 1000, now: () => now });
    const fail = (code = 'CORE_BANKING_UNAVAILABLE') =>
      breaker.run(() => Promise.reject(error(code))).catch((e: unknown) => e);
    return { breaker, fail, advance: (ms: number) => (now += ms) };
  };

  it('opens after consecutive unhealthy failures and then fails fast', async () => {
    const { breaker, fail } = setup();
    for (let i = 0; i < 3; i++) await fail();
    expect(breaker.state).toBe('open');
    let called = false;
    await expect(
      breaker.run(() => {
        called = true;
        return Promise.resolve();
      }),
    ).rejects.toMatchObject({ code: 'CORE_BANKING_CIRCUIT_OPEN', retryable: true });
    expect(called).toBe(false);
  });

  it('resets the count after a success', async () => {
    const { breaker, fail } = setup();
    await fail();
    await fail();
    await breaker.run(() => Promise.resolve());
    await fail();
    expect(breaker.state).toBe('closed');
  });

  it.each(['CORE_BANKING_RATE_LIMITED', 'CORE_BANKING_NOT_FOUND', 'CORE_BANKING_REJECTED'])(
    'does not count %s, which means the system is up',
    async (code) => {
      const { breaker, fail } = setup();
      for (let i = 0; i < 5; i++) await fail(code);
      expect(breaker.state).toBe('closed');
    },
  );

  it('lets one trial through after the open period and closes if it succeeds', async () => {
    const { breaker, fail, advance } = setup();
    for (let i = 0; i < 3; i++) await fail();
    advance(1000);
    expect(breaker.state).toBe('half_open');
    await breaker.run(() => Promise.resolve());
    expect(breaker.state).toBe('closed');
  });

  it('reopens at once if the trial fails', async () => {
    const { breaker, fail, advance } = setup();
    for (let i = 0; i < 3; i++) await fail();
    advance(1000);
    await fail();
    expect(breaker.state).toBe('open');
  });

  it('refuses other calls while the trial is in flight', async () => {
    const { breaker, fail, advance } = setup();
    for (let i = 0; i < 3; i++) await fail();
    advance(1000);
    let finish: (value: string) => void = () => undefined;
    const trial = breaker.run(() => new Promise<string>((resolve) => (finish = resolve)));
    await expect(breaker.run(() => Promise.resolve('x'))).rejects.toMatchObject({
      code: 'CORE_BANKING_CIRCUIT_OPEN',
    });
    finish('done');
    await expect(trial).resolves.toBe('done');
  });
});

describe('pacer', () => {
  const setup = (maxWaitMs = 10_000) => {
    let now = 0;
    const waits: number[] = [];
    const pacer = new Pacer({
      perSecond: 4,
      maxWaitMs,
      now: () => now,
      sleep: (ms) => Promise.resolve(waits.push(ms)),
    });
    return { pacer, waits, advance: (ms: number) => (now += ms) };
  };

  it('spaces simultaneous requests evenly at the rate', async () => {
    const { pacer, waits } = setup();
    await Promise.all(Array.from({ length: 4 }, () => pacer.wait()));
    expect(waits).toEqual([250, 500, 750]);
  });

  it('does not delay a request when the last slot has passed', async () => {
    const { pacer, waits, advance } = setup();
    await pacer.wait();
    advance(400);
    await pacer.wait();
    expect(waits).toEqual([]);
  });

  it('refuses a request that would wait too long, without booking a slot', async () => {
    const { pacer, waits } = setup(500);
    await Promise.all([pacer.wait(), pacer.wait(), pacer.wait()]);
    await expect(pacer.wait()).rejects.toMatchObject({
      code: 'CORE_BANKING_BUSY',
      retryable: true,
    });
    expect(waits).toEqual([250, 500]);
  });
});

describe('case cache', () => {
  const setup = () => {
    let now = 0;
    const cache = new CaseCache({ ttlMs: 1000, maxCases: 2, now: () => now });
    let loads = 0;
    const load =
      (value = 'v') =>
      () => {
        loads++;
        return Promise.resolve(value);
      };
    return { cache, load, loads: () => loads, advance: (ms: number) => (now += ms) };
  };

  it('answers a repeat request from the cache', async () => {
    const { cache, load, loads } = setup();
    expect(await cache.get('A', 'k', load())).toEqual({ value: 'v', cached: false });
    expect(await cache.get('A', 'k', load())).toEqual({ value: 'v', cached: true });
    expect(loads()).toBe(1);
  });

  it('expires entries', async () => {
    const { cache, load, loads, advance } = setup();
    await cache.get('A', 'k', load());
    advance(1000);
    await cache.get('A', 'k', load());
    expect(loads()).toBe(2);
  });

  it("never serves one case's entry to another", async () => {
    const { cache, load } = setup();
    await cache.get('A', 'k', load('for A'));
    expect(await cache.get('B', 'k', load('for B'))).toEqual({ value: 'for B', cached: false });
  });

  it('shares one load between concurrent requests', async () => {
    const { cache, load, loads } = setup();
    const results = await Promise.all([
      cache.get('A', 'k', load()),
      cache.get('A', 'k', load()),
      cache.get('A', 'k', load()),
    ]);
    expect(loads()).toBe(1);
    expect(results.map((r) => r.cached)).toEqual([false, true, true]);
  });

  it('does not cache a failure', async () => {
    const { cache, load, loads } = setup();
    await expect(
      cache.get('A', 'k', () => Promise.reject(new AppError('x', { code: 'X', retryable: true }))),
    ).rejects.toMatchObject({ code: 'X' });
    await expect(cache.get('A', 'k', load())).resolves.toEqual({ value: 'v', cached: false });
    expect(loads()).toBe(1);
  });

  it('drops the least recently used case when full', async () => {
    const { cache, load, loads } = setup();
    await cache.get('A', 'k', load());
    await cache.get('B', 'k', load());
    await cache.get('A', 'k', load()); // A is now the most recently used.
    await cache.get('C', 'k', load()); // Evicts B.
    await cache.get('A', 'k', load());
    expect(loads()).toBe(3);
    await cache.get('B', 'k', load());
    expect(loads()).toBe(4);
  });
});
