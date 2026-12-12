#!/usr/bin/env node
// Keeps hand-written copies of JavaScript and Postgres text rules in the Rust store from growing.
//
// The Rust engine must answer exactly like the TypeScript engines. Plain Rust text calls differ from
// JavaScript and Postgres at the edges: `str::trim` removes U+0085 and keeps U+FEFF (JavaScript does
// the opposite), `to_lowercase` follows the Rust toolchain's Unicode tables, `char::is_whitespace`
// uses Unicode White_Space.
//
// This check counts those calls in each file of rust/crates/gbrain-store/src (comments and string
// literals do not count) and compares each count with the ceiling in
// rust/scripts/text-rule-ratchet.tsv. A count above its ceiling fails. A file the table does not list
// may have none. A count below its ceiling passes and prints a note: run with --write to lower the
// ceilings (rows noted `in-flight` hold room for code not yet on master and are kept). Counts only go down unless a reviewer accepts a raised ceiling in the table.
//
// Rules (exact text matches, so a call spelled another way, such as a raw identifier, is not seen):
//   str-trim          `.trim()`
//   to-lowercase      `.to_lowercase()`
//   is-whitespace     any use of `is_whitespace` (method call or `char::is_whitespace` path)
// Float printing is not counted here: a text match cannot tell a float from an integer reliably.
// A symbolic link under src, or a linked ceiling table, is an error (exit 2): a linked module is still
// compiled, so it must not go uncounted, and `--write` must not write through a link.
// Usage:
//   node rust/scripts/check-text-rule-ratchet.mjs              check (exit 0 ok, 1 over a ceiling, 2 setup error)
//   node rust/scripts/check-text-rule-ratchet.mjs --write      lower ceilings to their counts (never raises or adds a row)
//   node rust/scripts/check-text-rule-ratchet.mjs --counts     print every nonzero count as TSV
//   node rust/scripts/check-text-rule-ratchet.mjs --self-test  run the built-in good and bad cases
// The root can also come from GBRAIN_GUARD_ROOT or --root <dir>.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripRust } from './check-store-boundaries.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const SRC_REL = 'rust/crates/gbrain-store/src';
const TABLE_REL = 'rust/scripts/text-rule-ratchet.tsv';
export const RULES = ['str-trim', 'to-lowercase', 'is-whitespace'];
const HEADER = [
  '# Ceilings for hand-written text-rule calls in rust/crates/gbrain-store/src (rust/scripts/check-text-rule-ratchet.mjs).',
  '# A count may only go down. Lower a ceiling with --write; raise one only with a reviewer-visible edit and a note.',
  'path\trule\tmax\tnote',
];

/** Counts each rule in one Rust source text. */
export function countText(src) {
  const code = stripRust(src);
  return {
    'str-trim': (code.match(/\.\s*trim\s*\(\s*\)/g) ?? []).length,
    'to-lowercase': (code.match(/\.\s*to_lowercase\s*\(\s*\)/g) ?? []).length,
    'is-whitespace': (code.match(/\bis_whitespace\b/g) ?? []).length,
  };
}

function walk(dir, out = []) {
  // Dirent kinds do not follow symbolic links. A link is an error, not a skip: rustc would still compile a
  // linked module, so leaving it uncounted would let its text calls pass.
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const p = join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`${p} is a symbolic link; the ratchet cannot count a linked module. Move the source under src.`);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.isFile() && entry.name.endsWith('.rs')) out.push(p);
  }
  return out;
}

/** True when `path` is a symbolic link (false when it does not exist). */
function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Nonzero counts for every file under the store's src, keyed `path\trule`, and the set of files read. */
export function measure(root) {
  const src = join(root, SRC_REL);
  if (!existsSync(src)) throw new Error(`no ${SRC_REL} under ${root}`);
  if (isLink(src)) throw new Error(`${SRC_REL} is a symbolic link; the ratchet only reads a real directory`);
  const counts = new Map();
  const files = new Set();
  for (const file of walk(src)) {
    const rel = relative(root, file).split('\\').join('/');
    files.add(rel);
    const c = countText(readFileSync(file, 'utf8'));
    for (const rule of RULES) if (c[rule] > 0) counts.set(`${rel}\t${rule}`, c[rule]);
  }
  return Object.assign(counts, { files });
}

/** Reads the ceiling table. A linked table is refused, and a bad row is named by line number only. */
export function readTable(path) {
  const rows = new Map();
  if (isLink(path)) throw new Error(`${TABLE_REL} is a symbolic link; the ratchet only reads and writes a real file`);
  if (!existsSync(path)) return rows;
  for (const [i, line] of readFileSync(path, 'utf8').split('\n').entries()) {
    if (!line.trim() || line.startsWith('#') || line.startsWith('path\t')) continue;
    const [file, rule, max, note = ''] = line.split('\t');
    if (!RULES.includes(rule) || !/^\d+$/.test(max ?? '')) throw new Error(`${TABLE_REL}:${i + 1}: not a valid ceiling row`);
    const key = `${file}\t${rule}`;
    if (rows.has(key)) throw new Error(`${TABLE_REL}:${i + 1}: duplicate row for ${file} ${rule}`);
    rows.set(key, { max: Number(max), note });
  }
  return rows;
}

/** Compares counts with ceilings: `over` fails, `under` is a note. */
export function compare(counts, table) {
  const over = [];
  const under = [];
  for (const [key, n] of counts) {
    const max = table.get(key)?.max ?? 0;
    if (n > max) over.push({ key, n, max });
  }
  for (const [key, { max }] of table) {
    const n = counts.get(key) ?? 0;
    if (n < max && !table.get(key).note.startsWith('in-flight')) under.push({ key, n, max });
  }
  return { over, under };
}

/** `--write`: lowers each ceiling to its count and drops rows that reach zero. It never raises or adds a row.
 * It keeps rows whose note starts with `in-flight` (ceilings held for code that has not landed yet) and rows whose
 * file is not present in the tree. */
function writeTable(path, counts, table) {
  if (isLink(path)) throw new Error(`${TABLE_REL} is a symbolic link; the ratchet only reads and writes a real file`);
  const rows = [];
  for (const [key, { max, note }] of [...table].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    // A row whose file is not in this tree (a sparse checkout, or a file another branch adds) is kept as it is:
    // only a file that is present can show a lower count.
    const absent = !counts.files.has(key.split('\t')[0]);
    const keep = note.startsWith('in-flight') || absent ? max : Math.min(max, counts.get(key) ?? 0);
    if (keep > 0) rows.push(`${key}\t${keep}\t${note}`);
  }
  writeFileSync(path, [...HEADER, ...rows].join('\n') + '\n');
}

function report(root) {
  let counts;
  let table;
  try {
    counts = measure(root);
    table = readTable(join(root, TABLE_REL));
  } catch (e) {
    process.stderr.write(`check-text-rule-ratchet: ${e.message}\n`);
    return 2;
  }
  const { over, under } = compare(counts, table);
  for (const { key, n, max } of over) {
    const [file, rule] = key.split('\t');
    process.stdout.write(`FAIL  ${file}: ${n} ${rule} call(s), ceiling ${max}. Use the store's shared text helpers `
      + `(for example pg_lower) instead of a new hand-written copy, or raise the ceiling in ${TABLE_REL} `
      + `with a note a reviewer can accept.\n`);
  }
  for (const { key, n, max } of under) {
    const [file, rule] = key.split('\t');
    process.stdout.write(`note  ${file}: ${n} ${rule} call(s), ceiling ${max}; run --write to lower it.\n`);
  }
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  process.stdout.write(`${over.length ? 'FAIL' : 'ok'}    text-rule ratchet: ${total} call(s) in ${new Set([...counts.keys()].map((k) => k.split('\t')[0])).size} file(s), ${over.length} over a ceiling\n`);
  return over.length ? 1 : 0;
}

export function selfTest() {
  const cases = [
    ['trim and lowercase', 'fn f(s: &str) -> String { s.trim().to_lowercase() }', { 'str-trim': 1, 'to-lowercase': 1 }],
    ['comments and strings do not count', '// s.trim()\nfn f() -> &\'static str { "x.trim() y.to_lowercase()" }', {}],
    ['trim_matches and ascii lowercase do not count', 'fn f(s: &str) -> String { s.trim_matches(\' \').to_ascii_lowercase() }', {}],
    ['is_whitespace path and call', 'fn f(c: char) -> bool { c.is_whitespace() || s.split(char::is_whitespace).count() > 0 }', { 'is-whitespace': 2 }],
    ['a float print is not counted', 'fn f(x: f64) -> String { x.to_string() }', {}],
  ];
  let failed = 0;
  const report = (ok, name, detail = '') => {
    if (!ok) failed++;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'}  ${name}${ok ? '' : detail}\n`);
  };
  for (const [name, src, want] of cases) {
    const got = countText(src);
    const expected = Object.fromEntries(RULES.map((r) => [r, want[r] ?? 0]));
    report(RULES.every((r) => got[r] === expected[r]), name, `: got ${JSON.stringify(got)}, want ${JSON.stringify(expected)}`);
  }
  const counts = new Map([['a.rs\tstr-trim', 2], ['b.rs\tstr-trim', 1]]);
  const table = new Map([['a.rs\tstr-trim', { max: 1, note: '' }], ['c.rs\tto-lowercase', { max: 3, note: '' }]]);
  const { over, under } = compare(counts, table);
  report(over.length === 2 && over.some((o) => o.key === 'a.rs\tstr-trim') && over.some((o) => o.key === 'b.rs\tstr-trim')
    && under.length === 1 && under[0].key === 'c.rs\tto-lowercase', 'growth and unlisted files fail, a lower count is a note');

  // The file-system cases run in a throwaway tree.
  const tmp = mkdtempSync(join(tmpdir(), 'text-rule-ratchet-'));
  const quiet = (fn) => {
    const out = process.stdout.write;
    const err = process.stderr.write;
    process.stdout.write = () => true;
    process.stderr.write = () => true;
    try {
      return fn();
    } finally {
      process.stdout.write = out;
      process.stderr.write = err;
    }
  };
  const trySymlink = (target, link) => {
    try {
      symlinkSync(target, link);
      return true;
    } catch (e) {
      if (e.code === 'EPERM' || e.code === 'EACCES') return false; // this platform cannot create links
      throw e;
    }
  };
  try {
    const src = join(tmp, SRC_REL);
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'real.rs'), 'fn f(s: &str) -> &str { s.trim() }\n');
    writeFileSync(join(tmp, 'shared.rs'), 'fn g(s: &str) -> &str { s.trim() }\n');
    const tablePath = join(tmp, TABLE_REL);
    mkdirSync(dirname(tablePath), { recursive: true });

    // --write: lowers a present file's ceiling, never raises one, keeps a row whose file is absent and an in-flight row.
    writeFileSync(tablePath, [...HEADER,
      `${SRC_REL}/real.rs\tstr-trim\t5\t`,
      `${SRC_REL}/missing.rs\tstr-trim\t4\tsparse checkout`,
      `${SRC_REL}/real.rs\tis-whitespace\t2\tin-flight: room for a branch`,
      `${SRC_REL}/real.rs\tto-lowercase\t0\t`,
    ].join('\n') + '\n');
    quiet(() => writeTable(tablePath, measure(tmp), readTable(tablePath)));
    const written = readTable(tablePath);
    report(written.get(`${SRC_REL}/real.rs\tstr-trim`)?.max === 1
      && written.get(`${SRC_REL}/missing.rs\tstr-trim`)?.max === 4
      && written.get(`${SRC_REL}/real.rs\tis-whitespace`)?.max === 2
      && !written.has(`${SRC_REL}/real.rs\tto-lowercase`), '--write lowers a present file, keeps an absent file and an in-flight row, drops a zero row');

    // A bad row is named by line number and its text is not printed.
    writeFileSync(tablePath, `${HEADER.join('\n')}\nSECRET-TEXT\tnot-a-rule\tx\n`);
    let msg = '';
    try {
      readTable(tablePath);
    } catch (e) {
      msg = e.message;
    }
    report(/:4: not a valid ceiling row/.test(msg) && !msg.includes('SECRET-TEXT'), 'a bad table row is named by line number only');

    // Links: a linked module and a linked table are refused.
    writeFileSync(tablePath, `${HEADER.join('\n')}\n`);
    const linkedModule = join(src, 'linked.rs');
    if (trySymlink(join(tmp, 'shared.rs'), linkedModule)) {
      let refused = false;
      try {
        measure(tmp);
      } catch (e) {
        refused = /symbolic link/.test(e.message);
      }
      rmSync(linkedModule);
      report(refused, 'a symbolic link under src is refused');
    } else {
      process.stdout.write('ok    a symbolic link under src is refused (skipped: this platform cannot create links)\n');
    }
    const real = join(tmp, 'real-table.tsv');
    writeFileSync(real, 'SECRET-TEXT\n');
    rmSync(tablePath);
    if (trySymlink(real, tablePath)) {
      let readRefused = false;
      let writeRefused = false;
      try {
        readTable(tablePath);
      } catch (e) {
        readRefused = /symbolic link/.test(e.message) && !e.message.includes('SECRET-TEXT');
      }
      try {
        writeTable(tablePath, measure(tmp), new Map());
      } catch (e) {
        writeRefused = /symbolic link/.test(e.message);
      }
      report(readRefused && writeRefused && readFileSync(real, 'utf8') === 'SECRET-TEXT\n', 'a linked ceiling table is refused for read and write, and not overwritten');
    } else {
      process.stdout.write('ok    a linked ceiling table is refused for read and write, and not overwritten (skipped: this platform cannot create links)\n');
    }
  } catch (e) {
    report(false, 'file-system cases', `: ${e.message}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return failed ? 1 : 0;
}

function main() {
  const argv = process.argv.slice(2);
  const rootAt = argv.indexOf('--root');
  const root = resolve(rootAt >= 0 ? argv[rootAt + 1] : process.env.GBRAIN_GUARD_ROOT || join(dirname(SCRIPT), '..', '..'));
  if (argv.includes('--self-test')) return selfTest();
  if (argv.includes('--counts')) {
    for (const [key, n] of measure(root)) process.stdout.write(`${key}\t${n}\n`);
    return 0;
  }
  if (argv.includes('--write')) {
    const path = join(root, TABLE_REL);
    writeTable(path, measure(root), readTable(path));
    return report(root);
  }
  return report(root);
}

// Set the exit code and let the event loop drain: process.exit() could cut a piped stdout short.
if (process.argv[1] && resolve(process.argv[1]) === SCRIPT) process.exitCode = main();
