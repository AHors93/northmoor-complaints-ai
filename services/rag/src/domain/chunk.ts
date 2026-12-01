import { AppError, type PolicyDoc } from '@northmoor/shared';

/** One line of text from a PDF, with its font size in points. */
export interface TextLine {
  readonly text: string;
  readonly size: number;
}

export interface Chunk {
  readonly docId: string;
  readonly version: string;
  /** The heading the text sits under, used in citations. */
  readonly section: string;
  /** Position within the document, from 0. */
  readonly ordinal: number;
  readonly content: string;
}

/** The text before the first heading: the version and effective date. */
export const PREAMBLE_SECTION = 'About this document';
export const MAX_CHUNK_CHARS = 1500;

const mostCommon = (values: readonly number[]): number => {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 0;
};

/** Splits on paragraph-sized pieces so no chunk is longer than the limit, unless one line is. */
function split(lines: readonly string[]): string[] {
  const pieces: string[] = [];
  let current = '';
  for (const line of lines) {
    const next = current ? `${current}\n${line}` : line;
    if (current && next.length > MAX_CHUNK_CHARS) {
      pieces.push(current);
      current = line;
    } else current = next;
  }
  if (current) pieces.push(current);
  return pieces;
}

/**
 * Chunks a document by heading. The largest text is the title, anything larger than the body
 * text is a heading, and every chunk keeps the document's id and version.
 */
export function chunkByHeading(doc: PolicyDoc, lines: readonly TextLine[]): Chunk[] {
  const content = lines.filter((l) => l.text.trim() !== '');
  const titleSize = Math.max(...content.map((l) => l.size));
  const bodySize = mostCommon(content.map((l) => l.size));
  const [title, ...rest] = content;
  if (!title || title.size !== titleSize || title.text.trim() !== doc.title) {
    throw new AppError('The document does not start with its title', {
      code: 'DOCUMENT_TITLE_MISMATCH',
      retryable: false,
    });
  }

  const sections: { heading: string; lines: string[] }[] = [];
  for (const line of rest) {
    const text = line.text.trim();
    if (line.size > bodySize) sections.push({ heading: text, lines: [] });
    else {
      if (sections.length === 0) sections.push({ heading: PREAMBLE_SECTION, lines: [] });
      sections.at(-1)?.lines.push(text);
    }
  }

  let ordinal = 0;
  return sections
    .filter((s) => s.lines.length > 0)
    .flatMap((s) =>
      split(s.lines).map((piece) => ({
        docId: doc.id,
        version: doc.version,
        section: s.heading,
        ordinal: ordinal++,
        content: piece,
      })),
    );
}
