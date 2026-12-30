import { join } from 'node:path';
import { AppError } from '@northmoor/shared';
import { z } from 'zod';

const REPO = join(import.meta.dirname, '../../..');

const configSchema = z.object({
  MCP_PORT: z.coerce.number().int().min(0).max(65_535).default(8086),
  MCP_HOST: z.string().default('127.0.0.1'),
  CORE_BANKING_URL: z.url().default('http://127.0.0.1:8085/CoreBanking'),
  TOOL_TOKEN_ISSUER: z.string().min(1).default('northmoor-api'),
  TOOL_TOKEN_AUDIENCE: z.string().min(1).default('northmoor-tools'),
  /** PEM public key that verifies tool tokens. Locally, the dev key from `pnpm core-banking:token`. */
  TOOL_TOKEN_PUBLIC_KEY_FILE: z.string().default(join(REPO, '.local/tool-token-dev.pub.pem')),
  TOOL_TOKEN_KEY_ID: z.string().min(1).default('local-dev'),
  AUDIT_LOG_FILE: z.string().default(join(REPO, '.local/audit/mcp-core-banking.jsonl')),
});

/** Tuned for a legacy system allowing 5 requests a second that is sometimes slow for up to 5 s. */
export const RESILIENCE = {
  /** Below the legacy limit, to leave headroom for clock skew between us and it. */
  requestsPerSecond: 4,
  /** Longest a request waits for a slot before failing with CORE_BANKING_BUSY. */
  maxQueueWaitMs: 15_000,
  /** Longer than the slowest normal response. */
  attemptTimeoutMs: 6_000,
  maxAttempts: 5,
  baseDelayMs: 250,
  maxDelayMs: 4_000,
  breakerFailureThreshold: 5,
  breakerOpenMs: 10_000,
  /** As long as a tool token lives: a workflow step sees one consistent picture of the account. */
  cacheTtlMs: 300_000,
  cacheMaxCases: 500,
} as const;

export interface McpConfig {
  readonly port: number;
  readonly host: string;
  readonly coreBankingUrl: string;
  readonly issuer: string;
  readonly audience: string;
  readonly publicKeyFile: string;
  readonly keyId: string;
  readonly auditLogFile: string;
}

export function loadMcpConfig(env: Readonly<Record<string, string | undefined>>): McpConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    throw new AppError(
      `Invalid MCP config: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`,
      { code: 'CONFIG_INVALID', retryable: false },
    );
  }
  const c = parsed.data;
  return {
    port: c.MCP_PORT,
    host: c.MCP_HOST,
    coreBankingUrl: c.CORE_BANKING_URL,
    issuer: c.TOOL_TOKEN_ISSUER,
    audience: c.TOOL_TOKEN_AUDIENCE,
    publicKeyFile: c.TOOL_TOKEN_PUBLIC_KEY_FILE,
    keyId: c.TOOL_TOKEN_KEY_ID,
    auditLogFile: c.AUDIT_LOG_FILE,
  };
}
