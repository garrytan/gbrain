#!/usr/bin/env bun
/**
 * The rust-engine.yml addon job against the test tree: builds the job's lane list for the trunk push gate, and
 * checks that the job and the tree agree. Used by scripts/trunk/trunk-push-gate.sh (step addon-job).
 *
 *   bun scripts/trunk/addon-job-census.ts lanes --root <repo> --out <dir>   build the part 1/1 lane list
 *   bun scripts/trunk/addon-job-census.ts check --root <repo> [--serial <files>] [--gate <script>] [--gaps <tsv>]
 *   bun scripts/trunk/addon-job-census.ts unplaced --root <repo> [--serial <files>]   list the files `check` would flag
 *
 * `lanes` runs the pool step of the addon job (id `pool`) with a stand-in xargs that runs no lane, as
 * test/scripts/rust-engine-addon-shards-workflow.test.ts does, and keeps its output in <dir>: test-pool/<id>.name,
 * <id>.cmd, order.txt (the lanes of part 1/1, which is all of them, in run order), lanes.tsv (id, name, command) and
 * receipts.txt (the run-with-receipt.sh names the lanes use). The receipt directory the lane commands name is
 * <dir>/receipts. The gate runs each lane command itself, one at a time.
 *
 * `check` compares the job with a source the workflow does not write: the test files on disk. It fails (exit 1,
 * one PARITY_FAIL line per finding) when:
 *   1. a test file that is an addon test by isAddonTest() sits in no pool lane and is on no exclusion;
 *   2. a lane names a test or script file that does not exist;
 *   3. a test file sits in two lanes (only the parts of one file, GBRAIN_TEST_PART=k/n for every k, may share it);
 *   4. the job sets a GBRAIN_ variable that no source file (src/, test/, scripts/) reads;
 *   5. the job names a scripts/ file that does not exist or that the gate neither runs nor the pool run invokes;
 *   6. a receipt name of the lane list has no `require-executed-tests.ts <dir> <name>` run in the job;
 *   7. a row of the known-gaps file names a file that is gone, is not an addon test, or is now run (a row
 *      must be removed when a lane, another job or the gate's serial step runs its file).
 *
 * The exclusions of check 1, each derived from a source other than the addon job where it can be:
 *   - another job (of any workflow) runs the file with the addon: a step that names the file and sets
 *     GBRAIN_TEST_RUST_ADDON_REQUIRED, GBRAIN_TEST_REQUIRE_RUST_ADDON or GBRAIN_TEST_RUST_ARM (step, job or workflow env);
 *   - the gate's own addon-serial step runs it (--serial, the gate's ADDON_SERIAL_FILES array);
 *   - a row of scripts/trunk/addon-test-gaps.tsv: the file is run with the addon by no job today (the unit lane has
 *     no addon, so its Rust half skips). A ratchet, not a pass: a new file never matches a row.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';

export const ADDON_WORKFLOW = '.github/workflows/rust-engine.yml';
export const ADDON_JOB = 'addon';
/** The variables a test run uses to require or switch on the built addon. */
export const ADDON_ENV = ['GBRAIN_TEST_RUST_ADDON_REQUIRED', 'GBRAIN_TEST_REQUIRE_RUST_ADDON', 'GBRAIN_TEST_RUST_ARM'];

// ---- the rule: what makes a test file an addon test

/** Source text without comment-only lines and trailing `// ...` comments, so a comment cannot make a file an addon test. */
export function codeOnly(text: string): string {
  return text.split('\n')
    .filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .map(line => line.replace(/(^|[^:'"`\\])\/\/.*$/, '$1'))
    .join('\n');
}

const READS_ADDON_ENV = new RegExp(`\\b(?:process\\.env|Bun\\.env|env)(?:\\.|\\[\\s*['"\`])(${ADDON_ENV.join('|')})\\b`);
// The HAVE_ADDON guard: a file that looks for the built addon (rust/target/addon/gbrain_engine.<target>.node) through
// the parity harness helpers or by path, or opens a Rust brain.
const LOOKS_FOR_BUILT_ADDON = /\b(rustArmAddonPath|rustArmRequested|openRustBrain)\s*\(|['"`]target['"`]\s*,\s*['"`]addon['"`]|rust\/target\/addon\/|\bgbrain_engine\.\$?\{?/;

/**
 * Why a test file is an addon test, or null. The rule (docs/TESTING.md "Rust parity arm", the HAVE_ADDON guards):
 *   - every test/engine-parity/*.test.ts file adds a Rust arm, so it needs the addon;
 *   - any other test file whose code reads GBRAIN_TEST_RUST_ADDON_REQUIRED, GBRAIN_TEST_REQUIRE_RUST_ADDON or
 *     GBRAIN_TEST_RUST_ARM (a missing addon is an error, or the Rust half is switched on), or looks for the built
 *     addon file (rustArmAddonPath, openRustBrain, the rust/target/addon path).
 */
export function isAddonTest(file: string, text: string): string | null {
  if (/^test\/engine-parity\/[^/]+\.test\.ts$/.test(file)) return 'a test/engine-parity file (the Rust arm)';
  const code = codeOnly(text);
  const env = READS_ADDON_ENV.exec(code);
  if (env) return `reads ${env[1]}`;
  if (LOOKS_FOR_BUILT_ADDON.test(code)) return 'looks for the built addon file (the HAVE_ADDON guard)';
  return null;
}

export function listTests(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(`${dir}/${e.name}`); }
      else if (e.name.endsWith('.test.ts')) out.push(`${dir}/${e.name}`);
    }
  };
  walk('test');
  return out.sort();
}

// ---- the workflow

type Step = { id?: string; name?: string; run?: string; env?: Record<string, unknown>; uses?: string };
type Job = { env?: Record<string, unknown>; steps?: Step[] };
type Workflow = { env?: Record<string, unknown>; jobs?: Record<string, Job> };

// js-yaml comes from the repo under check (the gate can run this file from a directory with no node_modules), else from beside this file.
function yamlLoad(root: string): (text: string) => unknown {
  for (const from of [join(root, 'package.json'), import.meta.url]) {
    try { return (createRequire(from)('js-yaml') as { load: (text: string) => unknown }).load; } catch { /* try the next place */ }
  }
  throw new Error('js-yaml is not installed: run bun install in the repo under check');
}

export function loadWorkflow(root: string, rel: string): Workflow {
  const load = yamlLoad(root);
  return load(readFileSync(join(root, rel), 'utf8')) as Workflow;
}

/** The addon job's text with the comment lines dropped (the workflow's `#` comments name files and variables). */
export function addonJobText(root: string): string {
  const text = readFileSync(join(root, ADDON_WORKFLOW), 'utf8');
  const lines = text.split('\n');
  const start = lines.findIndex(l => new RegExp(`^  ${ADDON_JOB}:\\s*$`).test(l));
  if (start < 0) throw new Error(`no ${ADDON_JOB} job in ${ADDON_WORKFLOW}`);
  const body: string[] = [];
  for (let i = start + 1; i < lines.length && !/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i]!); i++) body.push(lines[i]!);
  return body.filter(l => !/^\s*#/.test(l)).join('\n');
}

export interface Lane { id: string; name: string; cmd: string }

export interface PoolRun { lanes: Lane[]; receipts: string[]; poolDir: string; receiptDir: string; stepText: string }

/** Run the pool step of the addon job with a stand-in xargs and read the lanes it built (part 1/1: all of them). */
export function buildLanes(root: string, out: string, part = '1/1'): PoolRun {
  const wf = loadWorkflow(root, ADDON_WORKFLOW);
  const steps = wf.jobs?.[ADDON_JOB]?.steps ?? [];
  const step = steps.find(s => s.id === 'pool') ?? steps.find(s => (s.name ?? '').startsWith('Engine tests against the built addon'));
  if (!step?.run) throw new Error(`no pool step in the ${ADDON_JOB} job of ${ADDON_WORKFLOW}`);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'bin'), { recursive: true });
  mkdirSync(join(out, 'tmp'), { recursive: true });
  const gh = join(out, 'gh-output.txt');
  writeFileSync(gh, '');
  writeFileSync(join(out, 'bin', 'xargs'), '#!/bin/bash\nexit 0\n');
  chmodSync(join(out, 'bin', 'xargs'), 0o755);
  writeFileSync(join(out, 'step.sh'), step.run);
  // RUNNER_TEMP is <out>/tmp, so the pool is <out>/tmp/test-pool and the lane commands name <out>/tmp/receipts.
  const run = spawnSync('bash', [join(out, 'step.sh')], {
    cwd: root,
    env: { PATH: `${join(out, 'bin')}:${process.env.PATH ?? ''}`, HOME: process.env.HOME ?? '', RUNNER_TEMP: join(out, 'tmp'), POOL_PART: part, GITHUB_OUTPUT: gh, GBRAIN_TEST_REQUIRE_RUST_ADDON: '1' },
    encoding: 'utf8',
  });
  writeFileSync(join(out, 'step.out'), `${run.stdout}${run.stderr}`);
  const poolDir = join(out, 'tmp', 'test-pool');
  const output = readFileSync(gh, 'utf8');
  // The stand-in xargs runs no lane, so the step's own result loop then exits 1 (no lane finished). Current pools
  // report their selected part and receipts= through GITHUB_OUTPUT; the Part 8 pool predates both and reports only
  // `pool:` plus order.txt. Read the executable lane list in either form so a historical cut can fail for an omitted
  // test rather than for a newer workflow protocol it could not have used.
  const order = existsSync(join(poolDir, 'all-order.txt')) ? 'all-order.txt' : 'order.txt';
  if (!/^pool(?: part)?(?:\s|:)/m.test(run.stdout) || !existsSync(join(poolDir, order))) {
    throw new Error(`the pool step did not build its lane list: ${(run.stdout + run.stderr).split('\n').filter(l => /error|::error/i.test(l)).slice(0, 3).join(' | ') || 'see ' + join(out, 'step.out')}`);
  }
  const lanes = readFileSync(join(poolDir, order), 'utf8').split('\n').filter(Boolean).map(id => ({
    id,
    name: readFileSync(join(poolDir, `${id}.name`), 'utf8').trim(),
    cmd: readFileSync(join(poolDir, `${id}.cmd`), 'utf8').trim(),
  }));
  const reportedReceipts = /^receipts=(.*)$/m.exec(output)?.[1];
  const receipts = reportedReceipts === undefined
    ? [...new Set(lanes.flatMap(l => [...l.cmd.matchAll(/run-with-receipt\.sh\s+([A-Za-z0-9_-]+)/g)].map(m => m[1]!)))]
    : reportedReceipts.split(/\s+/).filter(Boolean);
  writeFileSync(join(out, 'lanes.tsv'), lanes.map(l => `${l.id}\t${l.name}\t${l.cmd}\n`).join(''));
  writeFileSync(join(out, 'receipts.txt'), receipts.map(r => `${r}\n`).join(''));
  return { lanes, receipts, poolDir, receiptDir: join(out, 'tmp', 'receipts'), stepText: step.run };
}

const TEST_TOKEN = /(?:^|[^A-Za-z0-9_./-])(test\/[A-Za-z0-9_./-]+\.test\.ts)/g;
const SCRIPT_TOKEN = /(?:^|[^A-Za-z0-9_./-])(scripts\/[A-Za-z0-9_./-]+\.(?:ts|sh))/g;
const tokens = (re: RegExp, text: string) => [...new Set([...text.matchAll(re)].map(m => m[1]!))];

// ---- exclusions

/** Test files another job (of any workflow, not the addon job) runs with the addon: file -> "workflow job". */
export function runByOtherJobs(root: string): Map<string, string> {
  const owned = new Map<string, string>();
  const dir = join(root, '.github/workflows');
  const ENV = new RegExp(ADDON_ENV.join('|'));
  for (const f of readdirSync(dir).filter(n => n.endsWith('.yml')).sort()) {
    const rel = `.github/workflows/${f}`;
    let wf: Workflow;
    try { wf = loadWorkflow(root, rel); } catch { continue; }
    for (const [jobId, job] of Object.entries(wf.jobs ?? {})) {
      if (rel === ADDON_WORKFLOW && jobId === ADDON_JOB) continue;
      for (const step of job.steps ?? []) {
        const text = `${step.run ?? ''}\n${JSON.stringify({ ...wf.env, ...job.env, ...step.env })}`;
        if (!ENV.test(text)) continue;
        for (const t of tokens(TEST_TOKEN, step.run ?? '')) if (!owned.has(t)) owned.set(t, `${rel} job ${jobId}`);
      }
    }
  }
  return owned;
}

export function readGaps(path: string): Map<string, string> {
  const gaps = new Map<string, string>();
  if (!existsSync(path)) return gaps;
  for (const [i, line] of readFileSync(path, 'utf8').split('\n').entries()) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const m = /^(test\/[^\t]+\.test\.ts)\t(.{10,})$/.exec(line);
    if (!m) throw new Error(`${path} line ${i + 1} is not "<test file><TAB><reason>": ${line}`);
    if (gaps.has(m[1]!)) throw new Error(`${path} lists ${m[1]} twice`);
    gaps.set(m[1]!, m[2]!);
  }
  return gaps;
}

// ---- GBRAIN_ variables the source reads

function* sourceFiles(root: string, dirs: string[]): Generator<{ rel: string; text: string }> {
  const walk = function* (dir: string): Generator<{ rel: string; text: string }> {
    let entries;
    try { entries = readdirSync(join(root, dir), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) { if (e.name !== 'node_modules' && rel !== 'scripts/trunk') yield* walk(rel); }
      else if (/\.(ts|tsx|js|mjs|cjs|sh)$/.test(e.name)) yield { rel, text: readFileSync(join(root, rel), 'utf8') };
    }
  };
  for (const d of dirs) yield* walk(d);
}

/** For each variable, the first source file that reads it ("process.env.X", "Bun.env.X", "env.X", env['X'], a destructure of
 *  process.env, "$X" or "${X}" in a shell script), or, in src/ and scripts/ only, names it as a string literal. */
export function whoReads(root: string, vars: string[]): Map<string, string> {
  const found = new Map<string, string>();
  const patterns = new Map(vars.map(v => [v, {
    read: new RegExp(`\\b(?:process\\.env|Bun\\.env|import\\.meta\\.env|env)\\s*(?:\\.\\s*${v}\\b|\\[\\s*['"\`]${v}['"\`]\\s*\\])|\\{[^}]*\\b${v}\\b[^}]*\\}\\s*=\\s*(?:process\\.)?env\\b|\\$\\{?${v}\\b`),
    literal: new RegExp(`['"\`]${v}['"\`]`),
  }]));
  for (const { rel, text } of sourceFiles(root, ['src', 'test', 'scripts'])) {
    for (const v of vars) {
      if (found.has(v) || !text.includes(v)) continue;
      const p = patterns.get(v)!;
      if (p.read.test(rel.endsWith('.sh') ? text : codeOnly(text)) || (!rel.startsWith('test/') && p.literal.test(codeOnly(text)))) found.set(v, rel);
    }
    if (found.size === vars.length) break;
  }
  return found;
}

// ---- the check

export interface CheckOptions { root: string; serial: string[]; gate?: string; gaps?: string }

export interface Placement { file: string; why: string; where: string | null }

/** Every addon test on disk and where it runs: a lane (name), another job, the gate's serial step, a known gap, or nowhere (null). */
export function placeTests(root: string, lanes: Lane[], serial: string[], gaps: Map<string, string>): Placement[] {
  const inLane = new Map<string, string[]>();
  for (const l of lanes) for (const t of tokens(TEST_TOKEN, l.cmd)) inLane.set(t, [...(inLane.get(t) ?? []), l.name]);
  const other = runByOtherJobs(root);
  const out: Placement[] = [];
  for (const file of listTests(root)) {
    const why = isAddonTest(file, readFileSync(join(root, file), 'utf8'));
    if (!why) continue;
    const where = inLane.has(file) ? `pool lane ${inLane.get(file)!.join(', ')}` : other.has(file) ? other.get(file)! : serial.includes(file) ? "the gate's addon-serial step" : gaps.has(file) ? 'known gap' : null;
    out.push({ file, why, where });
  }
  return out;
}

export function check(o: CheckOptions, out: string): string[] {
  const root = o.root;
  const bad: string[] = [];
  const wf = ADDON_WORKFLOW;
  const pool = buildLanes(root, out);
  const job = addonJobText(root);
  const gaps = readGaps(o.gaps ?? join(dirname(new URL(import.meta.url).pathname), 'addon-test-gaps.tsv'));

  // 1. every addon test on disk is run
  for (const p of placeTests(root, pool.lanes, o.serial, gaps)) {
    if (p.where === null) bad.push(`PARITY_FAIL ${wf} addon test ${p.file} (${p.why}) sits in no pool lane of the addon job, in no other job that runs it with the addon, and on no exclusion: add a lane for it`);
  }

  // 2 and 3. the lanes name files that exist, each file once
  const seen = new Map<string, Lane[]>();
  for (const l of pool.lanes) {
    for (const t of tokens(TEST_TOKEN, l.cmd)) {
      if (!existsSync(join(root, t))) bad.push(`PARITY_FAIL ${wf} pool lane ${l.name} names ${t}, which does not exist`);
      seen.set(t, [...(seen.get(t) ?? []), l]);
    }
    for (const s of tokens(SCRIPT_TOKEN, l.cmd)) if (!existsSync(join(root, s))) bad.push(`PARITY_FAIL ${wf} pool lane ${l.name} names ${s}, which does not exist`);
  }
  for (const [file, ls] of seen) {
    if (ls.length < 2) continue;
    const parts = ls.map(l => /GBRAIN_TEST_PART=(\d+)\/(\d+)/.exec(l.cmd));
    const n = parts[0]?.[2];
    const ok = parts.every(m => m && m[2] === n) && new Set(parts.map(m => m![1])).size === ls.length && ls.length === Number(n);
    if (!ok) bad.push(`PARITY_FAIL ${wf} ${file} sits in ${ls.length} pool lanes (${ls.map(l => l.name).join(', ')}); only the GBRAIN_TEST_PART=k/n parts of one file may share it, each part once`);
  }

  // 4. every GBRAIN_ variable the job sets is read by the source
  const vars = [...new Set(job.match(/GBRAIN_[A-Z0-9_]+/g) ?? [])].sort();
  const readers = whoReads(root, vars);
  for (const v of vars) if (!readers.has(v)) bad.push(`PARITY_FAIL ${wf} addon job sets ${v}, which no file under src/, test/ or scripts/ reads (a misspelled or dead variable)`);

  // 5. every scripts/ file the job names exists and is run by the gate
  const gateText = o.gate && existsSync(o.gate) ? readFileSync(o.gate, 'utf8').split('\n').filter(l => !/^\s*#/.test(l) && !/addon-job-census\.ts/.test(l)).join('\n') : '';
  const poolScripts = new Set([...tokens(SCRIPT_TOKEN, pool.stepText), ...pool.lanes.flatMap(l => tokens(SCRIPT_TOKEN, l.cmd))]);
  const gateScripts = new Set(tokens(SCRIPT_TOKEN, gateText));
  // setup runs `bun install --frozen-lockfile --ignore-scripts` itself, the command this wrapper bounds and retries once.
  const INSTALL_WRAPPER = 'scripts/ci-bun-install.ts';
  for (const s of tokens(SCRIPT_TOKEN, job)) {
    if (!existsSync(join(root, s))) bad.push(`PARITY_FAIL ${wf} addon job names ${s}, which does not exist`);
    else if (!poolScripts.has(s) && !gateScripts.has(s) && s !== INSTALL_WRAPPER) bad.push(`PARITY_FAIL ${wf} addon job names ${s}, which the gate does not run and the pool run does not invoke`);
  }

  // 6. every receipt name has its no-test-ran check
  const checked = new Set([...job.matchAll(/require-executed-tests\.ts\s+"[^"]*"\s+([A-Za-z0-9_-]+)/g)].map(m => m[1]!));
  for (const r of pool.receipts) if (!checked.has(r)) bad.push(`PARITY_FAIL ${wf} lanes write receipts named ${r}, but the addon job has no scripts/require-executed-tests.ts run for ${r}`);

  // 7. the known-gap rows stay true
  const placed = new Map(placeTests(root, pool.lanes, o.serial, new Map()).map(p => [p.file, p]));
  for (const [file] of gaps) {
    const p = placed.get(file);
    if (!existsSync(join(root, file))) bad.push(`PARITY_FAIL scripts/trunk/addon-test-gaps.tsv row ${file}: the file no longer exists; remove the row`);
    else if (!p) bad.push(`PARITY_FAIL scripts/trunk/addon-test-gaps.tsv row ${file}: it is no longer an addon test; remove the row`);
    else if (p.where !== null) bad.push(`PARITY_FAIL scripts/trunk/addon-test-gaps.tsv row ${file}: it now runs (${p.where}); remove the row`);
  }
  return bad;
}

// ---- command line

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  const root = resolve(arg(args, '--root') ?? '.');
  const serial = (arg(args, '--serial') ?? '').split(/[\s,]+/).filter(Boolean);
  try {
    if (cmd === 'lanes') {
      const out = arg(args, '--out');
      if (!out) throw new Error('usage: lanes --root <repo> --out <dir>');
      const p = buildLanes(root, resolve(out));
      console.log(`addon job pool: ${p.lanes.length} lanes (part 1/1), receipts: ${p.receipts.join(' ')}`);
    } else if (cmd === 'check') {
      const scratch = join(process.env.TMPDIR ?? '/var/tmp', `addon-census-${process.pid}`);
      try {
        const bad = check({ root, serial, gate: arg(args, '--gate'), gaps: arg(args, '--gaps') }, scratch);
        if (bad.length) { for (const b of bad) console.log(b); process.exit(1); }
        console.log(`addon job of ${ADDON_WORKFLOW}: every addon test file is in a pool lane or on a documented exclusion, every lane file and script exists, every GBRAIN_ variable is read by the source, every receipt is checked`);
      } finally { rmSync(scratch, { recursive: true, force: true }); }
    } else if (cmd === 'unplaced') {
      const scratch = join(process.env.TMPDIR ?? '/var/tmp', `addon-census-${process.pid}`);
      try {
        const pool = buildLanes(root, scratch);
        for (const p of placeTests(root, pool.lanes, serial, new Map())) if (p.where === null) console.log(`${p.file}\t${p.why}`);
      } finally { rmSync(scratch, { recursive: true, force: true }); }
    } else {
      throw new Error('usage: addon-job-census.ts lanes|check|unplaced --root <repo> ...');
    }
  } catch (e) {
    console.log(`PARITY_FAIL ${(e as Error).message}`);
    process.exit(1);
  }
}
