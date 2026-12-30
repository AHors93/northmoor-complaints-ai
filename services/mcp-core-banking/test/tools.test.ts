import { AppError } from '@northmoor/shared';
import type { ToolTokenClaims } from '@northmoor/tool-tokens';
import { describe, expect, it } from 'vitest';
import type { CoreBanking } from '../src/domain/records';
import { CaseCache } from '../src/domain/resilience';
import { callTool, maskAccount, TOOLS, type ToolDefinition } from '../src/domain/tools';
import { MemoryAudit } from './support';

const claims: ToolTokenClaims = {
  iss: 'northmoor-api',
  aud: 'northmoor-tools',
  sub: 'handler-1',
  scope: 'core_banking:read',
  case_id: 'NML-00001',
  account_number: '12345678',
  jti: 'j',
  iat: 0,
  exp: 300,
};
const own = { caseId: 'NML-00001', accountNumber: '12345678' };

const tool = (name: string): ToolDefinition => {
  const found = TOOLS.find((t) => t.name === name);
  if (!found) throw new Error(name);
  return found;
};

function setup(core: Partial<CoreBanking> = {}) {
  const calls: string[] = [];
  const fake: CoreBanking = {
    getCustomer: (account) => {
      calls.push(`customer:${account}`);
      return Promise.resolve({
        customerId: 'CUST-1',
        fullName: 'Ada Example',
        dateOfBirth: '1990-01-01',
        address: { line1: '1 Street', town: 'Leeds', postcode: 'LS1 1AA' },
        email: 'ada@example.org',
        phone: '0113 496 0000',
      });
    },
    getAccountSummary: () => Promise.reject(new Error('not used')),
    getTransactions: (account, range) => {
      calls.push(`transactions:${account}:${JSON.stringify(range)}`);
      return Promise.resolve({ accountNumber: account, transactions: [] });
    },
    getFeeHistory: (account) =>
      Promise.resolve({
        accountNumber: account,
        fees: [{ id: 'T1', date: '2025-01-01', type: 'missed_payment_fee', amountPence: 1200 }],
      }),
    ...core,
  };
  const audit = new MemoryAudit();
  let id = 0;
  const deps = {
    core: fake,
    cache: new CaseCache({ ttlMs: 60_000, maxCases: 10, now: () => 0 }),
    audit,
    now: () => new Date('2026-12-30T12:00:00Z'),
    newId: () => `audit-${++id}`,
  };
  const call = (name: string, input: object, as: ToolTokenClaims = claims) =>
    callTool(deps, { claims: as, traceId: 'trace-1' }, tool(name), input);
  return { call, calls, audit };
}

describe('calling a tool', () => {
  it('returns core banking data for the case on the token', async () => {
    const { call } = setup();
    await expect(call('get_fee_history', own)).resolves.toEqual({
      ok: true,
      output: {
        accountNumber: '12345678',
        fees: [{ id: 'T1', date: '2025-01-01', type: 'missed_payment_fee', amountPence: 1200 }],
      },
    });
  });

  it('audits a success with redacted input and counts, never the data', async () => {
    const { call, audit } = setup();
    await call('get_customer', own);
    expect(audit.events).toEqual([
      {
        type: 'tool_call',
        id: 'audit-1',
        caseId: 'NML-00001',
        traceId: 'trace-1',
        occurredAt: '2026-12-30T12:00:00.000Z',
        actor: { type: 'user', id: 'handler-1' },
        tool: 'get_customer',
        costUsd: 0,
        latencyMs: 0,
        redactedInput: { caseId: 'NML-00001', accountNumber: '****5678' },
        redactedOutput: { cached: false, records: 1 },
        status: 'success',
      },
    ]);
    expect(JSON.stringify(audit.events)).not.toContain('Ada');
  });

  it.each([
    [
      "another case's customer",
      { caseId: 'NML-00002', accountNumber: '87654321' },
      'TOOL_TOKEN_WRONG_CASE',
    ],
    [
      'another account on this case',
      { caseId: 'NML-00001', accountNumber: '87654321' },
      'TOOL_TOKEN_WRONG_ACCOUNT',
    ],
  ])('rejects and audits a request for %s without calling core banking', async (_, input, code) => {
    const { call, calls, audit } = setup();
    await expect(call('get_customer', input)).resolves.toMatchObject({ ok: false, code });
    expect(calls).toEqual([]);
    expect(audit.events).toEqual([
      expect.objectContaining({
        status: 'denied',
        // Recorded against the token's case, with what was asked for in the input.
        caseId: 'NML-00001',
        redactedInput: { caseId: input.caseId, accountNumber: maskAccount(input.accountNumber) },
        redactedOutput: { errorCode: code },
      }),
    ]);
  });

  it('answers a repeat call from the cache and audits it as cached', async () => {
    const { call, calls, audit } = setup();
    await call('get_customer', own);
    await call('get_customer', own);
    expect(calls).toHaveLength(1);
    expect(audit.events.map((e) => e.redactedOutput)).toEqual([
      { cached: false, records: 1 },
      { cached: true, records: 1 },
    ]);
  });

  it("never answers one case from another case's cached data", async () => {
    const { call, calls } = setup({
      getFeeHistory: (account) => {
        calls.push(`fees:${account}`);
        return Promise.resolve({ accountNumber: account, fees: [] });
      },
    });
    const caseB = { ...claims, case_id: 'NML-00002', account_number: '87654321' };
    await call('get_fee_history', own);
    const result = await call(
      'get_fee_history',
      { caseId: 'NML-00002', accountNumber: '87654321' },
      caseB,
    );
    expect(result).toMatchObject({ ok: true, output: { accountNumber: '87654321' } });
    expect(calls).toEqual(['fees:12345678', 'fees:87654321']);
  });

  it('caches transactions per date range', async () => {
    const { call, calls } = setup();
    await call('get_transactions', { ...own, fromDate: '2025-01-01' });
    await call('get_transactions', { ...own, fromDate: '2025-06-01' });
    await call('get_transactions', { ...own, fromDate: '2025-01-01' });
    expect(calls).toEqual([
      'transactions:12345678:{"from":"2025-01-01"}',
      'transactions:12345678:{"from":"2025-06-01"}',
    ]);
  });

  it('audits and returns a core banking failure by its code', async () => {
    const { call, audit } = setup({
      getCustomer: () =>
        Promise.reject(
          new AppError('Core banking has no such account', {
            code: 'CORE_BANKING_NOT_FOUND',
            retryable: false,
          }),
        ),
    });
    await expect(call('get_customer', own)).resolves.toMatchObject({
      ok: false,
      code: 'CORE_BANKING_NOT_FOUND',
      message: 'Core banking has no such account',
    });
    expect(audit.events[0]).toMatchObject({
      status: 'error',
      redactedOutput: { errorCode: 'CORE_BANKING_NOT_FOUND' },
    });
  });

  it('hides the message of an unexpected error', async () => {
    const { call } = setup({
      getCustomer: () => Promise.reject(new Error('Ada Example broke it')),
    });
    await expect(call('get_customer', own)).resolves.toMatchObject({
      ok: false,
      code: 'INTERNAL_ERROR',
      message: 'Unexpected error',
    });
  });

  it('fails the call when it cannot be audited', async () => {
    const { call, audit } = setup();
    audit.failWith = new AppError('Audit event could not be written', {
      code: 'AUDIT_WRITE_FAILED',
      retryable: true,
    });
    await expect(call('get_customer', own)).rejects.toMatchObject({ code: 'AUDIT_WRITE_FAILED' });
  });

  it.each([
    { caseId: 'NML-00001' },
    { ...own, accountNumber: '1234' },
    { ...own, fromDate: '01/01/2025' },
  ])('rejects malformed input %o', async (input) => {
    const { call } = setup();
    await expect(call('get_transactions', input)).rejects.toThrow();
  });
});

describe('the tool list', () => {
  it('has exactly the four read tools', () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      'get_customer',
      'get_account_summary',
      'get_transactions',
      'get_fee_history',
    ]);
  });
});
