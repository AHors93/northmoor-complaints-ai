import { customerSchema } from '@northmoor/shared';
import { z } from 'zod';

/** One customer as the generator writes customers.json: the shared shape plus ledger status. */
export const ledgerCustomerSchema = customerSchema.extend({
  account: customerSchema.shape.account.extend({
    arrearsStatus: z.enum(['up_to_date', 'one_missed', 'two_missed', 'three_or_more_missed']),
    openedOn: z.iso.date(),
  }),
});
export type LedgerCustomer = z.infer<typeof ledgerCustomerSchema>;

/** One line of transactions.jsonl. Positive amounts increase what the customer owes. */
export const postingSchema = z.object({
  id: z.string().min(1),
  customerId: z.string().min(1),
  date: z.iso.date(),
  type: z.enum(['drawdown', 'interest', 'payment', 'missed_payment_fee']),
  amountPence: z.int(),
});
export type Posting = z.infer<typeof postingSchema>;

export interface AccountRecord {
  readonly customer: LedgerCustomer;
  /** Oldest first. */
  readonly postings: readonly Posting[];
}

/** The core banking system's data, keyed by account number. */
export class LedgerStore {
  readonly #accounts: ReadonlyMap<string, AccountRecord>;

  constructor(customers: readonly LedgerCustomer[], postings: readonly Posting[]) {
    const byCustomer = new Map<string, Posting[]>();
    for (const posting of postings) {
      const list = byCustomer.get(posting.customerId) ?? [];
      list.push(posting);
      byCustomer.set(posting.customerId, list);
    }
    this.#accounts = new Map(
      customers.map((customer) => [
        customer.account.accountNumber,
        {
          customer,
          postings: (byCustomer.get(customer.id) ?? []).toSorted(
            (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
          ),
        },
      ]),
    );
  }

  get size(): number {
    return this.#accounts.size;
  }

  find(accountNumber: string): AccountRecord | undefined {
    return this.#accounts.get(accountNumber);
  }
}
