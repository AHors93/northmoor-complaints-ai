import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mintToolToken } from '@northmoor/api/mint-tool-token';
import { ToolTokenVerifier } from '@northmoor/tool-tokens';
import { afterAll, describe, expect, it } from 'vitest';
import { createMcpHttpServer } from '../src/adapters/mcp-server';
import type { CoreBanking } from '../src/domain/records';
import { CaseCache } from '../src/domain/resilience';
import { localSigner } from '../scripts/dev-tokens';
import { MemoryAudit, quietLogger } from './support';

const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const strangers = generateKeyPairSync('ec', { namedCurve: 'P-256' });

const core: CoreBanking = {
  getCustomer: () => Promise.reject(new Error('not used')),
  getAccountSummary: (accountNumber) =>
    Promise.resolve({
      accountNumber,
      sortCode: '12-34-56',
      product: 'car_finance',
      balancePence: 100,
      arrearsPence: 0,
      arrearsStatus: 'up_to_date',
      openedOn: '2025-01-01',
    }),
  getTransactions: () => Promise.reject(new Error('not used')),
  getFeeHistory: () => Promise.reject(new Error('not used')),
};

const audit = new MemoryAudit();
const server = createMcpHttpServer({
  core,
  cache: new CaseCache({ ttlMs: 1000, maxCases: 10, now: () => Date.now() }),
  audit,
  verifier: new ToolTokenVerifier({
    keys: new Map([['k1', keys.publicKey]]),
    issuer: 'northmoor-api',
    audience: 'northmoor-tools',
  }),
  loggerFor: quietLogger,
  now: () => new Date(),
  newId: () => crypto.randomUUID(),
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
afterAll(() => server.close());

const mint = (
  request: Parameters<typeof mintToolToken>[1] = {
    userId: 'handler-1',
    scope: 'core_banking:read',
    caseId: 'NML-00001',
    accountNumber: '12345678',
  },
  key = keys.privateKey,
) =>
  mintToolToken(
    {
      signer: localSigner(key, 'k1'),
      issuer: 'northmoor-api',
      audience: 'northmoor-tools',
      now: () => new Date(),
      newId: () => crypto.randomUUID(),
    },
    request,
  );

async function connect(token: string) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

const post = (headers: Record<string, string>) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

describe('MCP over Streamable HTTP', () => {
  it('lists the read tools with input and output schemas', async () => {
    const client = await connect(await mint());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'get_customer',
      'get_account_summary',
      'get_transactions',
      'get_fee_history',
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.required).toEqual(['caseId', 'accountNumber']);
      expect(tool.outputSchema).toBeDefined();
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
    await client.close();
  });

  it('returns structured JSON from a tool', async () => {
    const client = await connect(await mint());
    const result = await client.callTool({
      name: 'get_account_summary',
      arguments: { caseId: 'NML-00001', accountNumber: '12345678' },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      accountNumber: '12345678',
      product: 'car_finance',
    });
    await client.close();
  });

  it("returns a tool error for another case's customer", async () => {
    const client = await connect(await mint());
    const result = await client.callTool({
      name: 'get_account_summary',
      arguments: { caseId: 'NML-00002', accountNumber: '87654321' },
    });
    expect(result).toMatchObject({
      isError: true,
      content: [
        { type: 'text', text: expect.stringMatching(/^TOOL_TOKEN_WRONG_CASE:/) as unknown },
      ],
    });
    expect(audit.events.at(-1)).toMatchObject({ status: 'denied', caseId: 'NML-00001' });
    await client.close();
  });

  it('refuses a request with no token', async () => {
    const response = await post({});
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
  });

  it('refuses a token signed by an unknown key', async () => {
    expect(
      (await post({ authorization: `Bearer ${await mint(undefined, strangers.privateKey)}` }))
        .status,
    ).toBe(401);
  });

  it('refuses a token for another tool', async () => {
    const token = await mint({
      userId: 'handler-1',
      scope: 'policy_search:read',
      caseId: 'NML-00001',
    });
    const response = await post({ authorization: `Bearer ${token}` });
    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toContain('insufficient_scope');
  });

  it('only accepts POST, since it keeps no sessions', async () => {
    const response = await fetch(url, { headers: { authorization: `Bearer ${await mint()}` } });
    expect(response.status).toBe(405);
  });
});
