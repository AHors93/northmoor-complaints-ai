import { describe, expect, it } from 'vitest';
import { LedgerStore, type LedgerCustomer, type Posting } from '../src/domain/ledger';
import { legacyAmount, legacyDate, runOperation } from '../src/domain/operations';

const customer: LedgerCustomer = {
  id: 'CUST-00001',
  fullName: 'Ada Example',
  dateOfBirth: '1990-02-03',
  address: { line1: '1 Test Street', town: 'Leeds', postcode: 'LS1 1AA' },
  email: 'ada@example.org',
  phone: '0113 496 0000',
  account: {
    accountNumber: '12345678',
    sortCode: '12-34-56',
    product: 'car_finance',
    balancePence: 123_456,
    arrearsPence: 2_400,
    arrearsStatus: 'two_missed',
    openedOn: '2025-01-01',
  },
};

const post = (id: string, date: string, type: Posting['type'], amountPence: number): Posting => ({
  id,
  customerId: id.slice(0, 'CUST-00000'.length),
  date,
  type,
  amountPence,
});

// Deliberately out of order: the store sorts them.
const store = new LedgerStore(
  [customer],
  [
    post('CUST-00001-003', '2025-03-20', 'missed_payment_fee', 1_200),
    post('CUST-00001-001', '2025-01-01', 'drawdown', 1_000_000),
    post('CUST-00001-002', '2025-02-01', 'payment', -25_005),
    post('CUST-00002-001', '2025-01-01', 'drawdown', 5),
  ],
);

const run = (operation: Parameters<typeof runOperation>[1], params = {}) =>
  runOperation(store, operation, { AccountNumber: '12345678', ...params });

describe('legacy formats', () => {
  it('writes dates as YYYYMMDD', () => {
    expect(legacyDate('2025-08-01')).toBe('20250801');
  });

  it.each([
    [123_456, { amount: '1234.56', drCr: 'D' }],
    [-4_167, { amount: '41.67', drCr: 'C' }],
    [5, { amount: '0.05', drCr: 'D' }],
    [0, { amount: '0.00', drCr: 'D' }],
  ])('writes %i pence as an unsigned amount with a debit or credit flag', (pence, expected) => {
    expect(legacyAmount(pence)).toEqual(expected);
  });
});

describe('core banking operations', () => {
  it("returns the account's customer", () => {
    expect(run('GetCustomer')).toEqual({
      Customer: {
        CustomerId: 'CUST-00001',
        FullName: 'Ada Example',
        BirthDate: '19900203',
        Addr1: '1 Test Street',
        Town: 'Leeds',
        PostCode: 'LS1 1AA',
        Email: 'ada@example.org',
        Phone: '0113 496 0000',
      },
    });
  });

  it('returns the account summary in legacy codes', () => {
    expect(run('GetAccountSummary')).toEqual({
      Account: {
        AccountNumber: '12345678',
        SortCode: '123456',
        ProductCode: 'CF',
        Balance: '1234.56',
        BalanceDrCr: 'D',
        ArrearsBalance: '24.00',
        ArrearsStatusCode: 'M2',
        OpenDate: '20250101',
      },
    });
  });

  it("returns only the account's own transactions, oldest first", () => {
    expect(run('GetTransactions')).toEqual({
      Transactions: {
        Transaction: [
          {
            TxnRef: 'CUST-00001-001',
            PostDate: '20250101',
            TxnCode: 'DRW',
            Amount: '10000.00',
            DrCr: 'D',
          },
          {
            TxnRef: 'CUST-00001-002',
            PostDate: '20250201',
            TxnCode: 'PMT',
            Amount: '250.05',
            DrCr: 'C',
          },
          {
            TxnRef: 'CUST-00001-003',
            PostDate: '20250320',
            TxnCode: 'MPF',
            Amount: '12.00',
            DrCr: 'D',
          },
        ],
      },
    });
  });

  it('filters transactions to an inclusive date range', () => {
    const result = run('GetTransactions', { FromDate: '20250201', ToDate: '20250320' });
    expect(result).toMatchObject({
      Transactions: {
        Transaction: [{ TxnRef: 'CUST-00001-002' }, { TxnRef: 'CUST-00001-003' }],
      },
    });
  });

  it('treats an empty date as no limit', () => {
    const result = run('GetTransactions', { FromDate: '' });
    expect(result).toMatchObject({ Transactions: { Transaction: { length: 3 } } });
  });

  it('returns only missed payment fees as fee history', () => {
    expect(run('GetFeeHistory')).toEqual({
      Fees: {
        Fee: [
          {
            TxnRef: 'CUST-00001-003',
            PostDate: '20250320',
            TxnCode: 'MPF',
            Amount: '12.00',
            DrCr: 'D',
          },
        ],
      },
    });
  });

  it('faults for an unknown account', () => {
    expect(() => runOperation(store, 'GetCustomer', { AccountNumber: '99999999' })).toThrowError(
      expect.objectContaining({ errorCode: 'ACCOUNT_NOT_FOUND', faultCode: 'Client' }),
    );
  });

  it.each([{}, { AccountNumber: '1234' }, { AccountNumber: '1234567a' }])(
    'faults for a malformed account number %o',
    (params) => {
      expect(() => runOperation(store, 'GetCustomer', params)).toThrowError(
        expect.objectContaining({ errorCode: 'INVALID_REQUEST' }),
      );
    },
  );

  it('faults for a malformed date', () => {
    expect(() => run('GetTransactions', { FromDate: '2025-01-01' })).toThrowError(
      expect.objectContaining({ errorCode: 'INVALID_REQUEST' }),
    );
  });
});
