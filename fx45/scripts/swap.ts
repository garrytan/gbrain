/**
 * Scratch swap harness (never committed). Runs the real runSwapStates (src/core/engine-swap/run.ts) on a COPY of a built
 * fixture (PGLite primary, real seeded Rust store, real fence/verify/switch; same seams as test/engine-swap-run.serial.test.ts:
 * in-process follow rig, injected route probe). Usage:
 *   GBRAIN_RUST_ENGINE_ADDON=... bun swap.ts --fixture DIR --run DIR [--mode real|gate-stub] [--late-writes N] --out result.json
 * mode real      : the unmodified run with GBRAIN_SWAP_MANAGED=1 (expected: refused not_carried before the drain).
 * mode gate-stub : identical, but the FIRST seedPlan answer (the managed gate's question) lists the 12 managed-mode relations
 *                  as carried. Nothing else is altered: persistence rows are still NOT copied. This is what a pause with the
 *                  gate lifted looks like; it is a harness stub, not a product behaviour.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
const WT = '/var/tmp/managed2/fx-wt';
const arg = (n: string, d?: string) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; };
const FIX = arg('fixture')!; const RUN = arg('run')!; const MODE = arg('mode', 'gate-stub')!; const OUTJ = arg('out', join(RUN, 'result.json'))!; const LATE = Number(arg('late-writes', '0'));
const du = (p: string) => existsSync(p) ? Number(execFileSync('du', ['-sb', p]).toString().split('\t')[0]) : 0;
const rss = () => Number((readFileSync('/proc/self/status', 'utf8').match(/VmRSS:\s+(\d+)/) ?? [0, 0])[1]) * 1024;
const hwm = () => Number((readFileSync('/proc/self/status', 'utf8').match(/VmHWM:\s+(\d+)/) ?? [0, 0])[1]) * 1024;
const resetHwm = () => { try { writeFileSync('/proc/self/clear_refs', '5'); } catch { /* not permitted */ } };

rmSync(RUN, { recursive: true, force: true });
const tCopy0 = performance.now(); mkdirSync(RUN, { recursive: true }); cpSync(FIX, RUN, { recursive: true }); const copyS = (performance.now() - tCopy0) / 1000;
const home = join(RUN, 'home'); const dbPath = join(RUN, 'brain.pglite');
const PG = existsSync(join(FIX, 'pg-url.txt'));
const ARM = PG ? 'postgres' : 'pglite';
let PGURL = ''; let adminUrl = ''; let runDb = '';
const postgresJs = PG ? (await import('/var/tmp/managed2/fx-wt/vendor/postgres/src/index.js' as any)).default : null;
if (PG) {
  const src = new URL(readFileSync(join(FIX, 'pg-url.txt'), 'utf8').trim()); const srcDb = src.pathname.slice(1);
  runDb = 'gbrain_test_census_run_' + RUN.replace(/[^a-z0-9]/gi, '_').slice(-30).toLowerCase();
  const a = new URL(src.toString()); a.pathname = '/postgres'; adminUrl = a.toString();
  const admin = postgresJs(adminUrl, { max: 1, prepare: false }); const t0 = performance.now();
  await admin.unsafe(`DROP DATABASE IF EXISTS ${runDb} WITH (FORCE)`); await admin.unsafe(`CREATE DATABASE ${runDb} TEMPLATE ${srcDb}`); await admin.end();
  const u = new URL(src.toString()); u.pathname = '/' + runDb; PGURL = u.toString(); (globalThis as any).__copyPg = (performance.now() - t0) / 1000;
}
const primaryDisk = () => PG ? Number(execFileSync('docker', ['exec', 'managed2-census-pg', 'du', '-sb', '/var/lib/postgresql/data']).toString().split('\t')[0]) : du(dbPath);
mkdirSync(join(home, '.gbrain'), { recursive: true });
writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(PG ? { engine: 'postgres', database_url: PGURL } : { engine: 'pglite', database_path: dbPath }));
process.env.GBRAIN_HOME = home; delete process.env.DATABASE_URL; delete process.env.GBRAIN_DATABASE_URL; process.env.GBRAIN_SWAP_MANAGED = '1';

const { PGLiteEngine } = await import(`${WT}/src/core/pglite-engine.ts`);
const { loadRustAddon } = await import(`${WT}/src/core/rust-engine/addon-loader.ts`);
const { openReadSource } = await import(`${WT}/src/shadow/read-pool.ts`);
const { runSwapStates, startRecord } = await import(`${WT}/src/core/engine-swap/run.ts`);
const { readSwapRecord } = await import(`${WT}/src/core/engine-swap/record.ts`);
const { openFollowRig } = await import(`${WT}/test/helpers/follow-rig.ts`);
const { MANAGED_MODE_RELATIONS } = await import(`${WT}/src/core/engine-swap/plan.ts`);
const { localHostId } = await import(`${WT}/src/core/persistence/identity.ts`);
const { dropGraduationFence } = await import(`${WT}/src/core/persistence/graduation-schema.ts`);

let primary: any;
if (PG) { const { PostgresEngine } = await import(`${WT}/src/core/postgres-engine.ts`); primary = new PostgresEngine(); await primary.connect({ database_url: PGURL, poolSize: 4 }); }
else { primary = new PGLiteEngine(); await primary.connect({ engine: 'pglite', database_path: dbPath }); }
const { SYSTEM_PG_TOOLS } = await import(`${WT}/src/core/engine-swap/pg-checkpoint.ts`);
await primary.initSchema();
const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: process.env.GBRAIN_RUST_ENGINE_ADDON } });
const shadowDir = join(RUN, 'shadow');
const res: any = { arm: ARM, mode: MODE, fixture: FIX, copy_fixture_s: copyS + ((globalThis as any).__copyPg ?? 0), phases: {}, longest_tx: [], rpc_ms: {}, notes: [] };
const T = (label: string) => { const t = performance.now(); res.phases[label] = { t_ms: t, rss: rss(), hwm: hwm(), disk: { primary: primaryDisk(), shadow: du(shadowDir), swap_dir: du(join(home, '.gbrain', 'engine-swap')), run_total: du(RUN) } }; resetHwm(); return t; };

// seed (the shadow import before any fence: not part of the pause)
resetHwm(); const tSeed0 = T('seed_start');
const { openRustStore } = await import(`${WT}/src/core/rust-engine/store.ts`);
const { runSeed, writeSeedRecord } = await import(`${WT}/src/shadow/seed.ts`);
mkdirSync(shadowDir, { recursive: true });
const seedStore = await openRustStore(addon, join(shadowDir, 'store'));
const seedRecord: any = await runSeed(primary, seedStore, { primaryEngine: ARM }); // production defaults (not the test fixture's batchRows:2)
await seedStore.close(); writeSeedRecord(shadowDir, seedRecord); res.runseed_s = (performance.now() - tSeed0) / 1000;
res.seed_gaps_total = seedRecord.unseeded_gap_rows_total ?? null; res.seed_losses = seedRecord.losses ?? null;
const seedBytes: any = {}; let seedRowsTot = 0, seedBytesTot = 0;
for (const [rel, v] of Object.entries(seedRecord.relations) as any) { if (!v.rows_read) continue; const [r] = await primary.executeRaw(`SELECT COALESCE(sum(length(row_to_json(x)::text)),0)::bigint AS b FROM ${rel} x`); seedBytes[rel] = { rows: v.imported, json_bytes: Number(r.b) }; seedRowsTot += v.imported; seedBytesTot += Number(r.b); }
res.seed_import = { relations: seedBytes, rows_total: seedRowsTot, json_bytes_total: seedBytesTot, note: 'json bytes = sum(length(row_to_json(row)::text)) of the primary relation; seed time = runSeed wall time (read + import + digests)' };
const rig = await openFollowRig(primary, addon, shadowDir, ARM, { reuseSeed: true });
const tSeed1 = T('seed_end'); res.seed_s = (tSeed1 - tSeed0) / 1000;
const reads = openReadSource(primary, { pauseMs: 0 });
let seedPlanCalls = 0;
const rpc = async (method: string, a?: any, ms?: number) => {
  const t = performance.now();
  try {
    const out: any = await (rig.rpc as any)(method, a, ms);
    if (method === 'seedPlan' && MODE === 'gate-stub' && seedPlanCalls++ === 0) {
      const have = new Set(out.relations.map((r: any) => r.relation));
      return { ...out, relations: [...out.relations, ...MANAGED_MODE_RELATIONS.filter((n: string) => !have.has(n)).map((relation: string) => ({ relation }))] };
    }
    return out;
  } finally { const d = performance.now() - t; const e = (res.rpc_ms[method] ??= { n: 0, total: 0, max: 0 }); e.n++; e.total += d; e.max = Math.max(e.max, d); }
};
// primary with a timed transaction(): the longest single transaction of the pause, labelled by the state running
let current = 'pre';
const timed = Object.create(primary); const origTx = primary.transaction.bind(primary);
timed.transaction = async (fn: any, ...rest: any[]) => { const t = performance.now(); try { return await origTx(fn, ...rest); } finally { res.longest_tx.push({ state: current, ms: performance.now() - t }); } };
let probeOk = true;
const deps: any = {
  primary: timed, config: (PG ? { engine: 'postgres', database_url: PGURL } : { engine: 'pglite', database_path: dbPath }) as any, postgres: PG ? { url: PGURL, tools: SYSTEM_PG_TOOLS } : undefined, brainKey: ARM + '-census', shadowDir, rustStore: join(shadowDir, 'store'), hostId: localHostId(),
  openRust: async () => ({ rpc, reads, close: async () => undefined }),
  prober: async () => ({ effective_engine: 'rust', database_path: join(shadowDir, 'store'), ok: probeOk }),
  routeCheck: () => null, recordPath: join(home, '.gbrain', 'engine-swap', ARM + '-census', 'run.json'),
  managedSwapEnv: '1',
  beforeState: (s: string) => { current = s; T('state_' + s); },
};
if (LATE > 0) res.notes.push(`late-writes ${LATE} requested but not implemented in this harness version`);
const record = startRecord(deps, 'planhash', 'policyhash', true);
T('run_start');
let error: any = null; let done: any = null;
try { done = await runSwapStates(record, deps); } catch (e: any) { error = e; }
const tEnd = T('run_end');
res.error = error ? { name: error.name, code: error.code, reason: error.reason, message: String(error.message).slice(0, 600), why: String(error.why ?? '').slice(0, 800) } : null;
const rec: any = readSwapRecord(deps.recordPath);
res.record = rec ? { state: rec.state, error: rec.error, fence: rec.fence, managed: rec.managed, verify_passes: rec.verify?.passes, verify_relations: rec.verify?.digests?.length, verify_rows: Object.fromEntries((rec.verify?.digests ?? []).map((d: any) => [d.relation, d.rows])) } : null;
const P = res.phases;
const span = (a: string, b: string) => P[a] && P[b] ? (P[b].t_ms - P[a].t_ms) / 1000 : null;
res.timings_s = {
  seed_before_fence: res.seed_s,
  state_planned_to_checkpointed: span('state_planned', 'state_checkpointed'),
  checkpoint_verify_plus_fence_step: span('state_checkpointed', 'state_fenced'),
  fenced_to_verified_verify_and_final_reconcile: span('state_fenced', 'state_verified'),
  verified_to_switched_store_fence_and_config: span('state_verified', 'state_switched'),
  switched_to_succeeded_probe_accept_cutover: span('state_switched', 'run_end'),
  pause_fence_up_to_done: P.state_fenced ? (tEnd - P.state_fenced.t_ms) / 1000 : null,
  run_total: (tEnd - P.run_start.t_ms) / 1000,
};
const peak = (...ls: string[]) => Math.max(...ls.map(l => P[l]?.hwm ?? 0));
res.peak_rss_bytes = { note: 'VmHWM since the previous state boundary (clear_refs reset), read at the boundary named', seed: P.seed_end.hwm, through_fence_step: P.state_fenced?.hwm, verify_phase: P.state_verified?.hwm, switch_phase: P.state_switched?.hwm, final_phase: P.run_end.hwm };
res.disk_growth_bytes = { primary: (P.run_end.disk.primary - P.seed_end.disk.primary), shadow_store_during_run: (P.run_end.disk.shadow - P.seed_end.disk.shadow), swap_dir_checkpoint: P.run_end.disk.swap_dir, run_total_before_seed: P.seed_start.disk.run_total, run_total_after_seed: P.seed_end.disk.run_total, run_total_after_run: P.run_end.disk.run_total };
res.longest_tx_top = [...res.longest_tx].sort((a: any, b: any) => b.ms - a.ms).slice(0, 5);
res.final_state = rec?.state;
writeFileSync(OUTJ, JSON.stringify(res, null, 1));
console.log(JSON.stringify({ error: res.error, timings_s: res.timings_s, peak: res.peak_rss_bytes, disk: res.disk_growth_bytes, longest: res.longest_tx_top, rpc: res.rpc_ms, state: res.final_state }, null, 1));
await rig.close().catch(() => undefined); await primary.disconnect().catch(() => undefined);

if (PG) { const admin = postgresJs(adminUrl, { max: 1, prepare: false }); await admin.unsafe(`DROP DATABASE IF EXISTS ${runDb} WITH (FORCE)`).catch(() => undefined); await admin.end(); }
