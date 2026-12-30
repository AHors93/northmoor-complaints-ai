import { AppError, type Citation, type Identity } from '@northmoor/shared';
import type { Embedder } from './embedder.ts';
import { termCoverage } from './text.ts';

export interface Candidate {
  readonly citation: Citation;
  readonly ordinal: number;
  readonly content: string;
  /** Cosine similarity to the question, from -1 to 1. Text matches carry it too. */
  readonly similarity: number;
}

export interface CandidateQuery {
  readonly question: string;
  readonly embedding: readonly number[];
  readonly embeddingModel: string;
  /** Documents effective after this date are ignored; superseded versions always are. */
  readonly asOf: string;
  readonly limit: number;
}

/** Reads candidates as the given identity. The store enforces access; the domain never filters. */
export interface PolicyStore {
  candidates(
    identity: Identity,
    query: CandidateQuery,
  ): Promise<{ readonly vector: readonly Candidate[]; readonly text: readonly Candidate[] }>;
}

export interface SearchResult extends Candidate {
  /** Reciprocal rank fusion score. Only meaningful for ordering. */
  readonly score: number;
}

export interface Evidence {
  /** Best cosine similarity among the top results, or null when nothing was found. */
  readonly bestSimilarity: number | null;
  /** Best share of the question's terms found in one of the top results. */
  readonly bestCoverage: number;
}

export type SearchOutcome =
  | {
      readonly status: 'found';
      readonly results: readonly SearchResult[];
      readonly evidence: Evidence;
    }
  | { readonly status: 'insufficient_evidence'; readonly evidence: Evidence };

/** The usual constant for reciprocal rank fusion: it damps the gap between first and second. */
export const RRF_K = 60;

const keyOf = (c: Candidate) => `${c.citation.docId}\u0000${c.citation.version}\u0000${c.ordinal}`;

/** Reciprocal rank fusion: each list adds 1 / (k + rank) for every candidate it ranked. */
export function fuseRankings(
  lists: readonly (readonly Candidate[])[],
  k: number = RRF_K,
): SearchResult[] {
  const fused = new Map<string, SearchResult>();
  for (const list of lists) {
    list.forEach((candidate, i) => {
      const key = keyOf(candidate);
      const score = (fused.get(key)?.score ?? 0) + 1 / (k + i + 1);
      fused.set(key, { ...candidate, score });
    });
  }
  return [...fused.values()].sort(
    (a, b) => b.score - a.score || b.similarity - a.similarity || keyOf(a).localeCompare(keyOf(b)),
  );
}

export interface SearchOptions {
  readonly topK: number;
  /**
   * The evidence floor. Both must be met, or the search abstains. Coverage is lexical, so it
   * works for any embedder; the similarity floor has to be calibrated for each embedding model.
   */
  readonly minCoverage: number;
  readonly minSimilarity: number;
  readonly asOf: string;
  /** How many candidates each retriever returns before fusion. */
  readonly candidatesPerRetriever?: number;
}

export interface SearchDeps {
  readonly embedder: Embedder;
  readonly store: PolicyStore;
}

/** Hybrid search over the policies this identity may read, with citations, or an abstention. */
export async function searchPolicies(
  deps: SearchDeps,
  identity: Identity,
  question: string,
  options: SearchOptions,
): Promise<SearchOutcome> {
  if (!identity.scopes.includes('cases:read')) {
    throw new AppError('This user may not search case guidance', {
      code: 'FORBIDDEN',
      retryable: false,
    });
  }
  const [embedding] = await deps.embedder.embed([question]);
  if (!embedding) {
    throw new AppError('The embedder returned no vector', {
      code: 'EMBEDDING_INVALID',
      retryable: false,
    });
  }
  const { vector, text } = await deps.store.candidates(identity, {
    question,
    embedding,
    embeddingModel: deps.embedder.model,
    asOf: options.asOf,
    limit: options.candidatesPerRetriever ?? 20,
  });
  const results = fuseRankings([vector, text]).slice(0, options.topK);
  const evidence: Evidence = {
    bestSimilarity: results.length === 0 ? null : Math.max(...results.map((r) => r.similarity)),
    bestCoverage: Math.max(
      0,
      ...results.map((r) =>
        termCoverage(question, `${r.citation.title} ${r.citation.section} ${r.content}`),
      ),
    ),
  };
  if (
    evidence.bestSimilarity === null ||
    evidence.bestSimilarity < options.minSimilarity ||
    evidence.bestCoverage < options.minCoverage
  ) {
    return { status: 'insufficient_evidence', evidence };
  }
  return { status: 'found', results, evidence };
}
