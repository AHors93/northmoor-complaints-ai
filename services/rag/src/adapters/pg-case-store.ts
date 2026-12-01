import type { Identity } from '@northmoor/shared';
import { z } from 'zod';
import type { IdentitySession } from './pg-session.ts';

const summarySchema = z.object({
  id: z.string(),
  team: z.string(),
  category: z.string().nullable(),
});
export type CaseSummary = z.infer<typeof summarySchema>;

/** Case reads as a user. Row-level security decides which cases exist for them. */
export class PgCaseStore {
  private readonly session: IdentitySession;

  constructor(session: IdentitySession) {
    this.session = session;
  }

  listCases(identity: Identity): Promise<CaseSummary[]> {
    return this.session.run(identity, async (client) => {
      const { rows } = await client.query('SELECT id, team, category FROM rag.cases ORDER BY id');
      return rows.map((r) => summarySchema.parse(r));
    });
  }
}
