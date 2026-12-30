import { join } from 'node:path';
import type { AuditClient, AuditEvent } from '@northmoor/shared';
import { createCoreBankingServer } from '@northmoor/mock-core-banking/server';
import type { loadLedger } from '@northmoor/mock-core-banking/dataset';
import { createLogger } from '@northmoor/shared';
import type { AddressInfo } from 'node:net';

export const SAMPLE = join(import.meta.dirname, '../../../data/generated/sample');

export const quietLogger = () =>
  createLogger({
    service: 'test',
    context: { caseId: 'none', traceId: 'test' },
    write: () => undefined,
  });

/** Keeps audit events in memory. */
export class MemoryAudit implements AuditClient {
  readonly events: AuditEvent[] = [];
  failWith: Error | undefined;

  record(event: AuditEvent): Promise<void> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.events.push(event);
    return Promise.resolve();
  }
}

/**
 * A fetch that answers from the real mock server's handler with no rate limit, slowness or
 * faults, so translation can be tested against the real legacy XML without a network.
 */
export function mockFetch(store: Awaited<ReturnType<typeof loadLedger>>): typeof fetch {
  const server = createCoreBankingServer({
    store,
    behaviour: { rateLimitPerSecond: 1e9, slowRate: 0, slowMinMs: 0, slowMaxMs: 0, faultRate: 0 },
    random: () => 0.5,
    logger: quietLogger(),
  });
  const listening = new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/CoreBanking`);
    });
    server.unref();
  });
  return async (_input, init) => fetch(await listening, init);
}
