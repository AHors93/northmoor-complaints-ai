import type { LedgerStore, Posting } from './ledger.ts';

export const OPERATIONS = [
  'GetCustomer',
  'GetAccountSummary',
  'GetTransactions',
  'GetFeeHistory',
] as const;
export type OperationName = (typeof OPERATIONS)[number];

export const isOperation = (name: string): name is OperationName =>
  (OPERATIONS as readonly string[]).includes(name);

export type FaultCode =
  | 'RATE_LIMITED'
  | 'SYSTEM_UNAVAILABLE'
  | 'ACCOUNT_NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'UNKNOWN_OPERATION';

/** A SOAP fault. Client faults are the caller's mistake; Server faults may succeed on retry. */
export class LegacyFault extends Error {
  readonly errorCode: FaultCode;
  readonly retryAfterMs: number | undefined;

  constructor(errorCode: FaultCode, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'LegacyFault';
    this.errorCode = errorCode;
    this.retryAfterMs = retryAfterMs;
  }

  get faultCode(): 'Client' | 'Server' {
    return this.errorCode === 'RATE_LIMITED' || this.errorCode === 'SYSTEM_UNAVAILABLE'
      ? 'Server'
      : 'Client';
  }
}

/** A response element's children, in the order the WSDL gives them. */
export type LegacyValue = string | LegacyElement | readonly LegacyElement[];
export interface LegacyElement {
  readonly [name: string]: LegacyValue;
}

/** 2025-08-01 → 20250801 */
export const legacyDate = (isoDate: string): string => isoDate.replaceAll('-', '');

/** Unsigned pounds with two decimals, and whether the customer owes more (D) or less (C). */
export function legacyAmount(pence: number): { amount: string; drCr: 'D' | 'C' } {
  const abs = Math.abs(pence);
  return {
    amount: `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`,
    drCr: pence < 0 ? 'C' : 'D',
  };
}

const PRODUCT_CODES = { personal_loan: 'PL', car_finance: 'CF' } as const;
const ARREARS_CODES = {
  up_to_date: 'UTD',
  one_missed: 'M1',
  two_missed: 'M2',
  three_or_more_missed: 'M3',
} as const;
const TXN_CODES = {
  drawdown: 'DRW',
  interest: 'INT',
  payment: 'PMT',
  missed_payment_fee: 'MPF',
} as const;

function posting(p: Posting): LegacyElement {
  const { amount, drCr } = legacyAmount(p.amountPence);
  return {
    TxnRef: p.id,
    PostDate: legacyDate(p.date),
    TxnCode: TXN_CODES[p.type],
    Amount: amount,
    DrCr: drCr,
  };
}

const LEGACY_DATE = /^\d{8}$/;

function dateParam(params: Readonly<Record<string, string>>, name: string): string | undefined {
  const value = params[name];
  if (value === undefined || value === '') return undefined;
  if (!LEGACY_DATE.test(value)) {
    throw new LegacyFault('INVALID_REQUEST', `${name} must be YYYYMMDD`);
  }
  return value;
}

/** Runs one operation. Returns the response element's content, or throws a LegacyFault. */
export function runOperation(
  store: LedgerStore,
  operation: OperationName,
  params: Readonly<Record<string, string>>,
): LegacyElement {
  const accountNumber = params['AccountNumber'] ?? '';
  if (!/^\d{8}$/.test(accountNumber)) {
    throw new LegacyFault('INVALID_REQUEST', 'AccountNumber must be 8 digits');
  }
  const record = store.find(accountNumber);
  if (!record) throw new LegacyFault('ACCOUNT_NOT_FOUND', 'No such account');
  const { customer, postings } = record;

  switch (operation) {
    case 'GetCustomer':
      return {
        Customer: {
          CustomerId: customer.id,
          FullName: customer.fullName,
          BirthDate: legacyDate(customer.dateOfBirth),
          Addr1: customer.address.line1,
          ...(customer.address.line2 !== undefined && { Addr2: customer.address.line2 }),
          Town: customer.address.town,
          PostCode: customer.address.postcode,
          Email: customer.email,
          Phone: customer.phone,
        },
      };
    case 'GetAccountSummary': {
      const { account } = customer;
      const balance = legacyAmount(account.balancePence);
      return {
        Account: {
          AccountNumber: account.accountNumber,
          SortCode: account.sortCode.replaceAll('-', ''),
          ProductCode: PRODUCT_CODES[account.product],
          Balance: balance.amount,
          BalanceDrCr: balance.drCr,
          ArrearsBalance: legacyAmount(account.arrearsPence).amount,
          ArrearsStatusCode: ARREARS_CODES[account.arrearsStatus],
          OpenDate: legacyDate(account.openedOn),
        },
      };
    }
    case 'GetTransactions': {
      const from = dateParam(params, 'FromDate');
      const to = dateParam(params, 'ToDate');
      const inRange = postings.filter((p) => {
        const date = legacyDate(p.date);
        return (from === undefined || date >= from) && (to === undefined || date <= to);
      });
      return { Transactions: { Transaction: inRange.map(posting) } };
    }
    case 'GetFeeHistory':
      return {
        Fees: { Fee: postings.filter((p) => p.type === 'missed_payment_fee').map(posting) },
      };
  }
}
