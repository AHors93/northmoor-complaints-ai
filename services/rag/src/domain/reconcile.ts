import {
  AppError,
  teamSchema,
  type ComplaintCategory,
  type ComplaintOutcome,
} from '@northmoor/shared';
import { parseCsv } from './csv.ts';

export const CASE_CSV_HEADER = [
  'complaint_ref',
  'account_number',
  'received_date',
  'team',
  'category',
  'complaint_text',
  'outcome',
  'redress_amount',
  'days_to_resolve',
  'final_response',
] as const;

/** A complaint from the export, normalised. It still contains PII: store it, never log it. */
export interface CaseRecord {
  readonly id: string;
  readonly accountNumber: string;
  readonly team: string;
  /** Null when the export's date can't be read. */
  readonly receivedOn: string | null;
  /** Null when the export's label isn't one we recognise. */
  readonly category: ComplaintCategory | null;
  readonly body: string;
  readonly resolution: {
    readonly outcome: ComplaintOutcome;
    readonly redressPence: number;
    readonly daysToResolve: number;
    readonly finalResponse: string;
  } | null;
}

export type DateFormat = 'iso' | 'uk_slash' | 'long';

/** What happened to the export. Rows are 1-based data rows, not counting the header. */
export interface ReconciliationReport {
  readonly rowsIn: number;
  readonly casesOut: number;
  readonly duplicatesRemoved: readonly {
    readonly row: number;
    readonly keptRow: number;
    readonly caseId: string;
    /** Exact: every cell matches. Altered: differs only in case and whitespace. */
    readonly kind: 'exact' | 'altered';
  }[];
  /** Same reference but different content: the first row is kept, and someone should look. */
  readonly conflicts: readonly {
    readonly row: number;
    readonly keptRow: number;
    readonly caseId: string;
  }[];
  readonly rejectedRows: readonly { readonly row: number; readonly reason: string }[];
  readonly labelMapping: Readonly<Record<string, ComplaintCategory | null>>;
  readonly labelCounts: Readonly<Record<string, number>>;
  readonly dateFormats: Readonly<Record<DateFormat | 'unparseable', number>>;
  readonly unparseableDates: readonly { readonly row: number; readonly caseId: string }[];
}

export interface Reconciliation {
  readonly cases: readonly CaseRecord[];
  readonly report: ReconciliationReport;
}

/** Every spelling seen in the export, after lower-casing and dropping anything but letters. */
const CATEGORY_LABELS: Readonly<Record<string, ComplaintCategory>> = {
  fees: 'fees',
  fee: 'fees',
  charges: 'fees',
  arrears: 'arrears',
  collections: 'arrears',
  misselling: 'mis_selling',
  missold: 'mis_selling',
  service: 'service',
  customerservice: 'service',
  custsvc: 'service',
};

export function mapCategoryLabel(label: string): ComplaintCategory | null {
  return CATEGORY_LABELS[label.toLowerCase().replaceAll(/[^a-z]/g, '')] ?? null;
}

const OUTCOMES: Readonly<Record<string, ComplaintOutcome>> = {
  upheld: 'upheld',
  'not upheld': 'not_upheld',
  'partially upheld': 'partially_upheld',
};

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

/** Reads the three formats the export mixes. Returns null for anything else or an impossible date. */
export function parseExportDate(raw: string): { date: string; format: DateFormat } | null {
  const text = raw.trim();
  let parts: [number, number, number] | null = null;
  let format: DateFormat | null = null;
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (match) {
    parts = [Number(match[1]), Number(match[2]), Number(match[3])];
    format = 'iso';
  } else if ((match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text))) {
    parts = [Number(match[3]), Number(match[2]), Number(match[1])];
    format = 'uk_slash';
  } else if ((match = /^(\d{1,2})(?:st|nd|rd|th) ([A-Za-z]+) (\d{4})$/.exec(text))) {
    const month = MONTHS.indexOf((match[2] ?? '').toLowerCase()) + 1;
    if (month > 0) parts = [Number(match[3]), month, Number(match[1])];
    format = 'long';
  }
  if (!parts || !format) return null;
  const [year, month, day] = parts;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return { date: d.toISOString().slice(0, 10), format };
}

const normaliseText = (text: string): string => text.trim().replaceAll(/\s+/g, ' ').toLowerCase();

type Parsed =
  { ok: true; record: CaseRecord; dateFormat: DateFormat | null } | { ok: false; reason: string };

function parseRow(cells: readonly string[]): Parsed {
  const [ref, account, date, team, label, body, outcome, redress, days, finalResponse] = cells.map(
    (c) => c.trim(),
  );
  const id = (ref ?? '').toUpperCase();
  // Reasons name the field, never its value: the values can contain PII.
  if (!/^NML-\d{5}$/.test(id))
    return { ok: false, reason: 'complaint_ref is not a valid reference' };
  if (!/^\d{8}$/.test(account ?? ''))
    return { ok: false, reason: 'account_number is not 8 digits' };
  const parsedTeam = teamSchema.safeParse((team ?? '').toLowerCase());
  if (!parsedTeam.success) return { ok: false, reason: 'team is not a valid team' };
  if (!body) return { ok: false, reason: 'complaint_text is empty' };
  const received = parseExportDate(date ?? '');

  let resolution: CaseRecord['resolution'] = null;
  if (outcome) {
    const mapped = OUTCOMES[outcome.toLowerCase()];
    if (!mapped) return { ok: false, reason: 'outcome is not a known outcome' };
    if (!/^\d+\.\d{2}$/.test(redress ?? ''))
      return { ok: false, reason: 'redress_amount is not an amount' };
    if (!/^\d+$/.test(days ?? ''))
      return { ok: false, reason: 'days_to_resolve is not a whole number' };
    if (!finalResponse) return { ok: false, reason: 'final_response is empty for a closed case' };
    resolution = {
      outcome: mapped,
      redressPence: Number((redress ?? '').replace('.', '')),
      daysToResolve: Number(days),
      finalResponse,
    };
  } else if (redress || days || finalResponse) {
    return { ok: false, reason: 'an open case has resolution fields' };
  }

  return {
    ok: true,
    dateFormat: received?.format ?? null,
    record: {
      id,
      accountNumber: account ?? '',
      team: parsedTeam.data,
      receivedOn: received?.date ?? null,
      category: mapCategoryLabel(label ?? ''),
      body,
      resolution,
    },
  };
}

function sameCase(a: CaseRecord, b: CaseRecord): boolean {
  const text = (r: CaseRecord) =>
    [r.accountNumber, r.team, r.receivedOn, r.category, r.body, JSON.stringify(r.resolution)]
      .map((v) => normaliseText(String(v)))
      .join('\u0000');
  return text(a) === text(b);
}

/** Cleans the complaints export: one record per reference, first row wins. */
export function reconcileCases(csv: string): Reconciliation {
  const [header, ...rows] = parseCsv(csv);
  if (JSON.stringify(header) !== JSON.stringify(CASE_CSV_HEADER)) {
    throw new AppError('The complaints export has unexpected columns', {
      code: 'CSV_HEADER_MISMATCH',
      retryable: false,
    });
  }

  const kept = new Map<string, { row: number; record: CaseRecord; cells: readonly string[] }>();
  const duplicatesRemoved: ReconciliationReport['duplicatesRemoved'][number][] = [];
  const conflicts: ReconciliationReport['conflicts'][number][] = [];
  const rejectedRows: ReconciliationReport['rejectedRows'][number][] = [];
  const labelMapping: Record<string, ComplaintCategory | null> = {};
  const labelCounts: Record<string, number> = {};
  const dateFormats = { iso: 0, uk_slash: 0, long: 0, unparseable: 0 };
  const unparseableDates: ReconciliationReport['unparseableDates'][number][] = [];

  rows.forEach((cells, i) => {
    const row = i + 1;
    if (cells.length !== CASE_CSV_HEADER.length) {
      rejectedRows.push({
        row,
        reason: `expected ${CASE_CSV_HEADER.length} cells, got ${cells.length}`,
      });
      return;
    }
    const parsed = parseRow(cells);
    if (!parsed.ok) {
      rejectedRows.push({ row, reason: parsed.reason });
      return;
    }
    const { record } = parsed;
    const label = cells[4] ?? '';
    labelMapping[label] = record.category;
    labelCounts[label] = (labelCounts[label] ?? 0) + 1;
    dateFormats[parsed.dateFormat ?? 'unparseable']++;
    if (!parsed.dateFormat) unparseableDates.push({ row, caseId: record.id });

    const first = kept.get(record.id);
    if (!first) kept.set(record.id, { row, record, cells });
    else if (!sameCase(first.record, record))
      conflicts.push({ row, keptRow: first.row, caseId: record.id });
    else {
      const exact = cells.every((c, j) => c === first.cells[j]);
      duplicatesRemoved.push({
        row,
        keptRow: first.row,
        caseId: record.id,
        kind: exact ? 'exact' : 'altered',
      });
    }
  });

  const cases = [...kept.values()].map((k) => k.record);
  return {
    cases,
    report: {
      rowsIn: rows.length,
      casesOut: cases.length,
      duplicatesRemoved,
      conflicts,
      rejectedRows,
      labelMapping,
      labelCounts,
      dateFormats,
      unparseableDates,
    },
  };
}
