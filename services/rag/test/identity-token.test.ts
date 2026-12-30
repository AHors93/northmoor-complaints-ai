import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { IDENTITY_TTL_SECONDS, signIdentity } from '../src/adapters/identity-token';

const key = Buffer.alloc(32, 7);
const identity = {
  userId: 'u-1',
  role: 'case_handler',
  team: 'leeds',
  scopes: ['cases:read'],
} as const;

describe('identity tokens for the database', () => {
  const now = Date.UTC(2026, 0, 1);
  const [payloadHex = '', signature] = signIdentity(identity, key, now).split('.');

  it('carry the user, role, team and a five-minute expiry', () => {
    expect(JSON.parse(Buffer.from(payloadHex, 'hex').toString('utf8'))).toEqual({
      sub: 'u-1',
      role: 'case_handler',
      team: 'leeds',
      exp: now / 1000 + IDENTITY_TTL_SECONDS,
    });
  });

  it('are signed with HMAC-SHA256 over the payload bytes', () => {
    expect(signature).toBe(
      createHmac('sha256', key).update(Buffer.from(payloadHex, 'hex')).digest('hex'),
    );
  });
});
