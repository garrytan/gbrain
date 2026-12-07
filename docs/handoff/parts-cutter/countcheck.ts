#!/usr/bin/env bun
// count check (round p16.3): run the cheap checks and tests that count or pin what a cut changes (error codes, test-suite
// shape, gauge goldens, request indexes) in a cut's tree. Master's text of such a file fails on a cut that changed the thing
// it counts; the plan must carry a regenerated or merged-head text (generator/p16_3.py).
//   bun docs/handoff/parts-cutter/countcheck.ts <tree> [--rows <tsv>]     exit 7 when a row fails
//   cut.ts <id> --out <dir> --count-check (or CUT_COUNT_CHECK=1) runs it on the written tree.
// Rows marked `db` run only when COUNT_CHECK_DATABASE_URL names a throwaway test database (passed on as DATABASE_URL with
// GBRAIN_TEST_ALLOW_DATABASE_URL=1); without it they print `skip`. A row's output goes to $COUNT_CHECK_LOGS/<name>.log
// (default /var/tmp/count-check/<tree's base name>), outside the tree.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export type Row = { name: string; needs: string; command: string };
export const parseRows = (text: string): Row[] => text.split('\n').filter(l => l.trim() && !l.startsWith('#')).map(l => {
  const [name, needs, command] = l.split('\t');
  if (!name || !needs || !command) throw new Error(`count-check row needs name, needs and command: ${l}`);
  return { name, needs, command };
});
export type Result = { name: string; status: 'pass' | 'fail' | 'skip'; code: number | null };
export const logDir = (tree: string) => process.env.COUNT_CHECK_LOGS ?? join('/var/tmp/count-check', basename(tree));
export function runRows(tree: string, rows: Row[], dbUrl = process.env.COUNT_CHECK_DATABASE_URL): Result[] {
  mkdirSync(logDir(tree), { recursive: true });
  return rows.map(r => {
    if (r.needs === 'db' && !dbUrl) return { name: r.name, status: 'skip', code: null };
    const env: Record<string, string | undefined> = { ...process.env, TMPDIR: process.env.TMPDIR ?? '/tmp' };
    delete env.DATABASE_URL; delete env.GBRAIN_DATABASE_URL;
    if (r.needs === 'db') Object.assign(env, { DATABASE_URL: dbUrl, GBRAIN_TEST_ALLOW_DATABASE_URL: '1' });
    const p = Bun.spawnSync(['bash', '-c', r.command], { cwd: tree, env, stdout: 'pipe', stderr: 'pipe', timeout: 600_000 });
    writeFileSync(join(logDir(tree), `${r.name}.log`), Buffer.concat([p.stdout, p.stderr]));
    return { name: r.name, status: p.exitCode === 0 ? 'pass' : 'fail', code: p.exitCode };
  });
}
if (import.meta.main) {
  const args = process.argv.slice(2);
  const tree = args.find(a => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--rows');
  if (!tree) { console.error('usage: countcheck.ts <tree> [--rows <tsv>]'); process.exit(2); }
  const ri = args.indexOf('--rows');
  const rows = parseRows(readFileSync(ri >= 0 ? args[ri + 1] : join(dirname(new URL(import.meta.url).pathname), 'count-check.tsv'), 'utf8'));
  const res = runRows(tree, rows);
  for (const r of res) console.log(`count check: ${r.status}\t${r.name}${r.status === 'fail' ? `\t(exit ${r.code}; ${logDir(tree)}/${r.name}.log)` : ''}`);
  const bad = res.filter(r => r.status === 'fail').length;
  console.log(`count check ${tree}: ${res.length - bad} of ${res.length} rows pass or skip; ${bad} fail`);
  process.exit(bad ? 7 : 0);
}
