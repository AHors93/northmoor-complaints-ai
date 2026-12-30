import { createHmac } from 'node:crypto';
import type { Identity } from '@northmoor/shared';

/** Long enough for one request's queries, short enough that a leaked token is soon useless. */
export const IDENTITY_TTL_SECONDS = 300;

/**
 * Signs the identity the database's row-level security policies read. The format is
 * `hex(json).hex(hmac-sha256)`, which app.current_identity() checks in SQL.
 */
export function signIdentity(
  identity: Identity,
  key: Uint8Array,
  nowMs: number = Date.now(),
): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: identity.userId,
      role: identity.role,
      team: identity.team,
      exp: Math.floor(nowMs / 1000) + IDENTITY_TTL_SECONDS,
    }),
    'utf8',
  );
  const signature = createHmac('sha256', key).update(payload).digest('hex');
  return `${payload.toString('hex')}.${signature}`;
}
