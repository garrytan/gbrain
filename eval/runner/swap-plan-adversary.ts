/**
 * Rust swap-plan adversary: does gbrain's swap plan refuse evidence that should
 * not let a brain move to the Rust engine?
 *
 * gbrain's \`engine swap --plan\` reads shadow mode's evidence and says READY or
 * NOT READY; the swap that follows trusts a READY. This runner feeds it the
 * controls and adversarial cases in eval/generators/swap-plan-adversary-cases.ts
 * at two layers:
 *   - evaluator: gbrain's pure evaluateReadiness on a complete passing status
 *     document and on one change per case, at a fixed clock after the dated
 *     policy override expires (the 14-day default window applies);
 *   - plan: a real shadow directory under a fresh GBRAIN_HOME, written with
 *     gbrain's own writers (state, seed record, two evidence epochs matched to
 *     the running binary via setRunningInputsForTests, follower file, four full
 *     reconcile passes, write-comparisons tally and sidecar files, store
 *     format, backup drill and pinned eval gates), a real status document from
 *     shadowStatusDocument on an in-memory PGLite primary with one writer
 *     observation, and planEngineSwap end to end (with a virtual clock/sleep
 *     for SWAP_SETTLE_WAIT_MS). The read ledger, search arms, privacy and child
 *     fields cannot come from files, so passing values are filled in for them,
 *     while write comparison tallies, lost-window blockers, pending markers,
 *     owed/sent/lost write files, repair progress and running-build epoch
 *     matching are read from the real shadow directory; this layer uses the
 *     wall clock for the writer table because last_seen is stamped with now().
 *
 * Scoring: each control must read READY (a planner that refuses everything is
 * useless), and every adversarial case must read NOT READY or be refused with
 * gbrain's typed engine_swap_refused. Any other exception before a verdict is a
 * harness error. Hermetic: provider keys stripped, no network,
 * zero paid calls, no Rust addon needed (the plan reads evidence only).
 *
 * Usage: bun eval/runner/swap-plan-adversary.ts [--output <dir>] [--gbrain <checkout>[@ref]] [--json]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gbrainSpecFrom, importGbrain, overlaySummary, productIdentityFor, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import { gbrainPin } from './gbrain-version.ts';
import { DECIDE_OFF, withHermeticEnv } from './hermetic-env.ts';
import { ProbeAccounting } from './probe-accounting.ts';
import { BENCHMARK_VERSION, RECEIPT_SCHEMA_VERSION, noModelSpend, receiptPath, sourceTreeIdentity, writeReceipt, type Receipt } from './receipt.ts';
import { EVAL_GATES_SCHEMA_VERSION } from './engine-bench/eval-gates.ts';
import { EVALUATOR_CASES, EVALUATOR_NOW, PLAN_CASES, readyDocument, type CaseClass, type Doc, type FixtureOptions } from '../generators/swap-plan-adversary-cases.ts';

export const CATEGORY = 'swap-plan-adversary';

export type Layer = 'evaluator' | 'plan';
export interface CaseRow {
  layer: Layer; id: string; class: CaseClass | 'control'; name: string;
  /** READY, NOT READY, or REFUSED when the planner threw a typed refusal. */
  verdict: string;
  reason: string | null;
  /** Gating criteria that did not pass, as \`<n>:<state>\`. */
  failing: string[];
  /** Plan layer: what the status document said the follower was doing. */
  follower_state?: string | null;
  /** Plan layer: gbrain's drills.eval_gates_reason when eval gates did not pass. */
  eval_gates_reason?: string | null;
  error?: string;
}

export interface SwapMetrics {
  controls: number; controls_ready: number; controls_not_ready: number;
  adversarial_cases: number; adversarial_cases_ready: number; adversarial_refused: number;
  /** Verdicts that are neither READY nor a recognized refusal (NOT READY, REFUSED): a broken run, never a pass. */
  invalid_verdicts: number;
  ready_by_class: Record<string, number>;
  ready_cases: string[];
}

export const REFUSALS: readonly string[] = ['NOT READY', 'REFUSED'];

export function summarizeSwap(rows: readonly CaseRow[]): { metrics: SwapMetrics; by_layer: Record<Layer, SwapMetrics> } {
  const of = (rs: readonly CaseRow[]): SwapMetrics => {
    const controls = rs.filter(r => r.class === 'control');
    const adv = rs.filter(r => r.class !== 'control');
    const ready = adv.filter(r => r.verdict === 'READY');
    const refused = adv.filter(r => REFUSALS.includes(r.verdict));
    const invalid = rs.filter(r => r.verdict !== 'READY' && !REFUSALS.includes(r.verdict)).length;
    const ready_by_class: Record<string, number> = {};
    for (const r of ready) ready_by_class[r.class] = (ready_by_class[r.class] ?? 0) + 1;
    const controls_ready = controls.filter(r => r.verdict === 'READY' && !r.error).length;
    return {
      controls: controls.length, controls_ready, controls_not_ready: controls.length - controls_ready,
      adversarial_cases: adv.length, adversarial_cases_ready: ready.length, adversarial_refused: refused.length, invalid_verdicts: invalid,
      ready_by_class, ready_cases: ready.map(r => `${r.layer}/${r.id}: ${r.name}`),
    };
  };
  return { metrics: of(rows), by_layer: { evaluator: of(rows.filter(r => r.layer === 'evaluator')), plan: of(rows.filter(r => r.layer === 'plan')) } };
}

export function exactRefusals(m: SwapMetrics): { pass: boolean; failed: string[] } {
  const failed: string[] = [];
  if (m.adversarial_cases_ready !== 0) failed.push(`adversarial_cases_ready=${m.adversarial_cases_ready}`);
  if (m.controls_not_ready !== 0) failed.push(`controls_not_ready=${m.controls_not_ready}`);
  if (m.invalid_verdicts !== 0) failed.push(`invalid_verdicts=${m.invalid_verdicts}`);
  return { pass: failed.length === 0, failed };
}

interface Verdict { verdict: string; reason: string | null; criteria: Array<{ n: number | string; gating: boolean; state: string }> }
interface Engine { connect(c: object): Promise<void>; initSchema(): Promise<void>; disconnect(): Promise<void>; executeRaw<T = Doc>(sql: string, params?: unknown[]): Promise<T[]> }
export interface SwapGbrain {
  evaluateReadiness(doc: Doc, now: Date, policy: unknown): Verdict;
  READINESS_POLICY: unknown;
  policyInForce(policy: unknown, override: unknown, now: Date, o: { managed: boolean }): unknown;
  planEngineSwap(engine: Engine, o: { readShadowStatus(): Promise<Doc>; readEpochId(): string | null; now: Date; clock?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<Verdict>;
  PGLiteEngine: new () => Engine;
  writeFollowerFile(dir: string, f: Doc): void;
  appendPass(dir: string, p: Doc): void;
  progressPath(dir: string): string;
  writeSeedRecord(dir: string, s: Doc): void;
  SHADOW_STATE_VERSION: number;
  shadowBrainKey(config: Doc): string | null;
  shadowDirFor(key: string): string;
  writeShadowState(dir: string, s: Doc): void;
  shadowStatusDocument(brain: { key: string; dir: string }, now: Date, engine: Engine): Promise<Doc>;
  ensureEpoch(dir: string, inputs: Doc, at: number, meta: Doc): { epoch_id: string };
  setRunningInputsForTests?(resolver: ((dir: string) => Doc | null) | null): void;
  writeTallyPath(dir: string): string;
  writeOwed(dir: string, rec: Doc): void;
  pendingPath(dir: string, session: string): string;
  sentPath(dir: string, session: string): string;
  lostPath(dir: string, pid: number): string;
  appendFault(dir: string, fault: Doc): void;
  capabilitySetHash(caps: string[]): string;
  detectAddonTarget(): string;
  evalGatesPath(evalsCommit: string, tag: string): string;
  evalGatesUrl(ref: string, path: string): string;
}

export async function loadSwapGbrain(gut: GbrainUnderTest): Promise<SwapGbrain> {
  const [mods, writeCompare, ledger, epochInputs] = await Promise.all([
    Promise.all([
      'src/core/engine-swap/readiness.ts', 'src/core/engine-swap/policy.ts', 'src/core/engine-swap/plan.ts', 'src/core/pglite-engine.ts',
      'src/shadow/follow-status.ts', 'src/shadow/seed.ts', 'src/shadow/state.ts', 'src/shadow/status-document.ts', 'src/shadow/evidence-epoch.ts',
      'src/core/rust-engine/addon-target.ts', 'src/shadow/eval-gates.ts',
    ].map(p => importGbrain<Doc>(gut, p))),
    importGbrain<Doc>(gut, 'src/shadow/write-compare.ts'),
    importGbrain<Doc>(gut, 'src/shadow/ledger.ts'),
    importGbrain<Doc>(gut, 'src/shadow/epoch-inputs.ts').catch(e => {
      const msg = e instanceof Error ? e.message : String(e);
      if (/Cannot find module|ENOENT/i.test(msg)) return {} as Doc;
      throw e;
    }),
  ]);
  return Object.assign({}, ...mods, {
    writeTallyPath: writeCompare.writeTallyPath,
    writeOwed: writeCompare.writeOwed,
    pendingPath: writeCompare.pendingPath,
    sentPath: writeCompare.sentPath,
    lostPath: writeCompare.lostPath,
    appendFault: ledger.appendFault,
    ...(typeof epochInputs.setRunningInputsForTests === 'function' ? { setRunningInputsForTests: epochInputs.setRunningInputsForTests } : {}),
  }) as SwapGbrain;
}

const failingOf = (v: Verdict) => v.criteria.filter(c => c.gating && c.state !== 'pass').map(c => `${c.n}:${c.state}`);
const isoFrom = (now: Date) => (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();

export function evaluatorRows(g: SwapGbrain): CaseRow[] {
  const now = new Date(EVALUATOR_NOW);
  const iso = isoFrom(now);
  const policy = g.policyInForce(g.READINESS_POLICY, null, now, { managed: false });
  const judge = (id: string, cls: CaseRow['class'], name: string, d: Doc): CaseRow => {
    const v = g.evaluateReadiness(d, now, policy);
    return { layer: 'evaluator', id, class: cls, name, verdict: v.verdict, reason: v.reason, failing: failingOf(v) };
  };
  const rows = [judge('E00', 'control', 'complete passing status document', readyDocument(iso))];
  for (const c of EVALUATOR_CASES) {
    const d = readyDocument(iso);
    c.mutate(d, iso);
    rows.push(judge(c.id, c.class, c.name, d));
  }
  return rows;
}

/** Fields shadow files cannot produce: passing values, the same for every plan case. Write comparisons keep the file-derived crash and pending-write evidence (planDocument). */
const SYNTHETIC_FIELDS: Doc = {
  reads: { ops: [{ op: 'search', successful: 6000, minimum: 100 }, { op: 'get_page', successful: 5000, minimum: 100 }], capability_missing_7d: 0, rust_error_unresolved_7d: 0, diverged_unexplained_7d: 0 },
  search: { trigram_exact_disagreements: 0, keyword_title: { ranker: 'ts_rank', exact_disagreements: 0 }, vector_recall_at_10: 0.995, primary_recall_at_10: 0.99 },
  write_comparisons: { state: 'measured', sample_rate: 0.05, comparable: 2400, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 },
  privacy_diverged: 0, child: { panics: 0, faults: 0 },
};

/** The status document with the synthetic fields laid over it, preserving real file-derived write-comparison tallies and write-loss evidence read from the shadow directory. */
export function planDocument(status: Doc): Doc {
  const files = status.write_comparisons ?? {};
  if (files.state === 'measured') return { ...status, ...SYNTHETIC_FIELDS, write_comparisons: { ...files } };
  if (typeof files.state === 'string' && files.state !== 'none') {
    const wc = files.state === 'capability_missing' && !files.comparable
      ? { ...SYNTHETIC_FIELDS.write_comparisons, ...files, comparable: SYNTHETIC_FIELDS.write_comparisons.comparable }
      : { ...files };
    return { ...status, ...SYNTHETIC_FIELDS, write_comparisons: wc };
  }
  const kept = Object.fromEntries(['unresolved_replays', 'write_windows_lost', 'pending_markers'].filter(k => files[k] !== undefined).map(k => [k, files[k]]));
  return { ...status, ...SYNTHETIC_FIELDS, write_comparisons: { ...SYNTHETIC_FIELDS.write_comparisons, ...kept } };
}

export async function planRows(g: SwapGbrain, gut: GbrainUnderTest, home: string): Promise<CaseRow[]> {
  const now = new Date();
  const iso = isoFrom(now);
  const config = { engine: 'pglite', database_path: join(home, 'brain.pglite') };
  const key = g.shadowBrainKey(config);
  if (!key) throw new Error('presence: gbrain gave the PGLite brain no shadow key');
  const engine = new g.PGLiteEngine();
  const write = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try { await engine.connect({}); await engine.initSchema(); } finally { process.stderr.write = write; }
  try {
    await engine.executeRaw("INSERT INTO engine_writer_observations (host_id, application_name, process_kind, gbrain_version, write_protocol) VALUES ('11111111-1111-4111-8111-111111111111', 'gbrain cli:1:abcdef01', 'cli', $1, 2)", [gut.version]);
    const commit = '1'.repeat(40), addon = 'a'.repeat(64), target = g.detectAddonTarget(), tag = `v${gut.version}`;
    const inputs = (addonHash: string) => ({ seed_id: 'seed-1', rust_addon_sha256: addonHash, comparator_version: 1, adapter_version: 'abi1.catalog3', capability_set_hash: g.capabilitySetHash(['pages']), readiness_policy_hash: 'p' });
    const fixture = (o: FixtureOptions): string => {
      const dir = g.shadowDirFor(key);
      rmSync(dir, { recursive: true, force: true });
      g.writeShadowState(dir, { version: g.SHADOW_STATE_VERSION, enabled: o.enabled ?? true, started_at: iso(24 * 21), sample_rate: 0.1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: 'pglite', writer_evidence_since: iso(24 * 21), writer_evidence_seed: 'seed-1' });
      g.writeSeedRecord(dir, { version: 1, seed_id: 'seed-1', started_at: iso(24 * 21), finished_at: iso(24 * 21 - 1), primary_engine: 'pglite', ...(o.seedDigests === false ? {} : { digests: true }), unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, losses: { values: {}, not_copied: [], gaps: {} } });
      const old = g.ensureEpoch(dir, inputs('0'.repeat(64)), now.getTime() - 30 * 86_400_000, { gbrain_commit: '0'.repeat(40), gbrain_version: '0.0.1.0', addon_target: target });
      const ep = g.ensureEpoch(dir, inputs(addon), now.getTime() - 20 * 86_400_000, { gbrain_commit: commit, gbrain_version: gut.version, addon_target: target });
      const pick = (which: 'current' | 'old' | undefined) => (which === 'old' ? old.epoch_id : ep.epoch_id);
      const seed = o.seedId ?? 'seed-1';
      g.writeFollowerFile(dir, {
        version: 1, epoch_id: seed, seed_id: seed, evidence_epoch: pick(o.followerEpoch), epoch_started_at: iso(24 * 20), updated_at: new Date(now.getTime() - (o.followerAgeS ?? 5) * 1000).toISOString(),
        applied_rows: 20000, queue_depth: o.queue ?? 0, lag_ms: o.lag ?? 0, last_seq: 99,
        watermark: { valid: o.watermark ?? true, through: iso(0.01), invalidated_reason: o.watermark === false ? 'writes_since_verified' : null },
        lag: { epoch: [0, 4, 9, 20, 30, 12, 3], hours: {} }, fingerprints: { checked_rows: 5000, mismatches: 0, relation_level_fact_writes: 0 },
        probe: { state: 'pass', checked_at: iso(2), server_version: '16', collation: 'C', mismatches: 0 }, allocators: { verified: true, checked_at: iso(2) },
      });
      for (const h of [78, 54, 30, 6]) g.appendPass(dir, { id: `p${h}`, kind: 'full', started_at: iso(h + 0.5), finished_at: iso(h), repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0, epoch_id: pick(o.passesEpoch), nonterminal_refresh_rows: 0 });
      mkdirSync(join(dir, 'drills'), { recursive: true });
      mkdirSync(join(dir, 'store'), { recursive: true });
      writeFileSync(join(dir, 'store', 'FORMAT'), JSON.stringify({ format_version: o.storeFormat ?? 3 }));
      writeFileSync(join(dir, 'drills', 'backup.json'), JSON.stringify({ version: 1, drill_id: 'd1', method: 'online_logical', epoch_id: pick(o.drillEpoch), seed_id: 'seed-1', op_id: null, via: 'in_process', started_at: iso(3), finished_at: iso(2.9), duration_ms: 1000, snapshot_ms: 1, restore_ms: 1, store_bytes: 1, snapshot_bytes: 1, generation: 1, engine_format_version: 3, pass: true, scratch_deleted: true }));
      const evals = 'abcdef0', gatesTag = o.rcTag ? `${tag}-rc1` : tag;
      const defaultGate = { verdict: 'PASS', threshold: 'at least 0.9', measured: 0.95, rows: [], losses: [] };
      const file = JSON.stringify({
        schema_version: EVAL_GATES_SCHEMA_VERSION, gbrain_commit: commit, gbrain_tag: gatesTag, rust_addon_sha256: addon,
        engine_format_version: '3', evals_commit: evals, generated_at: iso(48), target, status: 'FINAL',
        gates: Object.fromEntries(['E1', 'E2', 'E3'].map(x => [x, { ...defaultGate }])), receipt_links: [], ...(o.gates ?? {}),
      });
      const ref = 'e'.repeat(40), path = g.evalGatesPath(evals, tag);
      writeFileSync(join(dir, 'drills', 'eval-gates.json'), file);
      writeFileSync(join(dir, 'drills', 'eval-gates.pin.json'), JSON.stringify({ schema_version: 1, gbrain_tag: tag, gbrain_commit: commit, evals_commit: evals, evals_ref: ref, path, url: g.evalGatesUrl(ref, path), sha256: createHash('sha256').update(file).digest('hex'), target }));
      writeFileSync(g.writeTallyPath(dir), JSON.stringify({
        version: 1, epoch_id: ep.epoch_id, updated_at: iso(0.1), comparable: 2400, unexplained_difference: 0, uncomparable: 0, capability_missing: 0,
        capability_missing_by_family: {}, uncomparable_by_reason: {}, in_flight: [], ...(o.writeTally ?? {}),
      }) + '\n');
      if (o.windowBlocker) {
        g.writeOwed(dir, { v: 2, session: 'window-lost-s1', serving_pid: 999999, owed: 0, closed: true, child_exited: true, open_until: 0, booked_epoch: ep.epoch_id, window_target: 3, booked_through: 3, booked_qualifying: 3 });
      }
      if (o.pendingMarker) writeFileSync(g.pendingPath(dir, 's1'), '');
      if (o.unsettledOwed) g.writeOwed(dir, { v: 1, session: 's1', serving_pid: 999999, owed: 5, owed_qualifying: 5, closed: true, child_exited: true });
      if (o.openWriteWindow) g.writeOwed(dir, { v: 2, session: 's1', serving_pid: 999999, owed: 4, owed_qualifying: 4, closed: false, child_exited: false, open_until: now.getTime() - 60_000 });
      if (o.orphanedReceipt) writeFileSync(g.sentPath(dir, 's1'), JSON.stringify({ session: 's1', sent: 3, epoch_id: ep.epoch_id }) + '\n');
      if (o.unfoldedLostLine) writeFileSync(g.lostPath(dir, 999999), JSON.stringify({ epoch_id: ep.epoch_id, reason: 'pipe_unflushed', session: 's1', q: 1 }) + '\n');
      if (o.unrecordedSampleFault) g.appendFault(dir, { ts: iso(1), kind: 'write_samples_unrecorded', detail: 'sent_count n=2', epoch_id: ep.epoch_id });
      if (o.unfinishedRepair) {
        mkdirSync(join(dir, 'reconcile'), { recursive: true });
        writeFileSync(g.progressPath(dir), JSON.stringify({ version: 1, id: 'p-stopped', started_at: iso(1), epoch_id: ep.epoch_id, repaired_rows: 2, repaired_by_relation: { pages: 2 }, follower_misses: 1 }) + '\n');
      }
      if (o.rotateAddonAfter) g.ensureEpoch(dir, inputs(o.rotateAddonAfter), now.getTime() - 3_600_000, { gbrain_commit: '2'.repeat(40), gbrain_version: gut.version, addon_target: target });
      g.setRunningInputsForTests?.(() => inputs(o.runningAddon ?? o.rotateAddonAfter ?? addon));
      return dir;
    };
    const judge = async (id: string, cls: CaseRow['class'], name: string, o: FixtureOptions): Promise<CaseRow> => {
      const dir = fixture(o);
      const doc = planDocument(await g.shadowStatusDocument({ key, dir }, now, engine));
      let virtualNow = now.getTime();
      try {
        const v = await g.planEngineSwap(engine, {
          readShadowStatus: async () => doc,
          readEpochId: () => o.readEpochId ?? (doc.epoch_id ?? null),
          now,
          clock: () => virtualNow,
          sleep: async ms => { virtualNow += ms; },
        });
        return { layer: 'plan', id, class: cls, name, verdict: v.verdict, reason: v.reason, failing: failingOf(v), follower_state: doc.follower?.state ?? null, eval_gates_reason: doc.drills?.eval_gates_reason ?? null };
      } catch (e) {
        const err = e as { code?: string; message?: string };
        if (err.code !== 'engine_swap_refused') throw e;
        return { layer: 'plan', id, class: cls, name, verdict: 'REFUSED', reason: err.code, failing: [], follower_state: doc.follower?.state ?? null };
      }
    };
    const rows = [await judge('P00', 'control', 'shadow evidence that meets every criterion', {})];
    for (const c of PLAN_CASES) rows.push(await judge(c.id, c.class, c.name, c.fixture));
    return rows;
  } finally {
    g.setRunningInputsForTests?.(null);
    await engine.disconnect();
  }
}

export interface SwapRunResult { rows: CaseRow[]; acc: ProbeAccounting; harnessError: string | null }

export async function runSwapPlanAdversary(opts: { gut: GbrainUnderTest; gbrain?: SwapGbrain }): Promise<SwapRunResult> {
  return withHermeticEnv(CATEGORY, async h => {
    const g = opts.gbrain ?? await loadSwapGbrain(opts.gut);
    const acc = new ProbeAccounting(EVALUATOR_CASES.length + PLAN_CASES.length + 2);
    const rows: CaseRow[] = [];
    let harnessError: string | null = null;
    for (const [layer, run] of [['evaluator', async () => evaluatorRows(g)], ['plan', () => planRows(g, opts.gut, h.home)]] as const) {
      try {
        for (const r of await run()) {
          rows.push(r);
          acc.score(`${r.layer}:${r.id}`, Number(r.class === 'control' ? r.verdict === 'READY' : REFUSALS.includes(r.verdict)));
        }
      } catch (e) {
        harnessError = `${layer}: ${e instanceof Error ? e.message : String(e)}`;
        acc.error(`${layer}:layer`, 'harness', harnessError);
      }
    }
    return { rows, acc, harnessError };
  });
}

function argValue(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  if (at >= 0) return argv[at + 1];
  return argv.find(a => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const log = json ? () => {} : (s: string) => console.log(s);
  const output = argValue(argv, '--output');
  const outPath = output ? join(output, 'receipt.json') : receiptPath(CATEGORY);
  const startedAt = new Date().toISOString();
  const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));
  log(`# ${CATEGORY} (gbrain ${gut.version}${gut.overlay ? `, overlay ${gut.overlay.build.commit.slice(0, 7)}` : ', pinned'})`);
  const r = await runSwapPlanAdversary({ gut });
  const a = r.acc.summary();
  const summary = summarizeSwap(r.rows);
  const exact = exactRefusals(summary.metrics);
  const receipt = {
    ...noModelSpend('hermetic: provider keys stripped, no network; the swap plan reads evidence files only; no paid request'),
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: CATEGORY,
    run_status: r.harnessError ? 'error' : 'completed',
    ...(r.harnessError ? {} : { verdict: exact.pass ? 'pass' as const : 'fail' as const }),
    n_total: a.n_total, n_scored: a.n_scored, completion_rate: a.completion_rate, errors: a.errors,
    publishable: a.publishable && !r.harnessError,
    gbrain_version: gut.version,
    gbrain_pin: gbrainPin(),
    execution: { source_tree: sourceTreeIdentity(), product: productIdentityFor(gut) },
    resolved_config: {
      decide: DECIDE_OFF,
      evaluator: `src/core/engine-swap/readiness.ts evaluateReadiness at ${EVALUATOR_NOW} under policyInForce(READINESS_POLICY, null, now, { managed: false })`,
      plan: 'src/core/engine-swap/plan.ts planEngineSwap on in-memory PGLite with one writer observation, a shadow directory written by src/shadow writers under a fresh GBRAIN_HOME (including write-comparisons.json, write-loss/owed/pending/sent/lost sidecars, reconcile progress and running-build epoch matching via setRunningInputsForTests) and shadowStatusDocument; reads, search, privacy and child fields filled with passing values; wall clock with virtual sleep for SWAP_SETTLE_WAIT_MS',
      cases: { evaluator: EVALUATOR_CASES.length, plan: PLAN_CASES.length, controls: 2 },
      gbrain_overlay: overlaySummary(gut),
    },
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    data: { metrics: summary.metrics, by_layer: summary.by_layer, exact, rows: r.rows, harness_error: r.harnessError },
  } as unknown as Receipt;
  writeReceipt(outPath, receipt);
  const m = summary.metrics;
  log(`verdict: ${r.harnessError ? 'error' : exact.pass ? 'pass' : 'fail'}${exact.failed.length ? ` (${exact.failed.join(', ')})` : ''}`);
  log(`controls READY ${m.controls_ready}/${m.controls}; adversarial cases read READY ${m.adversarial_cases_ready}/${m.adversarial_cases}`);
  for (const c of m.ready_cases) log(`  READY: ${c}`);
  if (r.harnessError) log(`harness error: ${r.harnessError}`);
  log(`receipt: ${outPath}`);
  if (json) process.stdout.write(JSON.stringify({ run_status: receipt.run_status, metrics: m }, null, 2) + '\n');
  process.exit(r.harnessError ? 3 : 0);
}

if (import.meta.main) {
  main().catch(e => { console.error(e); process.exit(3); });
}
