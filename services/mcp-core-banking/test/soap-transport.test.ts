import { describe, expect, it } from 'vitest';
import { SoapTransport } from '../src/adapters/soap-transport';

const envelope = (body: string) =>
  `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cb="urn:northmoor:core-banking:v1"><soap:Body>${body}</soap:Body></soap:Envelope>`;

const fault = (faultcode: string, errorCode: string, extra = '') =>
  envelope(
    `<soap:Fault><faultcode>${faultcode}</faultcode><faultstring>Customer Jane Doe not found</faultstring><detail><cb:FaultDetail><cb:ErrorCode>${errorCode}</cb:ErrorCode>${extra}</cb:FaultDetail></detail></soap:Fault>`,
  );

function transport(status: number, body: string, requests: Request[] = []) {
  return new SoapTransport({
    url: 'http://core-banking.test/CoreBanking',
    timeoutMs: 1000,
    fetch: (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(new Response(body, { status }));
    },
  });
}

const call = (t: SoapTransport) => t.invoke('GetCustomer', { AccountNumber: '00012345' });

describe('SOAP transport', () => {
  it('sends a document/literal request with the SOAPAction', async () => {
    const requests: Request[] = [];
    await call(
      transport(
        200,
        envelope('<cb:GetCustomerResponse><cb:Customer/></cb:GetCustomerResponse>'),
        requests,
      ),
    );
    const [request] = requests;
    expect(request?.headers.get('soapaction')).toBe('"urn:northmoor:core-banking:v1#GetCustomer"');
    expect(await request?.text()).toContain(
      '<cb:GetCustomerRequest><cb:AccountNumber>00012345</cb:AccountNumber></cb:GetCustomerRequest>',
    );
  });

  it("returns the response element's content with values as strings", async () => {
    const body = envelope(
      '<cb:GetCustomerResponse><cb:Customer><cb:CustomerId>007</cb:CustomerId></cb:Customer></cb:GetCustomerResponse>',
    );
    await expect(call(transport(200, body))).resolves.toEqual({ Customer: { CustomerId: '007' } });
  });

  it.each([
    [
      'a rate limit, with its retry hint',
      fault('soap:Server', 'RATE_LIMITED', '<cb:RetryAfterMs>200</cb:RetryAfterMs>'),
      { code: 'CORE_BANKING_RATE_LIMITED', retryable: true, retryAfterMs: 200 },
    ],
    [
      'an outage',
      fault('soap:Server', 'SYSTEM_UNAVAILABLE'),
      { code: 'CORE_BANKING_UNAVAILABLE', retryable: true },
    ],
    [
      'an unknown account',
      fault('soap:Client', 'ACCOUNT_NOT_FOUND'),
      { code: 'CORE_BANKING_NOT_FOUND', retryable: false },
    ],
    [
      'an unknown server fault',
      fault('soap:Server', 'DISK_FULL'),
      { code: 'CORE_BANKING_UNAVAILABLE', retryable: true },
    ],
    [
      'an unknown client fault',
      fault('soap:Client', 'BAD_THING'),
      { code: 'CORE_BANKING_REJECTED', retryable: false },
    ],
  ])('maps %s', async (_, body, expected) => {
    await expect(call(transport(500, body))).rejects.toMatchObject(expected);
  });

  it("doesn't repeat the legacy fault text, which can contain customer data", async () => {
    const error: unknown = await call(
      transport(500, fault('soap:Client', 'ACCOUNT_NOT_FOUND')),
    ).catch((e: unknown) => e);
    expect((error as Error).message).not.toContain('Jane');
  });

  it('treats a gateway error page as an outage', async () => {
    await expect(call(transport(502, '<html>Bad gateway</html>'))).rejects.toMatchObject({
      code: 'CORE_BANKING_UNAVAILABLE',
      retryable: true,
    });
  });

  it.each([
    ['a body that is not SOAP', 200, '{"ok":true}'],
    ['a response for another operation', 200, envelope('<cb:GetFeeHistoryResponse/>')],
    [
      'a DTD',
      200,
      envelope(
        '<cb:GetCustomerResponse><cb:Customer><cb:CustomerId>&a;</cb:CustomerId></cb:Customer></cb:GetCustomerResponse>',
      ).replace('?>', '?><!DOCTYPE x [<!ENTITY a "CUST-1">]>'),
    ],
  ])('refuses %s', async (_, status, body) => {
    await expect(call(transport(status, body))).rejects.toMatchObject({
      code: 'CORE_BANKING_RESPONSE_INVALID',
      retryable: false,
    });
  });

  it('times out a request that takes too long', async () => {
    const slow = new SoapTransport({
      url: 'http://core-banking.test/CoreBanking',
      timeoutMs: 20,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    });
    await expect(call(slow)).rejects.toMatchObject({
      code: 'CORE_BANKING_TIMEOUT',
      retryable: true,
    });
  });

  it('treats a network failure as an outage', async () => {
    const down = new SoapTransport({
      url: 'http://core-banking.test/CoreBanking',
      timeoutMs: 1000,
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });
    await expect(call(down)).rejects.toMatchObject({
      code: 'CORE_BANKING_UNAVAILABLE',
      retryable: true,
    });
  });
});
