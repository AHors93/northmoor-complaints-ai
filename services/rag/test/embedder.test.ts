import { describe, expect, it } from 'vitest';
import { EMBEDDING_DIMENSIONS, HashingEmbedder, tokens } from '../src/domain/embedder';

const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
const embedder = new HashingEmbedder();
const embedOne = async (text: string) => (await embedder.embed([text]))[0] ?? [];

describe('the local hashing embedder', () => {
  it('returns one unit vector of the column size per text', async () => {
    const vectors = await embedder.embed(['missed payment fee', 'arrears']);
    expect(vectors).toHaveLength(2);
    for (const v of vectors) {
      expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
      expect(Math.hypot(...v)).toBeCloseTo(1, 10);
    }
  });

  it('gives the same vector for the same text every time', async () => {
    expect(await embedOne('fees charged in error')).toEqual(
      await embedOne('fees charged in error'),
    );
  });

  it('scores text with shared words above unrelated text', async () => {
    const query = await embedOne('refund a missed payment fee');
    const related = await embedOne('Refund in full any fee charged for a missed payment.');
    const unrelated = await embedOne('Refer the case to the fraud team the same day.');
    expect(cosine(query, related)).toBeGreaterThan(cosine(query, unrelated) + 0.2);
  });

  it('returns a zero vector for text with no words', async () => {
    expect((await embedOne('the of and')).every((x) => x === 0)).toBe(true);
  });
});

describe('tokens', () => {
  it('drops stopwords', () => {
    expect(tokens('the fee of the account')).toEqual(tokens('fee account'));
  });

  it.each([
    ['fee', 'fees'],
    ['charge', 'charges'],
    ['charge', 'charged'],
    ['charge', 'charging'],
    ['refund', 'refunds'],
  ])('gives %s and %s the same token', (a, b) => {
    expect(tokens(a)).toEqual(tokens(b));
  });

  it('keeps short words whole', () => {
    expect(tokens('was bus')).toEqual(['bus']);
  });
});
