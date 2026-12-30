import { accountNumberSchema } from '@northmoor/tool-tokens';
import { z } from 'zod';

/** The clean JSON the tools return. Money is integer pence; dates are ISO. */

const isoDate = z.iso.date();

export const customerRecordSchema = z.object({
  customerId: z.string(),
  fullName: z.string(),
  dateOfBirth: isoDate,
  address: z.object({
    line1: z.string(),
    line2: z.string().optional(),
    town: z.string(),
    postcode: z.string(),
  }),
  email: z.string(),
  phone: z.string(),
});
export type CustomerRecord = z.infer<typeof customerRecordSchema>;

export const accountSummarySchema = z.object({
  accountNumber: accountNumberSchema,
  sortCode: z.string().regex(/^\d{2}-\d{2}-\d{2}$/),
  product: z.enum(['personal_loan', 'car_finance']),
  /** Positive: the customer owes this much. */
  balancePence: z.int(),
  arrearsPence: z.int().nonnegative(),
  arrearsStatus: z.enum(['up_to_date', 'one_missed', 'two_missed', 'three_or_more_missed']),
  openedOn: isoDate,
});
export type AccountSummary = z.infer<typeof accountSummarySchema>;

export const transactionSchema = z.object({
  id: z.string(),
  date: isoDate,
  type: z.enum(['drawdown', 'interest', 'payment', 'missed_payment_fee']),
  /** Positive increases what the customer owes; payments are negative. */
  amountPence: z.int(),
});
export type Transaction = z.infer<typeof transactionSchema>;

export const transactionListSchema = z.object({
  accountNumber: accountNumberSchema,
  transactions: z.array(transactionSchema),
});
export type TransactionList = z.infer<typeof transactionListSchema>;

export const feeHistorySchema = z.object({
  accountNumber: accountNumberSchema,
  fees: z.array(transactionSchema),
});
export type FeeHistory = z.infer<typeof feeHistorySchema>;

export interface DateRange {
  readonly from?: string;
  readonly to?: string;
}

/** The legacy system, behind a JSON port. Adapters throw AppErrors with CORE_BANKING_* codes. */
export interface CoreBanking {
  getCustomer(accountNumber: string): Promise<CustomerRecord>;
  getAccountSummary(accountNumber: string): Promise<AccountSummary>;
  getTransactions(accountNumber: string, range: DateRange): Promise<TransactionList>;
  getFeeHistory(accountNumber: string): Promise<FeeHistory>;
}
