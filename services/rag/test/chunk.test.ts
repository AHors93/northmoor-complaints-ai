import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { policyDocSchema, type PolicyDoc } from '@northmoor/shared';
import { describe, expect, it } from 'vitest';
import { extractLines } from '../src/adapters/pdf-text';
import {
  chunkByHeading,
  MAX_CHUNK_CHARS,
  PREAMBLE_SECTION,
  type TextLine,
} from '../src/domain/chunk';
import { fullDataset } from './support/dataset';

const words = (text: string) => text.replaceAll(/[•\s]+/g, ' ').trim();

/** The markdown the generator rendered each PDF from, read as heading → text. */
function sectionsFromMarkdown(markdown: string): [string, string][] {
  const sections: [string, string][] = [];
  for (const block of markdown.trim().split(/\n{2,}/)) {
    if (block.startsWith('# ')) continue;
    if (block.startsWith('## ')) sections.push([block.slice(3), '']);
    else {
      if (sections.length === 0) sections.push([PREAMBLE_SECTION, '']);
      const last = sections.at(-1);
      if (last) last[1] = words(`${last[1]} ${block.replaceAll(/^- /gm, '')}`);
    }
  }
  return sections;
}

describe('chunking the generated policy PDFs', () => {
  const dir = join(fullDataset(), 'policies');
  const ids = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -'.json'.length));

  it('finds all 15 documents', () => {
    expect(ids).toHaveLength(15);
  });

  it.each(ids)('%s: one chunk per heading, with the text the PDF was made from', async (id) => {
    const doc = policyDocSchema.parse(JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8')));
    const lines = await extractLines(readFileSync(join(dir, `${id}.pdf`)));
    const chunks = chunkByHeading(doc, lines);
    expect(chunks.map((c) => [c.section, words(c.content)])).toEqual(
      sectionsFromMarkdown(readFileSync(join(dir, `${id}.md`), 'utf8')),
    );
    expect(chunks.every((c) => c.docId === doc.id && c.version === doc.version)).toBe(true);
  });
});

describe('chunking by heading', () => {
  const doc: PolicyDoc = {
    id: 'test-doc',
    title: 'Test Policy',
    version: '1.0',
    effectiveDate: '2025-01-01',
    accessLevel: 'all',
  };
  const title: TextLine = { text: 'Test Policy', size: 20 };
  const heading = (text: string): TextLine => ({ text, size: 14 });
  const body = (text: string): TextLine => ({ text, size: 11 });

  it('numbers chunks in document order', () => {
    const chunks = chunkByHeading(doc, [
      title,
      heading('1. A'),
      body('a'),
      heading('2. B'),
      body('b'),
    ]);
    expect(chunks.map((c) => [c.ordinal, c.section])).toEqual([
      [0, '1. A'],
      [1, '2. B'],
    ]);
  });

  it('splits a long section into chunks under the limit, all citing the same heading', () => {
    const line = 'x'.repeat(400);
    const chunks = chunkByHeading(doc, [
      title,
      heading('1. Long'),
      ...Array.from({ length: 10 }, () => body(line)),
    ]);
    expect(chunks.length).toBeGreaterThan(1);
    expect(
      chunks.every((c) => c.section === '1. Long' && c.content.length <= MAX_CHUNK_CHARS),
    ).toBe(true);
    expect(chunks.map((c) => c.content).join('\n')).toBe(
      Array.from({ length: 10 }, () => line).join('\n'),
    );
  });

  it('skips a heading with no text under it', () => {
    expect(chunkByHeading(doc, [title, heading('Empty'), heading('1. A'), body('a')])).toHaveLength(
      1,
    );
  });

  it('refuses a PDF whose title is not the document it is filed as', () => {
    expect(() => chunkByHeading(doc, [{ text: 'Other Policy', size: 20 }, body('a')])).toThrow(
      expect.objectContaining({ code: 'DOCUMENT_TITLE_MISMATCH' }),
    );
  });
});

describe('PDF text extraction', () => {
  it('refuses bytes that are not a PDF', async () => {
    await expect(extractLines(new TextEncoder().encode('not a pdf'))).rejects.toThrow();
  });
});
