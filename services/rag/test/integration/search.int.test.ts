import { afterAll, describe, expect, it } from 'vitest';
import { evidenceFloor, loadRagConfig } from '../../src/config';
import { PgPolicyStore } from '../../src/adapters/pg-policy-store';
import { HashingEmbedder } from '../../src/domain/embedder';
import { searchPolicies } from '../../src/domain/search';
import { appPool, logIn, sessionFor } from './support';

const pool = appPool();
afterAll(() => pool.end());

const embedder = new HashingEmbedder();
const deps = { embedder, store: new PgPolicyStore(sessionFor(pool)) };
const floor = evidenceFloor(loadRagConfig({}), embedder.model);
const handler = logIn('case_handler', 'leeds');

const versionsFound = async (asOf: string) => {
  const outcome = await searchPolicies(deps, handler, 'missed payment fee goodwill refund', {
    ...floor,
    topK: 10,
    asOf,
  });
  if (outcome.status !== 'found') throw new Error('expected results');
  return [
    ...new Set(
      outcome.results
        .filter((r) => r.citation.docId === 'fee-waiver')
        .map((r) => r.citation.version),
    ),
  ];
};

describe('document versions', () => {
  it('cites only the version in force today', async () => {
    expect(await versionsFound('2026-12-01')).toEqual(['2.0']);
  });

  it('cites the earlier version for a date before the new one took effect', async () => {
    expect(await versionsFound('2025-06-30')).toEqual(['1.0']);
  });

  it('cites nothing from a document that was not yet in force', async () => {
    expect(await versionsFound('2023-03-31')).toEqual([]);
  });
});

describe('abstention', () => {
  it('returns insufficient evidence for a question no policy covers', async () => {
    const outcome = await searchPolicies(deps, handler, 'What is the capital of France?', {
      ...floor,
      asOf: '2026-12-01',
    });
    expect(outcome.status).toBe('insufficient_evidence');
  });

  it('cites a doc id, title, version and section for one it can answer', async () => {
    const outcome = await searchPolicies(deps, handler, 'When can a default notice be sent?', {
      ...floor,
      asOf: '2026-12-01',
    });
    expect(outcome.status).toBe('found');
    if (outcome.status !== 'found') return;
    expect(outcome.results[0]?.citation).toEqual({
      docId: 'arrears-handling',
      title: 'Arrears Handling Policy',
      version: '2.0',
      section: '3. Default notices',
    });
  });
});
