import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError } from '@northmoor/shared';
import { z } from 'zod';
import { LedgerStore, ledgerCustomerSchema, postingSchema } from '../domain/ledger.ts';

async function read(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (cause) {
    throw new AppError(`Can't read ${path}: run \`pnpm gen\` first`, {
      code: 'CORE_BANKING_DATA_MISSING',
      retryable: false,
      cause,
    });
  }
}

function invalid(file: string): AppError {
  // The zod error isn't attached: it quotes customer data.
  return new AppError(`${file} doesn't match the generator's format`, {
    code: 'CORE_BANKING_DATA_INVALID',
    retryable: false,
  });
}

/** Loads the generator's customers.json and transactions.jsonl from a dataset folder. */
export async function loadLedger(dir: string): Promise<LedgerStore> {
  const customers = z
    .array(ledgerCustomerSchema)
    .safeParse(JSON.parse(await read(join(dir, 'customers.json'))));
  if (!customers.success) throw invalid('customers.json');

  const lines = (await read(join(dir, 'transactions.jsonl'))).split('\n').filter(Boolean);
  const postings = z.array(postingSchema).safeParse(lines.map((l) => JSON.parse(l) as unknown));
  if (!postings.success) throw invalid('transactions.jsonl');

  return new LedgerStore(customers.data, postings.data);
}
