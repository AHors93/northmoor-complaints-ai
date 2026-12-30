import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createLogger } from '@northmoor/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { loadLedger } from '../src/adapters/dataset';
import { createCoreBankingServer, type ServerDeps } from '../src/adapters/server';
import { loadMockConfig } from '../src/config';

const SAMPLE = join(import.meta.dirname, '../../../data/generated/sample');
const store = await loadLedger(SAMPLE);
const [first] = JSON.parse(
  await import('node:fs/promises').then((fs) =>
    fs.readFile(join(SAMPLE, 'customers.json'), 'utf8'),
  ),
) as [{ account: { accountNumber: string } }];
const ACCOUNT = first.account.accountNumber;

const quiet = createLogger({
  service: 'test',
  context: { caseId: 'none', traceId: 'test' },
  write: () => undefined,
});
const calm = { rateLimitPerSecond: 5, slowRate: 0, slowMinMs: 0, slowMaxMs: 0, faultRate: 0 };

let close: (() => void) | undefined;
afterEach(() => close?.());

async function start(overrides: Partial<ServerDeps> = {}): Promise<string> {
  const server = createCoreBankingServer({
    store,
    behaviour: calm,
    random: () => 0.5,
    logger: quiet,
    ...overrides,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  close = () => server.close();
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/CoreBanking`;
}

const envelope = (operation: string, account = ACCOUNT) =>
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cb="urn:northmoor:core-banking:v1"><soap:Body><cb:${operation}Request><cb:AccountNumber>${account}</cb:AccountNumber></cb:${operation}Request></soap:Body></soap:Envelope>`;

const call = (url: string, body: string, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', body, headers: { 'content-type': 'text/xml', ...headers } });

describe('mock core banking server', () => {
  it('serves its WSDL', async () => {
    const response = await fetch(`${await start()}?wsdl`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<portType name="CoreBankingPort">');
  });

  it('answers an operation with a SOAP response', async () => {
    const response = await call(await start(), envelope('GetAccountSummary'), {
      SOAPAction: '"urn:northmoor:core-banking:v1#GetAccountSummary"',
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`<cb:AccountNumber>${ACCOUNT}</cb:AccountNumber>`);
  });

  it('faults with HTTP 500 and a retry hint once the rate limit is used up', async () => {
    const url = await start({ now: () => 0 });
    for (let i = 0; i < 5; i++) expect((await call(url, envelope('GetCustomer'))).status).toBe(200);
    const limited = await call(url, envelope('GetCustomer'));
    expect(limited.status).toBe(500);
    const body = await limited.text();
    expect(body).toContain('<cb:ErrorCode>RATE_LIMITED</cb:ErrorCode>');
    expect(body).toContain('<cb:RetryAfterMs>200</cb:RetryAfterMs>');
  });

  it('fails a request at random as a server fault', async () => {
    const url = await start({ behaviour: { ...calm, faultRate: 1 } });
    const response = await call(url, envelope('GetCustomer'));
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('<cb:ErrorCode>SYSTEM_UNAVAILABLE</cb:ErrorCode>');
  });

  it('delays a request chosen to be slow, then answers it', async () => {
    const delays: number[] = [];
    const url = await start({
      behaviour: { ...calm, slowRate: 1, slowMinMs: 2000, slowMaxMs: 5000 },
      sleep: (ms) => Promise.resolve(delays.push(ms)),
    });
    expect((await call(url, envelope('GetCustomer'))).status).toBe(200);
    expect(delays).toEqual([3500]);
  });

  it.each([
    ['an unknown account', envelope('GetCustomer', '00000000'), {}, 'ACCOUNT_NOT_FOUND'],
    [
      'a SOAPAction that does not match the body',
      envelope('GetCustomer'),
      { SOAPAction: 'urn:northmoor:core-banking:v1#GetFeeHistory' },
      'INVALID_REQUEST',
    ],
    ['a body over 64 KB', 'x'.repeat(70_000), {}, 'INVALID_REQUEST'],
  ])('faults as the client for %s', async (_, body, headers, code) => {
    const response = await call(await start(), body, headers);
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toContain('<faultcode>soap:Client</faultcode>');
    expect(text).toContain(`<cb:ErrorCode>${code}</cb:ErrorCode>`);
  });

  it('refuses other paths and methods', async () => {
    const url = await start();
    expect((await fetch(url.replace('/CoreBanking', '/admin'))).status).toBe(404);
    expect((await fetch(url, { method: 'DELETE' })).status).toBe(405);
  });
});

describe('mock config', () => {
  it('defaults to a legacy system that is rate limited, sometimes slow and sometimes failing', () => {
    expect(loadMockConfig({}).behaviour).toEqual({
      rateLimitPerSecond: 5,
      slowRate: 0.02,
      slowMinMs: 2000,
      slowMaxMs: 5000,
      faultRate: 0.01,
    });
  });

  it.each([
    { CORE_BANKING_FAULT_RATE: '2' },
    { CORE_BANKING_SLOW_MIN_MS: '6000' },
    { CORE_BANKING_SLOW_RATE: '0.6', CORE_BANKING_FAULT_RATE: '0.6' },
  ])('rejects %o', (env) => {
    expect(() => loadMockConfig(env)).toThrowError(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});

describe('loading the dataset', () => {
  it('loads every customer in the sample', () => {
    expect(store.size).toBe(20);
  });

  it('says to generate the data when it is missing', async () => {
    await expect(loadLedger('/nonexistent')).rejects.toMatchObject({
      code: 'CORE_BANKING_DATA_MISSING',
    });
  });
});
