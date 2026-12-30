import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CaseRef, Stack } from './stack.ts';

const TOOL_NAMES = ['get_customer', 'get_account_summary', 'get_transactions', 'get_fee_history'];

/**
 * The load: cases open at a steady pace and stay active for a while, as a workflow would work them.
 * Every request goes to a random tool on a random active case. A legacy system allowing 5 requests
 * a second can serve about one new case a second (four tools each); everything else must come from
 * the cache.
 */
export interface LoadProfile {
  readonly requestsPerSecond: number;
  readonly durationMs: number;
  readonly newCaseEveryMs: number;
  readonly caseActiveMs: number;
  readonly random: () => number;
}

export const DEFAULT_PROFILE: Omit<LoadProfile, 'random'> = {
  requestsPerSecond: 20,
  durationMs: 60_000,
  newCaseEveryMs: 1_500,
  caseActiveMs: 10_000,
};

export interface LoadReport {
  readonly profile: Omit<LoadProfile, 'random'>;
  readonly requests: number;
  /** Calls that reached the caller as an error. The target is zero. */
  readonly errors: number;
  readonly errorCodes: Record<string, number>;
  readonly latencyMs: { p50: number; p95: number; p99: number; max: number };
  readonly casesOpened: number;
  readonly cacheHitRate: number;
  readonly legacy: {
    readonly requests: number;
    readonly outcomes: Record<string, number>;
    readonly retries: Record<string, number>;
  };
}

interface ActiveCase {
  readonly ref: CaseRef;
  readonly client: Client;
  readonly until: number;
}

const percentile = (sorted: readonly number[], p: number) =>
  sorted.length === 0
    ? 0
    : (sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0);

export async function runLoad(stack: Stack, profile: LoadProfile): Promise<LoadReport> {
  const start = Date.now();
  const active: ActiveCase[] = [];
  const clients: Client[] = [];
  const latencies: number[] = [];
  const errorCodes: Record<string, number> = {};
  const inFlight: Promise<void>[] = [];
  let nextCase = 0;
  let requests = 0;

  const openCase = async () => {
    const ref = stack.cases[nextCase++ % stack.cases.length];
    if (!ref) throw new Error('The dataset has no cases');
    const client = new Client({ name: 'load-test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(stack.mcpUrl), {
        requestInit: { headers: { authorization: `Bearer ${await stack.mintToken(ref)}` } },
      }),
    );
    clients.push(client);
    active.push({ ref, client, until: Date.now() + profile.caseActiveMs });
  };

  const fire = (target: ActiveCase, tool: string) => {
    requests++;
    const sent = performance.now();
    const call = target.client
      .callTool({ name: tool, arguments: { ...target.ref } })
      .then(
        (result) => {
          if (result.isError) {
            const [first] = result.content as { text?: string }[];
            const code = first?.text?.split(':')[0] ?? 'UNKNOWN';
            errorCodes[code] = (errorCodes[code] ?? 0) + 1;
          }
        },
        (error: unknown) => {
          const code = error instanceof Error ? error.name : 'UNKNOWN';
          errorCodes[code] = (errorCodes[code] ?? 0) + 1;
        },
      )
      .finally(() => latencies.push(performance.now() - sent));
    inFlight.push(call);
  };

  await openCase();
  let lastOpened = Date.now();
  const interval = 1000 / profile.requestsPerSecond;
  for (let tick = 0; tick * interval < profile.durationMs; tick++) {
    const now = Date.now();
    if (now - lastOpened >= profile.newCaseEveryMs) {
      await openCase();
      lastOpened = now;
    }
    const live = active.filter((c) => c.until > now);
    const target = live[Math.floor(profile.random() * live.length)];
    const tool = TOOL_NAMES[Math.floor(profile.random() * TOOL_NAMES.length)];
    if (target && tool) fire(target, tool);
    // Open loop: requests go out on schedule whether or not earlier ones have answered.
    const due = start + (tick + 1) * interval;
    await sleep(Math.max(0, due - Date.now()));
  }
  await Promise.all(inFlight);
  await Promise.all(clients.map((c) => c.close()));

  const toolCalls = stack.counters.auditEvents.filter((e) => e.type === 'tool_call');
  const hits = toolCalls.filter(
    (e) =>
      typeof e.redactedOutput === 'object' &&
      e.redactedOutput !== null &&
      'cached' in e.redactedOutput &&
      e.redactedOutput['cached'] === true,
  ).length;
  const sorted = latencies.toSorted((a, b) => a - b);
  return {
    profile: {
      requestsPerSecond: profile.requestsPerSecond,
      durationMs: profile.durationMs,
      newCaseEveryMs: profile.newCaseEveryMs,
      caseActiveMs: profile.caseActiveMs,
    },
    requests,
    errors: Object.values(errorCodes).reduce((a, b) => a + b, 0),
    errorCodes,
    latencyMs: {
      p50: Math.round(percentile(sorted, 50)),
      p95: Math.round(percentile(sorted, 95)),
      p99: Math.round(percentile(sorted, 99)),
      max: Math.round(sorted.at(-1) ?? 0),
    },
    casesOpened: clients.length,
    cacheHitRate: toolCalls.length === 0 ? 0 : Math.round((hits / toolCalls.length) * 1000) / 1000,
    legacy: {
      requests: stack.counters.legacyRequests,
      outcomes: stack.counters.legacyOutcomes,
      retries: stack.counters.retries,
    },
  };
}
