import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evidenceFloor, loadRagConfig } from '@northmoor/rag/config';
import { HashingEmbedder } from '@northmoor/rag/embedder';
import { seededDatabase } from '@northmoor/rag/local-db';
import { identitySession, PgPolicyStore } from '@northmoor/rag/postgres';
import pg from 'pg';
import { evaluateRetrieval, REPORT } from './evaluate.ts';

/**
 * Regenerates report.json: the seeded dataset in a fresh database, searched with the local
 * embedder and the configured evidence floor. Needs the docker-compose Postgres.
 */
const dataset = mkdtempSync(join(tmpdir(), 'northmoor-eval-'));
try {
  execFileSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--disable-warning=ExperimentalWarning',
      join(import.meta.dirname, '../../data/generator/src/cli.ts'),
      '--out',
      dataset,
    ],
    { stdio: 'ignore' },
  );
  const embedder = new HashingEmbedder();
  const db = await seededDatabase('northmoor_eval', embedder, dataset);
  const pool = new pg.Pool({ connectionString: db.appUrl });
  try {
    const store = new PgPolicyStore(identitySession(pool, db.identityKey));
    const { minCoverage, minSimilarity } = evidenceFloor(loadRagConfig(), embedder.model);
    const report = await evaluateRetrieval({ embedder, store }, { minCoverage, minSimilarity });
    writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(report.summary, null, 2)}\n`);
  } finally {
    await pool.end();
  }
} finally {
  rmSync(dataset, { recursive: true, force: true });
}
