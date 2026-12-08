import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CALIBRATED_S9_CONFLICT_BANDS,
  CONFLICT_MIN_COSINE,
  DEFAULT_S9_CONFLICT_BAND,
  S9_CONFLICT_BANDS_KEY,
  eligibleCandidate,
  inS9ConflictBand,
  parseS9ConflictBandOverrides,
  resolveS9ConflictBand,
  type S9ConflictBandSource,
} from '../../src/core/ai/decide/conflict.ts';
import { validateDecideConfigValue } from '../../src/core/ai/decide/config.ts';
import { conflictNeighbours, factsAfter } from '../../src/core/ai/decide/proposals-store.ts';
import { similarActiveAfterForget } from '../../src/core/facts/similar-active.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import * as classifyMod from '../../src/core/facts/classify.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';

let engine: PGLiteEngine;
let engine1024: PGLiteEngine;
let engine1024Dir: string;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema({ embedding: { dimensions: 1536, model: 'openai:text-embedding-3-large' } });
  // Persistent temp dir bypasses the 1536d in-memory GBRAIN_PGLITE_SNAPSHOT so initSchema creates a real 1024d schema.
  engine1024Dir = mkdtempSync(join(tmpdir(), 'gbrain-s9-band-1024-'));
  engine1024 = new PGLiteEngine();
  await engine1024.connect({ database_path: engine1024Dir });
  await engine1024.initSchema({ embedding: { dimensions: 1024, model: 'voyage:voyage-4' } });
}, 60_000);
beforeEach(async () => {
  await resetPgliteState(engine);
  await resetPgliteState(engine1024);
});
afterAll(async () => {
  await engine.disconnect();
  await engine1024.disconnect();
  rmSync(engine1024Dir, { recursive: true, force: true });
});

function unitVec(cosWithE0: number, dims = 1024): Float32Array {
  const v = new Float32Array(dims);
  v[0] = cosWithE0;
  v[1] = Math.sqrt(Math.max(0, 1 - cosWithE0 * cosWithE0));
  return v;
}

function expectedBand(modelKey: string, min: number, max: number | null, source: S9ConflictBandSource) {
  return { key: modelKey, min, max, source };
}

describe('S9-only cosine band seam & classify.ts dead-code cleanup (I1 / GST-5434)', () => {
  test('CONFLICT_MIN_COSINE stays 0.8, uncalibrated fallback stays { min: 0.80, max: null }, and calibrated defaults ship for voyage-4@1024 and text-embedding-3-large@1536', () => {
    expect(CONFLICT_MIN_COSINE).toBe(0.8);
    expect(DEFAULT_S9_CONFLICT_BAND).toEqual({ min: 0.8, max: null });
    expect(CALIBRATED_S9_CONFLICT_BANDS).toEqual({
      'voyage:voyage-4@1024': { min: 0.7, max: null },
      'openai:text-embedding-3-large@1536': { min: 0.65, max: null },
    });

    // Voyage 4 @ 1024: canonical, slash-form, case-insensitive, bare legacy label, and OpenRouter alias
    const v4 = resolveS9ConflictBand('voyage:voyage-4', 1024);
    expect(v4).toEqual(expectedBand('voyage:voyage-4@1024', 0.7, null, 'calibrated'));
    expect(resolveS9ConflictBand('  VOYAGE:VOYAGE-4  ', 1024)).toEqual(v4);
    expect(resolveS9ConflictBand('voyage/voyage-4', 1024)).toEqual(expectedBand('voyage/voyage-4@1024', 0.7, null, 'calibrated'));
    expect(resolveS9ConflictBand('voyage-4', 1024)).toEqual(expectedBand('voyage-4@1024', 0.7, null, 'calibrated'));
    expect(resolveS9ConflictBand('openrouter:voyageai/voyage-4', 1024)).toEqual(
      expectedBand('openrouter:voyageai/voyage-4@1024', 0.7, null, 'calibrated'),
    );

    // Unbounded upper bound (max: null) admits explicit negations near cosine 1.0
    expect(inS9ConflictBand(0.7, v4)).toBe(true);
    expect(inS9ConflictBand(0.95, v4)).toBe(true);
    expect(inS9ConflictBand(1.0, v4)).toBe(true);
    expect(inS9ConflictBand(0.699, v4)).toBe(false);
    expect(inS9ConflictBand(Number.NaN, v4)).toBe(false);

    // OpenAI text-embedding-3-large @ 1536: canonical, slash-form, bare legacy label, Azure, and OpenRouter aliases
    const oaiLarge = resolveS9ConflictBand('openai:text-embedding-3-large', 1536);
    expect(oaiLarge).toEqual(expectedBand('openai:text-embedding-3-large@1536', 0.65, null, 'calibrated'));
    expect(resolveS9ConflictBand('openai/text-embedding-3-large', 1536)).toEqual(
      expectedBand('openai/text-embedding-3-large@1536', 0.65, null, 'calibrated'),
    );
    expect(resolveS9ConflictBand('text-embedding-3-large', 1536)).toEqual(
      expectedBand('text-embedding-3-large@1536', 0.65, null, 'calibrated'),
    );
    expect(resolveS9ConflictBand('azure-openai:text-embedding-3-large', 1536)).toEqual(
      expectedBand('azure-openai:text-embedding-3-large@1536', 0.65, null, 'calibrated'),
    );
    expect(resolveS9ConflictBand('openrouter:openai/text-embedding-3-large', 1536)).toEqual(
      expectedBand('openrouter:openai/text-embedding-3-large@1536', 0.65, null, 'calibrated'),
    );
    expect(resolveS9ConflictBand('openrouter/openai/text-embedding-3-large', 1536)).toEqual(
      expectedBand('openrouter/openai/text-embedding-3-large@1536', 0.65, null, 'calibrated'),
    );
    expect(inS9ConflictBand(0.65, oaiLarge)).toBe(true);
    expect(inS9ConflictBand(0.99, oaiLarge)).toBe(true);
    expect(inS9ConflictBand(1.0, oaiLarge)).toBe(true);
    expect(inS9ConflictBand(0.649, oaiLarge)).toBe(false);
  });

  test('unknown/uncalibrated models, mismatched dims, foreign provider prefixes, and invalid inputs fall back to DEFAULT_S9_CONFLICT_BAND', () => {
    expect(resolveS9ConflictBand('openai:text-embedding-3-small', 1536)).toEqual(
      expectedBand('openai:text-embedding-3-small@1536', 0.8, null, 'default'),
    );
    expect(resolveS9ConflictBand('voyage:voyage-4', 512)).toEqual(
      expectedBand('voyage:voyage-4@512', 0.8, null, 'default'),
    );
    expect(resolveS9ConflictBand('voyage:voyage-4', 2048)).toEqual(
      expectedBand('voyage:voyage-4@2048', 0.8, null, 'default'),
    );
    expect(resolveS9ConflictBand('openai:text-embedding-3-large', 3072)).toEqual(
      expectedBand('openai:text-embedding-3-large@3072', 0.8, null, 'default'),
    );
    expect(resolveS9ConflictBand('custom:voyage-4', 1024)).toEqual(
      expectedBand('custom:voyage-4@1024', 0.8, null, 'default'),
    );
    expect(resolveS9ConflictBand('custom:openai/text-embedding-3-large', 1536)).toEqual(
      expectedBand('custom:openai/text-embedding-3-large@1536', 0.8, null, 'default'),
    );
    // LiteLLM proxy model IDs are operator-chosen aliases -> stay exact-key-only (never inherit OpenAI defaults or overrides)
    expect(resolveS9ConflictBand('litellm:openai/text-embedding-3-large', 1536)).toEqual(
      expectedBand('litellm:openai/text-embedding-3-large@1536', 0.8, null, 'default'),
    );
    expect(
      resolveS9ConflictBand(
        'litellm:openai/text-embedding-3-large',
        1536,
        parseS9ConflictBandOverrides(JSON.stringify({ 'openai:text-embedding-3-large@1536': { min: 0.5, max: null } })),
      ),
    ).toEqual(expectedBand('litellm:openai/text-embedding-3-large@1536', 0.8, null, 'default'));
    for (const [m, d] of [
      [null, 1024],
      [undefined, 1024],
      ['', 1024],
      ['   ', 1024],
      ['voyage:voyage-4', null],
      ['voyage:voyage-4', undefined],
      ['voyage:voyage-4', 0],
      ['voyage:voyage-4', -1024],
      ['voyage:voyage-4', 1024.5],
    ] as const) {
      expect(resolveS9ConflictBand(m, d)).toEqual(expectedBand('unknown', 0.8, null, 'default'));
    }
  });

  test('resolveS9ConflictBand gives custom overrides precedence over calibrated defaults and validates half-open [min, max)', () => {
    const raw = JSON.stringify({
      'voyage:voyage-4@1024': { min: 0.4, max: 0.75 },
      'openai:text-embedding-3-large@1536': { min: 0.55, max: null },
    });
    expect(validateDecideConfigValue(S9_CONFLICT_BANDS_KEY, raw)).toBeNull();
    expect(validateDecideConfigValue(S9_CONFLICT_BANDS_KEY, JSON.stringify({ 'voyage:voyage-4@1024': { min: 0.72 } }))).toBeNull();
    expect(validateDecideConfigValue(S9_CONFLICT_BANDS_KEY, JSON.stringify({ 'a@10': { min: 0.8, max: 0.7 } }))).not.toBeNull();
    expect(validateDecideConfigValue(S9_CONFLICT_BANDS_KEY, JSON.stringify({ 'a@10': { min: 0.8, max: 0.8 } }))).not.toBeNull();
    expect(validateDecideConfigValue(S9_CONFLICT_BANDS_KEY, JSON.stringify({ 'a@10': { min: 0.7, max: 'null' } }))).not.toBeNull();
    expect(validateDecideConfigValue(S9_CONFLICT_BANDS_KEY, 'not-json')).not.toBeNull();

    const overrides = parseS9ConflictBandOverrides(raw);
    const v4 = resolveS9ConflictBand('VOYAGE:VOYAGE-4', 1024, overrides);
    expect(v4).toEqual(expectedBand('voyage:voyage-4@1024', 0.4, 0.75, 'override'));
    expect(inS9ConflictBand(0.4, v4)).toBe(true);
    expect(inS9ConflictBand(0.749, v4)).toBe(true);
    expect(inS9ConflictBand(0.75, v4)).toBe(false); // strict upper bound < max
    expect(inS9ConflictBand(0.399, v4)).toBe(false);

    // Different dims does not match voyage-4@1024 override or calibration -> fallback default
    expect(resolveS9ConflictBand('voyage:voyage-4', 512, overrides)).toEqual(
      expectedBand('voyage:voyage-4@512', 0.8, null, 'default'),
    );

    // Omitted max normalizes to null; overriding back to 0.80 still reports source: 'override'
    const restoreOld = parseS9ConflictBandOverrides(JSON.stringify({ 'voyage:voyage-4@1024': { min: 0.8 } }));
    expect(resolveS9ConflictBand('voyage:voyage-4', 1024, restoreOld)).toEqual(
      expectedBand('voyage:voyage-4@1024', 0.8, null, 'override'),
    );
    // Unoverridden calibrated model keeps its calibrated default
    expect(resolveS9ConflictBand('openai:text-embedding-3-large', 1536, restoreOld)).toEqual(
      expectedBand('openai:text-embedding-3-large@1536', 0.65, null, 'calibrated'),
    );

    // Bare key override matches canonical provider:model; exact provider:model wins if both are present
    const bareOnly = parseS9ConflictBandOverrides(JSON.stringify({ 'voyage-4@1024': { min: 0.78, max: null } }));
    expect(resolveS9ConflictBand('voyage:voyage-4', 1024, bareOnly)).toEqual(
      expectedBand('voyage:voyage-4@1024', 0.78, null, 'override'),
    );
    const both = parseS9ConflictBandOverrides(JSON.stringify({
      'voyage:voyage-4@1024': { min: 0.82, max: null },
      'voyage-4@1024': { min: 0.78, max: null },
    }));
    expect(resolveS9ConflictBand('voyage:voyage-4', 1024, both)).toEqual(
      expectedBand('voyage:voyage-4@1024', 0.82, null, 'override'),
    );

    // Canonical override applies to legacy bare DB labels and provider aliases; exact alias override wins
    const aliasOverrides = parseS9ConflictBandOverrides(JSON.stringify({
      'openai:text-embedding-3-large@1536': { min: 0.72, max: null },
      'azure-openai:text-embedding-3-large@1536': { min: 0.76, max: null },
    }));
    expect(resolveS9ConflictBand('text-embedding-3-large', 1536, aliasOverrides)).toEqual(
      expectedBand('text-embedding-3-large@1536', 0.72, null, 'override'),
    );
    expect(resolveS9ConflictBand('azure-openai:text-embedding-3-large', 1536, aliasOverrides)).toEqual(
      expectedBand('azure-openai:text-embedding-3-large@1536', 0.76, null, 'override'),
    );
    expect(resolveS9ConflictBand('openai/text-embedding-3-large', 1536, aliasOverrides)).toEqual(
      expectedBand('openai/text-embedding-3-large@1536', 0.72, null, 'override'),
    );
    const slashExact = parseS9ConflictBandOverrides(JSON.stringify({
      'openai:text-embedding-3-large@1536': { min: 0.72, max: null },
      'openai/text-embedding-3-large@1536': { min: 0.79, max: null },
    }));
    expect(resolveS9ConflictBand('openai/text-embedding-3-large', 1536, slashExact)).toEqual(
      expectedBand('openai/text-embedding-3-large@1536', 0.79, null, 'override'),
    );

    // Slash-form transport labels match their colon-normalized transport override before upstream canonical or calibrated defaults
    const transportOnly = parseS9ConflictBandOverrides(JSON.stringify({
      'azure-openai:text-embedding-3-large@1536': { min: 0.8, max: null },
      'openrouter:openai/text-embedding-3-large@1536': { min: 0.84, max: null },
    }));
    expect(resolveS9ConflictBand('azure-openai/text-embedding-3-large', 1536, transportOnly)).toEqual(
      expectedBand('azure-openai/text-embedding-3-large@1536', 0.8, null, 'override'),
    );
    expect(resolveS9ConflictBand('openrouter/openai/text-embedding-3-large', 1536, transportOnly)).toEqual(
      expectedBand('openrouter/openai/text-embedding-3-large@1536', 0.84, null, 'override'),
    );
    expect(resolveS9ConflictBand('azure-openai/text-embedding-3-large', 1536, aliasOverrides)).toEqual(
      expectedBand('azure-openai/text-embedding-3-large@1536', 0.76, null, 'override'),
    );
    const routerOverrides = parseS9ConflictBandOverrides(JSON.stringify({
      'openai:text-embedding-3-large@1536': { min: 0.72, max: null },
      'openrouter:openai/text-embedding-3-large@1536': { min: 0.84, max: null },
    }));
    expect(resolveS9ConflictBand('openrouter/openai/text-embedding-3-large', 1536, routerOverrides)).toEqual(
      expectedBand('openrouter/openai/text-embedding-3-large@1536', 0.84, null, 'override'),
    );

    // Uncalibrated models stay exact-key-only: an openai override never leaks onto azure-openai or slash-form uncalibrated models
    const uncalibratedOverrides = parseS9ConflictBandOverrides(JSON.stringify({
      'openai:text-embedding-3-small@1536': { min: 0.9, max: null },
    }));
    expect(resolveS9ConflictBand('openai:text-embedding-3-small', 1536, uncalibratedOverrides)).toEqual(
      expectedBand('openai:text-embedding-3-small@1536', 0.9, null, 'override'),
    );
    expect(resolveS9ConflictBand('azure-openai:text-embedding-3-small', 1536, uncalibratedOverrides)).toEqual(
      expectedBand('azure-openai:text-embedding-3-small@1536', 0.8, null, 'default'),
    );
    expect(resolveS9ConflictBand('openai/text-embedding-3-small', 1536, uncalibratedOverrides)).toEqual(
      expectedBand('openai/text-embedding-3-small@1536', 0.8, null, 'default'),
    );
  });

  test('SQL applies calibrated unbounded bands for voyage-4@1024 (0.70) and text-embedding-3-large@1536 (0.65) while keeping bounded overrides before LIMIT 5 and leaving similar-active.ts untouched', async () => {
    const insertFact = async (target: PGLiteEngine, entity: string, model: string, dims: number, fact: string, cos: number) => {
      const vecStr = '[' + Array.from(unitVec(cos, dims)).join(',') + ']';
      const [r] = await target.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, embedding, embedding_model, embedded_text_hash, created_at)
         VALUES ('default', $1, $2, 'fact', 'world', 'explicit', $3::vector, $4, md5($2), now() - interval '10 minutes')
         RETURNING id`,
        [entity, fact, vecStr, model],
      );
      return Number(r!.id);
    };

    // 1) voyage:voyage-4 @ 1024 -> calibrated { min: 0.70, max: null }
    const vAnchor = await insertFact(engine1024, 'people/bob-example', 'voyage:voyage-4', 1024, 'Bob works at Acme', 1.0);
    const vExplicitNeg = await insertFact(engine1024, 'people/bob-example', 'voyage:voyage-4', 1024, 'Bob does not work at Acme', 0.96);
    const vSubtle = await insertFact(engine1024, 'people/bob-example', 'voyage:voyage-4', 1024, 'Bob left Acme for Globex', 0.72);
    const vBelow = await insertFact(engine1024, 'people/bob-example', 'voyage:voyage-4', 1024, 'Bob likes hiking', 0.67);

    // 2) openai:text-embedding-3-large @ 1536 -> calibrated { min: 0.65, max: null }
    const oAnchor = await insertFact(engine, 'people/charlie-example', 'openai:text-embedding-3-large', 1536, 'Charlie lives in Boston', 1.0);
    const oExplicitNeg = await insertFact(engine, 'people/charlie-example', 'openai:text-embedding-3-large', 1536, 'Charlie does not live in Boston', 0.93);
    const oSubtle = await insertFact(engine, 'people/charlie-example', 'openai:text-embedding-3-large', 1536, 'Charlie moved to Denver', 0.67);
    const oBelow = await insertFact(engine, 'people/charlie-example', 'openai:text-embedding-3-large', 1536, 'Charlie drinks tea', 0.60);

    // 3) Uncalibrated openai:text-embedding-3-small @ 1536 -> fallback { min: 0.80, max: null } + bounded override before LIMIT 5
    const dims = 1536;
    const model = 'openai:text-embedding-3-small';
    const anchorId = await insertFact(engine, 'people/alice-example', model, dims, 'Alice lives in Seattle', 1.0);
    const highIds: number[] = [];
    for (let i = 0; i < 6; i++) highIds.push(await insertFact(engine, 'people/alice-example', model, dims, `Alice lives in Seattle variant ${i}`, 0.99 - i * 0.001));
    const mid1 = await insertFact(engine, 'people/alice-example', model, dims, 'Alice relocated to Austin', 0.65);
    const mid2 = await insertFact(engine, 'people/alice-example', model, dims, 'Alice moved out of Washington', 0.55);
    const lowId = await insertFact(engine, 'people/alice-example', model, dims, 'Alice likes espresso', 0.2);

    const swept1024 = await factsAfter(engine1024, 'default', 0, 50);
    const swept = await factsAfter(engine, 'default', 0, 50);

    // Check voyage-4@1024 calibrated resolution + SQL unbounded band
    const vRow = swept1024.find(f => f.id === vAnchor)!;
    const vBand = resolveS9ConflictBand(vRow.embedding_model, vRow.embedding_dims);
    expect(vBand).toEqual(expectedBand('voyage:voyage-4@1024', 0.7, null, 'calibrated'));
    const vNeighbours = await conflictNeighbours(engine1024, vAnchor, 'default', vBand);
    expect(vNeighbours.map(n => n.id)).toEqual([vExplicitNeg, vSubtle]);
    expect(vNeighbours.some(n => n.id === vBelow)).toBe(false);
    expect(vNeighbours.every(n => eligibleCandidate(vRow, n, Date.now(), vBand))).toBe(true);

    // Check text-embedding-3-large@1536 calibrated resolution + SQL unbounded band
    const oRow = swept.find(f => f.id === oAnchor)!;
    const oBand = resolveS9ConflictBand(oRow.embedding_model, oRow.embedding_dims);
    expect(oBand).toEqual(expectedBand('openai:text-embedding-3-large@1536', 0.65, null, 'calibrated'));
    const oNeighbours = await conflictNeighbours(engine, oAnchor, 'default', oBand);
    expect(oNeighbours.map(n => n.id)).toEqual([oExplicitNeg, oSubtle]);
    expect(oNeighbours.some(n => n.id === oBelow)).toBe(false);
    expect(oNeighbours.every(n => eligibleCandidate(oRow, n, Date.now(), oBand))).toBe(true);

    // Check uncalibrated fallback + bounded override before LIMIT 5 + untouched similar-active.ts
    const anchorRow = swept.find(f => f.id === anchorId)!;
    expect(anchorRow.embedding_model).toBe(model);
    expect(anchorRow.embedding_dims).toBe(dims);
    expect(resolveS9ConflictBand(anchorRow.embedding_model, anchorRow.embedding_dims)).toEqual(
      expectedBand('openai:text-embedding-3-small@1536', 0.8, null, 'default'),
    );

    const defaultNeighbours = await conflictNeighbours(engine, anchorId, 'default');
    expect(defaultNeighbours).toHaveLength(5);
    expect(defaultNeighbours.every(n => highIds.includes(n.id))).toBe(true);

    const bandNeighbours = await conflictNeighbours(engine, anchorId, 'default', { min: 0.4, max: 0.75 });
    expect(bandNeighbours.map(n => n.id)).toEqual([mid1, mid2]);
    expect(bandNeighbours.every(n => n.similarity >= 0.4 && n.similarity < 0.75)).toBe(true);
    expect(bandNeighbours.some(n => n.id === lowId)).toBe(false);

    expect(eligibleCandidate(anchorRow, bandNeighbours[0]!, Date.now(), { min: 0.4, max: 0.75 })).toBe(true);
    expect(eligibleCandidate(anchorRow, defaultNeighbours[0]!, Date.now(), { min: 0.4, max: 0.75 })).toBe(false);

    // Post-forget similar-active.ts is completely UNTOUCHED (still uses CONFLICT_MIN_COSINE = 0.80)
    // Verify for both an overridden model and a calibrated model (voyage-4@1024 has vSubtle at 0.72, must NOT appear in similarActiveAfterForget)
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

    const vSimilar = await similarActiveAfterForget(engine1024, {
      factId: vAnchor,
      sourceId: 'default',
      remote: false,
      excludePrivate: false,
      committed: true,
      semanticReview: false,
    });
    expect(vSimilar.state).toBe('checked');
    expect(vSimilar.candidates.map(c => Number(c.fact_id))).toEqual([vExplicitNeg]);
  });

  test('classify.ts removes dead classifyAgainstCandidates while preserving cosineSimilarity', () => {
    expect(typeof classifyMod.cosineSimilarity).toBe('function');
    expect(classifyMod.cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0]))).toBeCloseTo(1, 6);
    expect('classifyAgainstCandidates' in classifyMod).toBe(false);
  });
});
