import { createHmac, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseIdentity,
  policyDocSchema,
  type Identity,
  type PolicyDoc,
  type Role,
} from '@northmoor/shared';
import pg from 'pg';
import { inject } from 'vitest';
import { identitySession } from '../../src/adapters/pg-session';

const SCOPES: Record<Role, string> = {
  case_handler: 'profile:read cases:read cases:draft',
  team_lead: 'profile:read cases:read cases:draft cases:approve',
  admin: 'profile:read config:read config:write',
};

/** Logs in the way the API does: from the claims of a verified Cognito access token. */
export function logIn(role: Role, team: string): Identity {
  return parseIdentity({
    sub: `${role}-${team}`,
    token_use: 'access',
    role,
    team,
    scope: `aws.cognito.signin.user.admin ${SCOPES[role]}`,
  });
}

export function appPool(): pg.Pool {
  return new pg.Pool({ connectionString: inject('appUrl'), max: 4 });
}

export const identityKey = () => Buffer.from(inject('identityKeyHex'), 'hex');

export const sessionFor = (pool: pg.Pool) => identitySession(pool, identityKey());

export function policyDocs(): PolicyDoc[] {
  const dir = join(inject('dataset'), 'policies');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => policyDocSchema.parse(JSON.parse(readFileSync(join(dir, f), 'utf8'))));
}

/** A token in the right format, signed with a key the database doesn't have. */
export function forgedToken(role: Role, team: string): string {
  const payload = Buffer.from(
    JSON.stringify({ sub: 'attacker', role, team, exp: Math.floor(Date.now() / 1000) + 300 }),
  );
  return `${payload.toString('hex')}.${createHmac('sha256', randomBytes(32)).update(payload).digest('hex')}`;
}
