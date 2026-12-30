import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '@northmoor/shared';
import { chooseDisruption, RateLimiter, type Behaviour } from '../domain/behaviour.ts';
import type { LedgerStore } from '../domain/ledger.ts';
import { LegacyFault, runOperation } from '../domain/operations.ts';
import { faultEnvelope, NAMESPACE, parseRequest, responseEnvelope } from './soap.ts';

export const SERVICE_PATH = '/CoreBanking';
const WSDL = readFileSync(join(import.meta.dirname, '../../wsdl/core-banking.wsdl'), 'utf8');
const MAX_BODY_BYTES = 64 * 1024;
const XML = 'text/xml; charset=utf-8';

export interface ServerDeps {
  readonly store: LedgerStore;
  readonly behaviour: Behaviour;
  readonly random: () => number;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<unknown>;
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A fake legacy SOAP service: rate limited, sometimes slow, sometimes failing. */
export function createCoreBankingServer(deps: ServerDeps): Server {
  const now = deps.now ?? (() => Date.now());
  const wait = deps.sleep ?? sleep;
  const limiter = new RateLimiter(deps.behaviour.rateLimitPerSecond, now);

  const send = (res: ServerResponse, status: number, body: string, type = XML) => {
    res.writeHead(status, { 'content-type': type }).end(body);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== SERVICE_PATH) return send(res, 404, 'Not found', 'text/plain');
    if (req.method === 'GET' && url.searchParams.has('wsdl')) return send(res, 200, WSDL);
    if (req.method !== 'POST') return send(res, 405, 'Method not allowed', 'text/plain');

    const started = now();
    let operation = 'unknown';
    const fault = (f: LegacyFault) => {
      deps.logger.info('core banking request', {
        operation,
        outcome: f.errorCode,
        latencyMs: now() - started,
      });
      send(res, 500, faultEnvelope(f));
    };

    const slot = limiter.take();
    if (!slot.allowed) {
      return fault(new LegacyFault('RATE_LIMITED', 'Too many requests', slot.retryAfterMs));
    }
    const body = await readBody(req);
    if (body === null) return fault(new LegacyFault('INVALID_REQUEST', 'Request too large'));
    try {
      const request = parseRequest(body);
      operation = request.operation;
      const action = req.headers['soapaction'];
      if (
        typeof action === 'string' &&
        action.replaceAll('"', '') !== `${NAMESPACE}#${operation}`
      ) {
        throw new LegacyFault('INVALID_REQUEST', 'SOAPAction does not match the body');
      }
      const disruption = chooseDisruption(deps.behaviour, deps.random);
      if (disruption.kind === 'fault') {
        throw new LegacyFault('SYSTEM_UNAVAILABLE', 'Host system unavailable, try again');
      }
      if (disruption.kind === 'slow') await wait(disruption.delayMs);
      const content = runOperation(deps.store, request.operation, request.params);
      deps.logger.info('core banking request', {
        operation,
        outcome: 'ok',
        latencyMs: now() - started,
      });
      send(res, 200, responseEnvelope(request.operation, content));
    } catch (error) {
      if (error instanceof LegacyFault) return fault(error);
      throw error;
    }
  };

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      deps.logger.error('core banking request failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      if (!res.headersSent) send(res, 500, 'Internal error', 'text/plain');
      else res.destroy();
    });
  });
}
