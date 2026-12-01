import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AppError } from '@northmoor/shared';
// The legacy build is the one that runs in Node without browser globals.
import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type { TextLine } from '../domain/chunk.ts';

const FONTS = `${
  pathToFileURL(
    join(
      dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')),
      'standard_fonts',
    ),
  ).href
}/`;

/**
 * Reads the text of a PDF as lines with their font size. It only handles PDFs with a text layer;
 * a scanned PDF comes back empty and is refused, because it needs OCR instead.
 */
export async function extractLines(bytes: Uint8Array): Promise<TextLine[]> {
  const task = getDocument({
    // pdfjs takes ownership of the buffer, so give it a copy.
    data: new Uint8Array(bytes),
    standardFontDataUrl: FONTS,
    verbosity: VerbosityLevel.ERRORS,
  });
  try {
    const pdf = await task.promise;
    const lines: TextLine[] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const { items } = await page.getTextContent();
      let text = '';
      let size = 0;
      for (const item of items) {
        if (!('str' in item)) continue;
        const t = item satisfies TextItem;
        text += t.str;
        size = Math.max(size, Math.round(t.height * 10) / 10);
        if (t.hasEOL) {
          lines.push({ text, size });
          text = '';
          size = 0;
        }
      }
      if (text) lines.push({ text, size });
    }
    if (!lines.some((l) => l.text.trim() !== '')) {
      throw new AppError('The PDF has no text layer', { code: 'PDF_NO_TEXT', retryable: false });
    }
    return lines;
  } finally {
    await task.destroy();
  }
}
