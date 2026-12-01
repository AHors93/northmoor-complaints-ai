import { setUpLocalDatabase } from './local-db.ts';

/** Migrates the local dev database and sets up the app role. Safe to run again. */
await setUpLocalDatabase('northmoor');
process.stdout.write('Migrated the local northmoor database\n');
