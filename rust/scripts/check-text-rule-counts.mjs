#!/usr/bin/env node
// Counts the hand-copied JavaScript and Postgres text rules in the Rust store, and fails when a count moves.
//
// The Rust engine must answer exactly like the TypeScript engines. Plain Rust text calls differ from
// JavaScript and Postgres at the edges: `str::trim` removes U+0085 and keeps U+FEFF (JavaScript does the
// opposite), `to_lowercase` follows the Rust toolchain's Unicode tables, and `char::is_whitespace` uses
// Unicode White_Space. Every call is a hand-copied rule that can drift, so the count of them may not grow
// unseen. The shared rule module that replaces them comes with the store crate split.
//
// What it counts: each occurrence of these exact texts, in every tracked `.rs` file under
// rust/crates/gbrain-store/src, with `git grep` over the checked-out tree:
//   str-trim       `.trim()`
//   to-lowercase   `.to_lowercase()`
//   is-whitespace  `is_whitespace`   (a method call or the `char::is_whitespace` path)
// It is plain text: a comment or a string that holds one of these texts counts too, and a call spelled
// another way (a raw identifier, a macro that builds the name) is not seen. Reword the comment, or give
// it a row.
//
// rust/scripts/text-rule-counts.tsv lists the exact count for every file that has any. The table is edited
// by hand; this script never writes it. It fails (exit 1) when
//   - a file's count is above its row, or the file has no row            (a new hand-copied rule),
//   - a row is above the file's count, or its file is gone or renamed    (a stale row: lower or delete it).
// A setup problem exits 2 and never passes quietly: no `git`, a folder that is not the top of a git checkout,
// a sparse checkout, a tracked symbolic link under src or as the table, an unreadable or malformed table
// (named by line number only, never printed), an unknown argument, or a path that cannot be a table key.
// Only tracked files count: `git add` a new file before running this.
//
// Usage:
//   node rust/scripts/check-text-rule-counts.mjs           check (exit 0 ok, 1 counts disagree, 2 setup error)
//   node rust/scripts/check-text-rule-counts.mjs --counts  print every nonzero count as table rows, to copy by hand
// The checkout can also come from GBRAIN_GUARD_ROOT (the top of a git checkout).

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const SRC_REL = 'rust/crates/gbrain-store/src';
const TABLE_REL = 'rust/scripts/text-rule-counts.tsv';
const SRC_GLOB = `:(glob)${SRC_REL}/**/*.rs`;
const RULES = new Map([
  ['str-trim', '.trim()'],
  ['to-lowercase', '.to_lowercase()'],
  ['is-whitespace', 'is_whitespace'],
]);
const RULE_OF_TEXT = new Map([...RULES].map(([rule, text]) => [text, rule]));
const USAGE = 'usage: check-text-rule-counts.mjs [--counts]';

class SetupError extends Error {}

/** Runs git in `root` with the variables that would point it at another checkout removed. */
function git(root, args) {
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_NAMESPACE']) delete env[name];
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env, maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw new SetupError(`cannot run git: ${r.error.code ?? 'failed'}`);
  return r;
}

function gitOk(root, args, what) {
  const r = git(root, args);
  if (r.status !== 0) throw new SetupError(`git ${what} failed (exit ${r.status}); run this from a git checkout`);
  return r.stdout;
}

/** Checks the folder is the top of a real checkout and that nothing under src can hide from `git grep`. */
function checkCheckout(root) {
  const top = gitOk(root, ['rev-parse', '--show-toplevel'], 'rev-parse').trim();
  if (realpathSync(top) !== realpathSync(root)) throw new SetupError(`${root} is not the top of its git checkout`);
  // One entry per tracked path under src and the table: "<tag> <mode> <object> <stage>\t<path>" (-z: NUL ends each).
  const entries = [];
  for (const [flag, label] of [['-s', 'mode'], ['-v', 'tag']]) {
    const out = gitOk(root, ['ls-files', flag, '-z', '--', SRC_GLOB, TABLE_REL], 'ls-files');
    for (const e of out.split('\0').filter(Boolean)) entries.push({ label, e });
  }
  for (const { label, e } of entries) {
    if (label === 'mode') {
      const tab = e.indexOf('\t');
      const path = e.slice(tab + 1);
      if (e.startsWith('120000 ')) throw new SetupError(path === TABLE_REL ? `${TABLE_REL} is a symbolic link; the table must be a regular file` : `${path} is a symbolic link; the guard cannot count a linked module. Move the source under src.`);
      if (/[\t\n\r]/.test(path)) throw new SetupError('a tracked path under src has a tab or a line break in its name; rename it');
    } else if (e.startsWith('S ')) {
      throw new SetupError('this is a sparse checkout (a tracked file is marked skip-worktree); count in a full checkout');
    }
  }
}

/** Nonzero counts keyed `path\trule`, from `git grep` over the tracked files in the working tree. */
function measure(root) {
  checkCheckout(root);
  const args = ['grep', '-z', '-a', '-o', '-F', '--no-color', '--no-recurse-submodules'];
  for (const text of RULES.values()) args.push('-e', text);
  args.push('--', SRC_GLOB);
  const r = git(root, args);
  if (r.status === 1) return new Map(); // git grep: no match
  if (r.status !== 0) throw new SetupError(`git grep failed (exit ${r.status})`);
  const counts = new Map();
  // With -z -o each match is "<path>\0<matched text>\n". Paths with a line break were refused above.
  for (const line of r.stdout.split('\n')) {
    if (line === '') continue;
    const nul = line.indexOf('\0');
    const rule = nul < 0 ? undefined : RULE_OF_TEXT.get(line.slice(nul + 1));
    if (!rule) throw new SetupError('git grep printed a line this guard cannot read');
    const key = `${line.slice(0, nul)}\t${rule}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Reads the table. A bad row is named by line number only, so a wrong file cannot leak through the error. */
function readTable(root) {
  const path = join(root, TABLE_REL);
  let st;
  try {
    st = lstatSync(path);
  } catch {
    throw new SetupError(`${TABLE_REL} is missing`);
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new SetupError(`${TABLE_REL} must be a regular file, not a link`);
  const rows = new Map();
  for (const [i, line] of readFileSync(path, 'utf8').split('\n').entries()) {
    if (line === '' || line.startsWith('#') || line.startsWith('path\t')) continue;
    const bad = (why) => new SetupError(`${TABLE_REL} line ${i + 1}: ${why}`);
    if (line.includes('\r')) throw bad('carriage returns are not allowed; use plain line endings');
    const cols = line.split('\t');
    if (cols.length < 3 || cols.length > 4) throw bad('expected path, rule, count and an optional note, separated by tabs');
    const [file, rule, count] = cols;
    if (!RULES.has(rule)) throw bad('unknown rule');
    if (!file.startsWith(`${SRC_REL}/`) || !file.endsWith('.rs')) throw bad(`the path must be a .rs file under ${SRC_REL}`);
    if (!/^[1-9][0-9]*$/.test(count)) throw bad('the count must be a positive whole number with no leading zero');
    const key = `${file}\t${rule}`;
    if (rows.has(key)) throw bad('this path and rule already have a row');
    rows.set(key, Number(count));
  }
  return rows;
}

const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** One message per disagreement, in path order. */
function compare(table, actual) {
  const out = [];
  for (const key of [...new Set([...table.keys(), ...actual.keys()])].sort(byKey)) {
    const [file, rule] = key.split('\t');
    const want = table.get(key);
    const got = actual.get(key) ?? 0;
    if (want === undefined) out.push(`${file} ${rule}: ${got} in the file, and no row in the table; a new hand-copied rule needs a reviewed row`);
    else if (got > want) out.push(`${file} ${rule}: count rose from ${want} to ${got}`);
    else if (got < want) out.push(`${file} ${rule}: stale-high row, table says ${want}, actual ${got}${got === 0 ? ' (the file is gone, renamed, or has none left)' : ''}; lower or delete the row`);
  }
  return out;
}

function main(argv) {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--counts')) throw new SetupError(USAGE);
  const root = resolve(process.env.GBRAIN_GUARD_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
  const actual = measure(root);
  if (argv[0] === '--counts') {
    for (const key of [...actual.keys()].sort(byKey)) process.stdout.write(`${key}\t${actual.get(key)}\n`);
    return 0;
  }
  const problems = compare(readTable(root), actual);
  if (problems.length === 0) {
    console.log(`text-rule counts: ok (${actual.size} counted rows match ${TABLE_REL})`);
    return 0;
  }
  for (const p of problems) console.error(`FAIL ${p}`);
  console.error(`text-rule counts: ${problems.length} disagreement(s) with ${TABLE_REL}.`);
  console.error('Edit the table by hand to match (`node rust/scripts/check-text-rule-counts.mjs --counts` prints the real counts).');
  console.error('Raising a count adds a hand-copied JavaScript or Postgres text rule: say why in the row note and expect a reviewer to ask.');
  return 1;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  if (!(e instanceof SetupError)) throw e;
  console.error(`text-rule counts: ${e.message}`);
  process.exitCode = 2;
}
