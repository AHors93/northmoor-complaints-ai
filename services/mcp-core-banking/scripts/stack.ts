import { generateKeyPairSync } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadLedger } from '@northmoor/mock-core-banking/dataset';
import { seededRandom, type Behaviour } from '@northmoor/mock-core-banking/behaviour';
import { createCoreBankingServer } from '@northmoor/mock-core-banking/server';
import { reconcileCases } from '@northmoor/rag/reconcile';
import { createLogger, type AuditClient, type AuditEvent } from '@northmoor/shared';
import { createApp } from '../src/adapters/app.ts';
import { DEV_AUDIENCE, DEV_ISSUER, localSigner, mintDevToken } from './dev-tokens.ts';

/** The legacy system's behaviour from the build plan: 5 a second, 2% slow, 1% faults. */
export const LEGACY_BEHAVIOUR: Behaviour = {
  rateLimitPerSecond: 5,
  slowRate: 0.02,
  slowMinMs: 2000,
  slowMaxMs: 5000,
  faultRate: 0.01,
};

export interface CaseRef {
  readonly caseId: string;
  readonly accountNumber: string;
}

/** Counts what happened underneath the MCP server during a run. */
export interface StackCounters {
  legacyRequests: number;
  legacyOutcomes: Record<string, number>;
  retries: Record<string, number>;
  auditEvents: AuditEvent[];
}

export interface Stack {
  readonly mcpUrl: string;
  readonly cases: readonly CaseRef[];
  readonly counters: StackCounters;
  mintToken(ref: CaseRef): Promise<string>;
  close(): Promise<void>;
}

const listen = (server: Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });

const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

/**
 * Starts the mock legacy system and the MCP server in this process, on free ports, with a
 * throwaway signing key and an in-memory audit log.
 */
export async function startStack(options: {
  readonly datasetDir: string;
  readonly behaviour?: Behaviour;
  readonly seed?: number;
  /** Also writes audit events here, such as a file, alongside counting them. */
  readonly audit?: AuditClient;
}): Promise<Stack> {
  const counters: StackCounters = {
    legacyRequests: 0,
    legacyOutcomes: {},
    retries: {},
    auditEvents: [],
  };
  const quiet = (service: string, write?: (line: string) => void) =>
    createLogger({
      service,
      context: { caseId: 'none', traceId: 'load' },
      level: write ? 'info' : 'error',
      write: write ?? (() => undefined),
    });

  const legacy = createCoreBankingServer({
    store: await loadLedger(options.datasetDir),
    behaviour: options.behaviour ?? LEGACY_BEHAVIOUR,
    random: seededRandom(options.seed ?? 42),
    logger: quiet('mock-core-banking', (line) => {
      const { outcome } = JSON.parse(line) as { outcome?: string };
      if (outcome === undefined) return;
      counters.legacyRequests++;
      counters.legacyOutcomes[outcome] = (counters.legacyOutcomes[outcome] ?? 0) + 1;
    }),
  });
  const legacyPort = await listen(legacy);

  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const audit: AuditClient = {
    record: async (event) => {
      await options.audit?.record(event);
      counters.auditEvents.push(event);
    },
  };
  const mcp = createApp({
    coreBankingUrl: `http://127.0.0.1:${legacyPort}/CoreBanking`,
    issuer: DEV_ISSUER,
    audience: DEV_AUDIENCE,
    keys: new Map([['load-test', publicKey]]),
    audit,
    loggerFor: () => quiet('mcp-core-banking'),
    onRetry: (code) => {
      counters.retries[code] = (counters.retries[code] ?? 0) + 1;
    },
  });
  const mcpPort = await listen(mcp);

  const csv = await readFile(join(options.datasetDir, 'complaints_export.csv'), 'utf8');
  const signer = localSigner(privateKey, 'load-test');
  return {
    mcpUrl: `http://127.0.0.1:${mcpPort}/mcp`,
    cases: reconcileCases(csv).cases.map((c) => ({ caseId: c.id, accountNumber: c.accountNumber })),
    counters,
    mintToken: (ref) => mintDevToken(signer, ref),
    close: async () => {
      await close(mcp);
      await close(legacy);
    },
  };
}
