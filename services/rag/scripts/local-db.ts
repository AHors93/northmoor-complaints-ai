import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import type { Embedder } from '../src/domain/embedder.ts';
import type { ReconciliationReport } from '../src/domain/reconcile.ts';
import { ingestCases, ingestPolicies } from '../src/adapters/ingest-files.ts';
import { enableAppLogin, installIdentityKey, migrate } from '../src/adapters/migrate.ts';

const LOCAL = join(import.meta.dirname, '../../../.local');

/** Reads a local secret, creating it on first use. `.local/` is gitignored. */
function localSecret(name: string, bytes: number): Buffer {
  const path = join(LOCAL, name);
  if (!existsSync(path)) {
    mkdirSync(LOCAL, { recursive: true });
    writeFileSync(path, randomBytes(bytes).toString('hex'), { mode: 0o600 });
  }
  return Buffer.from(readFileSync(path, 'utf8').trim(), 'hex');
}

export interface LocalDatabase {
  readonly ownerUrl: string;
  readonly appUrl: string;
  readonly identityKey: Buffer;
}

/** The docker-compose owner role. Its password is the local-only one in docker-compose.yml. */
export function ownerUrl(database: string): string {
  const port = process.env['POSTGRES_PORT'] ?? '5433';
  return `postgres://northmoor:northmoor@127.0.0.1:${port}/${database}`;
}

/** Migrates a local database and sets up the app role's login and the identity key. */
export async function setUpLocalDatabase(database: string): Promise<LocalDatabase> {
  const identityKey = localSecret('rag-identity-key', 32);
  const appPassword = localSecret('rag-app-password', 24).toString('hex');
  const owner = new pg.Client({ connectionString: ownerUrl(database) });
  await owner.connect();
  try {
    await migrate(owner);
    await installIdentityKey(owner, identityKey);
    await enableAppLogin(owner, appPassword);
  } finally {
    await owner.end();
  }
  const port = process.env['POSTGRES_PORT'] ?? '5433';
  return {
    ownerUrl: ownerUrl(database),
    appUrl: `postgres://northmoor_app:${appPassword}@127.0.0.1:${port}/${database}`,
    identityKey,
  };
}

/** Drops and recreates a database, for tests. */
export async function recreateDatabase(database: string): Promise<void> {
  if (!/^[a-z_]+$/.test(database)) throw new RangeError('database name must be lower-case letters');
  const admin = new pg.Client({ connectionString: ownerUrl('northmoor') });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
}

/** Ingests a generated dataset folder as the owner role. */
export async function ingestDataset(
  db: LocalDatabase,
  embedder: Embedder,
  dataset: string,
): Promise<{ documents: string[]; skipped: string[]; reconciliation: ReconciliationReport }> {
  const owner = new pg.Client({ connectionString: db.ownerUrl });
  await owner.connect();
  try {
    const { ingested, skipped } = await ingestPolicies(owner, embedder, join(dataset, 'policies'));
    const reconciliation = await ingestCases(owner, join(dataset, 'complaints_export.csv'));
    // Fresh statistics, so the planner chooses the same plans as on a database that has been running.
    await owner.query('ANALYZE rag.documents, rag.chunks, rag.cases');
    return { documents: ingested, skipped, reconciliation };
  } finally {
    await owner.end();
  }
}

/** A fresh database holding the dataset: for tests and the eval, never the dev database. */
export async function seededDatabase(
  name: string,
  embedder: Embedder,
  dataset: string,
): Promise<LocalDatabase> {
  await recreateDatabase(name);
  const db = await setUpLocalDatabase(name);
  await ingestDataset(db, embedder, dataset);
  return db;
}
