import { AppError } from '@northmoor/shared';

/** Reads RFC 4180 CSV: quoted cells, doubled quotes, and CRLF or LF line endings. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let cellStarted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text.charAt(i + 1) === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (char === '"' && !cellStarted) {
      quoted = true;
      cellStarted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
      cellStarted = false;
    } else if (char === '\n') {
      rows.push([...row, cell]);
      row = [];
      cell = '';
      cellStarted = false;
    } else if (char !== '\r') {
      cell += char;
      cellStarted = true;
    }
  }
  if (quoted) {
    throw new AppError('CSV ends inside a quoted cell', {
      code: 'CSV_MALFORMED',
      retryable: false,
    });
  }
  if (cellStarted || row.length > 0) rows.push([...row, cell]);
  return rows;
}
