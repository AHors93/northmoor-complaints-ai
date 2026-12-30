import {
  createPrivateKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { mintToolToken, type TokenSigner } from '@northmoor/api/mint-tool-token';

export const DEV_KEY_ID = 'local-dev';
export const DEV_ISSUER = 'northmoor-api';
export const DEV_AUDIENCE = 'northmoor-tools';
const LOCAL = join(import.meta.dirname, '../../../.local');
export const DEV_PRIVATE_KEY_FILE = join(LOCAL, 'tool-token-dev.pem');
export const DEV_PUBLIC_KEY_FILE = join(LOCAL, 'tool-token-dev.pub.pem');

/** Stands in for the KMS signer locally: same ES256 signature format, a key on disk. */
export function localSigner(privateKey: KeyObject, keyId = DEV_KEY_ID): TokenSigner {
  return {
    keyId,
    sign: (message) =>
      Promise.resolve(sign('sha256', message, { key: privateKey, dsaEncoding: 'ieee-p1363' })),
  };
}

/** Creates the local signing key pair on first use. It's for local development only. */
export async function devPrivateKey(): Promise<KeyObject> {
  if (!existsSync(DEV_PRIVATE_KEY_FILE)) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    await mkdir(dirname(DEV_PRIVATE_KEY_FILE), { recursive: true });
    await writeFile(DEV_PRIVATE_KEY_FILE, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      mode: 0o600,
    });
    await chmod(DEV_PRIVATE_KEY_FILE, 0o600);
    await writeFile(DEV_PUBLIC_KEY_FILE, publicKey.export({ type: 'spki', format: 'pem' }));
  }
  return createPrivateKey(await readFile(DEV_PRIVATE_KEY_FILE, 'utf8'));
}

export interface DevTokenRequest {
  readonly caseId: string;
  readonly accountNumber: string;
  readonly userId?: string;
}

/** Mints a core_banking:read token through the API's real minting code. */
export function mintDevToken(signer: TokenSigner, request: DevTokenRequest): Promise<string> {
  return mintToolToken(
    {
      signer,
      issuer: DEV_ISSUER,
      audience: DEV_AUDIENCE,
      now: () => new Date(),
      newId: randomUUID,
    },
    {
      userId: request.userId ?? 'dev-user',
      scope: 'core_banking:read',
      caseId: request.caseId,
      accountNumber: request.accountNumber,
    },
  );
}
