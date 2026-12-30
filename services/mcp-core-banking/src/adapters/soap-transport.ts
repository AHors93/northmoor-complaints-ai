import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import { CoreBankingError } from '../domain/resilience.ts';

export const NAMESPACE = 'urn:northmoor:core-banking:v1';
const SOAP_ENV = 'http://schemas.xmlsoap.org/soap/envelope/';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export type Operation = 'GetCustomer' | 'GetAccountSummary' | 'GetTransactions' | 'GetFeeHistory';

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  // Values stay strings: account numbers and dates must not become numbers.
  parseTagValue: false,
  trimValues: true,
});
const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: '@_' });

const faultSchema = z.object({
  faultcode: z.string(),
  detail: z
    .object({
      FaultDetail: z.object({
        ErrorCode: z.string(),
        RetryAfterMs: z.string().regex(/^\d+$/).optional(),
      }),
    })
    .optional(),
});

const envelopeSchema = z.object({
  Envelope: z.object({ Body: z.record(z.string(), z.unknown()) }),
});

export interface SoapTransportOptions {
  readonly url: string;
  readonly timeoutMs: number;
  readonly fetch?: typeof fetch;
}

const unavailable = (message: string, cause?: unknown) =>
  new CoreBankingError(message, { code: 'CORE_BANKING_UNAVAILABLE', retryable: true, cause });

const invalid = () =>
  new CoreBankingError('Core banking returned a response we cannot read', {
    code: 'CORE_BANKING_RESPONSE_INVALID',
    retryable: false,
  });

/** Maps a legacy fault to our error codes. Messages are ours: the legacy text isn't trusted. */
function fromFault(fault: z.infer<typeof faultSchema>): CoreBankingError {
  const detail = fault.detail?.FaultDetail;
  const retryAfter = detail?.RetryAfterMs;
  switch (detail?.ErrorCode) {
    case 'RATE_LIMITED':
      return new CoreBankingError('Core banking rate limit reached', {
        code: 'CORE_BANKING_RATE_LIMITED',
        retryable: true,
        ...(retryAfter !== undefined && { retryAfterMs: Number(retryAfter) }),
      });
    case 'ACCOUNT_NOT_FOUND':
      return new CoreBankingError('Core banking has no such account', {
        code: 'CORE_BANKING_NOT_FOUND',
        retryable: false,
      });
    case 'SYSTEM_UNAVAILABLE':
      return unavailable('Core banking is unavailable');
    default:
      // Unknown server faults may be transient; client faults mean our request was wrong.
      return fault.faultcode.endsWith('Server')
        ? unavailable('Core banking failed')
        : new CoreBankingError('Core banking refused the request', {
            code: 'CORE_BANKING_REJECTED',
            retryable: false,
          });
  }
}

/** One SOAP call, with no retries. Resolves to the response element's content. */
export class SoapTransport {
  readonly #options: SoapTransportOptions;

  constructor(options: SoapTransportOptions) {
    this.#options = options;
  }

  async invoke(operation: Operation, params: Readonly<Record<string, string>>): Promise<unknown> {
    const body = `<?xml version="1.0" encoding="UTF-8"?>${String(
      builder.build({
        'soap:Envelope': {
          '@_xmlns:soap': SOAP_ENV,
          '@_xmlns:cb': NAMESPACE,
          'soap:Body': {
            [`cb:${operation}Request`]: Object.fromEntries(
              Object.entries(params).map(([name, value]) => [`cb:${name}`, value]),
            ),
          },
        },
      }),
    )}`;

    const send = this.#options.fetch ?? fetch;
    let text: string;
    let status: number;
    try {
      const response = await send(this.#options.url, {
        method: 'POST',
        headers: {
          'content-type': 'text/xml; charset=utf-8',
          soapaction: `"${NAMESPACE}#${operation}"`,
        },
        body,
        signal: AbortSignal.timeout(this.#options.timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new CoreBankingError('Core banking did not answer in time', {
          code: 'CORE_BANKING_TIMEOUT',
          retryable: true,
        });
      }
      throw unavailable('Core banking could not be reached', error);
    }
    if (text.length > MAX_RESPONSE_BYTES || /<!DOCTYPE/i.test(text)) throw invalid();

    let parsed: unknown;
    try {
      parsed = parser.parse(text, true);
    } catch {
      // A gateway error page rather than SOAP: treat a 5xx as an outage.
      if (status >= 500) throw unavailable(`Core banking answered HTTP ${status}`);
      throw invalid();
    }
    const envelope = envelopeSchema.safeParse(parsed);
    if (!envelope.success) {
      if (status >= 500) throw unavailable(`Core banking answered HTTP ${status}`);
      throw invalid();
    }
    const content = envelope.data.Envelope.Body;
    if ('Fault' in content) {
      const fault = faultSchema.safeParse(content['Fault']);
      throw fault.success ? fromFault(fault.data) : unavailable('Core banking failed');
    }
    if (status !== 200 || !(`${operation}Response` in content)) throw invalid();
    return content[`${operation}Response`];
  }
}
