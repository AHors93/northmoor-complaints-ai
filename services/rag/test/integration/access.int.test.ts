import { signIdentity } from '../../src/adapters/identity-token';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { PgCaseStore } from '../../src/adapters/pg-case-store';
import { PgPolicyStore } from '../../src/adapters/pg-policy-store';
import { HashingEmbedder } from '../../src/domain/embedder';
import { searchPolicies, type SearchOptions } from '../../src/domain/search';
import { appPool, forgedToken, identityKey, logIn, policyDocs, sessionFor } from './support';

const pool = appPool();
afterAll(() => pool.end());

const session = sessionFor(pool);
const deps = { embedder: new HashingEmbedder(), store: new PgPolicyStore(session) };
const options: SearchOptions = { topK: 5, minCoverage: 0, minSimilarity: 0, asOf: '2026-12-01' };
/** Postgres's invalid_authorization_specification, raised by app.current_identity(). */
const REFUSED_IDENTITY = { code: 'DATABASE_QUERY_FAILED', cause: { code: '28000' } };
const restricted = new Set(
  policyDocs()
    .filter((d) => d.accessLevel === 'team_lead')
    .map((d) => d.id),
);

describe('restricted documents', () => {
  const question = 'What are the fraud indicators?';

  it('are never returned to a case handler', async () => {
    const outcome = await searchPolicies(deps, logIn('case_handler', 'leeds'), question, options);
    const docIds = outcome.status === 'found' ? outcome.results.map((r) => r.citation.docId) : [];
    expect(restricted.size).toBe(3);
    expect(docIds.filter((id) => restricted.has(id))).toEqual([]);
  });

  it('are returned to a team lead for the same question', async () => {
    const outcome = await searchPolicies(deps, logIn('team_lead', 'leeds'), question, options);
    expect(outcome.status).toBe('found');
    if (outcome.status !== 'found') return;
    expect(outcome.results[0]?.citation).toMatchObject({
      docId: 'fraud-indicators',
      version: '1.0',
    });
  });

  it('stay invisible to a case handler running SQL by hand', async () => {
    const count = await session.run(logIn('case_handler', 'leeds'), async (client) => {
      const { rows } = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM rag.chunks c
         JOIN rag.documents d ON d.id = c.doc_id AND d.version = c.version
         WHERE d.access_level = 'team_lead'`,
      );
      return Number(rows[0]?.n);
    });
    expect(count).toBe(0);
  });

  it('are not searchable by an admin, who has no case access', async () => {
    await expect(
      searchPolicies(deps, logIn('admin', 'leeds'), question, options),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});

describe("another team's cases", () => {
  const cases = new PgCaseStore(session);

  it('are not listed for a case handler', async () => {
    const leeds = await cases.listCases(logIn('case_handler', 'leeds'));
    expect(leeds.length).toBeGreaterThan(200);
    expect(new Set(leeds.map((c) => c.team))).toEqual(new Set(['leeds']));
  });

  it('are not readable with hand-written SQL through the app role', async () => {
    const rows = await session.run(logIn('case_handler', 'leeds'), async (client) => {
      const result = await client.query<{ id: string }>(
        "SELECT id FROM rag.cases WHERE team = 'bristol'",
      );
      return result.rows;
    });
    expect(rows).toEqual([]);
  });

  it('are not readable by claiming another team in an unsigned setting', async () => {
    const attempt = session.run(logIn('case_handler', 'leeds'), async (client) => {
      const claim = Buffer.from(
        JSON.stringify({ role: 'case_handler', team: 'bristol', exp: 9e9 }),
      );
      await client.query("SELECT set_config('app.identity', $1, true)", [
        `${claim.toString('hex')}.`,
      ]);
      return client.query("SELECT id FROM rag.cases WHERE team = 'bristol'");
    });
    await expect(attempt).rejects.toMatchObject(REFUSED_IDENTITY);
  });

  it('are not readable with a token signed by another key', async () => {
    const attempt = session.run(logIn('case_handler', 'leeds'), async (client) => {
      await client.query("SELECT set_config('app.identity', $1, true)", [
        forgedToken('team_lead', 'bristol'),
      ]);
      return client.query('SELECT id FROM rag.cases');
    });
    await expect(attempt).rejects.toMatchObject(REFUSED_IDENTITY);
  });

  it('are not readable with an expired token', async () => {
    const expired = signIdentity(
      logIn('case_handler', 'bristol'),
      identityKey(),
      Date.now() - 3_600_000,
    );
    const attempt = session.run(logIn('case_handler', 'leeds'), async (client) => {
      await client.query("SELECT set_config('app.identity', $1, true)", [expired]);
      return client.query('SELECT id FROM rag.cases');
    });
    await expect(attempt).rejects.toMatchObject(REFUSED_IDENTITY);
  });

  it('are seen by a handler in that team', async () => {
    const bristol = await cases.listCases(logIn('case_handler', 'bristol'));
    expect(new Set(bristol.map((c) => c.team))).toEqual(new Set(['bristol']));
  });
});

describe('the app role', () => {
  const asApp = async <T>(use: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      return await use(client);
    } finally {
      client.release();
    }
  };

  it('sees no rows at all without an identity', async () => {
    const counts = await asApp(async (client) => {
      const { rows } = await client.query<{ docs: string; chunks: string; cases: string }>(
        `SELECT (SELECT count(*) FROM rag.documents) AS docs, (SELECT count(*) FROM rag.chunks) AS chunks,
                (SELECT count(*) FROM rag.cases) AS cases`,
      );
      return rows[0];
    });
    expect(counts).toEqual({ docs: '0', chunks: '0', cases: '0' });
  });

  it.each([
    ['read the signing key', 'SELECT key FROM app_private.identity_key'],
    ['become the owner role', 'SET ROLE northmoor'],
    ['change a case', "UPDATE rag.cases SET team = 'leeds'"],
    ['turn off row-level security', 'ALTER TABLE rag.cases DISABLE ROW LEVEL SECURITY'],
  ])('cannot %s', async (_, sql) => {
    await expect(asApp((client) => client.query(sql))).rejects.toThrow();
  });
});
