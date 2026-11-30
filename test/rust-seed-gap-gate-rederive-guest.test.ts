/**
 * A seeded Rust store never serves a brain that holds `needs_rederive` rows; `guest_sources` rows are copied.
 *
 * Protects: the seed does not copy `needs_rederive` (the Rust store keeps its own table and answers
 * `pageAwaitsRederive` from it, but a primary's pending rows are not carried over), so a store seeded from a brain with
 * such a row would answer that the page needs no rederive. That is safe only while a swap is refused for every brain
 * with a row there. This file seeds a real Rust store from a real PGLite primary that holds one such row and checks the
 * whole chain: the seed record counts the row as an unseeded gap, the seed swap check refuses, and the swap readiness
 * verdict fails criterion 1 with that count. `guest_sources` is in the seed plan (rust/docs/store/seed.md), so a guest
 * row is copied and is no gap.
 * Regression it catches: the seed plan dropping `needs_rederive` from the gap count without copying it, which would let
 * `gbrain engine swap --to rust` serve a purged page's kept body; or the plan losing `guest_sources`, which would
 * count every guest brain's row as a gap.
 * Not covered elsewhere: test/shadow-seed-gaps.test.ts counts gaps against a hand-made plan;
 * test/engine-swap-readiness.test.ts sets the gap total by hand. This file joins the two on the real plan.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { seedSwapCheck } from '../src/shadow/seed.ts';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { fillSeedFixture, seedInto } from './helpers/shadow-seed-fixture.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const NOW = new Date('2026-12-01T00:00:00Z');

/** A status document that passes every gating criterion, with the seed's gap total from a real seed record. */
function statusWithGaps(total: number): ShadowStatus {
  return {
    epoch_id: 'e1', epoch_started_at: '2026-11-10T00:00:00Z',
    follower: { state: 'following', lag_ms: 0, lag_ms_p99_24h: 900, lag_ms_p99_epoch: 1200, queue_depth: 0, applied_rows: 5000, coverage_watermark: { valid: true, through: 'x', invalidated_reason: null } },
    reconcile: { state: 'idle', consecutive_clean_full_passes: 3, last_clean_full_pass_at: '2026-11-30T12:00:00Z' },
    write_comparisons: { state: 'on', sample_rate: 1, comparable: 1500, unexplained_difference: 0, uncomparable: 2, capability_missing: 0 },
    fingerprints: { checked_rows: 900, mismatches: 0, probe: { state: 'pass', checked_at: '2026-11-30T00:00:00Z', server_version: '16', collation: 'C' } },
    allocators: { verified: true, checked_at: '2026-11-30T00:00:00Z' },
    seed: { seed_id: 's', finished_at: '2026-11-10T01:00:00Z', unseeded_gap_rows_total: total },
    reads: { ops: [{ op: 'search', successful: 8000, minimum: 1000 }, { op: 'get_page', successful: 4000, minimum: 1000 }], capability_missing_7d: 0, rust_error_unresolved_7d: 0, diverged_unexplained_7d: 0 },
    search: { trigram_exact_disagreements: 0, keyword_title: { ranker: 'ts_rank', exact_disagreements: 0 }, vector_recall_at_10: 0.99, primary_recall_at_10: 0.985 },
    privacy_diverged: 0,
    bench: { pairs: 150, rust_no_worse: true, filtered_vector_margin_met: true, losses: [] },
    child: { panics: 0, faults: 0 },
    drills: { backup_restore_passed: true, eval_gates_e1_e3: true },
    eligibility: { writer_hosts_7d: 1, unknown_writer_paths: 0, team_brain: false, preview_target: true },
  };
}

let primary: PGLiteEngine;
let addon: RustAddon | undefined;
const dirs: string[] = [];

beforeAll(async () => {
  primary = new PGLiteEngine();
  await primary.connect({});
  await primary.initSchema();
});

afterAll(async () => {
  await primary.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(primary);
  await fillSeedFixture(primary);
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function seedVerdict(): Promise<{ gaps: Record<string, number>; total: number; swap: ReturnType<typeof seedSwapCheck>; readiness: ReturnType<typeof evaluateReadiness> }> {
  addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-seed-gap-gate-'));
  dirs.push(dir);
  const { record } = await seedInto(primary, addon, dir, 'pglite');
  return {
    gaps: record.unseeded_gap_rows,
    total: record.unseeded_gap_rows_total,
    swap: seedSwapCheck(record),
    readiness: evaluateReadiness(statusWithGaps(record.unseeded_gap_rows_total), NOW),
  };
}

function expectRefused(v: Awaited<ReturnType<typeof seedVerdict>>, table: string): void {
  expect(v.gaps[table]).toBe(1);
  expect(v.total).toBeGreaterThanOrEqual(1);
  expect(v.swap).toMatchObject({ ok: false, code: 'unseeded_gaps' });
  expect(v.readiness.verdict).not.toBe('READY');
  const criterion1 = v.readiness.criteria.find(c => c.n === 1)!;
  expect(criterion1.state).toBe('fail');
  expect(criterion1.detail).toContain(`${v.total} unseeded gap rows`);
}

describe('the seed gap gate on needs_rederive, which the seed does not copy', () => {
  withAddon('one needs_rederive row refuses the swap and fails readiness', async () => {
    await primary.executeRaw(
      `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', '1', 'default', 'test')`,
    );
    expectRefused(await seedVerdict(), 'needs_rederive');
  });

  withAddon('one guest_sources row is copied by the seed and is no gap', async () => {
    await primary.executeRaw(`INSERT INTO sources (id, name) VALUES ('guests', 'guests') ON CONFLICT DO NOTHING`);
    await primary.executeRaw(`INSERT INTO guest_sources (source_id) VALUES ('guests') ON CONFLICT DO NOTHING`);
    const v = await seedVerdict();
    expect(v.gaps.guest_sources ?? 0).toBe(0);
    expect(v.gaps.needs_rederive ?? 0).toBe(0);
  });

  withAddon('a brain with neither row has no gap from these tables', async () => {
    const v = await seedVerdict();
    expect(v.gaps.needs_rederive ?? 0).toBe(0);
    expect(v.gaps.guest_sources ?? 0).toBe(0);
  });
});
