import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const REPO = join(import.meta.dirname, '../../../..');
export const SAMPLE = join(REPO, 'data/generated/sample');

let full: string | undefined;

/** Writes the full seeded dataset to a temp folder once per test file. It takes about a second. */
export function fullDataset(): string {
  if (!full) {
    full = mkdtempSync(join(tmpdir(), 'northmoor-dataset-'));
    execFileSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--disable-warning=ExperimentalWarning',
        join(REPO, 'data/generator/src/cli.ts'),
        '--out',
        full,
      ],
      { stdio: 'ignore' },
    );
  }
  return full;
}
