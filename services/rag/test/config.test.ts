import { describe, expect, it } from 'vitest';
import { evidenceFloor, loadRagConfig } from '../src/config';

describe('the evidence floor', () => {
  it('uses the calibrated similarity for the local embedder', () => {
    expect(evidenceFloor(loadRagConfig({}), 'local-hashing-v1')).toEqual({
      topK: 5,
      minCoverage: 0.35,
      minSimilarity: 0,
    });
  });

  it('refuses a model nobody has calibrated', () => {
    expect(() => evidenceFloor(loadRagConfig({}), 'amazon.titan-embed-text-v2:0')).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });

  it('accepts a configured similarity floor for any model', () => {
    const config = loadRagConfig({ RAG_MIN_SIMILARITY: '0.3' });
    expect(evidenceFloor(config, 'amazon.titan-embed-text-v2:0').minSimilarity).toBe(0.3);
  });

  it('refuses a coverage outside 0 to 1', () => {
    expect(() => loadRagConfig({ RAG_MIN_COVERAGE: '2' })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});
