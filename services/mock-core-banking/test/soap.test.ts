import { describe, expect, it } from 'vitest';
import { faultEnvelope, parseRequest, responseEnvelope } from '../src/adapters/soap';
import { LegacyFault } from '../src/domain/operations';

const request = (body: string) =>
  `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cb="urn:northmoor:core-banking:v1"><soap:Body>${body}</soap:Body></soap:Envelope>`;

describe('reading a request', () => {
  it('reads the operation and its parameters as strings', () => {
    const xml = request(
      '<cb:GetTransactionsRequest><cb:AccountNumber>00012345</cb:AccountNumber><cb:FromDate>20250101</cb:FromDate></cb:GetTransactionsRequest>',
    );
    expect(parseRequest(xml)).toEqual({
      operation: 'GetTransactions',
      params: { AccountNumber: '00012345', FromDate: '20250101' },
    });
  });

  it('reads a request with no parameters', () => {
    expect(parseRequest(request('<cb:GetCustomerRequest/>'))).toEqual({
      operation: 'GetCustomer',
      params: {},
    });
  });

  it.each([
    ['an unknown operation', request('<cb:DeleteAccountRequest/>'), 'UNKNOWN_OPERATION'],
    [
      'two operations',
      request('<cb:GetCustomerRequest/><cb:GetFeeHistoryRequest/>'),
      'INVALID_REQUEST',
    ],
    ['a non-request element', request('<cb:GetCustomer/>'), 'INVALID_REQUEST'],
    ['malformed XML', '<soap:Envelope><soap:Body>', 'INVALID_REQUEST'],
    ['something that is not an envelope', '<html><body/></html>', 'INVALID_REQUEST'],
    [
      'nested parameters',
      request(
        '<cb:GetCustomerRequest><cb:AccountNumber><x>1</x></cb:AccountNumber></cb:GetCustomerRequest>',
      ),
      'INVALID_REQUEST',
    ],
  ])('faults for %s', (_, xml, errorCode) => {
    expect(() => parseRequest(xml)).toThrowError(expect.objectContaining({ errorCode }));
  });

  it('refuses a DTD, so entities are never expanded', () => {
    // Without the check, the entity would expand to a valid account number and the request succeed.
    const xml = request(
      '<cb:GetCustomerRequest><cb:AccountNumber>&a;</cb:AccountNumber></cb:GetCustomerRequest>',
    ).replace('?>', '?><!DOCTYPE x [<!ENTITY a "12345678">]>');
    expect(() => parseRequest(xml)).toThrowError(
      expect.objectContaining({ errorCode: 'INVALID_REQUEST' }),
    );
  });
});

describe('writing a response', () => {
  it('qualifies every element and repeats list items', () => {
    const xml = responseEnvelope('GetFeeHistory', {
      Fees: { Fee: [{ TxnRef: 'A' }, { TxnRef: 'B' }] },
    });
    expect(xml).toContain(
      '<cb:GetFeeHistoryResponse><cb:Fees><cb:Fee><cb:TxnRef>A</cb:TxnRef></cb:Fee><cb:Fee><cb:TxnRef>B</cb:TxnRef></cb:Fee></cb:Fees></cb:GetFeeHistoryResponse>',
    );
  });

  it('escapes text, so data cannot inject markup', () => {
    const xml = responseEnvelope('GetCustomer', {
      Customer: { FullName: "Ann <b>O'Neil</b> & Co" },
    });
    expect(xml).toContain('<cb:FullName>Ann &lt;b&gt;O&apos;Neil&lt;/b&gt; &amp; Co</cb:FullName>');
  });

  it('writes a SOAP 1.1 fault with the error code and retry hint', () => {
    const xml = faultEnvelope(new LegacyFault('RATE_LIMITED', 'Too many requests', 200));
    expect(xml).toContain('<faultcode>soap:Server</faultcode>');
    expect(xml).toContain('<faultstring>Too many requests</faultstring>');
    expect(xml).toContain(
      '<detail><cb:FaultDetail><cb:ErrorCode>RATE_LIMITED</cb:ErrorCode><cb:RetryAfterMs>200</cb:RetryAfterMs></cb:FaultDetail></detail>',
    );
  });

  it('marks caller mistakes as client faults', () => {
    expect(faultEnvelope(new LegacyFault('ACCOUNT_NOT_FOUND', 'No such account'))).toContain(
      '<faultcode>soap:Client</faultcode>',
    );
  });
});
