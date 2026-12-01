import type { TestProject } from 'vitest/node';
import { seededDatabase } from '../../scripts/local-db';
import { HashingEmbedder } from '../../src/domain/embedder';
import { fullDataset } from '../support/dataset';

export const TEST_DATABASE = 'northmoor_rag_test';

declare module 'vitest' {
  export interface ProvidedContext {
    appUrl: string;
    ownerUrl: string;
    identityKeyHex: string;
    dataset: string;
  }
}

/** Builds one fresh database with the full seeded dataset for every integration test file. */
export async function setup(project: TestProject): Promise<void> {
  const dataset = fullDataset();
  const db = await seededDatabase(TEST_DATABASE, new HashingEmbedder(), dataset);
  project.provide('appUrl', db.appUrl);
  project.provide('ownerUrl', db.ownerUrl);
  project.provide('identityKeyHex', db.identityKey.toString('hex'));
  project.provide('dataset', dataset);
}
