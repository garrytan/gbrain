/**
 * R111 10-question per-arm pilot runner for BEAM-10M 40-turn gbrain-agent (Amendment A1, GST-4551).
 *
 * Separates the full 10-question R111 per-arm pilot on public BEAM-1M dev conversation 1m-16 (S2b-ingest)
 * from the lightweight R139 Stage-0 smoke runner (stage0-smoke.ts --limit 6):
 *   - frontier: runs s2b-ingest.gbrain-defaults.bn10-agent (--export-brain-snapshot) and
 *     s2b-ingest.baseline-file-agent.baseline behind one MeteringProxy + SQLite BudgetRun with
 *     PARTICLE_API_KEY stripped, then validates both arms via evaluateR111Pilot.
 *   - particle: runs s2b-ingest.gbrain-defaults.bn10-agent-particle (--brain-snapshot-dir) inside its
 *     own crew-granted Particle paid window, verifies zero mutation of the source snapshot tree, and
 *     validates read-only snapshot reuse via evaluateR111Pilot({ requireSnapshotReuse: true }).
 *
 * Usage:
 *   bun eval/runner/bn10/agent-pilot.ts frontier --out <dir> --export-brain-snapshot <snapDir>
 *     (--keyless | --paid --paid-window <unit> --window-cap-usd <n> --cap-usd <n> --budget-ledger <file>) [--json]
 *   bun eval/runner/bn10/agent-pilot.ts particle --out <dir> --brain-snapshot-dir <snapDir>
 *     (--keyless | --paid --paid-window <unit> --window-cap-usd <n> --cap-usd <n> --budget-ledger <file>) [--json]
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BudgetRun, closeRun, initLedger, ledgerStatus } from '../budget-ledger.ts';
import { decideError } from '../decisions/errors.ts';
import { productIdentityFor, resolveGbrainUnderTest } from '../gbrain-under-test.ts';
import { fetchDataset, type Corpus, type MemoryQuestion } from '../memory-qa/corpus.ts';
import { DEFAULT_ROUTE_CAPS, keylessKeys, keylessUpstream, MeteringProxy, usageSplit } from '../metering-proxy.ts';
import { requireRs1Window } from '../paid-arm.ts';
import { attestPreregistration } from '../prereg.ts';
import { runCell } from '../q1/cell.ts';
import { BN10_AGENT_FRONTIER_READERS, loadBN10Manifest, PARTICLE } from '../q1/cells/bn10.ts';
import { pinnedJudgeRouteCaps, type CellDefinition } from '../q1/cells/definitions.ts';
import { DEFAULT_ROUTE_CLASSES } from '../shootout-cell.ts';
import { evaluateR111Pilot, R111_PILOT_EXPECTED_QUESTIONS, type R111PilotReport } from './agent-gates.ts';
import { startKeylessStage0Upstream } from './stage0-smoke.ts';

export const AGENT_PILOT_SCHEMA = 'gbrain-evals/bn10-agent-r111-pilot/v1';
export const AGENT_PREREGISTRATION = 'docs/benchmarks/2026-12-01-beam10m-agent-preregistration.md';
const REPO_ROOT = resolve(import.meta.dir, '../../..');

const FRONTIER_CELL_ID = 's2b-ingest.gbrain-defaults.bn10-agent';
const BASELINE_CELL_ID = 's2b-ingest.baseline-file-agent.baseline';
const PARTICLE_CELL_ID = 's2b-ingest.gbrain-defaults.bn10-agent-particle';

export function hashDirectoryTree(rootDir: string): { root: string; files: Record<string, string>; tree_sha256: string } {
  const root = resolve(rootDir);
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = relative(root, full).split('\\').join('/');
        files[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
      }
    }
  };
  if (existsSync(root) && statSync(root).isDirectory()) walk(root);
  const digest = createHash('sha256')
    .update(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}:${v}`).join('\n'))
    .digest('hex');
  return { root, files, tree_sha256: digest };
}

export function summarizeUsageByModel(usagePath: string): { total_calls: number; total_actual_usd: number; f6_ingest_calls: number; by_model: Record<string, { calls: number; actual_usd: number }> } {
  const byModel: Record<string, { calls: number; actual_usd: number }> = {};
  let totalCalls = 0;
  let totalUsd = 0;
  let f6IngestCalls = 0;
  if (existsSync(usagePath)) {
    for (const line of readFileSync(usagePath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line) as { key?: string; provider?: string; model?: string; outcome?: string; actual_usd?: number | null };
      const key = `${row.provider ?? 'unknown'}:${row.model ?? 'unknown'}`;
      const usd = typeof row.actual_usd === 'number' && Number.isFinite(row.actual_usd) ? row.actual_usd : 0;
      byModel[key] ??= { calls: 0, actual_usd: 0 };
      byModel[key].calls += 1;
      byModel[key].actual_usd = Math.round((byModel[key].actual_usd + usd) * 1e6) / 1e6;
      if (row.outcome === 'forwarded' && row.key?.startsWith('ingest:')) f6IngestCalls += 1;
      totalCalls += 1;
      totalUsd += usd;
    }
  }
  return { total_calls: totalCalls, total_actual_usd: Math.round(totalUsd * 1e6) / 1e6, f6_ingest_calls: f6IngestCalls, by_model: byModel };
}

function findBn10Cell(id: string): CellDefinition {
  const m = loadBN10Manifest();
  const hit = [...m.cells, ...m.smoke_cells, ...(m.addon_cells ?? [])].find(c => c.id === id);
  if (!hit) throw new Error(`cell ${id} not found in bn10-cells.json`);
  return hit;
}

export interface AgentPilotRunOptions {
  mode: 'frontier' | 'particle';
  out: string;
  keyless: boolean;
  paidWindow?: string | null;
  windowCapUsd?: number | null;
  capUsd: number;
  ledgerPath?: string;
  exportBrainSnapshot?: string | null;
  brainSnapshotDir?: string | null;
  skipBaseline?: boolean;
  gbrain?: string | null;
}

export async function runAgentPilot(opts: AgentPilotRunOptions) {
  const outDir = resolve(opts.out);
  if (opts.mode === 'frontier' && !opts.exportBrainSnapshot) {
    throw decideError({ code: 'SPEC_INVALID', message: 'frontier pilot requires --export-brain-snapshot <dir>', why: '1b exports the verified v0.60.793.0 1m-16 brain snapshot for 1c reuse', fix: { next: 'report' } });
  }
  if (opts.mode === 'particle' && !opts.brainSnapshotDir) {
    throw decideError({ code: 'SPEC_INVALID', message: 'particle pilot requires --brain-snapshot-dir <dir>', why: '1c proves read-only snapshot reuse from 1b without repeating F6 ingest', fix: { next: 'report' } });
  }
  if (!(opts.capUsd > 0)) {
    throw decideError({ code: 'SPEC_INVALID', message: `--cap-usd must be positive, got ${opts.capUsd}`, why: 'every paid or keyless pilot bounds spend on a SQLite budget ledger', fix: { next: 'report' } });
  }

  const paidWindow = opts.keyless ? null : (opts.paidWindow ?? null);
  const windowCapUsd = opts.keyless ? null : (opts.windowCapUsd ?? null);
  if (!opts.keyless) {
    requireRs1Window(
      ['--paid-window', paidWindow ?? '', '--window-cap-usd', String(windowCapUsd ?? '')],
      { what: `bn10-agent R111 ${opts.mode} pilot`, keyless: false, caps: () => [{ label: '--cap-usd', usd: opts.capUsd }] },
    );
  }
  const attestation = opts.keyless ? null : attestPreregistration(AGENT_PREREGISTRATION, REPO_ROOT);

  if (!opts.keyless && !opts.ledgerPath) {
    throw decideError({ code: 'SPEC_INVALID', message: 'paid pilot requires --budget-ledger <file> bound to the granted window', why: 'omitting --budget-ledger in paid mode would create an isolated $0 ledger under --out', fix: { next: 'report' } });
  }
  const ledgerPath = resolve(opts.ledgerPath ?? join(outDir, 'pilot-ledger.sqlite'));
  mkdirSync(outDir, { recursive: true });
  mkdirSync(resolve(ledgerPath, '..'), { recursive: true });

  const programCap = opts.keyless ? opts.capUsd : Math.min(windowCapUsd!, opts.capUsd);
  if (!existsSync(ledgerPath)) {
    initLedger({ ledgerPath, programCapUsd: programCap, reason: `BN10-agent R111 ${opts.mode} pilot (${opts.keyless ? 'keyless' : `paid:${paidWindow}`})` });
  }
  const prior = ledgerStatus({ ledgerPath });
  const effectiveCap = Math.min(prior.totals.program_cap_usd ?? programCap, opts.keyless ? opts.capUsd : windowCapUsd!);
  const remaining = Math.max(0, effectiveCap - (prior.totals.committed_usd ?? 0));
  if (remaining <= 0) {
    throw decideError({ code: 'BUDGET_CAP', message: `ledger ${ledgerPath} exhausted (${prior.totals.committed_usd} of ${effectiveCap})`, why: 'cannot open a pilot lease past the window cap', fix: { next: 'report' } });
  }

  const frontierCell = findBn10Cell(FRONTIER_CELL_ID);
  const baselineCell = findBn10Cell(BASELINE_CELL_ID);
  const particleCell = findBn10Cell(PARTICLE_CELL_ID);
  const activeCells = opts.mode === 'frontier'
    ? [frontierCell, ...(opts.skipBaseline ? [] : [baselineCell])]
    : [particleCell];

  const snapBefore = opts.mode === 'particle' && opts.brainSnapshotDir ? hashDirectoryTree(opts.brainSnapshotDir) : null;
  const routeCaps = { caps: { ...DEFAULT_ROUTE_CAPS, ...pinnedJudgeRouteCaps(activeCells.flatMap(c => c.arms)) }, slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' };
  const lease = BudgetRun.open({
    runner: `bn10-agent-pilot-${opts.mode}`,
    budgetUsd: Math.min(opts.capUsd, remaining),
    estimateUsd: Math.min(opts.capUsd, remaining),
    ledgerPath,
    programCapUsd: effectiveCap,
  });
  const runId = lease.runId;

  const ENV_KEYS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'PARTICLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'VOYAGE_BASE_URL', 'PARTICLE_BASE_URL', 'GEMINI_OPENAI_BASE_URL', 'GOOGLE_GENERATIVE_AI_BASE_URL', 'GBRAIN_EVALS_QA_CACHE', 'SHOOTOUT_CELL_TOKEN', 'SHOOTOUT_PROXY_CONTROL_TOKEN'];
  const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const origFetch = globalThis.fetch;
  let fake: { url: string; close: () => Promise<void> } | null = null;
  let proxy: MeteringProxy | null = null;

  try {
    let corpus: Corpus | undefined;
    let proxyEnv: Record<string, string | undefined>;
    if (opts.keyless) {
      const dummy = keylessKeys();
      for (const [k, v] of Object.entries(dummy)) process.env[k] = v;
      Object.assign(process.env, { GOOGLE_GENERATIVE_AI_API_KEY: dummy.GEMINI_API_KEY, GBRAIN_EVALS_QA_CACHE: join(outDir, 'qa-cache') });
      globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
        const target = new URL(String(input instanceof Request ? input.url : input));
        if (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost' && target.hostname !== '::1') {
          throw new Error(`keyless pilot refused non-loopback request to ${target.origin}${target.pathname}`);
        }
        return origFetch(input as any, init);
      }) as typeof fetch;
      fake = await startKeylessStage0Upstream();
      proxyEnv = { ...dummy };
      const raw = JSON.parse(readFileSync(join(REPO_ROOT, 'test/eval/fixtures/q1-cell/locomo-shaped.json'), 'utf8')) as { conversations: Corpus['conversations']; questions: MemoryQuestion[] };
      corpus = { benchmark: 'fixture', conversations: raw.conversations.slice(0, 1), questions: raw.questions.filter(q => q.conversation === raw.conversations[0].id).slice(0, 2), source: { name: 'LoCoMo-shaped fixture', files: [{ path: 'test/eval/fixtures/q1-cell/locomo-shaped.json', sha256: 'fixture' }], revision: 'repo', license: 'MIT' } };
    } else {
      proxyEnv = { ...process.env };
      if (opts.mode === 'frontier') {
        delete proxyEnv.PARTICLE_API_KEY;
        delete process.env.PARTICLE_API_KEY;
      }
      await fetchDataset('beam-1m', { only: new Set(['1m-16']) });
    }

    const cellToken = randomBytes(16).toString('hex');
    const controlToken = randomBytes(16).toString('hex');
    Object.assign(process.env, { SHOOTOUT_CELL_TOKEN: cellToken, SHOOTOUT_PROXY_CONTROL_TOKEN: controlToken });
    const usageLog = join(outDir, 'usage.ndjson');
    proxy = new MeteringProxy({
      hostname: '127.0.0.1',
      port: 0,
      ...(fake ? { upstream: keylessUpstream(fake.url) } : {}),
      cellToken,
      controlToken,
      policy: { lease, env: proxyEnv, routeCaps, streaming: 'refuse', usageLog },
    });
    proxy.start();
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    const gbrainOverride = opts.gbrain ? resolveGbrainUnderTest(opts.gbrain) : undefined;
    const expectedQ = opts.keyless ? corpus!.questions.length : R111_PILOT_EXPECTED_QUESTIONS;

    const keylessInstalledIdentity = opts.keyless && !opts.gbrain
      ? productIdentityFor(resolveGbrainUnderTest(null))
      : null;
    const runOne = async (def: CellDefinition, sub: string, extra: { exportBrainSnapshot?: string | null; brainSnapshotDir?: string | null } = {}) => {
      let cellDef = def;
      if (opts.keyless) {
        const installedSha = keylessInstalledIdentity ? (keylessInstalledIdentity.loaded_git_head ?? keylessInstalledIdentity.declared_sha) : null;
        const keylessPinPatch = keylessInstalledIdentity && def.system === 'gbrain-defaults'
          ? {
              ...(keylessInstalledIdentity.version && installedSha
                ? { gbrain_build: { release: `v${keylessInstalledIdentity.version}`, commit: installedSha } }
                : {}),
              ...(def.launch
                ? {
                    launch: {
                      ...def.launch,
                      env: {
                        ...def.launch.env,
                        ...(installedSha ? { GBRAIN_SHA: installedSha } : {}),
                        ...(keylessInstalledIdentity.package_sha256 ? { GBRAIN_PACKAGE_SHA256: keylessInstalledIdentity.package_sha256 } : {}),
                      },
                    },
                  }
                : {}),
            }
          : {};
        cellDef = { ...def, ...keylessPinPatch, selection: { kind: 'all' as const }, only_conversations: undefined };
      }
      return runCell(cellDef, {
        out: join(outDir, sub),
        limit: expectedQ,
        providerProxy: proxyUrl,
        keyless: opts.keyless,
        paidWindow,
        gbrain: gbrainOverride,
        exportBrainSnapshot: extra.exportBrainSnapshot ?? null,
        brainSnapshotDir: extra.brainSnapshotDir ?? null,
        probeIntervalMs: 10,
        probeTimeoutMs: 2000,
      }, opts.keyless ? { corpus } : {});
    };

    const reports: Record<string, R111PilotReport> = {};
    let snapshotInfo: Record<string, unknown> | null = null;

    if (opts.mode === 'frontier') {
      const snapDir = resolve(opts.exportBrainSnapshot!);
      await runOne(frontierCell, 'gbrain-agent', { exportBrainSnapshot: snapDir });
      reports['whole-agent'] = evaluateR111Pilot(join(outDir, 'gbrain-agent'), {
        expectedReaders: [...BN10_AGENT_FRONTIER_READERS],
        expectedQuestions: expectedQ,
        requireGbrainTools: true,
        requireDescriptiveViewOff: true,
      });
      if (!opts.skipBaseline) {
        await runOne(baselineCell, 'baseline-file-agent');
        reports['baseline-file-agent'] = evaluateR111Pilot(join(outDir, 'baseline-file-agent'), {
          expectedReaders: [...BN10_AGENT_FRONTIER_READERS],
          expectedQuestions: expectedQ,
          requireGbrainTools: false,
          requireDescriptiveViewOff: true,
        });
      }
      const checksumsPath = join(snapDir, 'checksums.json');
      const checksums = existsSync(checksumsPath) ? JSON.parse(readFileSync(checksumsPath, 'utf8')) : null;
      const tree = hashDirectoryTree(snapDir);
      snapshotInfo = { dir: snapDir, checksums, tree_sha256: tree.tree_sha256, file_count: Object.keys(tree.files).length };
    } else {
      const snapDir = resolve(opts.brainSnapshotDir!);
      const checksumsPath = join(snapDir, 'checksums.json');
      const checksums = existsSync(checksumsPath) ? JSON.parse(readFileSync(checksumsPath, 'utf8')) as Record<string, string> : {};
      const convId = opts.keyless ? corpus!.conversations[0].id : '1m-16';
      const expectedSha = checksums[convId];
      await runOne(particleCell, 'gbrain-agent-particle', { brainSnapshotDir: snapDir });
      const snapAfter = hashDirectoryTree(snapDir);
      const sourceUnmodified = snapBefore !== null && snapBefore.tree_sha256 === snapAfter.tree_sha256;
      reports['whole-agent-particle'] = evaluateR111Pilot(join(outDir, 'gbrain-agent-particle'), {
        expectedReaders: [PARTICLE],
        expectedQuestions: expectedQ,
        requireGbrainTools: true,
        requireDescriptiveViewOff: true,
        requireSnapshotReuse: true,
        expectedSourceCellId: FRONTIER_CELL_ID,
        ...(expectedSha ? { expectedSnapshotSha256: expectedSha } : {}),
      });
      snapshotInfo = {
        dir: snapDir,
        expected_snapshot_sha256: expectedSha ?? null,
        before_tree_sha256: snapBefore?.tree_sha256 ?? null,
        after_tree_sha256: snapAfter.tree_sha256,
        source_unmodified: sourceUnmodified,
      };
    }

    const usageSummary = summarizeUsageByModel(usageLog);
    const split = existsSync(usageLog) ? usageSplit(usageLog) : null;
    const status = ledgerStatus({ ledgerPath, runId });
    const particleCalls = Object.entries(usageSummary.by_model).filter(([k]) => k.startsWith('particle:')).reduce((s, [, v]) => s + v.calls, 0);
    const f6IngestCalls = usageSummary.f6_ingest_calls;
    const allPass = Object.values(reports).every(r => r.passes)
      && (opts.mode !== 'frontier' || particleCalls === 0)
      && (opts.mode !== 'particle' || (f6IngestCalls === 0 && (snapshotInfo as { source_unmodified?: boolean })?.source_unmodified === true));

    const report = {
      schema: AGENT_PILOT_SCHEMA,
      mode: opts.mode,
      keyless: opts.keyless,
      paid_window: paidWindow,
      window_cap_usd: windowCapUsd,
      cap_usd: opts.capUsd,
      attestation,
      run_id: runId,
      ledger_path: ledgerPath,
      ledger_run_committed_usd: status.run?.committed_usd ?? null,
      ledger_total_committed_usd: status.totals.committed_usd,
      usage_split: split,
      usage_by_model: usageSummary,
      particle_calls: particleCalls,
      f6_ingest_calls: f6IngestCalls,
      snapshot: snapshotInfo,
      arms: reports,
      passes: allPass,
      verdict: allPass ? 'PASS' : 'FAIL',
    };
    writeFileSync(join(outDir, 'pilot-report.json'), JSON.stringify(report, null, 2) + '\n');
    return report;
  } finally {
    globalThis.fetch = origFetch;
    proxy?.stop();
    await fake?.close().catch(() => {});
    closeRun(ledgerPath, runId);
    for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

async function main(argv: string[]) {
  const mode = argv[0];
  if (mode !== 'frontier' && mode !== 'particle') {
    console.error('usage: bun eval/runner/bn10/agent-pilot.ts frontier|particle --out <dir> ...');
    process.exit(2);
  }
  const { values } = parseArgs({
    args: argv.slice(1),
    options: {
      out: { type: 'string' },
      keyless: { type: 'boolean', default: false },
      paid: { type: 'boolean', default: false },
      'paid-window': { type: 'string' },
      'window-cap-usd': { type: 'string' },
      'cap-usd': { type: 'string' },
      'budget-ledger': { type: 'string' },
      'export-brain-snapshot': { type: 'string' },
      'brain-snapshot-dir': { type: 'string' },
      'skip-baseline': { type: 'boolean', default: false },
      gbrain: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (!values.out) throw new Error('--out is required');
  if (values.keyless === values.paid) throw new Error('pass exactly one of --keyless or --paid');
  const report = await runAgentPilot({
    mode,
    out: values.out,
    keyless: values.keyless,
    paidWindow: values['paid-window'] ?? null,
    windowCapUsd: values['window-cap-usd'] ? Number(values['window-cap-usd']) : null,
    capUsd: values['cap-usd'] ? Number(values['cap-usd']) : (mode === 'frontier' ? 28 : 5),
    ledgerPath: values['budget-ledger'],
    exportBrainSnapshot: values['export-brain-snapshot'] ?? null,
    brainSnapshotDir: values['brain-snapshot-dir'] ?? null,
    skipBaseline: values['skip-baseline'],
    gbrain: values.gbrain ?? null,
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.passes) process.exitCode = 3;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(e => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  });
}
