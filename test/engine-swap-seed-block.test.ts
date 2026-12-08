/**
 * The swap plan's seed block (docs/guides/engine-swap.md "The plan"): criterion 1 reads the plan's own fresh gap count,
 * a failed count is missing evidence (never the seed's number), and the seed block, named losses included, stays out
 * of the plan hash while every other plan key keeps its bytes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { planEngineSwap, type SwapPlanInputs } from '../src/core/engine-swap/plan.ts';
import { SHARED_SKILL_TOKEN_LOSS, type GapEvidenceReader } from '../src/core/engine-swap/seed-gap-recheck.ts';
import { renderPlanText } from '../src/commands/engine-swap.ts';
import { noSeedGaps, readinessReadyFor as readyStatus } from './helpers/swap-ready-status.ts';

/** The ready status with a clean full pass 12 h before this file's clock (readiness now needs one under 24 h old). */
const readinessReadyFor = () => { const s = readyStatus(); return { ...s, reconcile: { ...s.reconcile, last_clean_full_pass_at: '2026-11-30T12:00:00Z' } }; };

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

/**
 * The inputs the before-fixture was made with (test/fixtures/engine-swap/plan-before-seed-block.json, remade from the
 * plan the sync 23 merge tree makes with these inputs, the seed key dropped; criterion 5 carries the write bar text of
 * PR 10749 and master's compared-write list, and the policy is ruling B1 under master's managed-storage guard).
 * write_pause.rows is the planner's row estimate (pg_class.reltuples summed) of a fresh PGLite brain. Since master #10955 (0dd1ac2958) a fresh
 * brain is built from the schema snapshot instead of the 346-migration chain, and the snapshot's seed rows leave 14 estimated rows where the
 * chain left 2; the estimate is printed only and is never bound into the plan hash.
 */
const inputs = (read?: GapEvidenceReader): SwapPlanInputs => ({
  readShadowStatus: async () => readinessReadyFor(), now: new Date('2026-12-01T00:00:00Z'),
  envNames: ['GBRAIN_HOME'], services: [{ name: 'gbrain.plist', kind: 'launchd', sets: [] }],
  disk: { path: '/data', free_bytes: 1024 }, remoteMcpConfigured: false,
  ...(read ? { readGapEvidence: read } : {}),
});
const gapsOf = (gaps: Record<string, number>, digest = 'd1'): GapEvidenceReader => async () =>
  ({ gaps, total: Object.values(gaps).reduce((a, b) => a + b, 0), observed_at: '2026-11-30T12:00:00.000Z', plan_digest: digest });

describe('the plan JSON keeps its bytes, and the seed block is not bound by the plan hash', () => {
  test('every plan key but the new seed block is byte-identical to the plan before the seed block existed', async () => {
    const { seed, ...rest } = await planEngineSwap(engine, inputs(noSeedGaps));
    expect(seed.gaps.source).toBe('fresh');
    // brain_ref is a hash of this brain's random persistence id, so the fixture holds a placeholder there.
    const now = JSON.stringify(rest, null, 2).replace(/"brain_ref": "[0-9a-f]+"/, '"brain_ref": "<brain_ref>"');
    const before = readFileSync(join(import.meta.dir, 'fixtures', 'engine-swap', 'plan-before-seed-block.json'), 'utf8').trimEnd();
    expect(now).toBe(before);
  });

  test('a shared_skill_state row names the token loss in seed.named_losses and the text plan, and its absence does not change the plan hash', async () => {
    const withRow = await planEngineSwap(engine, inputs(noSeedGaps));
    expect(withRow.seed.named_losses).toEqual([SHARED_SKILL_TOKEN_LOSS]);
    expect(renderPlanText(withRow).split('\n').filter(l => l === SHARED_SKILL_TOKEN_LOSS)).toHaveLength(1);
    const saved = await engine.executeRaw<Record<string, unknown>>('SELECT * FROM shared_skill_state');
    expect(saved.length).toBe(1);
    await engine.executeRaw('DELETE FROM shared_skill_state');
    try {
      const without = await planEngineSwap(engine, inputs(noSeedGaps));
      expect(without.seed.named_losses).toEqual([]);
      expect(renderPlanText(without)).not.toContain('Named loss: shared-skill');
      expect(without.plan_hash).toBe(withRow.plan_hash);
    } finally {
      await engine.executeRaw('INSERT INTO shared_skill_state SELECT * FROM json_populate_record(NULL::shared_skill_state, $1::text::json)', [JSON.stringify(saved[0])]);
    }
  });

  test('the seed block (time, digest, source) does not move the hash while criterion 1 keeps its state', async () => {
    const a = await planEngineSwap(engine, inputs(gapsOf({}, 'd1')));
    const b = await planEngineSwap(engine, inputs(async () => ({ gaps: {}, total: 0, observed_at: '2026-12-01T00:00:00.000Z', plan_digest: 'd2' })));
    expect(a.seed.gaps.plan_digest).toBe('d1');
    expect(b.plan_hash).toBe(a.plan_hash);
  });
});

describe('criterion 1 reads the fresh gap count, not the seed number', () => {
  test('a fresh count above zero fails criterion 1 with the counts and time, though the seed counted 0', async () => {
    const p = await planEngineSwap(engine, inputs(gapsOf({ belief_events: 2, shared_skill_heads: 1 })));
    expect(p.criteria[0]).toMatchObject({ n: 1, state: 'fail' });
    expect(p.criteria[0]!.detail).toBe('3 unseeded gap rows (counted on the primary at 2026-11-30T12:00:00.000Z: belief_events 2, shared_skill_heads 1)');
    expect(p.verdict).toBe('NOT READY');
    expect(p.seed.gaps).toEqual({ source: 'fresh', total: 3, by_gap: { belief_events: 2, shared_skill_heads: 1 }, observed_at: '2026-11-30T12:00:00.000Z', plan_digest: 'd1' });
    expect(renderPlanText(p)).toContain('Seed gaps: 3 row(s) with no home in the Rust store, counted on the primary at 2026-11-30T12:00:00.000Z (belief_events 2, shared_skill_heads 1)');
  });

  test('a fresh count of zero passes criterion 1 though the seed counted gaps', async () => {
    const p = await planEngineSwap(engine, { ...inputs(noSeedGaps), readShadowStatus: async () => ({ ...readinessReadyFor(), seed: { seed_id: 's', finished_at: '2026-11-10T01:00:00Z', unseeded_gap_rows_total: 7 } }) });
    expect(p.criteria[0]!.state).toBe('pass');
    expect(p.verdict).toBe('READY');
    expect(p.seed.completion).toEqual({ seed_id: 's', finished_at: '2026-11-10T01:00:00Z' });
  });

  test('a status with no seed record stays missing whatever the fresh count says', async () => {
    const { seed: _gone, ...noSeed } = readinessReadyFor();
    const p = await planEngineSwap(engine, { ...inputs(noSeedGaps), readShadowStatus: async () => noSeed });
    expect(p.criteria[0]!.state).toBe('missing');
    expect(p.missing_fields).toContain('seed.unseeded_gap_rows_total');
  });
});

describe('a fresh count that fails is missing evidence (fail closed)', () => {
  for (const [name, read] of [
    ['no reader wired', undefined],
    ['the reader throws', (async () => { throw Object.assign(new Error('the seed plan could not be read'), { code: 'rust_engine_addon_missing' }); }) as GapEvidenceReader],
  ] as const) {
    test(`${name}: source seed, fresh_error set, criterion 1 missing, never READY on the seed's 0`, async () => {
      const p = await planEngineSwap(engine, inputs(read));
      expect(p.seed.gaps.source).toBe('seed');
      expect(p.seed.gaps.total).toBe(0);
      expect(p.seed.gaps.observed_at).toBe('2026-11-10T01:00:00Z');
      expect(p.seed.gaps.fresh_error).toBeTruthy();
      expect(p.seed.gaps.plan_digest).toBeUndefined();
      expect(p.criteria[0]!.state).toBe('missing');
      expect(p.criteria[0]!.detail).toContain('seed_gaps.fresh');
      expect(p.missing_fields).toContain('seed_gaps.fresh');
      expect(p.verdict).toBe('NOT READY');
      expect(renderPlanText(p)).toContain('Seed gaps: the count on the primary failed');
    });
  }
  test('the thrown code and message reach fresh_error', async () => {
    const p = await planEngineSwap(engine, inputs(async () => { throw Object.assign(new Error('no addon'), { code: 'rust_engine_addon_missing' }); }));
    expect(p.seed.gaps.fresh_error).toBe('rust_engine_addon_missing: no addon');
  });
});
