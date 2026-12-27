#!/usr/bin/env bun
/**
 * GBRA-133 PR 2b.6: regression gate over the stable sync-freshness cells. Opt-in; never part of the PR tier.
 *
 *   bun scripts/bench/sync-freshness-gate.ts --baseline-dir DIR [--cells a,b] [--work-dir DIR] [--out run.json]
 *   bun scripts/bench/sync-freshness-gate.ts --oracle [--work-dir DIR]
 *
 * The baseline is a commit, not a number: scripts/bench/sync-freshness-baseline.json names a fixed older commit, DIR is a
 * checkout of it with its dependencies installed, and both are measured on the same machine in the same run. A cell fails
 * when this checkout's p50 exceeds the baseline commit's by more than 25%, or when a counted rep of either never became
 * visible. Fixed limits in milliseconds came before (until 2026-12-24, #7338). They failed on runners with a slower
 * processor: a cell nobody had changed measured 401 to 456 ms there against a limit of 377 ms, and the Ubicloud
 * standard-4 class hands out several processor models.
 *
 * One measurement is one sync-freshness.ts run of 11 reps with a 50 ms probe; rep 0 is a discarded warm-up and the value is
 * the p50 of commit -> keyword-visible over reps 1..10. Each cell takes three per commit, the two commits in turn so that
 * a slow minute hits both, and compares the medians. This checkout's sync-freshness.ts measures both (--gbrain-root).
 *
 * Move the baseline commit when a slowdown was accepted on purpose or the older commit can no longer run; a commit that
 * is faster needs no move. Only cells measured stable are gated: 25 runs on 5 fresh runners put every serve-watch cell's
 * p50 within a max/min ratio of 1.18, and a manual managed sync was left out because its p50 moves with the VM.
 *
 * --oracle (GBRA-133 wave 4, untimed): the two managed cells once more with GBRAIN_SYNC_LEVEL_REUSE_VERIFY=1, so the
 * serve compares every level read it reused across passes with a whole read (persistence/sync-tree-reuse.ts) and logs
 * one `[level_reuse]` line per check. A cell fails when a rep never became visible, the serve logged a mismatch, or it
 * verified no reuse at all (the oracle checked nothing).
 */
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { compareCell, machineInfo, pct, type Measurement } from './sync-freshness-lib.ts';

const REPO = resolve(import.meta.dir, '../..');
const argv = process.argv.slice(2);
const flag = (name: string, fallback: string) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback; };

const MARGIN = 1.25;
const REPS = 11;
const CELLS: Record<string, string[]> = {
  'postgres-managed-serve-watch': ['--engine', 'postgres', '--mode', 'managed', '--commit', 'single', '--trigger', 'serve', '--detection', 'watch'],
  'pglite-managed-serve-watch': ['--engine', 'pglite', '--mode', 'managed', '--commit', 'single', '--trigger', 'serve', '--detection', 'watch'],
  'postgres-classic-serve-watch': ['--engine', 'postgres', '--mode', 'classic', '--commit', 'single', '--trigger', 'serve', '--detection', 'watch'],
};
const MEASUREMENTS = 3;
const names = flag('cells', Object.keys(CELLS).join(',')).split(',').filter(Boolean);
for (const n of names) if (!CELLS[n]) { console.error('unknown cell ' + n + '; known: ' + Object.keys(CELLS).join(', ')); process.exit(2); }
const WORK = resolve(flag('work-dir', join(REPO, '.context/bench/sync-freshness-gate')));
mkdirSync(WORK, { recursive: true });

if (argv.includes('--oracle')) process.exit(await levelReuseOracle());

/** --oracle: see the header. 6 reps per managed cell, 120 s each at most; the verdict comes from the serve logs. */
async function levelReuseOracle(): Promise<number> {
  const rows: string[] = [];
  let ok = true;
  for (const engine of ['pglite', 'postgres']) {
    const started = Date.now();
    const p = Bun.spawn([process.execPath, join(REPO, 'scripts/bench/sync-freshness.ts'), '--engine', engine, '--mode', 'managed', '--commit', 'single', '--trigger', 'serve',
      '--detection', 'watch', '--pages', '10000', '--reps', '6', '--probe-ms', '50', '--timeout', '120', '--work-dir', WORK, '--label', 'oracle', '--json'],
      { cwd: REPO, stdout: 'pipe', stderr: 'inherit', env: { ...process.env, GBRAIN_SYNC_LEVEL_REUSE_VERIFY: '1' } });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    const line = out.trim().split('\n').reverse().find(l => l.startsWith('{'));
    const reps = line ? (JSON.parse(line).reps as Array<{ search_ms: number | null }>).map(r => r.search_ms) : [];
    const logs = join(WORK, 'results', 'logs');
    const text = existsSync(logs) ? readdirSync(logs).filter(f => f.startsWith(`${engine}-managed-10000-single-serve-oracle-`) && statSync(join(logs, f)).mtimeMs >= started)
      .map(f => readFileSync(join(logs, f), 'utf8')).join('\n') : '';
    const verified = text.match(/level_reuse_verified/g)?.length ?? 0, mismatches = text.match(/level_reuse_mismatch/g)?.length ?? 0;
    const reason = code !== 0 || !line ? 'bench exited ' + code : reps.some(r => r === null) ? 'a rep never became visible'
      : mismatches ? mismatches + ' mismatch(es) in the serve log' : verified === 0 ? 'no reused level read was verified' : null;
    if (reason) ok = false;
    rows.push('| ' + [engine + '-managed', reps.length, verified, mismatches, reason ? 'FAIL: ' + reason : 'pass'].join(' | ') + ' |');
  }
  console.log('| oracle cell | reps | reused reads verified | mismatches | verdict |\n|---|---|---|---|---|\n' + rows.join('\n'));
  return ok ? 0 : 1;
}

/** One sync-freshness.ts run of the cell of the product in `repo`: the p50 of reps 1..10, or why it has none. */
async function measure(repo: string, name: string): Promise<Measurement> {
  const p = Bun.spawn([process.execPath, join(REPO, 'scripts/bench/sync-freshness.ts'), ...CELLS[name]!, '--pages', '10000', '--reps', String(REPS), '--probe-ms', '50',
    '--work-dir', WORK, '--gbrain-root', repo, '--label', 'gate', '--json'], { cwd: REPO, stdout: 'pipe', stderr: 'inherit' });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  const line = out.trim().split('\n').reverse().find(l => l.startsWith('{'));
  if (code !== 0 || !line) return { p50_ms: null, counted: [], warmup_ms: null, reason: 'bench exited ' + code };
  const reps = (JSON.parse(line).reps as Array<{ search_ms: number | null }>).map(r => r.search_ms);
  const counted = reps.slice(1);
  const missing = counted.length < REPS - 1 || counted.some(x => x === null);
  return { p50_ms: missing ? null : pct(counted as number[], 50), counted, warmup_ms: reps[0] ?? null, ...(missing ? { reason: 'a counted rep never became visible' } : {}) };
}

const head = (repo: string) => Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: repo }).stdout.toString().trim();
const baseline = JSON.parse(readFileSync(join(REPO, 'scripts/bench/sync-freshness-baseline.json'), 'utf8')) as { commit: string };
const BASELINE_DIR = flag('baseline-dir', '');
if (!BASELINE_DIR || head(resolve(BASELINE_DIR)) !== baseline.commit) {
  console.error(`--baseline-dir must name a checkout of ${baseline.commit} (scripts/bench/sync-freshness-baseline.json) with its dependencies installed. Fix: git fetch --depth=1 origin ${baseline.commit} && git worktree add --detach DIR ${baseline.commit} && (cd DIR && bun install --frozen-lockfile --ignore-scripts)`);
  process.exit(2);
}

const results: Array<{ cell: string; runs: Measurement[]; baseline_runs: Measurement[] } & ReturnType<typeof compareCell>> = [];
for (const cell of names) {
  const runs: Measurement[] = [], baselineRuns: Measurement[] = [];
  for (let i = 0; i < MEASUREMENTS; i++) {
    baselineRuns.push(await measure(resolve(BASELINE_DIR), cell));
    runs.push(await measure(REPO, cell));
  }
  results.push({ cell, ...compareCell(runs, baselineRuns, MARGIN), runs, baseline_runs: baselineRuns });
}

const run = { schema: 'gbrain-sync-freshness-gate/2', at: new Date().toISOString(), commit: head(REPO), baseline_commit: baseline.commit, machine: machineInfo(),
  procedure: `median of ${MEASUREMENTS} p50s per commit, taken in turn; each p50 over reps 1..10 of 11 (rep 0 discarded), 50 ms probe, 10k pages`, margin: MARGIN, cells: results };
const out = flag('out', '');
if (out) writeFileSync(resolve(out), JSON.stringify(run, null, 2) + '\n');
console.log(`Baseline: ${baseline.commit}, measured on this machine (${run.machine.cpu_model})\n`);
console.log('| cell | p50 (ms) | baseline p50 (ms) | ratio (limit ' + MARGIN + ') | verdict |');
console.log('|---|---|---|---|---|');
const shown = (median: number | null, of: Measurement[]) => `${median ?? '-'} (${of.map(m => m.p50_ms ?? '-').join(', ')})`;
for (const r of results) console.log('| ' + [r.cell, shown(r.p50_ms, r.runs), shown(r.baseline_ms, r.baseline_runs), r.ratio ?? '-', r.pass ? 'pass' : 'FAIL: ' + r.reason].join(' | ') + ' |');
process.exit(results.every(r => r.pass) ? 0 : 1);
