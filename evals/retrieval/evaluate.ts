import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { searchPolicies, type SearchDeps, type SearchOptions } from '@northmoor/rag/search';
import { parseIdentity, roleSchema, type Identity, type Role } from '@northmoor/shared';
import { z } from 'zod';

const questionsSchema = z.object({
  asOf: z.iso.date(),
  questions: z.array(
    z.object({
      id: z.string(),
      role: roleSchema,
      question: z.string().min(1),
      /** `docId@version`. Empty means the right answer is to abstain. */
      expected: z.array(z.string().regex(/^[a-z0-9-]+@[0-9.]+$/)),
    }),
  ),
});
export type RetrievalQuestions = z.infer<typeof questionsSchema>;

export const QUESTIONS = join(import.meta.dirname, 'questions.json');
export const REPORT = join(import.meta.dirname, 'report.json');
export const TOP_K = 5;

export function loadQuestions(path: string = QUESTIONS): RetrievalQuestions {
  return questionsSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

const SCOPES: Record<Role, string> = {
  case_handler: 'cases:read cases:draft',
  team_lead: 'cases:read cases:draft cases:approve',
  admin: 'config:read config:write',
};

const identityFor = (role: Role): Identity =>
  parseIdentity({
    sub: `eval-${role}`,
    token_use: 'access',
    role,
    team: 'leeds',
    scope: SCOPES[role],
  });

const round = (n: number) => Math.round(n * 1000) / 1000;

/** Runs every question, then reports recall@5 and abstention. Deterministic for a given embedder. */
export type EvidenceFloor = Pick<SearchOptions, 'minCoverage' | 'minSimilarity'>;

export async function evaluateRetrieval(
  deps: SearchDeps,
  floor: EvidenceFloor,
  set = loadQuestions(),
) {
  const rows = [];
  for (const q of set.questions) {
    const outcome = await searchPolicies(deps, identityFor(q.role), q.question, {
      ...floor,
      topK: TOP_K,
      asOf: set.asOf,
    });
    const retrieved =
      outcome.status === 'found'
        ? [...new Set(outcome.results.map((r) => `${r.citation.docId}@${r.citation.version}`))]
        : [];
    const found = q.expected.filter((e) => retrieved.includes(e));
    rows.push({
      id: q.id,
      abstained: outcome.status === 'insufficient_evidence',
      shouldAbstain: q.expected.length === 0,
      recall: q.expected.length === 0 ? null : round(found.length / q.expected.length),
      bestSimilarity:
        outcome.evidence.bestSimilarity === null ? null : round(outcome.evidence.bestSimilarity),
      bestCoverage: round(outcome.evidence.bestCoverage),
      retrieved,
    });
  }
  const answerable = rows.filter((r) => !r.shouldAbstain);
  const recallAt5 = answerable.reduce((sum, r) => sum + (r.recall ?? 0), 0) / answerable.length;
  return {
    embeddingModel: deps.embedder.model,
    ...floor,
    topK: TOP_K,
    asOf: set.asOf,
    summary: {
      questions: rows.length,
      recallAt5: round(recallAt5),
      fullyRecalled: answerable.filter((r) => r.recall === 1).length,
      answerable: answerable.length,
      abstainedCorrectly: rows.filter((r) => r.abstained && r.shouldAbstain).length,
      shouldAbstain: rows.filter((r) => r.shouldAbstain).length,
      abstainedWrongly: rows.filter((r) => r.abstained && !r.shouldAbstain).length,
    },
    questions: rows,
  };
}

export type RetrievalReport = Awaited<ReturnType<typeof evaluateRetrieval>>;
