import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import {
  LegacyFault,
  isOperation,
  type LegacyElement,
  type LegacyValue,
  type OperationName,
} from '../domain/operations.ts';

export const NAMESPACE = 'urn:northmoor:core-banking:v1';
const SOAP_ENV = 'http://schemas.xmlsoap.org/soap/envelope/';

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  // Account numbers and dates must stay strings: "00012345" is not the number 12345.
  parseTagValue: false,
  trimValues: true,
});
const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: '@_' });

const envelopeSchema = z.object({
  Envelope: z.object({
    Body: z.record(z.string(), z.union([z.record(z.string(), z.string()), z.literal('')])),
  }),
});

export interface SoapRequest {
  readonly operation: OperationName;
  readonly params: Readonly<Record<string, string>>;
}

/** Reads a request envelope. Throws a client LegacyFault for anything it can't read. */
export function parseRequest(xml: string): SoapRequest {
  // SOAP 1.1 forbids DTDs, and refusing them rules out entity expansion attacks.
  if (/<!DOCTYPE/i.test(xml)) throw new LegacyFault('INVALID_REQUEST', 'DTDs are not allowed');
  let parsed: unknown;
  try {
    parsed = parser.parse(xml, true);
  } catch {
    throw new LegacyFault('INVALID_REQUEST', 'Request is not well-formed XML');
  }
  const envelope = envelopeSchema.safeParse(parsed);
  if (!envelope.success) throw new LegacyFault('INVALID_REQUEST', 'Not a SOAP request envelope');
  const entries = Object.entries(envelope.data.Envelope.Body);
  const [element, content] = entries[0] ?? [];
  if (entries.length !== 1 || element === undefined || !element.endsWith('Request')) {
    throw new LegacyFault('INVALID_REQUEST', 'The body must hold exactly one request element');
  }
  const operation = element.slice(0, -'Request'.length);
  if (!isOperation(operation)) throw new LegacyFault('UNKNOWN_OPERATION', 'Unknown operation');
  return { operation, params: content === '' || content === undefined ? {} : content };
}

function qualify(value: LegacyValue): unknown {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(qualify);
  return Object.fromEntries(
    Object.entries(value as LegacyElement).map(([name, child]) => [`cb:${name}`, qualify(child)]),
  );
}

function envelope(body: unknown): string {
  return `<?xml version="1.0" encoding="UTF-8"?>${String(
    builder.build({
      'soap:Envelope': {
        '@_xmlns:soap': SOAP_ENV,
        '@_xmlns:cb': NAMESPACE,
        'soap:Body': body,
      },
    }),
  )}`;
}

export function responseEnvelope(operation: OperationName, content: LegacyElement): string {
  return envelope({ [`cb:${operation}Response`]: qualify(content) });
}

export function faultEnvelope(fault: LegacyFault): string {
  return envelope({
    'soap:Fault': {
      faultcode: `soap:${fault.faultCode}`,
      faultstring: fault.message,
      detail: {
        'cb:FaultDetail': {
          'cb:ErrorCode': fault.errorCode,
          ...(fault.retryAfterMs !== undefined && {
            'cb:RetryAfterMs': String(fault.retryAfterMs),
          }),
        },
      },
    },
  });
}
