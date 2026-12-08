// smoke-validate.ts <tree> <smoke file or dir>... [--reverse] [--only a,b]: write every smoke of the given library
// files into <tree>'s test/engine-surface-coverage.test.ts (UNCALLED = those names, SMOKES = their bodies), so
// `bun test test/engine-surface-coverage.test.ts -t 'smoke|shape pin|kind'` runs them in one seeded PGLite engine
// together with the ex-UNCALLED shape pins. The scan test is expected to fail on a full-trunk tree (every member is
// referenced there); only the smoke block is the check. --reverse runs the smokes in reverse order (order
// independence). The caller restores the file (smoke-check.sh keeps a copy; a cut tree's file differs from master).
import { readFileSync, writeFileSync, statSync, mkdtempSync, copyFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { fill, readSmokes, COVERAGE } from './uncalled.ts';

const a = process.argv.slice(2);
const tree = a[0];
const oi = a.indexOf('--only');
const only = oi >= 0 ? new Set(a[oi + 1].split(',')) : null;
const srcs = a.slice(1).filter((x, i, all) => !x.startsWith('--') && all[i - 1] !== '--only');
const smokes = new Map<string, string>();
for (const s of srcs) {
  let dir = s;
  if (!statSync(s).isDirectory()) { dir = mkdtempSync('/var/tmp/smkv-'); copyFileSync(s, join(dir, basename(s))); }
  for (const [k, v] of readSmokes(dir)) {
    if (smokes.has(k)) throw new Error(`smoke ${k} defined in two sources`);
    if (!only || only.has(k)) smokes.set(k, v);
  }
}
const f = join(tree, COVERAGE);
const { text } = fill(readFileSync(f, 'utf8'), [...smokes.keys()], smokes, a.includes('--reverse') ? 'reverse' : undefined);
writeFileSync(f, text);
console.log(`smoke-validate: ${smokes.size} smoke(s) written into ${f}`);
