import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '@northmoor/shared';
import type { ClientBase } from 'pg';

export const MIGRATIONS = join(import.meta.dirname, '../../db/migrations');

/** Any 64-bit number unique to this runner, so two runs can't migrate at once. */
const LOCK_ID = 7_316_204_551;

/**
 * Applies new migrations in name order, each in its own transaction. Run it as the owner role.
 * An applied migration whose file has since changed is refused: add a new migration instead.
 */
export async function migrate(client: ClientBase, dir: string = MIGRATIONS): Promise<string[]> {
  const files = readdirSync(dir)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await client.query<{ name: string; sha256: string }>(
      'SELECT name, sha256 FROM public.schema_migrations',
    );
    const applied = new Map(rows.map((r) => [r.name, r.sha256]));
    const ran: string[] = [];
    for (const file of files) {
      const sql = readFileSync(join(dir, file), 'utf8');
      const sha256 = createHash('sha256').update(sql).digest('hex');
      const previous = applied.get(file);
      if (previous !== undefined) {
        if (previous !== sha256) {
          throw new AppError(`Migration ${file} changed after it was applied`, {
            code: 'MIGRATION_CHANGED',
            retryable: false,
          });
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO public.schema_migrations (name, sha256) VALUES ($1, $2)', [
          file,
          sha256,
        ]);
        await client.query('COMMIT');
      } catch (cause) {
        await client.query('ROLLBACK');
        throw new AppError(`Migration ${file} failed`, {
          code: 'MIGRATION_FAILED',
          retryable: false,
          cause,
        });
      }
      ran.push(file);
    }
    return ran;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
  }
}

/** Installs or replaces the key that identity tokens are signed with. */
export async function installIdentityKey(client: ClientBase, key: Uint8Array): Promise<void> {
  await client.query(
    `INSERT INTO app_private.identity_key (id, key) VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET key = EXCLUDED.key`,
    [Buffer.from(key)],
  );
}

/** Lets the app role log in with this password. For local and test databases. */
export async function enableAppLogin(client: ClientBase, password: string): Promise<void> {
  // ALTER ROLE can't take a bind parameter, so format() quotes the password as a literal.
  const { rows } = await client.query<{ sql: string }>(
    "SELECT format('ALTER ROLE northmoor_app LOGIN PASSWORD %L', $1::text) AS sql",
    [password],
  );
  const sql = rows[0]?.sql;
  if (!sql)
    throw new AppError('Could not build ALTER ROLE', { code: 'DB_SETUP_FAILED', retryable: false });
  await client.query(sql);
}
