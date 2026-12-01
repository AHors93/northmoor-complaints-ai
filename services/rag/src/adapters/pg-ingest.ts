import type { PolicyDoc } from '@northmoor/shared';
import type { ClientBase } from 'pg';
import type { Chunk } from '../domain/chunk.ts';
import type { CaseRecord } from '../domain/reconcile.ts';

async function inTransaction<T>(client: ClientBase, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/**
 * Replaces one document version and its chunks. Run as the owner role: ingestion writes rows that
 * the app role isn't allowed to see. Running it twice gives the same result.
 */
export function writeDocument(
  client: ClientBase,
  doc: PolicyDoc,
  chunks: readonly Chunk[],
  embeddings: readonly (readonly number[])[],
  embeddingModel: string,
): Promise<void> {
  return inTransaction(client, async () => {
    await client.query(
      `INSERT INTO rag.documents (id, version, title, effective_date, access_level)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id, version) DO UPDATE SET
         title = EXCLUDED.title, effective_date = EXCLUDED.effective_date, access_level = EXCLUDED.access_level`,
      [doc.id, doc.version, doc.title, doc.effectiveDate, doc.accessLevel],
    );
    await client.query('DELETE FROM rag.chunks WHERE doc_id = $1 AND version = $2', [
      doc.id,
      doc.version,
    ]);
    for (const [i, chunk] of chunks.entries()) {
      await client.query(
        `INSERT INTO rag.chunks (doc_id, version, ordinal, section, content, embedding_model, embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7::vector)`,
        [
          chunk.docId,
          chunk.version,
          chunk.ordinal,
          chunk.section,
          chunk.content,
          embeddingModel,
          `[${(embeddings[i] ?? []).join(',')}]`,
        ],
      );
    }
  });
}

/** Inserts or updates cases by reference. Run as the owner role. */
export function writeCases(client: ClientBase, cases: readonly CaseRecord[]): Promise<void> {
  return inTransaction(client, async () => {
    for (const c of cases) {
      await client.query(
        `INSERT INTO rag.cases (id, account_number, team, received_on, category, body,
           outcome, redress_pence, days_to_resolve, final_response)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (id) DO UPDATE SET
           account_number = EXCLUDED.account_number, team = EXCLUDED.team,
           received_on = EXCLUDED.received_on, category = EXCLUDED.category, body = EXCLUDED.body,
           outcome = EXCLUDED.outcome, redress_pence = EXCLUDED.redress_pence,
           days_to_resolve = EXCLUDED.days_to_resolve, final_response = EXCLUDED.final_response`,
        [
          c.id,
          c.accountNumber,
          c.team,
          c.receivedOn,
          c.category,
          c.body,
          c.resolution?.outcome ?? null,
          c.resolution?.redressPence ?? null,
          c.resolution?.daysToResolve ?? null,
          c.resolution?.finalResponse ?? null,
        ],
      );
    }
  });
}
