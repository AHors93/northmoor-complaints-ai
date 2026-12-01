import { AppError, type Identity } from '@northmoor/shared';
import type { Pool, PoolClient } from 'pg';
import { signIdentity } from './identity-token.ts';

export interface IdentitySession {
  /** Runs `use` in a read-only transaction where row-level security sees this identity. */
  run<T>(identity: Identity, use: (client: PoolClient) => Promise<T>): Promise<T>;
}

/** Connects as the app role. Every query goes through a transaction that carries a signed identity. */
export function identitySession(pool: Pool, identityKey: Uint8Array): IdentitySession {
  return {
    async run(identity, use) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN READ ONLY');
        // is_local = true: the identity ends with the transaction, so a pooled connection can't leak it.
        await client.query("SELECT set_config('app.identity', $1, true)", [
          signIdentity(identity, identityKey),
        ]);
        // Keep scanning the vector index until enough rows pass the access policies.
        await client.query("SET LOCAL hnsw.iterative_scan = 'strict_order'");
        const result = await use(client);
        await client.query('COMMIT');
        return result;
      } catch (cause) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (cause instanceof AppError) throw cause;
        throw new AppError('A database query failed', {
          code: 'DATABASE_QUERY_FAILED',
          retryable: false,
          cause,
        });
      } finally {
        client.release();
      }
    },
  };
}
