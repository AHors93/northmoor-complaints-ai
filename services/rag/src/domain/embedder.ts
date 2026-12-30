import { tokens } from './text.ts';

/** Turns text into vectors. Vectors from different models can't be compared, so each says which it is. */
export interface Embedder {
  readonly model: string;
  readonly dimensions: number;
  embed(texts: readonly string[]): Promise<number[][]>;
}

/** The database column's size. Titan Text Embeddings v2 supports 256, 512 or 1024. */
export const EMBEDDING_DIMENSIONS = 1024;

/** 32-bit FNV-1a: small, fast and stable across runs and platforms. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * A deterministic stand-in for a real embedding model, for tests, CI and local work. It hashes
 * words and word pairs into a fixed-size vector, so similarity means shared vocabulary, not shared
 * meaning. Retrieval numbers measured with it are a floor, not what Titan will score.
 */
export class HashingEmbedder implements Embedder {
  readonly model = 'local-hashing-v1';

  readonly dimensions: number;

  constructor(dimensions: number = EMBEDDING_DIMENSIONS) {
    this.dimensions = dimensions;
  }

  embed(texts: readonly string[]): Promise<number[][]> {
    return Promise.resolve(texts.map((t) => this.vector(t)));
  }

  private vector(text: string): number[] {
    const v = new Array<number>(this.dimensions).fill(0);
    const words = tokens(text);
    const features = [...words, ...words.slice(1).map((w, i) => `${words[i] ?? ''} ${w}`)];
    for (const feature of features) {
      const hash = fnv1a(feature);
      const index = hash % this.dimensions;
      // The top bit picks a sign, so unrelated features cancel out instead of piling up.
      v[index] = (v[index] ?? 0) + (hash & 0x80000000 ? -1 : 1);
    }
    const norm = Math.hypot(...v);
    return norm === 0 ? v : v.map((x) => x / norm);
  }
}

export { tokens } from './text.ts';
