import { randomUUID, type KeyObject } from 'node:crypto';
import type { Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { NO_CASE, type AuditClient, type LogContext, type Logger } from '@northmoor/shared';
import { ToolTokenVerifier } from '@northmoor/tool-tokens';
import { RESILIENCE } from '../config.ts';
import { LegacyCoreBanking } from '../domain/legacy-core-banking.ts';
import { CaseCache, CircuitBreaker, Pacer } from '../domain/resilience.ts';
import { createMcpHttpServer } from './mcp-server.ts';
import { SoapTransport } from './soap-transport.ts';

export interface AppOptions {
  readonly coreBankingUrl: string;
  readonly issuer: string;
  readonly audience: string;
  readonly keys: ReadonlyMap<string, KeyObject>;
  readonly audit: AuditClient;
  readonly loggerFor: (context: LogContext) => Logger;
  /** For metrics and tests. */
  readonly onRetry?: (code: string) => void;
}

/** Wires the MCP server to the legacy system, with the production resilience settings. */
export function createApp(options: AppOptions): Server {
  const now = () => Date.now();
  const core = new LegacyCoreBanking({
    transport: new SoapTransport({
      url: options.coreBankingUrl,
      timeoutMs: RESILIENCE.attemptTimeoutMs,
    }),
    breaker: new CircuitBreaker({
      failureThreshold: RESILIENCE.breakerFailureThreshold,
      openMs: RESILIENCE.breakerOpenMs,
      now,
    }),
    pacer: new Pacer({
      perSecond: RESILIENCE.requestsPerSecond,
      maxWaitMs: RESILIENCE.maxQueueWaitMs,
      now,
      sleep,
    }),
    retry: {
      maxAttempts: RESILIENCE.maxAttempts,
      baseDelayMs: RESILIENCE.baseDelayMs,
      maxDelayMs: RESILIENCE.maxDelayMs,
      random: Math.random,
      sleep,
      onRetry: (error) => {
        // Retries happen below the request, so they're logged without its context.
        options
          .loggerFor({ traceId: 'core-banking', caseId: NO_CASE })
          .info('retrying core banking', { errorCode: error.code });
        options.onRetry?.(error.code);
      },
    },
  });
  return createMcpHttpServer({
    core,
    cache: new CaseCache({
      ttlMs: RESILIENCE.cacheTtlMs,
      maxCases: RESILIENCE.cacheMaxCases,
      now,
    }),
    audit: options.audit,
    verifier: new ToolTokenVerifier({
      keys: options.keys,
      issuer: options.issuer,
      audience: options.audience,
    }),
    loggerFor: options.loggerFor,
    now: () => new Date(),
    newId: randomUUID,
  });
}
