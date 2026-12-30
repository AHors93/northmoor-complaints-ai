import { AppError } from '@northmoor/shared';
import { z } from 'zod';
import type {
  AccountSummary,
  CustomerRecord,
  FeeHistory,
  Transaction,
  TransactionList,
} from './records.ts';

/**
 * The legacy response bodies, as the SOAP adapter parses them (namespace prefixes removed, every
 * value a string). Validated here because the legacy system is outside our boundary.
 */
const legacyDate = z.string().regex(/^\d{8}$/);
const legacyAmount = z.string().regex(/^\d+\.\d{2}$/);
const drCr = z.enum(['D', 'C']);

const PRODUCTS = { PL: 'personal_loan', CF: 'car_finance' } as const;
const ARREARS = {
  UTD: 'up_to_date',
  M1: 'one_missed',
  M2: 'two_missed',
  M3: 'three_or_more_missed',
} as const;
const TXN_TYPES = {
  DRW: 'drawdown',
  INT: 'interest',
  PMT: 'payment',
  MPF: 'missed_payment_fee',
} as const;

const code = <T extends Record<string, string>>(codes: T) =>
  z.enum(Object.keys(codes) as [keyof T & string, ...(keyof T & string)[]]);

/** A repeated element is an object when there's one and an array when there are several. */
const list = <T extends z.ZodType>(item: T) =>
  z
    .union([z.array(item), item, z.literal('')])
    .optional()
    .transform((v): z.infer<T>[] =>
      v === undefined || v === '' ? [] : Array.isArray(v) ? v : [v],
    );

export const legacyCustomerSchema = z.object({
  Customer: z.object({
    CustomerId: z.string().min(1),
    FullName: z.string().min(1),
    BirthDate: legacyDate,
    Addr1: z.string().min(1),
    Addr2: z.string().min(1).optional(),
    Town: z.string().min(1),
    PostCode: z.string().min(1),
    Email: z.string().min(1),
    Phone: z.string().min(1),
  }),
});

export const legacyAccountSchema = z.object({
  Account: z.object({
    AccountNumber: z.string().regex(/^\d{8}$/),
    SortCode: z.string().regex(/^\d{6}$/),
    ProductCode: code(PRODUCTS),
    Balance: legacyAmount,
    BalanceDrCr: drCr,
    ArrearsBalance: legacyAmount,
    ArrearsStatusCode: code(ARREARS),
    OpenDate: legacyDate,
  }),
});

const legacyPostingSchema = z.object({
  TxnRef: z.string().min(1),
  PostDate: legacyDate,
  TxnCode: code(TXN_TYPES),
  Amount: legacyAmount,
  DrCr: drCr,
});
type LegacyPosting = z.infer<typeof legacyPostingSchema>;

export const legacyTransactionsSchema = z.object({
  Transactions: z.union([z.object({ Transaction: list(legacyPostingSchema) }), z.literal('')]),
});
export const legacyFeesSchema = z.object({
  Fees: z.union([z.object({ Fee: list(legacyPostingSchema) }), z.literal('')]),
});

/** 20250801 → 2025-08-01, refusing dates that don't exist. */
export function isoDate(legacy: string): string {
  const iso = `${legacy.slice(0, 4)}-${legacy.slice(4, 6)}-${legacy.slice(6, 8)}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) {
    throw unreadable();
  }
  return iso;
}

/** Unsigned pounds and a D/C flag → signed integer pence. Never via floating point. */
export function pence(amount: string, flag: 'D' | 'C'): number {
  const [pounds = '', fraction = ''] = amount.split('.');
  const value = Number(pounds) * 100 + Number(fraction);
  if (!Number.isSafeInteger(value)) throw unreadable();
  return flag === 'C' ? -value : value;
}

function unreadable(): AppError {
  // Not retryable: asking again would get the same answer.
  return new AppError('Core banking returned a response we cannot read', {
    code: 'CORE_BANKING_RESPONSE_INVALID',
    retryable: false,
  });
}

/** Parses an untrusted legacy body. The zod error isn't attached: it can quote customer data. */
export function parseLegacy<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw unreadable();
  return parsed.data;
}

export function toCustomer(body: unknown): CustomerRecord {
  const c = parseLegacy(legacyCustomerSchema, body).Customer;
  return {
    customerId: c.CustomerId,
    fullName: c.FullName,
    dateOfBirth: isoDate(c.BirthDate),
    address: {
      line1: c.Addr1,
      ...(c.Addr2 !== undefined && { line2: c.Addr2 }),
      town: c.Town,
      postcode: c.PostCode,
    },
    email: c.Email,
    phone: c.Phone,
  };
}

export function toAccountSummary(body: unknown): AccountSummary {
  const a = parseLegacy(legacyAccountSchema, body).Account;
  return {
    accountNumber: a.AccountNumber,
    sortCode: `${a.SortCode.slice(0, 2)}-${a.SortCode.slice(2, 4)}-${a.SortCode.slice(4)}`,
    product: PRODUCTS[a.ProductCode],
    balancePence: pence(a.Balance, a.BalanceDrCr),
    arrearsPence: pence(a.ArrearsBalance, 'D'),
    arrearsStatus: ARREARS[a.ArrearsStatusCode],
    openedOn: isoDate(a.OpenDate),
  };
}

const toTransaction = (p: LegacyPosting): Transaction => ({
  id: p.TxnRef,
  date: isoDate(p.PostDate),
  type: TXN_TYPES[p.TxnCode],
  amountPence: pence(p.Amount, p.DrCr),
});

export function toTransactionList(accountNumber: string, body: unknown): TransactionList {
  const { Transactions } = parseLegacy(legacyTransactionsSchema, body);
  return {
    accountNumber,
    transactions: Transactions === '' ? [] : Transactions.Transaction.map(toTransaction),
  };
}

export function toFeeHistory(accountNumber: string, body: unknown): FeeHistory {
  const { Fees } = parseLegacy(legacyFeesSchema, body);
  return { accountNumber, fees: Fees === '' ? [] : Fees.Fee.map(toTransaction) };
}
