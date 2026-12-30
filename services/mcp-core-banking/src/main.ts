import { createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { AppError, createLogger, FileAuditClient, NO_CASE } from '@northmoor/shared';
import { createApp } from './adapters/app.ts';
import { MCP_PATH } from './adapters/mcp-server.ts';
import { loadMcpConfig } from './config.ts';

const config = loadMcpConfig(process.env);
const logger = createLogger({
  service: 'mcp-core-banking',
  context: { caseId: NO_CASE, traceId: 'startup' },
});

let pem: string;
try {
  pem = await readFile(config.publicKeyFile, 'utf8');
} catch (cause) {
  throw new AppError(
    `Can't read the tool token public key at ${config.publicKeyFile}: run \`pnpm core-banking:token\` once to create a local one`,
    { code: 'CONFIG_INVALID', retryable: false, cause },
  );
}

const server = createApp({
  coreBankingUrl: config.coreBankingUrl,
  issuer: config.issuer,
  audience: config.audience,
  keys: new Map([[config.keyId, createPublicKey(pem)]]),
  // Local only: deployed, this is the S3 Object Lock audit client.
  audit: new FileAuditClient(config.auditLogFile),
  loggerFor: (context) => createLogger({ service: 'mcp-core-banking', context }),
});
server.listen(config.port, config.host, () => {
  logger.info('MCP core banking server listening', {
    url: `http://${config.host}:${config.port}${MCP_PATH}`,
  });
});
