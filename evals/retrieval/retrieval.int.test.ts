import { readFileSync } from 'node:fs';
import { evidenceFloor, loadRagConfig } from '@northmoor/rag/config';
import { HashingEmbedder } from '@northmoor/rag/embedder';
import { identitySession, PgPolicyStore } from '@northmoor/rag/postgres';
import pg from 'pg';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { evaluateRetrieval, REPORT } from './evaluate';

const pool = new pg.Pool({ connectionString: inject('appUrl') });
afterAll(() => pool.end());

describe('the retrieval eval', () => {
  it('matches the checked-in report, so the published numbers are the real ones', async () => {
    const embedder = new HashingEmbedder();
    const store = new PgPolicyStore(
      identitySession(pool, Buffer.from(inject('identityKeyHex'), 'hex')),
    );
    const { minCoverage, minSimilarity } = evidenceFloor(loadRagConfig({}), embedder.model);
    const report = await evaluateRetrieval({ embedder, store }, { minCoverage, minSimilarity });
    expect(report).toEqual(JSON.parse(readFileSync(REPORT, 'utf8')));
  });
});
