#!/usr/bin/env bun
/**
 * Run one step of the Rust store mutant audit and write its result as JSON.
 *
 *   bun scripts/rust-mutants/run.ts baseline [--out DIR] [--files a,b] [--jobs N]
 *   bun scripts/rust-mutants/run.ts M02 --baseline DIR/result-baseline.json [--out DIR] [--files a,b] [--all] [--jobs N]
 *   bun scripts/rust-mutants/run.ts check          (is every find text still unique? prints one line per mutant)
 *   bun scripts/rust-mutants/run.ts plan [--ids M02,M12]   (prints the workflow matrix JSON; `ids` prints the id list)
 *
 * A mutant run: checks every find text occurs exactly once (else `stale`), applies the edits, builds
 * the addon with `bun run rust:build`, proves that build compiled the mutated crate (the log shows
 * `Compiling gbrain-store` and the files hold the mutated text; else `error`), puts the sources back,
 * then runs the parity files with the Rust arm required and the CLI parity test. A mutant is caught
 * only by a file that passed in the baseline run. Unless --all is given the run stops at the first
 * catch; the files that caught the mutant on Nov 20 run first.
 *
 * Report only: the exit code is 0 for every outcome the result file can carry. CARGO_TARGET_DIR must be
 * unset (the build writes to rust/target on its own runner; sharing a target directory between jobs
 * once ran another job's binaries).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import {
  type BaselineResult,
  CLI_PARITY_FILE,
  type MutantResult,
  PARITY_DIR,
  applyEdits,
  buildLogCompiledStore,
  classifyFailures,
  fastPhaseFiles,
  loadCatalog,
  type Mutant,
  selectMutants,
  type TestFileRun,
} from './lib.ts';

const root = resolve(import.meta.dir, '../..');
const args = process.argv.slice(2);
const target = args[0];
const flag = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
};
const has = (name: string): boolean => args.includes(`--${name}`);
const outDir = resolve(flag('out') ?? join(root, '.context/rust-mutants'));
const jobs = Math.max(1, Number(flag('jobs') ?? availableParallelism()));

function git(...argv: string[]): string {
  const run = Bun.spawnSync(['git', ...argv], { cwd: root });
  return run.stdout.toString().trim();
}

function discoverFiles(): string[] {
  const given = flag('files');
  if (given) return given.split(',').filter(Boolean);
  const dir = join(root, PARITY_DIR);
  const parity = readdirSync(dir)
    .filter((n) => n.endsWith('.test.ts'))
    .map((n) => `${PARITY_DIR}/${n}`)
    // Longest files first, as the CI pool does, so the pool does not end on one slow file.
    .sort((a, b) => statSync(join(root, b)).size - statSync(join(root, a)).size || a.localeCompare(b));
  return [...parity, CLI_PARITY_FILE];
}

async function runFile(file: string, logDir: string, signal: { stopped: boolean }): Promise<TestFileRun | undefined> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), GBRAIN_TEST_REQUIRE_RUST_ADDON: '1' };
  if (file !== CLI_PARITY_FILE) {
    // The same switches rust-engine.yml sets for every parity file (a missing addon fails, never skips).
    env.GBRAIN_TEST_RUST_ADDON_REQUIRED = '1';
    env.GBRAIN_TEST_RUST_ARM = '1';
  }
  if (file.endsWith('/lifecycle.test.ts')) env.GBRAIN_NO_SNAPSHOT = '1';
  const log = join(logDir, `${file.replace(/[^A-Za-z0-9._-]/g, '_')}.log`);
  const started = Date.now();
  const proc = Bun.spawn(['bash', '-c', 'exec "$@" > "$LOG" 2>&1', 'bun', 'bun', 'test', '--timeout=60000', file], {
    cwd: root,
    env: { ...env, LOG: log },
  });
  const killer = setTimeout(() => proc.kill('SIGKILL'), 10 * 60_000);
  const watcher = setInterval(() => {
    if (signal.stopped) proc.kill('SIGKILL');
  }, 500);
  const code = await proc.exited;
  clearTimeout(killer);
  clearInterval(watcher);
  if (signal.stopped) return undefined;
  const text = existsSync(log) ? readFileSync(log, 'utf8') : '';
  // A file that exits 0 but ran no test (everything skipped) did not test anything.
  const ranTests = /^\s*([1-9]\d*) pass$/m.test(text);
  const passed = code === 0 && ranTests;
  if (passed) rmSync(log, { force: true });
  return { file, passed, seconds: Math.round((Date.now() - started) / 1000) };
}

/** Run `files` through a pool; with `stopWhen`, stop starting and kill running files after the first match. */
async function runPool(
  files: string[],
  logDir: string,
  stopWhen?: (run: TestFileRun) => boolean,
): Promise<{ runs: TestFileRun[]; stopped: boolean }> {
  mkdirSync(logDir, { recursive: true });
  const signal = { stopped: false };
  const runs: TestFileRun[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!signal.stopped && next < files.length) {
      const file = files[next++]!;
      const run = await runFile(file, logDir, signal);
      if (!run) continue;
      runs.push(run);
      if (!run.passed) console.log(`FAILED ${run.file} (${run.seconds}s)`);
      if (stopWhen?.(run)) signal.stopped = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, files.length) }, worker));
  return { runs, stopped: signal.stopped };
}

function findAddon(): string | undefined {
  const dir = join(root, 'rust/target/addon');
  if (!existsSync(dir)) return undefined;
  const found = readdirSync(dir).filter((n) => n.endsWith('.node'));
  return found.length === 1 ? join(dir, found[0]!) : undefined;
}

/** Build the addon the way CI does; returns the proof that this build compiled the store crate. */
async function buildAddon(logPath: string): Promise<{ ok: boolean; reason?: string; addonSha?: string }> {
  const dir = join(root, 'rust/target/addon');
  if (existsSync(dir)) for (const n of readdirSync(dir)) if (n.endsWith('.node')) rmSync(join(dir, n), { force: true });
  // Async, so a SIGTERM reaches the handler that puts the sources back while cargo runs.
  const proc = Bun.spawn(['bash', '-c', 'bun run rust:build > "$LOG" 2>&1'], {
    cwd: root,
    env: { ...process.env, LOG: logPath, CARGO_TERM_COLOR: 'never', CARGO_INCREMENTAL: '0' },
  });
  const exitCode = await proc.exited;
  const log = readFileSync(logPath, 'utf8');
  console.log(log.split('\n').slice(-25).join('\n'));
  if (exitCode !== 0) return { ok: false, reason: `the addon build failed (exit ${exitCode})` };
  if (!buildLogCompiledStore(log)) {
    return { ok: false, reason: 'the build log has no "Compiling gbrain-store" line, so this build may not hold the mutated crate' };
  }
  const addon = findAddon();
  if (!addon) return { ok: false, reason: 'the build wrote no single addon file under rust/target/addon' };
  return { ok: true, addonSha: createHash('sha256').update(readFileSync(addon)).digest('hex').slice(0, 16) };
}

function finish(name: string, result: object): void {
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, `result-${name}.json`);
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`wrote ${path}`);
  console.log(JSON.stringify(result));
}

async function runBaseline(): Promise<void> {
  const started = Date.now();
  const fail = (reason: string): void =>
    finish('baseline', { outcome: 'error', reason, head: git('rev-parse', 'HEAD'), passed: [], failed: [], seconds: Math.round((Date.now() - started) / 1000) } satisfies BaselineResult);
  mkdirSync(join(outDir, 'baseline'), { recursive: true });
  const built = await buildAddon(join(outDir, 'baseline/build.log'));
  if (!built.ok) return fail(built.reason!);
  const files = discoverFiles();
  console.log(`baseline: ${files.length} test files, ${jobs} at once`);
  const { runs } = await runPool(files, join(outDir, 'baseline/logs'));
  const passed = runs.filter((r) => r.passed).map((r) => r.file).sort();
  const failed = runs.filter((r) => !r.passed).map((r) => r.file).sort();
  if (passed.length === 0) return fail('no test file passed with the Rust arm on');
  finish('baseline', {
    outcome: 'ok',
    head: git('rev-parse', 'HEAD'),
    passed,
    failed,
    seconds: Math.round((Date.now() - started) / 1000),
  } satisfies BaselineResult);
}

async function runMutant(mutant: Mutant): Promise<void> {
  const started = Date.now();
  const result = (r: Partial<MutantResult> & Pick<MutantResult, 'outcome'>): void =>
    finish(mutant.id, {
      id: mutant.id,
      failingFiles: [],
      ignoredFailures: [],
      filesRun: 0,
      filesAvailable: 0,
      stoppedEarly: false,
      ...r,
      seconds: Math.round((Date.now() - started) / 1000),
    } satisfies MutantResult);

  if (process.env.CARGO_TARGET_DIR) {
    return result({ outcome: 'error', reason: 'CARGO_TARGET_DIR is set; unset it so this job builds in its own rust/target' });
  }
  const read = (file: string): string => readFileSync(join(root, file), 'utf8');
  const edited = applyEdits(mutant.edits, read);
  if (!edited.ok) {
    const reason = edited.stale.map((s) => `${s.file}: find text occurs ${s.count} times, not once`).join('; ');
    return result({ outcome: 'stale', reason });
  }
  let baselinePassed: string[] | undefined;
  const baselinePath = flag('baseline');
  if (baselinePath) {
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as BaselineResult;
    if (baseline.outcome !== 'ok') return result({ outcome: 'error', reason: `the baseline run failed: ${baseline.reason ?? 'no reason'}` });
    baselinePassed = baseline.passed;
  }

  // Apply, build, prove, and put the sources back before any test runs.
  const originals = new Map([...edited.mutated.keys()].map((file) => [file, read(file)]));
  mkdirSync(join(outDir, mutant.id), { recursive: true });
  const restore = (): void => {
    for (const [file, text] of originals) writeFileSync(join(root, file), text);
  };
  // A job that is cancelled or timed out mid-build must not leave the mutated sources in a local checkout.
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      restore();
      process.exit(143);
    });
  }
  let built: Awaited<ReturnType<typeof buildAddon>>;
  try {
    for (const [file, text] of edited.mutated) writeFileSync(join(root, file), text);
    built = await buildAddon(join(outDir, mutant.id, 'build.log'));
    if (built.ok) {
      for (const [file, text] of edited.mutated) {
        if (read(file) !== text) built = { ok: false, reason: `${file} changed while the build ran` };
      }
    }
  } finally {
    restore();
  }
  if (!built.ok) return result({ outcome: 'error', reason: built.reason });

  // Only a file that passed in the baseline can catch the mutant (`--files` narrows the list further).
  const available = baselinePassed ? discoverFiles().filter((f) => baselinePassed.includes(f)) : discoverFiles();
  const fast = fastPhaseFiles(mutant, available);
  const rest = available.filter((f) => !fast.includes(f));
  const failedFiles: TestFileRun[] = [];
  const counts = (run: TestFileRun): boolean =>
    !run.passed && (baselinePassed ? baselinePassed.includes(run.file) : true);
  const stopWhen = has('all') ? undefined : counts;
  let filesRun = 0;
  let stopped = false;
  for (const phase of [fast, rest]) {
    if (phase.length === 0 || stopped) continue;
    const out = await runPool(phase, join(outDir, mutant.id, 'logs'), stopWhen);
    filesRun += out.runs.length;
    failedFiles.push(...out.runs.filter((r) => !r.passed));
    stopped = out.stopped;
  }
  if (filesRun === 0) return result({ outcome: 'error', reason: 'no test file ran' });
  const { failingFiles, ignoredFailures } = classifyFailures(
    failedFiles.map((r) => r.file),
    baselinePassed ?? available,
  );
  result({
    outcome: failingFiles.length > 0 ? 'caught' : 'survived',
    failingFiles: failingFiles.sort(),
    ignoredFailures: ignoredFailures.sort(),
    filesRun,
    filesAvailable: available.length,
    stoppedEarly: stopped,
  });
}

function check(): void {
  const catalog = loadCatalog(root);
  let stale = 0;
  for (const mutant of catalog.mutants) {
    const edited = applyEdits(mutant.edits, (file) => readFileSync(join(root, file), 'utf8'));
    if (edited.ok) console.log(`${mutant.id} ok`);
    else {
      stale++;
      console.log(`${mutant.id} STALE ${edited.stale.map((s) => `${s.file} x${s.count}`).join('; ')}`);
    }
  }
  console.log(`${catalog.mutants.length - stale}/${catalog.mutants.length} find texts occur exactly once`);
}

if (!target || target === '--help') {
  console.error('usage: bun scripts/rust-mutants/run.ts <baseline|check|plan|ids|M01..M31> [--out DIR] [--baseline FILE] [--files a,b] [--all] [--jobs N]');
  process.exit(2);
}
if (target === 'check') check();
else if (target === 'plan' || target === 'ids') {
  const picked = selectMutants(loadCatalog(root), flag('ids'));
  console.log(target === 'plan' ? JSON.stringify({ include: picked.map((m) => ({ id: m.id })) }) : picked.map((m) => m.id).join(','));
}
else if (target === 'baseline') {
  await runBaseline().catch((error: unknown) => {
    finish('baseline', { outcome: 'error', reason: `the runner stopped: ${String(error)}`, passed: [], failed: [], seconds: 0 } satisfies BaselineResult);
  });
} else {
  const mutant = loadCatalog(root).mutants.find((m) => m.id === target);
  if (!mutant) {
    console.error(`no mutant ${target} in scripts/rust-mutants/catalog.json`);
    process.exit(2);
  }
  await runMutant(mutant).catch((error: unknown) => {
    finish(mutant.id, {
      id: mutant.id,
      outcome: 'error',
      reason: `the runner stopped: ${String(error)}`,
      failingFiles: [],
      ignoredFailures: [],
      filesRun: 0,
      filesAvailable: 0,
      stoppedEarly: false,
      seconds: 0,
    } satisfies MutantResult);
  });
}
