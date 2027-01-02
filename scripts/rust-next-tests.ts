#!/usr/bin/env bun
/**
 * Every test of the Rust workspace, as `cargo test --workspace --release --locked` runs them, but with several test programs at
 * once: cargo runs one after another, and most of them wait for a disk or for a program they started. Cargo itself says which
 * programs there are, so a new one is never left out. Each one's output is printed whole when it ends.
 * The ones in ALONE run by themselves afterwards.
 *
 *   bun scripts/rust-next-tests.ts [--at-once N, by default one for each processor] [--only together|alone]
 */
import { availableParallelism } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { parseArgs } from 'node:util';

/** They kill a program after a set time, again and again, and then ask that it had saved enough by then. On a busy machine it hasn't. */
const ALONE = ['gbrain-git/tests/kills.rs', 'gbrain-git/tests/race.rs', 'gbrain-sources/tests/kills.rs', 'gbrain-sources/tests/moves.rs'];

const { values: asked } = parseArgs({ options: { 'at-once': { type: 'string', default: String(availableParallelism()) }, only: { type: 'string' } } });
const atOnce = Number(asked['at-once']);
if (!Number.isInteger(atOnce) || atOnce < 1 || ![undefined, 'together', 'alone'].includes(asked.only)) throw new Error('usage: bun scripts/rust-next-tests.ts [--at-once N] [--only together|alone]');

const workspace = join(import.meta.dir, '..', 'rust-next', 'stage1-integrated');
const cargo = ['cargo', 'test', '--workspace', '--release', '--locked'];

const build = Bun.spawnSync([...cargo, '--no-run', '--message-format=json-render-diagnostics'], { cwd: workspace, stderr: 'inherit' });
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

interface Artifact { reason: string; executable: string | null; manifest_path: string; profile: { test: boolean }; target: { src_path: string } }
const programs = build.stdout.toString().split('\n').filter(Boolean).map(line => JSON.parse(line) as Artifact)
  .filter(a => a.reason === 'compiler-artifact' && a.profile.test && a.executable)
  .map(a => ({ name: relative(join(workspace, 'crates'), a.target.src_path), command: [a.executable!], cwd: dirname(a.manifest_path) }));
for (const name of ALONE) if (!programs.some(p => p.name === name)) throw new Error(`ALONE names ${name}, which is no test program any more`);
programs.push({ name: 'examples in the documentation', command: [...cargo, '--doc'], cwd: workspace });

const failed: string[] = [];
let passed = 0, ran = 0;
const run = (left: typeof programs, atOnce: number) => Promise.all(Array.from({ length: atOnce }, async () => {
  for (let next = left.shift(); next; next = left.shift()) {
    const began = Date.now();
    const p = Bun.spawn(next.command, { cwd: next.cwd, env: { ...process.env, CARGO_MANIFEST_DIR: next.cwd }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    const results = [...out.matchAll(/^test result: \w+\. (\d+) passed/gm)];
    ran++;
    passed += results.reduce((sum, r) => sum + Number(r[1]), 0);
    if (code !== 0 || !results.length) failed.push(next.name);
    console.log(`== ${next.name}, ${Math.round((Date.now() - began) / 1000)} seconds, exit ${code}\n${out}${err}`);
  }
}));
if (asked.only !== 'alone') await run(programs.filter(p => !ALONE.includes(p.name)), atOnce);
if (asked.only !== 'together') await run(programs.filter(p => ALONE.includes(p.name)), 1);
console.log(`${passed} tests passed in ${ran} of ${programs.length} programs.`);
if (failed.length) {
  console.error(`Failed: ${failed.join(', ')}. The output of each is above.`);
  process.exit(1);
}
