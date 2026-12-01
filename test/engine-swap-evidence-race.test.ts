/**
 * The swap plan's evidence re-check covers lost rows too (docs/guides/engine-swap.md#evidence_epoch_changed).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the swap gate from a verdict judged on a status read just before a shadow
 * child marked the epoch's evidence missing: the status the plan judges counted rows the epoch has lost. (2) Fails when a
 * loss record that lands after the status read and before the verdict still gives a plan, or when a loss already in the
 * status read makes the plan refuse instead of reading criteria 2 to 6 missing. (3) The existing re-check tests change the
 * epoch id, never its integrity. (4) A real PGLite brain and the real command; the loss record is written by the shadow's
 * own writer (evidence-integrity.ts), inside the status reader, so it lands after the status was built.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import type { ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { NOT_RUN_PROBE, writeFollowerFile } from '../src/shadow/follow-status.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, shadowBrainKey, shadowDirFor, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { readConfiguredEpochId, readConfiguredShadowStatus } from '../src/shadow/status-document.ts';
import { capabilitySetHash, ensureEpoch } from '../src/shadow/evidence-epoch.ts';
import { markEvidenceMissing } from '../src/shadow/evidence-integrity.ts';
import * as ledgerModule from '../src/shadow/ledger.ts';
import { withEnv } from './helpers/with-env.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

const CONFIG = { engine: 'pglite' as const, database_path: '/brains/example.pglite' };
const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:01:00.000Z', primary_engine: 'pglite', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, losses: { values: {}, not_copied: [], gaps: {} } } as unknown as SeedRecord;
const STATE: ShadowState = { version: SHADOW_STATE_VERSION, enabled: true, started_at: '2026-11-01T00:00:00.000Z', sample_rate: 0.1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' };

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });
const home = (): string => { const h = mkdtempSync(join(tmpdir(), 'gbrain-swap-race-')); homes.push(h); return h; };

let engine: BrainEngine;
beforeAll(async () => { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; }, 60_000);
afterAll(async () => { await engine.disconnect(); });
manifestIsRunningBuild();

/** A seeded, running shadow for CONFIG with an open epoch. Returns its directory and epoch id. */
function shadowWithEpoch(now: Date): { dir: string; epoch: string } {
  const dir = shadowDirFor(shadowBrainKey(CONFIG)!);
  writeShadowState(dir, STATE);
  writeSeedRecord(dir, SEED);
  writeFollowerFile(dir, { version: 1, updated_at: now.toISOString(), state: 'following', lag_ms: 0, queue_depth: 0, probe: { ...NOT_RUN_PROBE } } as never);
  const m = ensureEpoch(dir, { seed_id: SEED.seed_id, rust_addon_sha256: 'a'.repeat(64), comparator_version: 1, adapter_version: 'abi1.catalog3', capability_set_hash: capabilitySetHash(['pages']), readiness_policy_hash: 'p' }, now.getTime());
  return { dir, epoch: m.epoch_id };
}

async function plan(now: Date, afterStatusRead: () => void): Promise<{ code: number; stdout: string; error: string }> {
  let stdout = '';
  let error = '';
  const code = await runEngineSwap(['--to', 'rust', '--plan', '--json'], {
    openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
    readShadowStatus: async () => { const s = (await readConfiguredShadowStatus(() => CONFIG, now)) as ShadowStatus | null; afterStatusRead(); return s; },
    resolveBrain: () => 'host', env: {}, home: '', now,
    readEpochId: () => readConfiguredEpochId(() => CONFIG),
    out: t => { stdout += t; },
    writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? r.stderr ?? ''; return r.exitCode; },
  });
  return { code, stdout, error };
}

describe('the swap plan re-checks the evidence integrity after its last wait', () => {
  test('a loss record that lands after the status read refuses evidence_epoch_changed (retryable), never a plan on the lost rows', async () => {
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const now = new Date();
      const { dir, epoch } = shadowWithEpoch(now);
      const run = await plan(now, () => markEvidenceMissing(dir, epoch, 'append_failed:enospc'));
      expect(run.stdout).toBe(''); // before the fix: a plan, judged on a status that counted the lost rows
      expect(run.code).toBe(1);
      const env = JSON.parse(run.error);
      expect(env.code).toBe('engine_swap_refused');
      expect(env.reason).toBe('evidence_epoch_changed');
      expect(env.class).toBe('retryable');
      expect(String(env.detail)).toContain(`epoch before: ${epoch}; epoch after: ${epoch}:evidence_missing`);
    });
  });

  test('a loss record that lands while the re-check reads the ledger refuses evidence_epoch_changed, never a plan on the lost rows', async () => {
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const now = new Date();
      const { dir, epoch } = shadowWithEpoch(now);
      const original = ledgerModule.eachLedgerDay;
      let scans = 0;
      let spy: { mockRestore(): void } | null = null;
      try {
        // Armed after the status read, so only the re-check's ledger scan sees it: a shadow child marks the loss mid-scan.
        const run = await plan(now, () => {
          spy = spyOn(ledgerModule, 'eachLedgerDay').mockImplementation((d, first, each) => { scans++; markEvidenceMissing(dir, epoch, 'append_failed:enospc'); return original(d, first, each); });
        });
        expect(scans).toBe(1); // the loss landed inside the re-check's scan, after its first integrity read
        expect(run.stdout).toBe(''); // before the fix: a plan, judged on a status that counted the lost rows
        expect(run.code).toBe(1);
        const env = JSON.parse(run.error);
        expect(env.reason).toBe('evidence_epoch_changed');
        expect(String(env.detail)).toContain(`epoch before: ${epoch}; epoch after: ${epoch}:evidence_missing`);
      } finally { (spy as { mockRestore(): void } | null)?.mockRestore(); }
    });
  });

  test('a new epoch published while the re-check reads the ledger refuses evidence_epoch_changed, never a plan on the old epoch', async () => {
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const now = new Date();
      const { dir, epoch } = shadowWithEpoch(now);
      const original = ledgerModule.eachLedgerDay;
      let scans = 0;
      let next = '';
      let spy: { mockRestore(): void } | null = null;
      try {
        // Armed after the status read: a shadow child with a new addon opens a new epoch mid-scan.
        const run = await plan(now, () => {
          spy = spyOn(ledgerModule, 'eachLedgerDay').mockImplementation((d, first, each) => {
            if (scans++ === 0) next = ensureEpoch(dir, { seed_id: SEED.seed_id, rust_addon_sha256: 'b'.repeat(64), comparator_version: 1, adapter_version: 'abi1.catalog3', capability_set_hash: capabilitySetHash(['pages']), readiness_policy_hash: 'p' }, now.getTime() + 1).epoch_id;
            return original(d, first, each);
          });
        });
        expect(scans).toBe(1);
        expect(next).not.toBe(epoch); // the injection published another epoch
        expect(run.stdout).toBe(''); // before the fix: a plan, judged on the old epoch's status
        expect(run.code).toBe(1);
        const env = JSON.parse(run.error);
        expect(env.reason).toBe('evidence_epoch_changed');
        expect(String(env.detail)).toContain(`epoch before: ${epoch}; epoch after: ${epoch}:epoch_changed`);
      } finally { (spy as { mockRestore(): void } | null)?.mockRestore(); }
    });
  });

  test('a ledger line cut off after the status read (a client child, which writes no loss record, died mid-append) refuses evidence_epoch_changed, never a plan', async () => {
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const now = new Date();
      const { dir, epoch } = shadowWithEpoch(now);
      const tear = (): void => {
        mkdirSync(join(dir, 'ledger'), { recursive: true });
        appendFileSync(join(dir, 'ledger', `${now.toISOString().slice(0, 10)}.jsonl`), '{"ts":"' + now.toISOString() + '","op":"getPage","outc'); // no epoch_id: a client's row
      };
      const run = await plan(now, tear);
      expect(run.stdout).toBe(''); // before the fix: a plan, while a fresh status reads the epoch's ledger as not whole (ledger_tail_cut)
      expect(run.code).toBe(1);
      const env = JSON.parse(run.error);
      expect(env.reason).toBe('evidence_epoch_changed');
      expect(String(env.detail)).toContain(`epoch before: ${epoch}; epoch after: ${epoch}:ledger_not_whole`);
    });
  });

  // A ledger that turns unreadable after the status read: a fresh status leaves the epoch's reads absent, so the plan must not judge the older read.
  for (const [what, spoil] of [
    ['a dated day file replaced by a link', (dir: string, day: string): void => { const f = join(dir, 'ledger', `${day}.jsonl`); rmSync(f); writeFileSync(join(dir, 'elsewhere.jsonl'), ''); symlinkSync(join(dir, 'elsewhere.jsonl'), f); }],
    ['the ledger folder replaced by a file it cannot list', (dir: string): void => { rmSync(join(dir, 'ledger'), { recursive: true }); writeFileSync(join(dir, 'ledger'), 'x'); }],
  ] as const) {
    test(`${what} after the status read refuses evidence_epoch_changed, never a plan`, async () => {
      await withEnv({ GBRAIN_HOME: home() }, async () => {
        const now = new Date();
        const day = now.toISOString().slice(0, 10);
        const { dir, epoch } = shadowWithEpoch(now);
        mkdirSync(join(dir, 'ledger'), { recursive: true });
        writeFileSync(join(dir, 'ledger', `${day}.jsonl`), JSON.stringify({ ts: now.toISOString(), op: 'getPage', outcome: 'match', epoch_id: epoch }) + '\n');
        const run = await plan(now, () => spoil(dir, day));
        expect(run.stdout).toBe(''); // before the fix: a plan, judged on reads a fresh status no longer has
        expect(run.code).toBe(1);
        const env = JSON.parse(run.error);
        expect(env.reason).toBe('evidence_epoch_changed');
        expect(String(env.detail)).toContain(`epoch before: ${epoch}; epoch after: ${epoch}:ledger_unreadable`);
      });
    });
  }

  test('control: a ledger day file already unreadable in the status read gives a plan whose criteria 2 to 6 read missing (ledger_unreadable)', async () => {
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const now = new Date();
      const { dir } = shadowWithEpoch(now);
      mkdirSync(join(dir, 'ledger'), { recursive: true });
      writeFileSync(join(dir, 'elsewhere.jsonl'), '');
      symlinkSync(join(dir, 'elsewhere.jsonl'), join(dir, 'ledger', `${now.toISOString().slice(0, 10)}.jsonl`));
      const run = await plan(now, () => {});
      expect(run.error).toBe('');
      expect(run.code).toBe(0);
      const p = JSON.parse(run.stdout) as { verdict: string; criteria: Array<{ n: number; state: string; detail: string }> };
      expect(p.verdict).toBe('NOT READY');
      expect(p.criteria.filter(c => c.n >= 2 && c.n <= 6).map(c => c.state)).toEqual(['missing', 'missing', 'missing', 'missing', 'missing']);
      expect(p.criteria.find(c => c.n === 2)!.detail).toContain('(ledger_unreadable)');
    });
  });

  test('control: a loss already in the status read gives a plan whose criteria 2 to 6 read missing', async () => {
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const now = new Date();
      const { dir, epoch } = shadowWithEpoch(now);
      markEvidenceMissing(dir, epoch, 'append_failed:enospc');
      const run = await plan(now, () => {});
      expect(run.error).toBe('');
      expect(run.code).toBe(0);
      const p = JSON.parse(run.stdout) as { verdict: string; criteria: Array<{ n: number; state: string; detail: string }> };
      expect(p.verdict).toBe('NOT READY');
      expect(p.criteria.filter(c => c.n >= 2 && c.n <= 6).map(c => c.state)).toEqual(['missing', 'missing', 'missing', 'missing', 'missing']);
      expect(p.criteria.find(c => c.n === 2)!.detail).toContain('(append_failed:enospc)');
    });
  });

  /** A status that passes every criterion on 2026-12-01 (test/engine-swap-managed-storage.test.ts), for the shadow's open epoch. */
  const readyStatus = (epoch: string): ShadowStatus => ({
    epoch_id: epoch, epoch_started_at: '2026-11-20T00:00:00Z',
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
  });
  const readyPlan = async (afterStatusRead: (dir: string, epoch: string) => void): Promise<{ code: number; stdout: string; error: string }> => {
    const now = new Date('2026-12-01T00:00:00Z');
    const { dir, epoch } = shadowWithEpoch(now);
    let stdout = '';
    let error = '';
    const code = await runEngineSwap(['--to', 'rust', '--plan', '--json'], {
      openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
      readShadowStatus: async () => { const s = readyStatus(epoch); afterStatusRead(dir, epoch); return s; },
      resolveBrain: () => 'host', env: {}, home: '', now,
      readEpochId: () => readConfiguredEpochId(() => CONFIG),
      out: t => { stdout += t; },
      writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? r.stderr ?? ''; return r.exitCode; },
    });
    return { code, stdout, error };
  };

  for (const [what, detail] of [['the child\'s own pause record (op=)', 'op=searchKeyword reason=extra_row'], ['the serving process\'s pause record (privacy_diverged:)', 'privacy_diverged: child requested a pause']] as const) {
    test(`a privacy pause (${what}) that lands after the status read turns READY into evidence_epoch_changed, never a plan`, async () => {
      await withEnv({ GBRAIN_HOME: home() }, async () => {
        const run = await readyPlan((dir, epoch) => ledgerModule.appendFault(dir, { ts: new Date().toISOString(), kind: 'privacy_pause', detail, epoch_id: epoch }));
        expect(run.stdout).toBe(''); // before the fix: a READY plan for the build that just returned a forbidden row
        expect(run.code).toBe(1);
        const env = JSON.parse(run.error);
        expect(env.reason).toBe('evidence_epoch_changed');
        expect(env.class).toBe('retryable');
        expect(String(env.detail)).toContain(':privacy_paused');
      });
    });
  }

  test('control: a READY status with no pause after it gives a READY plan', async () => {
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const run = await readyPlan(() => {});
      expect(run.error).toBe('');
      expect(run.code).toBe(0);
      expect((JSON.parse(run.stdout) as { verdict: string }).verdict).toBe('READY');
    });
  });

  test('control: a pause with no epoch (a client that did not serve the read) after the status read refuses nothing', async () => {
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const run = await readyPlan((dir) => ledgerModule.appendFault(dir, { ts: new Date().toISOString(), kind: 'privacy_pause', detail: 'privacy_diverged: child requested a pause' }));
      expect(run.error).toBe('');
      expect(run.code).toBe(0);
    });
  });

  test('control: no loss, no refusal', async () => {
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const now = new Date();
      shadowWithEpoch(now);
      const run = await plan(now, () => {});
      expect(run.error).toBe('');
      expect(run.code).toBe(0);
    });
  });
});
