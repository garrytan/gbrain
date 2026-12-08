#!/usr/bin/env bun
// dyncheck: the dynamic check of a cut. See LATEMEMBER.md ("Dynamic check").
//
// A cut is red when a test that the cut runs fails there (default arm or Rust arm) although the same test file passes on
// trunk (the merged head G of the plan). That catches a placed source file that changes behaviour a test checks while the
// test's update is placed in a later cut (raw-sql-skip at 6.7), and a capability that is reported only later (the
// transactions capability, credential-grant-writes at 6.5).
//
//   bun dyncheck.ts --plan <cut-plan.json> --cut <id>[,<id>...] | --all   [--repo <git repo, default cwd>]
//       [--jobs N (cuts at once, max 3, default 3)] [--test-jobs N (tests at once inside a cut, default 1)]
//       [--ahead [--ahead-all] [--ahead-fails]] [--fanin N (default 40)] [--tests <file>,<file>...] [--only <file>,...: exactly these] [--select-only] [--retry N (default 1)] [--out <dir>] [--trunk <dir>] [--keep]
//
// exit 0 clean, 4 at least one cut has a test that fails on the cut and passes on trunk, 2 usage, 5 infrastructure error.
//
// Which tests a cut runs (each row of results.tsv names the rule that picked the test, in the "why" column):
//   S1 own     the test files the plan places in this cut (plan.files, path under test/, pr == cut).
//   S2 subject test files that exist in the cut tree and directly import (static import/export-from/import()) a non-test
//              file this cut changes against the cut before it (the set `cut.ts <id> --list` prints; a changed file imported directly by
//              more than --fanin tests, default 40, is skipped and listed in log-<cut>/skipped-fanin.txt: engine.ts and the engines
//              are imported by thousands). The test text is the
//              one the cut carries (master's text when the plan places the update later).
//   S3 carry   engine-parity tests (test/engine-parity/*.test.ts) the plan placed in an EARLIER cut of the same part
//              (same number before the dot): they must stay green while the rest of the part lands.
//   S4 ahead   (only with --ahead) engine-parity test files the plan places in a LATER cut of the same part (--ahead-all: any later cut), G's text injected into the cut tree, when every
//              relative non-test file the test imports directly exists in the cut tree. Shows what the next cut's tests say
//              about this cut (takes-prepare at 6.5).
//   X  extra   --tests files (G's text when the cut has none).
// Arms: every test runs on the default arm. A test that is parity-aware (its text matches GBRAIN_TEST_RUST_ARM, parityArms or
// engine-parity/harness) runs a second time with GBRAIN_TEST_RUST_ARM=1, with the cached addon of the tree.
// Trunk baseline: G's text of the same test file, run on the G tree with the G addon, per arm. Cached under <out>/../trunk-cache
// by (G sha, test path, G blob, arm). A test absent from G has no baseline: reported "nobase", never a failure.
// An S4-only test that is red is reported "ahead-red" and does not fail the cut (the feature the test covers may not be in the cut at all,
// so the default arm is red too); --ahead-fails makes it count.
// A case is a "(pass) name" / "(fail) name" line of bun test. A file that fails without case lines is the pseudo case FILE_ERROR
// (FILE_TIMEOUT after 900 s). The cut is red for a test+arm when (cut failing cases - trunk failing cases) is not empty and it
// stays so on --retry reruns.
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, statSync, symlinkSync, copyFileSync, renameSync, appendFileSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const flag = (k: string) => args.includes(k);
const HERE = dirname(new URL(import.meta.url).pathname);
// the cutter: next to this file (the working copy) or one level up (docs/handoff/parts-cutter/cut.ts on rust-engine/parts-manifest)
const CUT_TS = existsSync(join(HERE, 'cut.ts')) ? join(HERE, 'cut.ts') : join(HERE, '..', 'cut.ts');
const planPath = opt('--plan'), repo = resolve(opt('--repo') ?? process.cwd());
if (!planPath || (!opt('--cut') && !flag('--all'))) { console.error('usage: dyncheck.ts --plan <json> (--cut <id>[,<id>] | --all) [--repo <git repo>] [--jobs N] [--test-jobs N] [--ahead [--ahead-all] [--ahead-fails]] [--fanin N] [--tests a,b] [--only a,b] [--select-only] [--retry N] [--out <dir>] [--trunk <dir>] [--keep]'); process.exit(2); }
const plan = JSON.parse(readFileSync(planPath, 'utf8')) as { master: string; merged: string; prs: string[]; files: Record<string, string> };
const cuts = flag('--all') ? plan.prs : opt('--cut')!.split(',').map(s => s.trim()).filter(Boolean);
for (const c of cuts) if (!plan.prs.includes(c)) { console.error(`unknown cut ${c}; known: ${plan.prs.join(' ')}`); process.exit(2); }
const jobs = Math.max(1, Math.min(3, +(opt('--jobs') ?? 3)));
const testJobs = Math.max(1, Math.min(4, +(opt('--test-jobs') ?? 1)));
const retry = +(opt('--retry') ?? 1), fanin = +(opt('--fanin') ?? 40);
const ahead = flag('--ahead'), selectOnly = flag('--select-only'), keep = flag('--keep') || !!process.env.KEEP;
const SCRATCH = process.env.DYNCHECK_SCRATCH ?? '/var/tmp/t3';
const LATECHK = join(SCRATCH, 'latechk');
const outRoot = resolve(opt('--out') ?? join(LATECHK, 'dyn', new Date().toISOString().replace(/[:.]/g, '-')));
const cacheDir = join(LATECHK, 'trunk-cache');
const ADDONS = '/var/tmp/trunk-target/r5-addons';
const NODE_MODULES = process.env.DYNCHECK_NODE_MODULES ?? '/code/garrytan/gbrain/node_modules';
mkdirSync(outRoot, { recursive: true }); mkdirSync(cacheDir, { recursive: true }); mkdirSync(join(SCRATCH, 'tmp'), { recursive: true });

const baseEnv = (): Record<string, string> => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'DATABASE_URL' && !k.startsWith('GBRAIN_TEST_RUST_ARM')) e[k] = v;
  e.PATH = `${process.env.HOME}/.bun/bin:${process.env.HOME}/.cargo/bin:${e.PATH ?? ''}`;
  e.CUT_TYPESCRIPT = process.env.CUT_TYPESCRIPT ?? join(NODE_MODULES, 'typescript/lib/typescript.js');
  e.TMPDIR = process.env.TMPDIR ?? join(SCRATCH, 'tmp');
  return e;
};
const sh = async (cmd: string[], o: { cwd?: string; env?: Record<string, string>; log?: string; timeoutMs?: number } = {}) => {
  const p = Bun.spawn(cmd, { cwd: o.cwd, env: o.env ?? baseEnv(), stdout: 'pipe', stderr: 'pipe' });
  let timedOut = false; const t = o.timeoutMs ? setTimeout(() => { timedOut = true; try { process.kill(-p.pid, 'SIGKILL'); } catch {} p.kill('SIGKILL'); }, o.timeoutMs) : undefined;
  const [so, se] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]); const rc = await p.exited; if (t) clearTimeout(t);
  if (o.log) writeFileSync(o.log, so + se);
  return { rc: timedOut ? 124 : rc, out: so, err: se };
};
const sha1 = (s: string | Buffer) => createHash('sha1').update(s).digest('hex');

// ---------- tree helpers ----------
async function rustHash(tree: string): Promise<string> {
  const r = await sh(['bash', '-c', `cd ${tree} && find rust -path rust/target -prune -o -type f \\( -name '*.rs' -o -name 'Cargo.*' -o -name '*.toml' \\) -print0 | sort -z | xargs -0 sha1sum | sha1sum | cut -c1-16`]);
  return r.out.trim();
}
/** attach the cached addon of the tree (copy of the run.sh logic: build under the cargo lock when the cache misses) */
async function attachAddon(tree: string, tag: string, logDir: string): Promise<string> {
  const rh = await rustHash(tree); const addon = join(ADDONS, `${rh}.node`);
  if (!existsSync(addon)) {
    const td = `/var/tmp/trunk-target/dyn-${tag}-${process.pid}`;
    const host = (await sh(['rustc', '-vV'])).out.match(/host: (.*)/)?.[1] ?? 'x86_64-unknown-linux-gnu';
    const b = await sh(['bash', '-c', `cd ${tree}/rust && CARGO_INCREMENTAL=0 CARGO_TARGET_DIR=${td} flock ${SCRATCH}/cargo.lock cargo build --release -p gbrain-napi --target ${host} && cp ${td}/${host}/release/libgbrain_napi.so ${addon}.$$ && mv ${addon}.$$ ${addon}`], { log: join(logDir, `addon-${tag}.log`) });
    await sh(['rm', '-rf', td]);
    if (b.rc !== 0 || !existsSync(addon)) throw new Error(`addon build for ${tag} (rust hash ${rh}) failed, see ${logDir}/addon-${tag}.log`);
  }
  mkdirSync(join(tree, 'rust/target/addon'), { recursive: true }); copyFileSync(addon, join(tree, 'rust/target/addon/gbrain_engine.linux-x64-glibc.node'));
  return addon;
}
const linkNodeModules = (tree: string) => { if (!existsSync(join(tree, 'node_modules'))) symlinkSync(NODE_MODULES, join(tree, 'node_modules')); };

function importsOf(text: string): string[] {
  const out: string[] = []; const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g; let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}
function resolveImport(tree: string, from: string, spec: string): string | null {
  const base = join(dirname(from), spec).replace(/^\.\//, '');
  for (const c of [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) if (existsSync(join(tree, c)) && statSync(join(tree, c)).isFile()) return c;
  return null;
}
const isTest = (p: string) => /^test\//.test(p) && /\.test\.tsx?$/.test(p);
function walkTests(tree: string, dir = 'test', acc: string[] = []): string[] {
  for (const e of readdirSync(join(tree, dir), { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) walkTests(tree, p, acc); else if (isTest(p)) acc.push(p);
  }
  return acc;
}
const part = (id: string) => id.split('.')[0];
const parityAware = (text: string) => /GBRAIN_TEST_RUST_ARM|parityArms|engine-parity\/harness|from '\.\/harness/.test(text);

type Pick = { path: string; why: string[] };
async function select(cut: string, tree: string): Promise<{ picks: Pick[]; changed: string[] }> {
  const k = plan.prs.indexOf(cut);
  const ls = await sh(['bun', CUT_TS, cut, '--list', '--repo', repo, '--plan', planPath!]);
  if (ls.rc !== 0) throw new Error(`cut.ts --list ${cut}: ${ls.err}`);
  const changed = ls.out.split('\n').filter(Boolean).map(l => l.split('\t')[1]);
  const changedSrc = new Set(changed.filter(p => !isTest(p) && !/^test\//.test(p)));
  const picks = new Map<string, Set<string>>(); const add = (p: string, why: string) => { if (!picks.has(p)) picks.set(p, new Set()); picks.get(p)!.add(why); };
  for (const [p, pr] of Object.entries(plan.files)) if (isTest(p) && pr === cut) add(p, 'S1');
  for (const [p, pr] of Object.entries(plan.files)) if (/^test\/engine-parity\/.*\.test\.ts$/.test(p) && part(pr) === part(cut) && plan.prs.indexOf(pr) < k) add(p, 'S3');
  // S2: a changed file imported directly by more than --fanin tests (engine.ts, pglite-engine.ts, utils...) says nothing about one
  // test; those are skipped and listed in skipped-fanin.txt (the tests that matter for them are picked by S1/S3 or by their own cut)
  const users = new Map<string, string[]>();
  for (const t of walkTests(tree)) {
    const text = readFileSync(join(tree, t), 'utf8');
    for (const spec of importsOf(text)) { const r = resolveImport(tree, t, spec); if (r && changedSrc.has(r)) { if (!users.has(r)) users.set(r, []); users.get(r)!.push(t); } }
  }
  const skipped: string[] = [];
  for (const [f, ts] of users) { if (ts.length > fanin) { skipped.push(`${f}\t${ts.length}`); continue; } for (const t of ts) add(t, 'S2'); }
  writeFileSync(join(outRoot, `log-${cut}`, 'skipped-fanin.txt'), skipped.join('\n') + '\n');
  if (ahead) {
    const later = Object.entries(plan.files).filter(([p, pr]) => isTest(p) && plan.prs.indexOf(pr) > k && (flag('--ahead-all') || (/^test\/engine-parity\//.test(p) && part(pr) === part(cut)))).map(([p]) => p);
    for (const p of later) {
      const text = (await sh(['git', '-C', repo, 'show', `${plan.merged}:${p}`])).out;
      const specs = importsOf(text).map(s => ({ s, r: resolveImport(tree, p, s) }));
      if (specs.some(x => !x.r)) continue;   // the test imports a file the cut tree does not have: it cannot even load
      add(p, 'S4');
    }
  }
  for (const t of (opt('--tests') ?? '').split(',').filter(Boolean)) add(t, 'X');
  if (opt('--only')) { picks.clear(); for (const t of opt('--only')!.split(',').filter(Boolean)) add(t, 'X'); }   // exactly these (fail-first runs, reruns)
  return { picks: [...picks].map(([path, w]) => ({ path, why: [...w].sort() })).sort((a, b) => a.path.localeCompare(b.path)), changed };
}

// ---------- running a test and comparing cases ----------
type Result = { rc: number; pass: number; fail: number; failing: string[]; passing: number; log: string };
const caseName = (l: string) => l.replace(/^\((?:pass|fail)\) /, '').replace(/ \[[\d.]+m?s\]$/, '');
function parse(log: string, rc: number): { pass: number; fail: number; failing: string[] } {
  const failing: string[] = []; let pass = 0;
  for (const l of log.split('\n')) { if (l.startsWith('(fail) ')) failing.push(caseName(l)); else if (l.startsWith('(pass) ')) pass++; }
  if (rc === 124) failing.push('FILE_TIMEOUT');
  else if (rc !== 0 && failing.length === 0) failing.push('FILE_ERROR');
  return { pass, fail: failing.length, failing };
}
async function runTest(tree: string, test: string, arm: 'default' | 'rust', addon: string, logPath: string): Promise<Result> {
  const env = baseEnv(); env.GBRAIN_TEST_RUST_ENGINE_ADDON = addon; env.GBRAIN_RUST_ENGINE_ADDON = addon; env.GBRAIN_TEST_RUST_ADDON_REQUIRED = '1';
  if (arm === 'rust') env.GBRAIN_TEST_RUST_ARM = '1';
  const r = await sh(['bash', '-c', `cd ${tree} && exec timeout -k 10 900 bun test --timeout 120000 ${test}`], { env, log: logPath, timeoutMs: 960_000 });
  const p = parse(readFileSync(logPath, 'utf8'), r.rc);
  return { rc: r.rc, pass: p.pass, fail: p.fail, failing: p.failing, passing: p.pass, log: logPath };
}

// trunk: G tree + G addon, built once per process, shared by every cut of this run
let trunk: { tree: string; addon: string } | null = null;
async function trunkTree(): Promise<{ tree: string; addon: string }> {
  if (trunk) return trunk;
  const tag = plan.merged.slice(0, 10);
  let tree = resolve(opt('--trunk') ?? join(LATECHK, `trunk-${tag}`));
  if (!existsSync(tree) && existsSync(join(LATECHK, 'trunk-G')) && tag === 'b8820dcf10') tree = join(LATECHK, 'trunk-G');
  if (!existsSync(tree)) {
    mkdirSync(tree, { recursive: true });
    const r = await sh(['bash', '-c', `git -C ${repo} archive ${plan.merged} | tar -x -C ${tree}`]);
    if (r.rc !== 0) throw new Error(`git archive of trunk ${plan.merged}: ${r.err}`);
  }
  linkNodeModules(tree);
  const addon = await attachAddon(tree, `trunk-${tag}`, outRoot);
  return (trunk = { tree, addon });
}
async function trunkResult(test: string, arm: 'default' | 'rust'): Promise<Result | null> {
  const t = await trunkTree();
  if (!existsSync(join(t.tree, test))) return null;
  const blob = sha1(readFileSync(join(t.tree, test)));
  const key = join(cacheDir, `${plan.merged.slice(0, 10)}.${arm}.${blob.slice(0, 12)}.${test.replace(/[^A-Za-z0-9]+/g, '_')}.json`);
  if (existsSync(key)) return JSON.parse(readFileSync(key, 'utf8'));
  const res = await runTest(t.tree, test, arm, t.addon, join(outRoot, `trunk.${arm}.${basename(test)}.log`));
  const tmp = `${key}.${process.pid}`; writeFileSync(tmp, JSON.stringify(res)); renameSync(tmp, key);
  return res;
}

// ---------- one cut ----------
type Row = { cut: string; test: string; arm: string; why: string; rc: number; pass: number; fail: number; tPass: string; tFail: string; newFail: string[]; verdict: string };
async function runCut(cut: string): Promise<Row[]> {
  const t0 = Date.now(); const ld = join(outRoot, `log-${cut}`); mkdirSync(ld, { recursive: true });
  const W = join(outRoot, `w-${cut}`);
  const c = await sh(['bun', CUT_TS, cut, '--out', W, '--repo', repo, '--plan', planPath!], { log: join(ld, 'cut.out') });
  if (c.rc !== 0) throw new Error(`cut ${cut} failed (rc ${c.rc}), see ${ld}/cut.out`);
  linkNodeModules(W);
  const rows: Row[] = [];
  try {
    const { picks, changed } = await select(cut, W);
    writeFileSync(join(ld, 'selection.tsv'), picks.map(p => `${p.path}\t${p.why.join(',')}`).join('\n') + '\n');
    console.log(`cut ${cut}: ${changed.length} changed paths, ${picks.length} tests selected (${['S1', 'S2', 'S3', 'S4', 'X'].map(s => `${s}:${picks.filter(p => p.why.includes(s)).length}`).join(' ')})`);
    if (selectOnly) return rows;
    const addon = await attachAddon(W, `cut-${cut}`, ld);
    const queue = picks.slice(); const one = async (p: Pick) => {
      // an S4 test is not in the cut tree: inject G's text
      if (!existsSync(join(W, p.path))) { const g = await sh(['git', '-C', repo, 'show', `${plan.merged}:${p.path}`]); if (g.rc !== 0) { rows.push({ cut, test: p.path, arm: '-', why: p.why.join(','), rc: -1, pass: 0, fail: 0, tPass: '-', tFail: '-', newFail: [], verdict: 'absent' }); return; } mkdirSync(dirname(join(W, p.path)), { recursive: true }); writeFileSync(join(W, p.path), g.out); }
      const text = readFileSync(join(W, p.path), 'utf8'); const arms: ('default' | 'rust')[] = parityAware(text) ? ['default', 'rust'] : ['default'];
      for (const arm of arms) {
        const lp = join(ld, `${p.path.replace(/[^A-Za-z0-9]+/g, '_')}.${arm}.log`);
        let r = await runTest(W, p.path, arm, addon, lp);
        const base = await trunkResult(p.path, arm);
        const baseFail = new Set(base?.failing ?? []);
        let newFail = r.failing.filter(x => !baseFail.has(x));
        for (let i = 0; i < retry && newFail.length; i++) {          // a flake must fail again to count
          const r2 = await runTest(W, p.path, arm, addon, lp.replace(/\.log$/, `.retry${i + 1}.log`));
          const again = new Set(r2.failing); newFail = newFail.filter(x => again.has(x)); r = { ...r, failing: r.failing };
        }
        rows.push({ cut, test: p.path, arm, why: p.why.join(','), rc: r.rc, pass: r.pass, fail: r.fail, tPass: base ? String(base.pass) : '-', tFail: base ? String(base.fail) : '-', newFail,
          verdict: !base ? (r.fail ? 'nobase-red' : 'nobase-green') : newFail.length ? (p.why.every(w => w === 'S4') && !flag('--ahead-fails') ? 'ahead-red' : 'RED') : r.fail ? 'red-on-trunk-too' : 'green' });
        console.log(`  ${cut} ${p.path} [${arm}] ${p.why.join(',')} cut ${r.pass}p/${r.fail}f, trunk ${base ? `${base.pass}p/${base.fail}f` : 'none'} -> ${rows[rows.length - 1].verdict}${newFail.length ? ` (${newFail.slice(0, 3).join(' | ')}${newFail.length > 3 ? ' ...' : ''})` : ''}`);
      }
    };
    await Promise.all(Array.from({ length: testJobs }, async () => { for (let p = queue.shift(); p; p = queue.shift()) await one(p); }));
  } finally {
    if (!keep) { await sh(['git', '-C', repo, 'worktree', 'remove', '--force', W]); rmSync(W, { recursive: true, force: true }); }
    console.log(`cut ${cut}: done in ${Math.round((Date.now() - t0) / 1000)} s`);
  }
  return rows;
}

// ---------- the pool of cuts (at most 3 at once) ----------
const t0 = Date.now(); const all: Row[] = []; const errors: string[] = []; const queue = cuts.slice();
if (!selectOnly) { try { await trunkTree(); } catch (e) { console.error(String(e)); process.exit(5); } }
await Promise.all(Array.from({ length: Math.min(jobs, cuts.length) }, async () => {
  for (let c = queue.shift(); c; c = queue.shift()) { try { all.push(...await runCut(c)); } catch (e) { errors.push(`${c}: ${e}`); console.error(`cut ${c}: ${e}`); } }
}));
all.sort((a, b) => plan.prs.indexOf(a.cut) - plan.prs.indexOf(b.cut) || a.test.localeCompare(b.test) || a.arm.localeCompare(b.arm));
const header = 'cut\ttest\tarm\twhy\trc\tpass\tfail\ttrunk_pass\ttrunk_fail\tverdict\tnew_failing_cases\n';
writeFileSync(join(outRoot, 'results.tsv'), header + all.map(r => [r.cut, r.test, r.arm, r.why, r.rc, r.pass, r.fail, r.tPass, r.tFail, r.verdict, r.newFail.join(' | ')].join('\t')).join('\n') + '\n');
const red = all.filter(r => r.verdict === 'RED');
console.log(`dynamic check: ${cuts.length} cut(s), ${all.length} test runs, ${red.length} red (fails on the cut, passes on trunk), ${errors.length} error(s), ${Math.round((Date.now() - t0) / 1000)} s; ${join(outRoot, 'results.tsv')}`);
for (const r of red) console.log(`RED ${r.cut} ${r.test} [${r.arm}] (${r.why}): ${r.pass} pass / ${r.fail} fail on the cut, ${r.tPass} pass / ${r.tFail} fail on trunk; new failing: ${r.newFail.slice(0, 5).join(' | ')}`);
process.exit(errors.length ? 5 : red.length ? 4 : 0);
