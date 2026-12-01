import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/domain/csv';
import { mapCategoryLabel, parseExportDate, reconcileCases } from '../src/domain/reconcile';
import { fullDataset, SAMPLE } from './support/dataset';

interface CsvQuality {
  rows: number;
  uniqueComplaints: number;
  duplicates: { row: number; originalRow: number; complaintId: string; kind: string }[];
  labelMapping: Record<string, string>;
  labelCounts: Record<string, number>;
  dateFormatCounts: Record<string, number>;
}

const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');
const truthOf = (dir: string) => JSON.parse(read(dir, 'truth/csv_quality.json')) as CsvQuality;

describe.each([
  ['the committed sample', () => SAMPLE],
  ['the full dataset', fullDataset],
])('reconciling %s', (_, dir) => {
  const truth = truthOf(dir());
  const { cases, report } = reconcileCases(read(dir(), 'complaints_export.csv'));

  it('counts every row in and one case per complaint out', () => {
    expect(report.rowsIn).toBe(truth.rows);
    expect(report.casesOut).toBe(truth.uniqueComplaints);
    expect(cases).toHaveLength(truth.uniqueComplaints);
  });

  it('removes exactly the duplicates the generator planted, keeping the first row', () => {
    expect(report.duplicatesRemoved).toEqual(
      truth.duplicates.map((d) => ({
        row: d.row,
        keptRow: d.originalRow,
        caseId: d.complaintId,
        kind: d.kind,
      })),
    );
  });

  it('maps every label to the category the generator used', () => {
    expect(report.labelMapping).toEqual(truth.labelMapping);
    expect(report.labelCounts).toEqual(truth.labelCounts);
  });

  it('reads every date format and finds no unparseable dates', () => {
    expect(report.dateFormats).toEqual({ ...truth.dateFormatCounts, unparseable: 0 });
    expect(report.unparseableDates).toEqual([]);
  });

  it('rejects nothing and finds no conflicting duplicates', () => {
    expect(report.rejectedRows).toEqual([]);
    expect(report.conflicts).toEqual([]);
  });

  it('gives every case its true category', () => {
    const categories = JSON.parse(read(dir(), 'truth/categories.json')) as Record<string, string>;
    expect(Object.fromEntries(cases.map((c) => [c.id, c.category]))).toEqual(categories);
  });
});

const HEADER =
  '"complaint_ref","account_number","received_date","team","category","complaint_text","outcome","redress_amount","days_to_resolve","final_response"\r\n';
const row = (cells: string[]) => `${cells.map((c) => `"${c}"`).join(',')}\r\n`;
const open = (ref: string, overrides: Partial<Record<number, string>> = {}) =>
  row(
    [ref, '12345678', '2025-01-02', 'leeds', 'Fees', 'Text', '', '', '', ''].map(
      (c, i) => overrides[i] ?? c,
    ),
  );

describe('reconciling problem rows', () => {
  it('keeps the first row and reports a conflict when one reference has different content', () => {
    const { cases, report } = reconcileCases(
      HEADER + open('NML-00001') + open('NML-00001', { 5: 'Different text' }),
    );
    expect(cases).toHaveLength(1);
    expect(cases[0]?.body).toBe('Text');
    expect(report.conflicts).toEqual([{ row: 2, keptRow: 1, caseId: 'NML-00001' }]);
    expect(report.duplicatesRemoved).toEqual([]);
  });

  it('keeps a case with an unparseable date and reports it', () => {
    const { cases, report } = reconcileCases(HEADER + open('NML-00001', { 2: 'last Tuesday' }));
    expect(cases[0]?.receivedOn).toBeNull();
    expect(report.unparseableDates).toEqual([{ row: 1, caseId: 'NML-00001' }]);
    expect(report.dateFormats.unparseable).toBe(1);
  });

  it('keeps a case with an unknown label, uncategorised', () => {
    const { cases, report } = reconcileCases(HEADER + open('NML-00001', { 4: 'Other' }));
    expect(cases[0]?.category).toBeNull();
    expect(report.labelMapping).toEqual({ Other: null });
  });

  it('rejects a malformed row without putting its values in the reason', () => {
    const { cases, report } = reconcileCases(HEADER + open('NML-00001', { 1: 'AB 12 34 56' }));
    expect(cases).toEqual([]);
    expect(report.rejectedRows).toEqual([{ row: 1, reason: 'account_number is not 8 digits' }]);
    expect(JSON.stringify(report)).not.toContain('AB 12');
  });

  it('rejects an open case that has resolution fields', () => {
    const { report } = reconcileCases(HEADER + open('NML-00001', { 8: '3' }));
    expect(report.rejectedRows).toEqual([{ row: 1, reason: 'an open case has resolution fields' }]);
  });

  it('refuses an export with unexpected columns', () => {
    expect(() => reconcileCases('"ref"\r\n"NML-00001"\r\n')).toThrow(
      expect.objectContaining({ code: 'CSV_HEADER_MISMATCH' }),
    );
  });
});

describe('export dates', () => {
  it.each([
    ['2025-12-24', '2025-12-24', 'iso'],
    ['24/12/2025', '2025-12-24', 'uk_slash'],
    ['1st March 2024', '2024-03-01', 'long'],
    ['22nd June 2025', '2025-06-22', 'long'],
  ])('reads %s', (raw, date, format) => {
    expect(parseExportDate(raw)).toEqual({ date, format });
  });

  it.each(['31/02/2025', '2025-13-01', '12/24/2025', '1st Smarch 2024', ''])(
    'refuses %j',
    (raw) => {
      expect(parseExportDate(raw)).toBeNull();
    },
  );
});

describe('category labels', () => {
  it.each([
    [' ARREARS', 'arrears'],
    ['Mis Selling', 'mis_selling'],
    ['SERVICE ', 'service'],
    ['fee', 'fees'],
  ])('maps %j to %s', (label, category) => {
    expect(mapCategoryLabel(label)).toBe(category);
  });
});

describe('CSV parsing', () => {
  it('reads quoted commas, doubled quotes and line breaks inside cells', () => {
    expect(parseCsv('"a,b","say ""hi""","line\r\nbreak"\r\n')).toEqual([
      ['a,b', 'say "hi"', 'line\r\nbreak'],
    ]);
  });

  it('refuses a file that ends inside a quoted cell', () => {
    expect(() => parseCsv('"open')).toThrow(expect.objectContaining({ code: 'CSV_MALFORMED' }));
  });
});
