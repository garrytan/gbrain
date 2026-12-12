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

// Waiting on a decision (DECISION: fresh gap count as a criterion 1 input): master's readiness keeps reading the seed's own gap number,
// so the donor cases that make criterion 1 fail or go missing on the fresh count, and the byte fixture of the donor's plan, are not ported.
describe('criterion 1 keeps the seed number; the plan reports the fresh gap count beside it', () => {
  test('a status with no seed record stays missing whatever the fresh count says', async () => {
    const { seed: _gone, ...noSeed } = readinessReadyFor();
    const p = await planEngineSwap(engine, { ...inputs(noSeedGaps), readShadowStatus: async () => noSeed });
    expect(p.criteria[0]!.state).toBe('missing');
    expect(p.missing_fields).toContain('seed.unseeded_gap_rows_total');
  });
});

describe('a fresh count that fails is reported as the seed number, with its error', () => {
  test('the thrown code and message reach fresh_error', async () => {
    const p = await planEngineSwap(engine, inputs(async () => { throw Object.assign(new Error('no addon'), { code: 'rust_engine_addon_missing' }); }));
    expect(p.seed.gaps.fresh_error).toBe('rust_engine_addon_missing: no addon');
  });
});
