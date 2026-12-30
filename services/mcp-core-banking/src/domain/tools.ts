import { AppError, type AuditClient, type AuditEvent } from '@northmoor/shared';
import { accountNumberSchema, checkAccess, type ToolTokenClaims } from '@northmoor/tool-tokens';
import { z } from 'zod';
import {
  accountSummarySchema,
  customerRecordSchema,
  feeHistorySchema,
  transactionListSchema,
  type CoreBanking,
} from './records.ts';
import type { CaseCache } from './resilience.ts';

const caseInput = {
  caseId: z.string().min(1).describe('The case the token was issued for'),
  accountNumber: accountNumberSchema.describe("The case's 8-digit account number"),
};

const transactionsInput = z.object({
  ...caseInput,
  fromDate: z.iso.date().optional().describe('First posting date to include (YYYY-MM-DD)'),
  toDate: z.iso.date().optional().describe('Last posting date to include (YYYY-MM-DD)'),
});
/** Every tool's input is this or a subset of it. */
export type ToolInput = z.infer<typeof transactionsInput>;
const accountInput = z.object(caseInput);
const parseAccountInput = (raw: unknown): ToolInput => accountInput.parse(raw);

export interface ToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly input: z.ZodObject;
  readonly output: z.ZodObject;
  parseInput(raw: unknown): ToolInput;
  run(core: CoreBanking, input: ToolInput): Promise<Record<string, unknown>>;
  /** What the audit log keeps of the output: counts, never the customer's data. */
  summarise(output: Record<string, unknown>): Record<string, number>;
}

const listLength = (key: string) => (output: Record<string, unknown>) => {
  const value = output[key];
  return { records: Array.isArray(value) ? value.length : 0 };
};

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: 'get_customer',
    title: 'Get customer',
    description: "The case's customer: name, date of birth, address and contact details.",
    input: accountInput,
    parseInput: parseAccountInput,
    output: customerRecordSchema,
    run: (core, input) => core.getCustomer(input.accountNumber),
    summarise: () => ({ records: 1 }),
  },
  {
    name: 'get_account_summary',
    title: 'Get account summary',
    description:
      'The account: product, balance and arrears in pence, arrears status and opening date.',
    input: accountInput,
    parseInput: parseAccountInput,
    output: accountSummarySchema,
    run: (core, input) => core.getAccountSummary(input.accountNumber),
    summarise: () => ({ records: 1 }),
  },
  {
    name: 'get_transactions',
    title: 'Get transactions',
    description:
      'Postings on the account, oldest first, optionally between two dates. Positive amounts ' +
      'increase what the customer owes; payments are negative.',
    input: transactionsInput,
    parseInput: (raw) => transactionsInput.parse(raw),
    output: transactionListSchema,
    run: (core, input) =>
      core.getTransactions(input.accountNumber, {
        ...(input.fromDate !== undefined && { from: input.fromDate }),
        ...(input.toDate !== undefined && { to: input.toDate }),
      }),
    summarise: listLength('transactions'),
  },
  {
    name: 'get_fee_history',
    title: 'Get fee history',
    description: 'Missed payment fees charged to the account, oldest first.',
    input: accountInput,
    parseInput: parseAccountInput,
    output: feeHistorySchema,
    run: (core, input) => core.getFeeHistory(input.accountNumber),
    summarise: listLength('fees'),
  },
];

export interface ToolCallDeps {
  readonly core: CoreBanking;
  readonly cache: CaseCache;
  readonly audit: AuditClient;
  readonly now: () => Date;
  readonly newId: () => string;
}

export interface CallContext {
  /** Authenticated, but not yet checked against this call. */
  readonly claims: ToolTokenClaims;
  readonly traceId: string;
}

export type ToolOutcome =
  | { readonly ok: true; readonly output: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly cause?: unknown;
    };

/** Keeps the last four digits, which is enough to tell accounts apart in an audit review. */
export const maskAccount = (accountNumber: string): string => `****${accountNumber.slice(-4)}`;

/** Checks the token's case binding, answers from the cache or core banking, and audits the call. */
export async function callTool(
  deps: ToolCallDeps,
  context: CallContext,
  tool: ToolDefinition,
  raw: unknown,
): Promise<ToolOutcome> {
  const started = deps.now().getTime();
  const input = tool.parseInput(raw);
  const { caseId, accountNumber, ...rest } = input;
  const audit = (
    status: AuditEvent['status'],
    redactedOutput: Record<string, string | number | boolean>,
  ) =>
    deps.audit.record({
      type: 'tool_call',
      id: deps.newId(),
      // The case the token is for, which is the one being acted on, even when the request asks for
      // another.
      caseId: context.claims.case_id,
      traceId: context.traceId,
      occurredAt: deps.now().toISOString(),
      actor: { type: 'user', id: context.claims.sub },
      tool: tool.name,
      costUsd: 0,
      latencyMs: deps.now().getTime() - started,
      redactedInput: {
        caseId,
        accountNumber: maskAccount(accountNumber),
        ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
      },
      redactedOutput,
      status,
    });

  try {
    checkAccess(context.claims, { scope: 'core_banking:read', caseId, accountNumber });
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    await audit('denied', { errorCode: error.code });
    return { ok: false, code: error.code, message: 'The tool token does not allow this request' };
  }

  let result: { value: Record<string, unknown>; cached: boolean };
  try {
    // Partitioned by case, and keyed by account too, so no request can see another's entry.
    const key = `${tool.name}:${accountNumber}:${JSON.stringify(rest)}`;
    result = await deps.cache.get(caseId, key, () => tool.run(deps.core, input));
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
    await audit('error', { errorCode: code });
    return {
      ok: false,
      code,
      message: error instanceof AppError ? error.message : 'Unexpected error',
      cause: error,
    };
  }
  await audit('success', { cached: result.cached, ...tool.summarise(result.value) });
  return { ok: true, output: result.value };
}
