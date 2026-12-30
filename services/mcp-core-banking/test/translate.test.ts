import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadLedger } from '@northmoor/mock-core-banking/dataset';
import { describe, expect, it } from 'vitest';
import { SoapTransport, type Operation } from '../src/adapters/soap-transport';
import {
  isoDate,
  pence,
  toAccountSummary,
  toCustomer,
  toFeeHistory,
  toTransactionList,
} from '../src/domain/translate';
import { mockFetch, SAMPLE } from './support';

const invalid: unknown = expect.objectContaining({
  code: 'CORE_BANKING_RESPONSE_INVALID',
  retryable: false,
});

describe('legacy values', () => {
  it('reads YYYYMMDD dates', () => {
    expect(isoDate('20250801')).toBe('2025-08-01');
  });

  it.each(['20250230', '20251301', '2025080'])('refuses the impossible date %s', (value) => {
    expect(() => isoDate(value)).toThrowError(invalid);
  });

  it.each([
    ['1234.56', 'D', 123_456],
    ['41.67', 'C', -4_167],
    ['0.05', 'D', 5],
    // Floating point would give 1004.9999…
    ['10.05', 'D', 1_005],
    ['0.00', 'C', -0],
  ] as const)('reads %s %s as %i pence', (amount, flag, expected) => {
    expect(pence(amount, flag)).toBe(expected);
  });
});

describe('legacy responses', () => {
  const posting = {
    TxnRef: 'T1',
    PostDate: '20250101',
    TxnCode: 'MPF',
    Amount: '12.00',
    DrCr: 'D',
  };

  it('reads a single repeated element as a list of one', () => {
    expect(toFeeHistory('12345678', { Fees: { Fee: posting } })).toEqual({
      accountNumber: '12345678',
      fees: [{ id: 'T1', date: '2025-01-01', type: 'missed_payment_fee', amountPence: 1200 }],
    });
  });

  it('reads an empty list element as no items', () => {
    expect(toTransactionList('12345678', { Transactions: '' })).toEqual({
      accountNumber: '12345678',
      transactions: [],
    });
  });

  it.each([
    ['an unknown product code', { Account: { ProductCode: 'MORTGAGE' } }],
    ['a missing field', { Customer: { FullName: 'A' } }],
    ['the wrong element', { Fees: {} }],
    ['nothing', undefined],
  ])('refuses %s', (_, body) => {
    expect(() => toAccountSummary(body)).toThrowError(invalid);
    expect(() => toCustomer(body)).toThrowError(invalid);
  });

  it('refuses an unknown transaction code', () => {
    expect(() =>
      toTransactionList('12345678', {
        Transactions: { Transaction: { ...posting, TxnCode: 'XXX' } },
      }),
    ).toThrowError(invalid);
  });
});

describe('the legacy contract, end to end', () => {
  // Every sample account, through the real mock's XML and back, must match the generator's data.
  const customers = JSON.parse(readFileSync(join(SAMPLE, 'customers.json'), 'utf8')) as {
    id: string;
    account: { accountNumber: string; arrearsStatus: string; openedOn: string };
  }[];
  const postings = readFileSync(join(SAMPLE, 'transactions.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { customerId: string; [key: string]: unknown });
  const store = loadLedger(SAMPLE);
  const transport = async () =>
    new SoapTransport({
      url: 'http://core-banking.test/CoreBanking',
      timeoutMs: 1000,
      fetch: mockFetch(await store),
    });
  const call = async (operation: Operation, accountNumber: string) =>
    (await transport()).invoke(operation, { AccountNumber: accountNumber });

  it.each(customers.map((c) => [c.id, c] as const))('round-trips %s', async (_, customer) => {
    const { accountNumber } = customer.account;
    const { account, ...person } = customer as unknown as {
      account: Record<string, unknown>;
      [key: string]: unknown;
    };
    expect(toCustomer(await call('GetCustomer', accountNumber))).toEqual({
      customerId: person['id'],
      fullName: person['fullName'],
      dateOfBirth: person['dateOfBirth'],
      address: person['address'],
      email: person['email'],
      phone: person['phone'],
    });
    expect(toAccountSummary(await call('GetAccountSummary', accountNumber))).toEqual(account);

    const own = postings
      .filter((p) => p.customerId === customer.id)
      .map((p) => Object.fromEntries(Object.entries(p).filter(([key]) => key !== 'customerId')));
    expect(
      toTransactionList(accountNumber, await call('GetTransactions', accountNumber)).transactions,
    ).toEqual(own);
    expect(toFeeHistory(accountNumber, await call('GetFeeHistory', accountNumber)).fees).toEqual(
      own.filter((p) => p['type'] === 'missed_payment_fee'),
    );
  });
});
