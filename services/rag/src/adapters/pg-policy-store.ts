import type { Identity } from '@northmoor/shared';
import { z } from 'zod';
import type { Candidate, CandidateQuery, PolicyStore } from '../domain/search.ts';
import type { IdentitySession } from './pg-session.ts';

const rowSchema = z.object({
  doc_id: z.string(),
  version: z.string(),
  title: z.string(),
  section: z.string(),
  ordinal: z.number().int(),
  content: z.string(),
  similarity: z.number(),
});

const toCandidate = (raw: unknown): Candidate => {
  const r = rowSchema.parse(raw);
  return {
    citation: { docId: r.doc_id, title: r.title, version: r.version, section: r.section },
    ordinal: r.ordinal,
    content: r.content,
    similarity: r.similarity,
  };
};

// The newest version of each document that is in force on the date, among those this user may read.
const CURRENT = `
  current_docs AS (
    SELECT DISTINCT ON (id) id, version, title
    FROM rag.documents
    WHERE effective_date <= $1::date
    ORDER BY id, effective_date DESC, version DESC
  )`;

// pgvector's SIMD maths sums in a different order on x86 and ARM, so the last bits of a distance
// differ by CPU. Rounding to six places makes near-ties fall back to the stable doc id and ordinal
// order, so the same question ranks the same everywhere.
const DISTANCE = 'round((c.embedding <=> $2::vector)::numeric, 6)';

const COLUMNS = `c.doc_id, c.version, d.title, c.section, c.ordinal, c.content,
  (1 - ${DISTANCE})::float8 AS similarity`;

const VECTOR_SQL = `
  WITH ${CURRENT}
  SELECT ${COLUMNS}
  FROM rag.chunks c
  JOIN current_docs d ON d.id = c.doc_id AND d.version = c.version
  WHERE c.embedding_model = $3
  ORDER BY ${DISTANCE}, c.doc_id, c.ordinal
  LIMIT $4`;

// Any word of the question may match: plainto_tsquery ANDs the words, so swap AND for OR.
const TEXT_SQL = `
  WITH ${CURRENT},
  q AS (SELECT replace(plainto_tsquery('english', $5)::text, '&', '|')::tsquery AS query)
  SELECT ${COLUMNS}
  FROM rag.chunks c
  JOIN current_docs d ON d.id = c.doc_id AND d.version = c.version
  CROSS JOIN q
  WHERE c.embedding_model = $3 AND c.tsv @@ q.query
  ORDER BY round(ts_rank_cd(c.tsv, q.query)::numeric, 6) DESC, c.doc_id, c.ordinal
  LIMIT $4`;

export class PgPolicyStore implements PolicyStore {
  private readonly session: IdentitySession;

  constructor(session: IdentitySession) {
    this.session = session;
  }

  candidates(identity: Identity, query: CandidateQuery) {
    const vector = `[${query.embedding.join(',')}]`;
    const params = [query.asOf, vector, query.embeddingModel, query.limit];
    return this.session.run(identity, async (client) => {
      const byVector = await client.query(VECTOR_SQL, params);
      const byText = await client.query(TEXT_SQL, [...params, query.question]);
      return { vector: byVector.rows.map(toCandidate), text: byText.rows.map(toCandidate) };
    });
  }
}
