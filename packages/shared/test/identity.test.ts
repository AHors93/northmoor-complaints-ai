import { describe, expect, it } from 'vitest';
import { parseIdentity } from '../src/identity';

const claims = {
  sub: 'user-1',
  token_use: 'access',
  role: 'case_handler',
  team: 'leeds',
  scope: 'aws.cognito.signin.user.admin profile:read cases:read',
};

describe('identity from an access token', () => {
  it('returns the role, team and API scopes', () => {
    expect(parseIdentity(claims)).toEqual({
      userId: 'user-1',
      role: 'case_handler',
      team: 'leeds',
      scopes: ['profile:read', 'cases:read'],
    });
  });

  it.each([
    ['an ID token', { token_use: 'id' }],
    ['no role', { role: undefined }],
    ['an unknown role', { role: 'superuser' }],
    ['no team', { team: undefined }],
    ['a malformed team', { team: "leeds' OR 1=1" }],
    ['no scope', { scope: undefined }],
    ['no subject', { sub: '' }],
  ])('rejects %s', (_, overrides) => {
    expect(() => parseIdentity({ ...claims, ...overrides })).toThrow(
      expect.objectContaining({ code: 'ACCESS_TOKEN_INVALID' }),
    );
  });
});
