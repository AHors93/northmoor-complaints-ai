import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { seededRandom } from '@northmoor/mock-core-banking/behaviour';
import { auditEventSchema, FileAuditClient } from '@northmoor/shared';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { DEFAULT_PROFILE, runLoad } from '../../scripts/load';
import { LEGACY_BEHAVIOUR, startStack, type CaseRef, type Stack } from '../../scripts/stack';

/** The mock and MCP server in this process, with the build plan's legacy behaviour. */
const auditFile = join(mkdtempSync(join(tmpdir(), 'northmoor-audit-')), 'audit.jsonl');
let stack: Stack;
beforeAll(async () => {
  stack = await startStack({
    datasetDir: inject('dataset'),
    audit: new FileAuditClient(auditFile),
  });
});
afterAll(() => stack.close());

async function connect(ref: CaseRef) {
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(stack.mcpUrl), {
      requestInit: { headers: { authorization: `Bearer ${await stack.mintToken(ref)}` } },
    }),
  );
  return client;
}

const auditLog = () =>
  readFileSync(auditFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => auditEventSchema.parse(JSON.parse(line)));

describe('the MCP server in front of the legacy system', () => {
  it('lists the four read tools and answers each with clean JSON', async () => {
    const [caseA] = stack.cases;
    if (!caseA) throw new Error('no cases');
    const client = await connect(caseA);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'get_account_summary',
      'get_customer',
      'get_fee_history',
      'get_transactions',
    ]);
    for (const tool of tools) {
      const result = await client.callTool({ name: tool.name, arguments: { ...caseA } });
      expect(result.isError, tool.name).toBeFalsy();
      expect(result.structuredContent, tool.name).toBeDefined();
    }
    const summary = await client.callTool({ name: 'get_account_summary', arguments: { ...caseA } });
    expect(summary.structuredContent).toMatchObject({ accountNumber: caseA.accountNumber });
    await client.close();
  });

  it("rejects case A's token asking for case B's customer, and audits it", async () => {
    const [caseA, caseB] = stack.cases;
    if (!caseA || !caseB) throw new Error('need two cases');
    const client = await connect(caseA);
    const result = await client.callTool({ name: 'get_customer', arguments: { ...caseB } });
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/^TOOL_TOKEN_WRONG_CASE:/) as unknown }],
    });
    // Asking for B's account under A's case id is refused too.
    const sneaky = await client.callTool({
      name: 'get_customer',
      arguments: { caseId: caseA.caseId, accountNumber: caseB.accountNumber },
    });
    expect(sneaky).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/^TOOL_TOKEN_WRONG_ACCOUNT:/) as unknown }],
    });
    await client.close();

    const denied = auditLog().filter((e) => e.status === 'denied');
    expect(denied).toEqual([
      expect.objectContaining({
        type: 'tool_call',
        tool: 'get_customer',
        caseId: caseA.caseId,
        redactedInput: {
          caseId: caseB.caseId,
          accountNumber: `****${caseB.accountNumber.slice(-4)}`,
        },
        redactedOutput: { errorCode: 'TOOL_TOKEN_WRONG_CASE' },
      }),
      expect.objectContaining({ redactedOutput: { errorCode: 'TOOL_TOKEN_WRONG_ACCOUNT' } }),
    ]);
    // The full account number never reaches the audit log.
    expect(readFileSync(auditFile, 'utf8')).not.toContain(caseB.accountNumber);
  });
});

describe('load at 20 requests a second', () => {
  const run = async (faultRate: number, slowRate: number, seed: number) => {
    const loadStack = await startStack({
      datasetDir: inject('dataset'),
      seed,
      behaviour: { ...LEGACY_BEHAVIOUR, faultRate, slowRate },
    });
    try {
      return await runLoad(loadStack, {
        ...DEFAULT_PROFILE,
        durationMs: 20_000,
        random: seededRandom(seed + 1),
      });
    } finally {
      await loadStack.close();
    }
  };

  it('reaches the caller without errors, at the legacy behaviour and at ten times its fault rate', async () => {
    const [normal, harsh] = await Promise.all([run(0.01, 0.02, 42), run(0.1, 0.05, 7)]);
    for (const report of [normal, harsh]) {
      expect(report.requests).toBe(400);
      expect(report.errorCodes).toEqual({});
      // Faults happened underneath and were retried away.
      expect(report.legacy.requests).toBeLessThan(report.requests / 4);
      expect(report.cacheHitRate).toBeGreaterThan(0.75);
    }
    const faults = harsh.legacy.outcomes['SYSTEM_UNAVAILABLE'] ?? 0;
    expect(faults).toBeGreaterThan(0);
    expect(harsh.legacy.retries['CORE_BANKING_UNAVAILABLE']).toBe(faults);
  }, 60_000);
});
