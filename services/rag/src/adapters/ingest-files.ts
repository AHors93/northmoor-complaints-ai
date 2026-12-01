import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { policyDocSchema } from '@northmoor/shared';
import type { ClientBase } from 'pg';
import { chunkByHeading } from '../domain/chunk.ts';
import type { Embedder } from '../domain/embedder.ts';
import { reconcileCases, type ReconciliationReport } from '../domain/reconcile.ts';
import { writeCases, writeDocument } from './pg-ingest.ts';
import { extractLines } from './pdf-text.ts';

/**
 * Ingests every `<name>.pdf` that has a `<name>.json` with its metadata next to it. A PDF without
 * metadata is skipped and reported, because its access level would otherwise be a guess.
 */
export async function ingestPolicies(
  client: ClientBase,
  embedder: Embedder,
  dir: string,
): Promise<{ ingested: string[]; skipped: string[] }> {
  const files = readdirSync(dir);
  const ingested: string[] = [];
  const skipped: string[] = [];
  for (const pdf of files.filter((f) => f.endsWith('.pdf')).sort()) {
    const name = pdf.slice(0, -'.pdf'.length);
    if (!files.includes(`${name}.json`)) {
      skipped.push(pdf);
      continue;
    }
    const doc = policyDocSchema.parse(JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')));
    const chunks = chunkByHeading(doc, await extractLines(readFileSync(join(dir, pdf))));
    // The title and heading give a short chunk the context it needs to match a question.
    const embeddings = await embedder.embed(
      chunks.map((c) => `${doc.title}\n${c.section}\n${c.content}`),
    );
    await writeDocument(client, doc, chunks, embeddings, embedder.model);
    ingested.push(`${doc.id}@${doc.version}`);
  }
  return { ingested, skipped };
}

export async function ingestCases(
  client: ClientBase,
  csvPath: string,
): Promise<ReconciliationReport> {
  const { cases, report } = reconcileCases(readFileSync(csvPath, 'utf8'));
  await writeCases(client, cases);
  return report;
}
