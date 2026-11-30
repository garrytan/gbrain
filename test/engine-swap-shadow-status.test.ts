/**
 * The engine swap reads the shadow's own status document (docs/guides/engine-swap.md#plan, #no_shadow).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the swap verdict in production: before this, `gbrain engine swap`
 * was never given the shadow status, so every criterion read as missing and the swap could never be READY. (2) Fails
 * when the swap reads a different document than `gbrain engine shadow status --json` prints, when a brain with no
 * shadow is not refused as `no_shadow`, when a failed fingerprint probe in the shadow's files does not reach the
 * verdict as a failed criterion 7, or when extra probe fields the shadow adds break criterion 7. (3) The
 * readiness evaluator tests (test/engine-swap-readiness.test.ts) take a hand-made document; nothing tested the read
 * from the shadow's files. (4) No seam on the read: real shadow files written by the shadow's own writers under a
 * temporary GBRAIN_HOME, and the real shadow status command.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap, renderPlanText } from '../src/commands/engine-swap.ts';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { planEngineSwap, type SwapPlan } from '../src/core/engine-swap/plan.ts';
import { appendPass, NOT_RUN_PROBE, writeFollowerFile, type FollowerFile } from '../src/shadow/follow-status.ts';
import { backupRecordPath } from '../src/shadow/drill-status.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { isPreviewTarget } from '../src/shadow/eligibility.ts';
import { ADDON_SHA, BUILD, gatesObject, pinFor, writeCache, writeStoreFiles } from './helpers/shadow-drill-fixtures.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, shadowBrainKey, shadowDirFor, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { readConfiguredEpochId, readConfiguredShadowStatus, shadowStatusDocument } from '../src/shadow/status-document.ts';
import { capabilitySetHash, ensureEpoch } from '../src/shadow/evidence-epoch.ts';
import { withEnv } from './helpers/with-env.ts';

const CONFIG = { engine: 'pglite' as const, database_path: '/brains/example.pglite' };
const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:01:00.000Z', primary_engine: 'pglite', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, losses: { values: {}, not_copied: [], gaps: {} } } as unknown as SeedRecord;
const STATE: ShadowState = { version: SHADOW_STATE_VERSION, enabled: true, started_at: '2026-11-01T00:00:00.000Z', sample_rate: 0.1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' };

function follower(now: Date, probe: Record<string, unknown>): FollowerFile {
  return {
    version: 1, epoch_id: SEED.seed_id, seed_id: SEED.seed_id, epoch_started_at: SEED.finished_at, updated_at: now.toISOString(), applied_rows: 40, queue_depth: 0, lag_ms: 0,
    last_seq: 7, watermark: { valid: true, through: now.toISOString(), invalidated_reason: null }, lag: { epoch: [5], hours: {} },
    fingerprints: { checked_rows: 900, mismatches: 0 }, probe: probe as unknown as FollowerFile['probe'], allocators: { verified: true, checked_at: now.toISOString() },
  };
}

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });
const home = (): string => { const h = mkdtempSync(join(tmpdir(), 'gbrain-swap-shadow-')); homes.push(h); return h; };

/** Writes a seeded, running shadow for CONFIG with the shadow's own writers. Returns its directory. */
function writeShadow(now: Date, probe: Record<string, unknown>): string {
  const dir = shadowDirFor(shadowBrainKey(CONFIG)!);
  writeShadowState(dir, STATE);
  writeSeedRecord(dir, SEED);
  writeFollowerFile(dir, follower(now, probe));
  return dir;
}

let engine: BrainEngine;
beforeAll(async () => { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; }, 60_000);
afterAll(async () => { await engine.disconnect(); });

async function swapPlan(now: Date): Promise<{ code: number; plan: SwapPlan; text: string }> {
  const run = async (json: boolean) => {
    let stdout = '';
    let error = '';
    const code = await runEngineSwap(['--to', 'rust', '--plan', ...(json ? ['--json'] : [])], {
      openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
      readShadowStatus: async () => (await readConfiguredShadowStatus(() => CONFIG, now)) as ShadowStatus | null, resolveBrain: () => 'host', env: {}, home: '', now,
      readEpochId: () => readConfiguredEpochId(() => CONFIG),
      out: t => { stdout += t; },
      writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? r.stderr ?? ''; return r.exitCode; },
    });
    if (code !== 0) throw new Error(`swap plan exited ${code}: ${error}`);
    return { code, stdout };
  };
  const json = await run(true);
  const text = await run(false);
  return { code: json.code, plan: JSON.parse(json.stdout) as SwapPlan, text: text.stdout };
}

describe('the engine swap reads the shadow status document', () => {
  test('the swap reads exactly the document `gbrain engine shadow status --json` prints', async () => {
    const h = home();
    await withEnv({ GBRAIN_HOME: h }, async () => {
      const now = new Date();
      const dir = writeShadow(now, { ...NOT_RUN_PROBE, state: 'pass', checked_at: now.toISOString(), server_version: '16', collation: 'C' });
      let printed = '';
      expect(await runEngineShadow(['status', '--json'], { config: () => CONFIG, out: l => { printed += l; }, now: () => now })).toBe(0);
      const doc = await shadowStatusDocument({ key: shadowBrainKey(CONFIG)!, dir }, now);
      expect(JSON.parse(printed)).toEqual(JSON.parse(JSON.stringify(doc)));
      expect(await readConfiguredShadowStatus(() => CONFIG, now)).toEqual(doc as never);
    });
  });

  // The swap plan's epoch re-check reads the epoch file alone, after its last storage-mode query; it must name the same
  // epoch the status document does, or every plan on an open epoch would refuse evidence_epoch_changed.
  test('the epoch re-check names the epoch the status document names, and none when no epoch or no shadow', async () => {
    const h = home();
    await withEnv({ GBRAIN_HOME: h }, async () => {
      expect(readConfiguredEpochId(() => CONFIG)).toBeNull();
      const now = new Date();
      const dir = writeShadow(now, { ...NOT_RUN_PROBE, state: 'pass', checked_at: now.toISOString(), server_version: '16', collation: 'C' });
      expect(readConfiguredEpochId(() => CONFIG)).toBe((await readConfiguredShadowStatus(() => CONFIG, now))!.epoch_id ?? null);
      ensureEpoch(dir, { seed_id: SEED.seed_id, rust_addon_sha256: 'a'.repeat(64), comparator_version: 1, adapter_version: 'abi1.catalog3', capability_set_hash: capabilitySetHash(['pages']), readiness_policy_hash: 'p' }, now.getTime());
      const id = readConfiguredEpochId(() => CONFIG);
      expect(id).toMatch(/^[0-9a-f]{16}$/);
      expect((await readConfiguredShadowStatus(() => CONFIG, now))!.epoch_id).toBe(id);
      expect((await swapPlan(now)).plan.verdict).toBe('NOT READY'); // the re-check agrees, so the plan is read, not refused
    });
  });

  test('no shadow for this brain: NOT READY with reason no_shadow, pointing at `gbrain engine shadow start`', async () => {
    const h = home();
    await withEnv({ GBRAIN_HOME: h }, async () => {
      const now = new Date();
      expect(await readConfiguredShadowStatus(() => CONFIG, now)).toBeNull();
      const { plan, text } = await swapPlan(now);
      expect(plan.verdict).toBe('NOT READY');
      expect(plan.reason).toBe('no_shadow');
      expect(plan.shadow).toBe(false);
      expect(text).toContain('verdict: NOT READY (no_shadow)');
      expect(text).toContain('gbrain engine shadow start');
      expect(text.indexOf('gbrain engine shadow seed')).toBeGreaterThan(-1);
      expect(text.indexOf('gbrain engine shadow seed')).toBeLessThan(text.indexOf('gbrain engine shadow start')); // seed refuses while shadow mode is on
      expect(renderPlanText(plan)).toBe(text);
    });
  });

  test('a failed fingerprint probe in the shadow files fails criterion 7', async () => {
    const h = home();
    await withEnv({ GBRAIN_HOME: h }, async () => {
      const now = new Date();
      writeShadow(now, { state: 'fail', checked_at: now.toISOString(), server_version: '16', collation: 'en_US.utf8', mismatches: 3 });
      const { plan } = await swapPlan(now);
      expect(plan.shadow).toBe(true);
      expect(plan.verdict).toBe('NOT READY');
      const c7 = plan.criteria.find(c => c.n === 7)!;
      expect(c7.state).toBe('fail');
      expect(c7.detail).toContain('the fingerprint probe failed');
      // No shadow writes eligibility evidence yet, and a missing topology outranks every other reason
      // (test/engine-swap-readiness.test.ts), so the named reason is writer_coverage_unknown until it does.
      expect(plan.reason).toBe('writer_coverage_unknown');
      // The follower fields the shadow writes reach the swap: they are not in the missing list.
      for (const f of ['fingerprints.mismatches', 'fingerprints.probe.state', 'allocators.verified', 'follower.lag_ms_p99_epoch']) expect(plan.missing_fields).not.toContain(f);
    });
  });

  test('extra fields the shadow adds under fingerprints.probe are ignored; criterion 7 still passes', async () => {
    const h = home();
    await withEnv({ GBRAIN_HOME: h }, async () => {
      const now = new Date();
      writeShadow(now, {
        state: 'pass', checked_at: now.toISOString(), server_version: '16', collation: 'C', mismatches: 0,
        ctype: 'C', locale_provider: 'libc', locale: 'C', differing_code_points: [], differing_code_points_total: 0, corpus_mismatches: 0, facts_with_differing_code_points: 0,
      });
      const { plan } = await swapPlan(now);
      expect(plan.criteria.find(c => c.n === 7)!.state).toBe('pass');
      expect(plan.reason).not.toBe('fingerprint_semantics_differ');
    });
  });

  test('the evaluator names no_shadow for a missing document', () => {
    const v = evaluateReadiness(null, new Date());
    expect(v.verdict).toBe('NOT READY');
    expect(v.reason).toBe('no_shadow');
  });
});

describe('the production `gbrain engine swap` command', () => {
  /** Runs the CLI's own `engine swap --to rust --plan --json` and returns the plan it printed. */
  async function cliPlan(): Promise<SwapPlan> {
    const { run } = await import('../src/cli/commands/engine.ts');
    let printed = '';
    const write = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => { printed += s; return true; };
    try { await run(['swap', '--to', 'rust', '--plan', '--json']); } finally { (process.stdout as unknown as { write: typeof write }).write = write; }
    return JSON.parse(printed) as SwapPlan;
  }

  // Two real brains, built once: one healthy with a writer row, one whose evidence table is gone.
  let healthyHome = '';
  let brokenHome = '';
  const brainHomes: string[] = [];
  afterAll(() => { for (const h of brainHomes.splice(0)) rmSync(h, { recursive: true, force: true }); });
  beforeAll(async () => {
    for (const broken of [false, true]) {
      const h = mkdtempSync(join(tmpdir(), 'gbrain-swap-cli-'));
      brainHomes.push(h);
      mkdirSync(join(h, '.gbrain'), { recursive: true });
      const config = { engine: 'pglite' as const, database_path: join(h, 'brain.pglite') };
      writeFileSync(join(h, '.gbrain', 'config.json'), JSON.stringify(config));
      const brain = new PGLiteEngine();
      await brain.connect({ database_path: config.database_path });
      await brain.initSchema();
      await brain.executeRaw(`INSERT INTO engine_writer_observations (host_id, application_name, process_kind, gbrain_version, write_protocol) VALUES ('11111111-1111-4111-8111-111111111111', 'gbrain cli:1:abcdef01', 'cli', 'test', 2)`);
      if (broken) await brain.executeRaw('ALTER TABLE engine_writer_observations RENAME TO engine_writer_observations_moved');
      await brain.disconnect();
      if (broken) brokenHome = h; else healthyHome = h;
    }
  }, 120_000);

  /** Seeds a running shadow for the brain under `h` and prints criterion 11 as the production command reads it. */
  async function criterion11(h: string): Promise<string> {
    return withEnv({ GBRAIN_HOME: h, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const config = { engine: 'pglite' as const, database_path: join(h, 'brain.pglite') };
      const now = new Date();
      const dir = shadowDirFor(shadowBrainKey(config)!);
      writeShadowState(dir, STATE);
      writeSeedRecord(dir, { ...SEED, primary_engine: 'pglite' });
      writeFollowerFile(dir, follower(now, { ...NOT_RUN_PROBE, state: 'pass', checked_at: now.toISOString(), server_version: '16', collation: 'C' }));
      return (await cliPlan()).criteria.find(c => c.n === 11)!.state;
    });
  }

  test('it hands its open brain to the status document: criterion 11 reads the brain\'s own writer rows', async () => {
    // One host in the brain's own rows and no unknown path: the criterion is no longer "missing".
    expect(await criterion11(healthyHome)).toBe('pass');
  }, 120_000);

  test('a brain whose evidence table is broken leaves the writer fields out: criterion 11 is missing, never pass', async () => {
    expect(await criterion11(brokenHome)).toBe('missing');
  }, 120_000);
});

// The follower's own state reaches the swap verdict (docs/guides/engine-swap.md#follower_behind). A stopped follower or
// a seed that needs reseeding keeps its last lag and queue (zero, valid watermark), so only `follower.state` shows the
// shadow is not following. Every shadow file comes from the shadow's own writers; only the read, search, write,
// privacy and child counts (other criteria, measured by the serving process) are filled in passing.
// Criterion 11 refuses every host that is not a preview target (linux-x64-glibc, darwin-arm64), so a complete shadow
// is READY only there; on any other host these scenarios have no READY control to differ from, and are skipped.
describe.skipIf(!isPreviewTarget(detectAddonTarget()))('the swap plan reads the follower state the shadow writes', () => {
  const DAY = 86_400_000;
  const passing = (doc: Record<string, unknown>): ShadowStatus => ({
    ...doc,
    reads: { ops: [{ op: 'search', successful: 8000, minimum: 1000 }, { op: 'get_page', successful: 4000, minimum: 1000 }], capability_missing_7d: 0, rust_error_unresolved_7d: 0, diverged_unexplained_7d: 0 },
    search: { trigram_exact_disagreements: 0, keyword_title: { ranker: 'ts_rank', exact_disagreements: 0 }, vector_recall_at_10: 0.99, primary_recall_at_10: 0.985 },
    write_comparisons: { state: 'measured', sample_rate: 1, comparable: 1500, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 },
    privacy_diverged: 0,
    child: { panics: 0, faults: 0 },
  } as ShadowStatus);

  /** A shadow 15 days into its epoch with three clean full passes, a passed restore drill and eval gates for this host:
   * every file READY needs. `followerAgeMs` is how long ago follower.json was written; `digests` marks the seed. */
  async function plan(o: { followerAgeMs?: number; digests?: boolean } = {}): Promise<SwapPlan> {
    const now = new Date();
    const dir = join(home(), 'shadow');
    const target = detectAddonTarget()!;
    const build = { ...BUILD, addon_target: target };
    mkdirSync(dir, { recursive: true });
    writeShadowState(dir, { ...STATE, enabled: true, started_at: new Date(now.getTime() - 16 * DAY).toISOString() });
    writeSeedRecord(dir, { ...SEED, ...(o.digests === false ? {} : { digests: true }) } as SeedRecord);
    writeStoreFiles(dir);
    const epoch = ensureEpoch(dir, {
      seed_id: SEED.seed_id, rust_addon_sha256: ADDON_SHA, comparator_version: 1, adapter_version: 'abi1.catalog1', capability_set_hash: 'caps', readiness_policy_hash: 'policy',
    }, now.getTime() - 15 * DAY, build);
    const written = new Date(now.getTime() - (o.followerAgeMs ?? 0));
    writeFollowerFile(dir, {
      ...follower(written, { ...NOT_RUN_PROBE, state: 'pass', checked_at: written.toISOString(), server_version: '16', collation: 'C' }),
      evidence_epoch: epoch.epoch_id,
    });
    for (let i = 3; i >= 1; i--) {
      const finished = new Date(now.getTime() - i * 3_600_000);
      appendPass(dir, { id: `full-${i}`, kind: 'full', started_at: new Date(finished.getTime() - 600_000).toISOString(), finished_at: finished.toISOString(), repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0, epoch_id: epoch.epoch_id });
    }
    mkdirSync(join(dir, 'drills'), { recursive: true });
    writeFileSync(backupRecordPath(dir), JSON.stringify({ version: 1, method: 'online_logical', epoch_id: epoch.epoch_id, pass: true, scratch_deleted: true }));
    const gates = JSON.stringify(gatesObject(f => { f.target = target; }));
    writeCache(dir, gates, pinFor(gates, p => { p.target = target; }));
    const doc = await shadowStatusDocument({ key: shadowBrainKey(CONFIG)!, dir }, now, engine);
    return planEngineSwap(engine, { readShadowStatus: async () => passing(doc as unknown as Record<string, unknown>), readEpochId: () => epoch.epoch_id, now });
  }

  beforeAll(async () => {
    await engine.executeRaw(`INSERT INTO engine_writer_observations (host_id, application_name, process_kind, gbrain_version, write_protocol) VALUES ('11111111-1111-4111-8111-111111111111', 'gbrain cli:1:abcdef01', 'cli', 'test', 2)`);
  });

  test('a following follower on a complete shadow is READY (the control)', async () => {
    const p = await plan();
    expect(p.criteria.filter(c => c.gating && c.state !== 'pass').map(c => `${c.n}: ${c.state} ${c.detail}`)).toEqual([]);
    expect(p.verdict).toBe('READY');
  }, 60_000);

  test.each([
    ['10 minutes', 600_000, 'the follower is stopped'],
    ['2 hours', 7_200_000, 'the follower is stopped'],
  ] as const)('a follower that last wrote %s ago is stopped: NOT READY, and criterion 1 says so', async (_age, ms, detail) => {
    const p = await plan({ followerAgeMs: ms });
    expect(p.verdict).toBe('NOT READY');
    expect(p.reason as string | null).toBe('follower_behind');
    expect(p.criteria.filter(c => c.gating && c.state !== 'pass').map(c => c.n)).toEqual([1]); // only the follower differs from the control
    const c1 = p.criteria.find(c => c.n === 1)!;
    expect(c1.state).toBe('fail');
    expect(c1.detail).toContain(detail);
  }, 60_000);

  test('a seed without row digests needs reseeding: NOT READY, and criterion 1 says so', async () => {
    const p = await plan({ digests: false });
    expect(p.verdict).toBe('NOT READY');
    expect(p.reason as string | null).toBe('follower_behind');
    expect(p.criteria.filter(c => c.gating && c.state !== 'pass').map(c => c.n)).toEqual([1]); // only the follower differs from the control
    const c1 = p.criteria.find(c => c.n === 1)!;
    expect(c1.state).toBe('fail');
    expect(c1.detail).toContain('the seed needs reseeding');
  }, 60_000);
});
