/**
 * Criterion 5 (the write bar) never passes on a PGLite primary (docs/guides/engine-swap.md, criterion 5).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the swap gate from a false pass. A PGLite brain builds no write sampler
 * (src/shadow/attach.ts), and the report says PGLite brains cannot pass criterion 5, but the evaluator only read the
 * write tally: a tally saved on a PGLite brain by an earlier build that did sample (same adapter version, same epoch)
 * still passed criterion 5. (2) Fails when a PGLite primary with a nonempty, clean write tally of at least the bar
 * gets anything but `missing` for criterion 5, through the real swap plan command or the evaluator alone, or when a
 * Postgres or Rust primary's criterion 5 row changes by one byte. (3) The other readiness tests use documents with no
 * primary engine; nothing judged a PGLite brain's write tally. (4) No seam on the read: real shadow files under a
 * temporary GBRAIN_HOME, the real status document, a real PGLite brain and the real `engine swap --plan` command; only
 * the running build's epoch inputs are taken from the manifest (test/helpers/shadow-epoch-running.ts).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import { evaluateReadiness, MIN_WRITE_COMPARISONS, type CriterionRow, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import type { SwapPlan } from '../src/core/engine-swap/plan.ts';
import { NOT_RUN_PROBE, writeFollowerFile, type FollowerFile } from '../src/shadow/follow-status.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, shadowBrainKey, shadowDirFor, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { readConfiguredEpochId, readConfiguredShadowStatus } from '../src/shadow/status-document.ts';
import { capabilitySetHash, ensureEpoch } from '../src/shadow/evidence-epoch.ts';
import { writeTallyPath } from '../src/shadow/write-compare.ts';
import { withEnv } from './helpers/with-env.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

const CONFIG = { engine: 'pglite' as const, database_path: '/brains/write-bar.pglite' };
const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:01:00.000Z', primary_engine: 'pglite', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, losses: { values: {}, not_copied: [], gaps: {} } } as unknown as SeedRecord;
const STATE: ShadowState = { version: SHADOW_STATE_VERSION, enabled: true, started_at: '2026-11-01T00:00:00.000Z', sample_rate: 0.1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' };
const NOW = new Date('2026-12-01T00:00:00Z');

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });
const home = (): string => { const h = mkdtempSync(join(tmpdir(), 'gbrain-swap-pglite-bar-')); homes.push(h); return h; };

let engine: BrainEngine;
beforeAll(async () => { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; }, 60_000);
afterAll(async () => { await engine.disconnect(); });
manifestIsRunningBuild();

/** A seeded, running PGLite shadow whose current epoch holds a saved write tally of `comparable` clean comparisons. */
function pgliteShadowWithTally(now: Date, comparable: number): string {
  const dir = shadowDirFor(shadowBrainKey(CONFIG)!);
  writeShadowState(dir, STATE);
  writeSeedRecord(dir, SEED);
  const epoch = ensureEpoch(dir, { seed_id: SEED.seed_id, rust_addon_sha256: 'a'.repeat(64), comparator_version: 1, adapter_version: 'abi1.catalog3', capability_set_hash: capabilitySetHash(['pages']), readiness_policy_hash: 'p' }, now.getTime() - 86_400_000).epoch_id;
  writeFollowerFile(dir, {
    version: 1, epoch_id: SEED.seed_id, seed_id: SEED.seed_id, evidence_epoch: epoch, epoch_started_at: SEED.finished_at, updated_at: now.toISOString(), applied_rows: 40, queue_depth: 0, lag_ms: 0,
    last_seq: 7, watermark: { valid: true, through: now.toISOString(), invalidated_reason: null }, lag: { epoch: [5], hours: {} },
    fingerprints: { checked_rows: 900, mismatches: 0 }, probe: NOT_RUN_PROBE, allocators: { verified: true, checked_at: now.toISOString() },
  } as unknown as FollowerFile);
  writeFileSync(writeTallyPath(dir), JSON.stringify({
    version: 1, epoch_id: epoch, updated_at: now.toISOString(), comparable, unexplained_difference: 0, uncomparable: 0, capability_missing: 0,
    capability_missing_by_family: {}, uncomparable_by_reason: {}, in_flight: [],
  }));
  return dir;
}

/** The real `gbrain engine swap --to rust --plan --json` on the PGLite brain, reading the shadow files above. */
async function swapPlan(now: Date): Promise<SwapPlan> {
  let stdout = '';
  let error = '';
  const code = await runEngineSwap(['--to', 'rust', '--plan', '--json'], {
    openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
    readShadowStatus: async () => (await readConfiguredShadowStatus(() => CONFIG, now)) as ShadowStatus | null, resolveBrain: () => 'host', env: {}, home: '', now,
    readEpochId: () => readConfiguredEpochId(() => CONFIG),
    out: t => { stdout += t; },
    writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? r.stderr ?? ''; return r.exitCode; },
  });
  if (code !== 0) throw new Error(`swap plan exited ${code}: ${error}`);
  return JSON.parse(stdout) as SwapPlan;
}

/** A shadow status that passes every criterion on 2026-12-01 (test/engine-swap-readiness.test.ts), with `primary` as the shadow state's primary engine. */
function readyDoc(primary?: string): ShadowStatus {
  return {
    epoch_id: 'e1', epoch_started_at: '2026-11-10T00:00:00Z',
    follower: { state: 'following', lag_ms: 0, lag_ms_p99_24h: 900, lag_ms_p99_epoch: 1200, queue_depth: 0, applied_rows: 5000, coverage_watermark: { valid: true, through: 'x', invalidated_reason: null } },
    reconcile: { state: 'idle', consecutive_clean_full_passes: 3, last_clean_full_pass_at: '2026-11-30T12:00:00Z' },
    write_comparisons: { state: 'on', sample_rate: 1, comparable: 1500, unexplained_difference: 0, uncomparable: 2, capability_missing: 0 },
    fingerprints: { checked_rows: 900, mismatches: 0, probe: { state: 'pass', checked_at: '2026-11-30T00:00:00Z', server_version: '16', collation: 'C' } },
    allocators: { verified: true, checked_at: '2026-11-30T00:00:00Z' },
    seed: { seed_id: 's', finished_at: '2026-11-10T01:00:00Z', unseeded_gap_rows_total: 0 },
    reads: { ops: [{ op: 'search', successful: 8000, minimum: 1000 }, { op: 'get_page', successful: 4000, minimum: 1000 }], capability_missing_7d: 0, rust_error_unresolved_7d: 0, diverged_unexplained_7d: 0 },
    search: { trigram_exact_disagreements: 0, keyword_title: { ranker: 'ts_rank', exact_disagreements: 0 }, vector_recall_at_10: 0.99, primary_recall_at_10: 0.985 },
    privacy_diverged: 0,
    bench: { pairs: 150, rust_no_worse: true, filtered_vector_margin_met: true, losses: [] },
    child: { panics: 0, faults: 0 },
    drills: { backup_restore_passed: true, eval_gates_e1_e3: true },
    eligibility: { writer_hosts_7d: 1, unknown_writer_paths: 0, team_brain: false, preview_target: true },
    ...(primary === undefined ? {} : { state: { primary_engine: primary } }),
  } as ShadowStatus;
}

const row5 = (rows: CriterionRow[]): CriterionRow => rows.find(c => c.n === 5)!;
const sha = (row: CriterionRow): string => createHash('sha256').update(JSON.stringify(row)).digest('hex');

describe('criterion 5 never passes on a PGLite primary', () => {
  test('a saved PGLite write tally of 1,000 clean comparisons gives criterion 5 missing in the real swap plan, never pass', async () => {
    await withEnv({ GBRAIN_HOME: home(), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      pgliteShadowWithTally(NOW, MIN_WRITE_COMPARISONS);
      const doc = await readConfiguredShadowStatus(() => CONFIG, NOW);
      // The tally is real evidence on disk: the status document reads it as measured, nonempty and clean.
      expect(doc?.write_comparisons).toMatchObject({ state: 'measured', comparable: MIN_WRITE_COMPARISONS, unexplained_difference: 0 });
      const plan = await swapPlan(NOW);
      expect(plan.from).toBe('pglite');
      const c5 = row5(plan.criteria);
      expect(c5.state).not.toBe('pass');
      expect(c5.state).toBe('missing');
      expect(c5.detail).toContain('the primary is PGLite');
      expect(plan.verdict).toBe('NOT READY');
      // The evaluator alone, given only the document (no open brain), reads the shadow's primary engine and refuses too.
      expect(row5(evaluateReadiness(doc as unknown as ShadowStatus, NOW).criteria).state).toBe('missing');
    });
  });

  test('a document that passes every other criterion is NOT READY on a PGLite primary, with only criterion 5 short', () => {
    for (const v of [evaluateReadiness(readyDoc('pglite'), NOW), evaluateReadiness(readyDoc(), NOW, undefined, { primaryEngine: 'pglite' }), evaluateReadiness(readyDoc('postgres'), NOW, undefined, { primaryEngine: 'pglite' })]) {
      expect(v.verdict).toBe('NOT READY');
      expect(row5(v.criteria).state).toBe('missing');
      expect(v.criteria.filter(c => c.gating && c.state !== 'pass').map(c => c.n)).toEqual([5]);
    }
  });
});

describe('Postgres and Rust primaries keep their criterion 5 result byte for byte', () => {
  // The digest of the criterion 5 row these documents gave before PGLite was refused (d8fe5ffda3): a pass with 1500 comparable.
  const PINNED = 'ad17f8a02c34624a9d15aa6c9fdb68d884514324b7450f10fc925e038c21236d';
  test('a Postgres primary: the same passing criterion 5 row and a READY verdict', () => {
    for (const v of [evaluateReadiness(readyDoc('postgres'), NOW), evaluateReadiness(readyDoc('postgres'), NOW, undefined, { primaryEngine: 'postgres' }), evaluateReadiness(readyDoc(), NOW, undefined, { primaryEngine: 'postgres' })]) {
      expect(row5(v.criteria).state).toBe('pass');
      expect(sha(row5(v.criteria))).toBe(PINNED);
      expect(v.verdict).toBe('READY');
    }
  });
  test('a Rust primary: the same passing criterion 5 row and a READY verdict', () => {
    for (const v of [evaluateReadiness(readyDoc('rust'), NOW), evaluateReadiness(readyDoc('rust'), NOW, undefined, { primaryEngine: 'rust' }), evaluateReadiness(readyDoc(), NOW, undefined, { primaryEngine: 'rust' })]) {
      expect(row5(v.criteria).state).toBe('pass');
      expect(sha(row5(v.criteria))).toBe(PINNED);
      expect(v.verdict).toBe('READY');
    }
  });
});
