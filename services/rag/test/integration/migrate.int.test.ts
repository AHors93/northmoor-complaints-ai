import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { migrate, MIGRATIONS } from '../../src/adapters/migrate';

const owner = new pg.Client({ connectionString: inject('ownerUrl') });
beforeAll(() => owner.connect());
afterAll(() => owner.end());

describe('migrations', () => {
  it('apply nothing the second time', async () => {
    expect(await migrate(owner)).toEqual([]);
  });

  it('refuse to run when an applied migration has been edited', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'northmoor-migrations-'));
    cpSync(MIGRATIONS, dir, { recursive: true });
    const first = join(dir, '001_schema.sql');
    writeFileSync(first, `${readFileSync(first, 'utf8')}\n-- edited\n`);
    await expect(migrate(owner, dir)).rejects.toMatchObject({ code: 'MIGRATION_CHANGED' });
  });
});
