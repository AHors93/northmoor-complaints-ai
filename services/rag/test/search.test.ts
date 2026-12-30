import type { Identity } from '@northmoor/shared';
import { describe, expect, it } from 'vitest';
import { HashingEmbedder } from '../src/domain/embedder';
import {
  fuseRankings,
  searchPolicies,
  type Candidate,
  type PolicyStore,
  type SearchOptions,
} from '../src/domain/search';
import { termCoverage } from '../src/domain/text';

const candidate = (docId: string, content: string, similarity = 0.5): Candidate => ({
  citation: { docId, title: docId, version: '1.0', section: '1. Section' },
  ordinal: 0,
  content,
  similarity,
});

const handler: Identity = {
  userId: 'u',
  role: 'case_handler',
  team: 'leeds',
  scopes: ['cases:read'],
};
const options: SearchOptions = {
  topK: 2,
  minCoverage: 0.5,
  minSimilarity: 0.1,
  asOf: '2026-01-01',
};

const storeOf = (vector: Candidate[], text: Candidate[]) => {
  const calls: unknown[] = [];
  const store: PolicyStore = {
    candidates: (identity, query) => {
      calls.push({ identity, query });
      return Promise.resolve({ vector, text });
    },
  };
  return { store, calls };
};

const deps = (store: PolicyStore) => ({ embedder: new HashingEmbedder(), store });

describe('reciprocal rank fusion', () => {
  it('ranks a result found by both retrievers above one found by either alone', () => {
    const a = candidate('a', '');
    const b = candidate('b', '');
    const c = candidate('c', '');
    expect(
      fuseRankings([
        [a, b],
        [c, b],
      ]).map((r) => r.citation.docId),
    ).toEqual(['b', 'a', 'c']);
  });

  it('scores each list as 1 / (60 + rank)', () => {
    const [top] = fuseRankings([[candidate('a', '')], [candidate('a', '')]]);
    expect(top?.score).toBeCloseTo(2 / 61, 12);
  });

  it('breaks ties the same way every time', () => {
    const lists = [[candidate('b', '', 0.2)], [candidate('a', '', 0.2)]];
    expect(fuseRankings(lists).map((r) => r.citation.docId)).toEqual(['a', 'b']);
  });
});

describe('searching policies', () => {
  it('returns the top results with citations when the evidence is good enough', async () => {
    const { store } = storeOf(
      [candidate('fees', 'refund a missed payment fee', 0.4), candidate('other', 'unrelated', 0.2)],
      [candidate('fees', 'refund a missed payment fee', 0.4), candidate('third', 'x', 0.1)],
    );
    const outcome = await searchPolicies(
      deps(store),
      handler,
      'refund the missed payment fee',
      options,
    );
    expect(outcome.status).toBe('found');
    if (outcome.status !== 'found') return;
    expect(outcome.results.map((r) => r.citation.docId)).toEqual(['fees', 'other']);
    expect(outcome.evidence).toEqual({ bestSimilarity: 0.4, bestCoverage: 1 });
  });

  it('abstains when the results share too few of the question terms', async () => {
    const { store } = storeOf([candidate('a', 'arrears contact limits', 0.9)], []);
    const outcome = await searchPolicies(deps(store), handler, 'capital of France', options);
    expect(outcome).toEqual({
      status: 'insufficient_evidence',
      evidence: { bestSimilarity: 0.9, bestCoverage: 0 },
    });
  });

  it('abstains when the best similarity is under the floor', async () => {
    const { store } = storeOf([candidate('a', 'missed payment fee', 0.05)], []);
    const outcome = await searchPolicies(deps(store), handler, 'missed payment fee', options);
    expect(outcome.status).toBe('insufficient_evidence');
  });

  it('abstains when nothing is found', async () => {
    const { store } = storeOf([], []);
    const outcome = await searchPolicies(deps(store), handler, 'missed payment fee', options);
    expect(outcome).toEqual({
      status: 'insufficient_evidence',
      evidence: { bestSimilarity: null, bestCoverage: 0 },
    });
  });

  it('asks the store as the user, with the embedder model and date', async () => {
    const { store, calls } = storeOf([], []);
    await searchPolicies(deps(store), handler, 'fee', options);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      identity: handler,
      query: { question: 'fee', embeddingModel: 'local-hashing-v1', asOf: '2026-01-01' },
    });
  });

  it('refuses a user without case access before touching the store', async () => {
    const { store, calls } = storeOf([], []);
    const admin: Identity = { userId: 'a', role: 'admin', team: 'leeds', scopes: ['config:read'] };
    await expect(searchPolicies(deps(store), admin, 'fee', options)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(calls).toEqual([]);
  });
});

describe('term coverage', () => {
  it('is the share of question terms present, ignoring stopwords and word endings', () => {
    expect(termCoverage('What are the fees charged?', 'A fee is charged.')).toBe(1);
    expect(termCoverage('fees and arrears', 'A fee is charged.')).toBe(0.5);
  });

  it('is zero for a question with no terms', () => {
    expect(termCoverage('what is it', 'anything')).toBe(0);
  });
});
