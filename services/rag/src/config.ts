import { AppError, baseConfigSchema, loadConfig } from '@northmoor/shared';
import { z } from 'zod';
import type { SearchOptions } from './domain/search.ts';

export const ragConfigSchema = baseConfigSchema.extend({
  RAG_TOP_K: z.coerce.number().int().min(1).max(20).default(5),
  /**
   * At least this share of the question's terms must appear in one result. Set from the retrieval
   * eval: answerable questions scored 0.43 or more, out-of-scope ones 0.25 or less.
   */
  RAG_MIN_COVERAGE: z.coerce.number().min(0).max(1).default(0.35),
  /** Overrides the calibrated similarity floor for the embedding model in use. */
  RAG_MIN_SIMILARITY: z.coerce.number().min(-1).max(1).optional(),
});
export type RagConfig = z.infer<typeof ragConfigSchema>;

/**
 * Similarity floors measured with the retrieval eval, per embedding model. The hashing embedder's
 * similarities overlap between answerable and out-of-scope questions, so it relies on coverage.
 */
export const CALIBRATED_MIN_SIMILARITY: Readonly<Record<string, number>> = {
  'local-hashing-v1': 0,
};

export const loadRagConfig = (env?: Record<string, string | undefined>): RagConfig =>
  loadConfig(ragConfigSchema, env);

/** The evidence floor for a model. A model nobody has calibrated must be configured explicitly. */
export function evidenceFloor(
  config: RagConfig,
  embeddingModel: string,
): Pick<SearchOptions, 'minCoverage' | 'minSimilarity' | 'topK'> {
  const minSimilarity = config.RAG_MIN_SIMILARITY ?? CALIBRATED_MIN_SIMILARITY[embeddingModel];
  if (minSimilarity === undefined) {
    throw new AppError(
      `No similarity floor is calibrated for ${embeddingModel}; set RAG_MIN_SIMILARITY`,
      {
        code: 'CONFIG_INVALID',
        retryable: false,
      },
    );
  }
  return { topK: config.RAG_TOP_K, minCoverage: config.RAG_MIN_COVERAGE, minSimilarity };
}
