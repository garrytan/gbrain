import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  CONFLICT_MIN_COSINE,
  DEFAULT_S9_CONFLICT_BAND,
  S9_CONFLICT_BANDS_KEY,
  eligibleCandidate,
  inS9ConflictBand,
  parseS9ConflictBandOverrides,
  resolveS9ConflictBand,
} from '../../src/core/ai/decide/conflict.ts';
import { validateDecideConfigValue } from '../../src/core/ai/decide/config.ts';
import { conflictNeighbours, factsAfter } from '../../src/core/ai/decide/proposals-store.ts';
import { similarActiveAfterForget } from '../../src/core/facts/similar-active.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import * as classifyMod from '../../src/core/facts/classify.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
beforeEach(async () => {
  await resetPgliteState(engine);
});
afterAll(async () => {
  await engine.disconnect();
});

function unitVec(cosWithE0: number, dims = 1024): Float32Array {
  const v = new Float32Array(dims);
  v[0] = cosWithE0;
  v[1] = Math.sqrt(Math.max(0, 1 - cosWithE0 * cosWithE0));
  return v;
}

describe('S9-only cosine band seam & classify.ts dead-code cleanup (I1)', () => {
  test('CONFLICT_MIN_COSINE stays 0.8 and default S9 band is { min: 0.80, max: null }', () => {
    expect(CONFLICT_MIN_COSINE).toBe(0.8);
    expect(DEFAULT_S9_CONFLICT_BAND).toEqual({ min: 0.8, max: null });
    const resolved = resolveS9ConflictBand('voyage:voyage-4', 1024);
    expect(resolved).toEqual({ key: 'voyage:voyage-4@1024', min: 0.8, max: null, source: 'default' });
  });

  test('resolveS9ConflictBand resolves model@dims overrides and validates half-open [min, max)', () => {
    const raw = JSON.stringify({
      'voyage:voyage-4@1024': { min: 0.4, max: 0.75 },
      'openai:text-embedding-3-large@1536': { min: 0.55, max: null },
    });
    expect(validateDecideConfigValue(S9_CONFLICT_BANDS_KEY, raw)).toBeNull();
    expect(validateDecideConfigValue(S9_CONFLICT_BANDS_KEY, JSON.stringify({ 'a@10': { min: 0.8, max: 0.7 } }))).not.toBeNull();
    expect(validateDecideConfigValue(S9_CONFLICT_BANDS_KEY, 'not-json')).not.toBeNull();

    const overrides = parseS9ConflictBandOverrides(raw);
    const v4 = resolveS9ConflictBand('VOYAGE:VOYAGE-4', 1024, overrides);
    expect(v4).toEqual({ key: 'voyage:voyage-4@1024', min: 0.4, max: 0.75, source: 'override' });
    expect(inS9ConflictBand(0.4, v4)).toBe(true);
    expect(inS9ConflictBand(0.749, v4)).toBe(true);
    expect(inS9ConflictBand(0.75, v4)).toBe(false); // strict upper bound < max
    expect(inS9ConflictBand(0.399, v4)).toBe(false);

    // Different dims does not match voyage-4@1024 override
    expect(resolveS9ConflictBand('voyage:voyage-4', 512, overrides).source).toBe('default');
  });

  test('SQL applies min <= sim < max BEFORE LIMIT 5 so high-sim duplicates never crowd out mid-band neighbours, and similar-active.ts is untouched', async () => {
      const dims = 1536;
      const model = 'openai:text-embedding-3-small';
      const anchorVec = unitVec(1.0, dims);
      const insertFact = async (fact: string, cos: number) => {
        const vecStr = '[' + Array.from(unitVec(cos, dims)).join(',') + ']';
        const [r] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, embedding, embedding_model, embedded_text_hash, created_at)
           VALUES ('default', 'people/alice-example', $1, 'fact', 'world', 'explicit', $2::vector, $3, md5($1), now() - interval '10 minutes')
           RETURNING id`,
          [fact, vecStr, model],
        );
        return Number(r!.id);
      };

      const anchorId = await insertFact('Alice lives in Seattle', 1.0);
      // 6 near-duplicates at cosine ~0.99 (would fill all LIMIT 5 slots if upper bound were not in SQL!)
      const highIds: number[] = [];
      for (let i = 0; i < 6; i++) highIds.push(await insertFact(`Alice lives in Seattle variant ${i}`, 0.99 - i * 0.001));
      // 2 mid-band contradiction candidates at cosine 0.65 and 0.55
      const mid1 = await insertFact('Alice relocated to Austin', 0.65);
      const mid2 = await insertFact('Alice moved out of Washington', 0.55);
      // 1 below-band unrelated fact at cosine 0.20
      const lowId = await insertFact('Alice likes espresso', 0.2);

      // factsAfter projects stored embedding_model and embedding_dims!
      const swept = await factsAfter(engine, 'default', 0, 50);
      const anchorRow = swept.find(f => f.id === anchorId)!;
      expect(anchorRow.embedding_model).toBe(model);
      expect(anchorRow.embedding_dims).toBe(dims);

      // Default band { min: 0.80, max: null }: returns 5 of the high-sim duplicates
      const defaultNeighbours = await conflictNeighbours(engine, anchorId, 'default');
      expect(defaultNeighbours).toHaveLength(5);
      expect(defaultNeighbours.every(n => highIds.includes(n.id))).toBe(true);

      // Calibrated S9 band { min: 0.40, max: 0.75 }: SQL filters BEFORE LIMIT 5 -> returns mid1 & mid2!
      const bandNeighbours = await conflictNeighbours(engine, anchorId, 'default', { min: 0.4, max: 0.75 });
      expect(bandNeighbours.map(n => n.id)).toEqual([mid1, mid2]);
      expect(bandNeighbours.every(n => n.similarity >= 0.4 && n.similarity < 0.75)).toBe(true);
      expect(bandNeighbours.some(n => n.id === lowId)).toBe(false);

      // eligibleCandidate respects the S9 band
      expect(eligibleCandidate(anchorRow, bandNeighbours[0]!, Date.now(), { min: 0.4, max: 0.75 })).toBe(true);
      expect(eligibleCandidate(anchorRow, defaultNeighbours[0]!, Date.now(), { min: 0.4, max: 0.75 })).toBe(false);

      // Post-forget similar-active.ts is completely UNTOUCHED (still uses CONFLICT_MIN_COSINE = 0.80 even if S9 band override is set!)
      await engine.setConfig(S9_CONFLICT_BANDS_KEY, JSON.stringify({ [`${model}@${dims}`]: { min: 0.4, max: 0.75 } }));
      const similar = await similarActiveAfterForget(engine, {
        factId: anchorId,
        sourceId: 'default',
        remote: false,
        excludePrivate: false,
        committed: true,
        semanticReview: false,
      });
      expect(similar.state).toBe('checked');
      expect(similar.candidates).toHaveLength(5);
      expect(similar.candidates.every(c => highIds.includes(Number(c.fact_id)))).toBe(true);
  });

  test('classify.ts removes dead classifyAgainstCandidates while preserving cosineSimilarity', () => {
    expect(typeof classifyMod.cosineSimilarity).toBe('function');
    expect(classifyMod.cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0]))).toBeCloseTo(1, 6);
    expect('classifyAgainstCandidates' in classifyMod).toBe(false);
  });
});
