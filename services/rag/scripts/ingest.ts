import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { HashingEmbedder } from '../src/domain/embedder.ts';
import { ingestDataset, setUpLocalDatabase } from './local-db.ts';

const GENERATED = join(import.meta.dirname, '../../../data/generated');
const { values } = parseArgs({ options: { data: { type: 'string', default: GENERATED } } });

/**
 * Loads the generated policies and complaints into the local dev database, using the local
 * embedder. Writes the reconciliation report next to the data (gitignored).
 */
const db = await setUpLocalDatabase('northmoor');
const result = await ingestDataset(db, new HashingEmbedder(), values.data);
const reports = join(values.data, 'reports');
mkdirSync(reports, { recursive: true });
writeFileSync(
  join(reports, 'reconciliation.json'),
  `${JSON.stringify(result.reconciliation, null, 2)}\n`,
);
const r = result.reconciliation;
process.stdout.write(
  [
    `Documents: ${result.documents.length} ingested, ${result.skipped.length} skipped (no metadata)`,
    `Cases: ${r.rowsIn} rows in, ${r.duplicatesRemoved.length} duplicates removed, ${r.casesOut} cases out`,
    `Conflicts: ${r.conflicts.length}, rejected rows: ${r.rejectedRows.length}, unparseable dates: ${r.unparseableDates.length}`,
    `Report: ${join(reports, 'reconciliation.json')}`,
    '',
  ].join('\n'),
);
