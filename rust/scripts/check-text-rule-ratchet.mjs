#!/usr/bin/env node
// Keeps hand-written copies of JavaScript and Postgres text rules in the Rust store from growing.
//
// The Rust engine must answer exactly like the TypeScript engines. Plain Rust text calls differ from
// JavaScript and Postgres at the edges: `str::trim` removes U+0085 and keeps U+FEFF (JavaScript does
// the opposite), `to_lowercase` follows the Rust toolchain's Unicode tables, `char::is_whitespace`
// uses Unicode White_Space, and a float printed with Display is not what JavaScript prints.
//
// This check counts those calls in each file of rust/crates/gbrain-store/src (comments and string
// literals do not count) and compares each count with the ceiling in
// rust/scripts/text-rule-ratchet.tsv. A count above its ceiling fails. A file the table does not list
// may have none. A count below its ceiling passes and prints a note: run with --write to lower the
// ceilings (rows noted `in-flight` hold room for code not yet on master and are kept). Counts only go down unless a reviewer accepts a raised ceiling in the table.
//
// Rules:
//   str-trim          `.trim()` and the path `str::trim` (as in `.map(str::trim)`)
//   to-lowercase      `.to_lowercase()` and the path `str::to_lowercase`
//   is-whitespace     any use of `is_whitespace` (method call or `char::is_whitespace` path)
//   float-to-string   `.to_string()` on a value that is visibly a float: a float literal (with a dot,
//                     an exponent or an `f32`/`f64` suffix), an `as f32`/`as f64` cast, an `f32::`/`f64::`
//                     constant or call, a parenthesized one of those, or a name or field the file declares
//                     as `f32`/`f64` anywhere (scopes are not tracked, so a same-named integer in the file
//                     counts too). Text only, so it misses floats it cannot see, such as a method result.
// A symbolic link under src is an error (exit 2): a linked module is still compiled, so it must not go uncounted.
// Usage:
//   node rust/scripts/check-text-rule-ratchet.mjs              check (exit 0 ok, 1 over a ceiling, 2 setup error)
//   node rust/scripts/check-text-rule-ratchet.mjs --write      lower ceilings to their counts (never raises or adds a row)
//   node rust/scripts/check-text-rule-ratchet.mjs --counts     print every nonzero count as TSV
//   node rust/scripts/check-text-rule-ratchet.mjs --self-test  run the built-in good and bad cases
// The root can also come from GBRAIN_GUARD_ROOT or --root <dir>.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripRust } from './check-store-boundaries.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const SRC_REL = 'rust/crates/gbrain-store/src';
const TABLE_REL = 'rust/scripts/text-rule-ratchet.tsv';
export const RULES = ['str-trim', 'to-lowercase', 'is-whitespace', 'float-to-string'];
const HEADER = [
  '# Ceilings for hand-written text-rule calls in rust/crates/gbrain-store/src (rust/scripts/check-text-rule-ratchet.mjs).',
  '# A count may only go down. Lower a ceiling with --write; raise one only with a reviewer-visible edit and a note.',
  'path\trule\tmax\tnote',
];

// A name counts as a float when this file declares it as `f32` or `f64` anywhere: a let binding, a parameter,
// a field, a const or a static. The check does not track scopes, so a same-named integer elsewhere in the
// file counts too. That errs toward counting: the ceiling can be raised with a note, but a miss cannot be seen.
const FLOAT_DECL = /(?:\blet\s+(?:mut\s+)?|[{,(]\s*(?:mut\s+)?|\bpub(?:\([^)]*\))?\s+|\b(?:const|static)\s+(?:mut\s+)?|^\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?:&\s*(?:mut\s+)?)?f(?:32|64)\b/gm;
const KEYWORDS = /^(?:return|in|if|else|match|while|for|let|break|loop|move|mut|unsafe|ref|as|yield|await)$/;
// Integer constants of the float types, which print as plain integers.
const INT_CONSTS = /\bf(?:32|64)\s*::\s*(?:MANTISSA_DIGITS|DIGITS|RADIX|MAX_EXP|MIN_EXP|MAX_10_EXP|MIN_10_EXP)\s*$/;

/** True when `s` ends with a float literal: a dot, an exponent or an f32/f64 suffix after the digits. */
function endsWithFloatLiteral(s) {
  const m = /(?<![\w.])(\d[\d_]*)(\.[\d_]*)?([eE][+-]?_*\d[\d_]*)?(f32|f64)?$/.exec(s);
  return Boolean(m && (m[2] || m[3] || m[4]));
}

/** Index of the `(` that matches the `)` at `close`, or -1. */
function openOf(code, close) {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (code[i] === ')') depth++;
    else if (code[i] === '(' && --depth === 0) return i;
  }
  return -1;
}

/** Whether the expression that ends at the end of `s` (the code before a `.to_string()`) is visibly a float. */
function endsWithFloat(s, floats) {
  const e = s.trimEnd();
  if (e.endsWith(')')) {
    const open = openOf(e, e.length - 1);
    if (open < 0) return false;
    const inner = e.slice(open + 1, -1);
    const callee = /([A-Za-z_][A-Za-z0-9_:]*)\s*$/.exec(e.slice(0, open))?.[1];
    if (callee && !KEYWORDS.test(callee)) return /\bf(?:32|64)\s*::/.test(callee);
    if (/\bas\s+f(?:32|64)\s*$/.test(inner.trimEnd())) return true;
    return endsWithFloat(inner, floats);
  }
  if (endsWithFloatLiteral(e)) return true;
  const token = /[A-Za-z0-9_.:]+$/.exec(e)?.[0] ?? '';
  if (/\bf(?:32|64)\s*::/.test(token)) return !INT_CONSTS.test(token);
  const last = token.split(/[.:]+/).filter(Boolean).pop() ?? '';
  return floats.has(last);
}

/** Counts each rule in one Rust source text. */
export function countText(src) {
  const code = stripRust(src);
  const counts = Object.fromEntries(RULES.map((r) => [r, 0]));
  counts['str-trim'] = (code.match(/\.\s*trim\s*\(\s*\)|\bstr\s*::\s*trim\b(?!_)/g) ?? []).length;
  counts['to-lowercase'] = (code.match(/\.\s*to_lowercase\s*\(\s*\)|\bstr\s*::\s*to_lowercase\b/g) ?? []).length;
  counts['is-whitespace'] = (code.match(/\bis_whitespace\b/g) ?? []).length;
  const floats = new Set([...code.matchAll(FLOAT_DECL)].map((m) => m[1]));
  let n = 0;
  for (const m of code.matchAll(/\.\s*to_string\s*\(\s*\)/g)) if (endsWithFloat(code.slice(0, m.index), floats)) n++;
  n += (code.match(/\bf(?:32|64)\s*::\s*to_string\b/g) ?? []).length;
  counts['float-to-string'] = n;
  return counts;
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

/** Nonzero counts for every file under the store's src, keyed `path\trule`. */
export function measure(root) {
  const src = join(root, SRC_REL);
  if (!existsSync(src)) throw new Error(`no ${SRC_REL} under ${root}`);
  const counts = new Map();
  for (const file of walk(src)) {
    const rel = relative(root, file).split('\\').join('/');
    const c = countText(readFileSync(file, 'utf8'));
    for (const rule of RULES) if (c[rule] > 0) counts.set(`${rel}\t${rule}`, c[rule]);
  }
  return counts;
}

export function readTable(path) {
  const rows = new Map();
  if (!existsSync(path)) return rows;
  for (const [i, line] of readFileSync(path, 'utf8').split('\n').entries()) {
    if (!line.trim() || line.startsWith('#') || line.startsWith('path\t')) continue;
    const [file, rule, max, note = ''] = line.split('\t');
    if (!RULES.includes(rule) || !/^\d+$/.test(max ?? '')) throw new Error(`${TABLE_REL}:${i + 1}: bad row: ${line}`);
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

/** `--write`: lowers each ceiling to its count and drops rows that reach zero. It never raises or adds a row,
 * and it keeps rows whose note starts with `in-flight` (ceilings held for code that has not landed yet). */
function writeTable(path, counts, table) {
  const rows = [];
  for (const [key, { max, note }] of [...table].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const keep = note.startsWith('in-flight') ? max : Math.min(max, counts.get(key) ?? 0);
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
      + `(for example pg_lower and js_number) instead of a new hand-written copy, or raise the ceiling in ${TABLE_REL} `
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
    ['str::trim and str::to_lowercase paths count', 'fn f(v: Vec<&str>) { v.iter().copied().map(str::trim).map(str::to_lowercase).count(); }', { 'str-trim': 1, 'to-lowercase': 1 }],
    ['trim_matches and ascii lowercase do not count', 'fn f(s: &str) -> String { s.trim_matches(\' \').to_ascii_lowercase() }', {}],
    ['is_whitespace path and call', 'fn f(c: char) -> bool { c.is_whitespace() || s.split(char::is_whitespace).count() > 0 }', { 'is-whitespace': 2 }],
    ['float literal, cast, path and typed names', 'fn f(score: f64, n: u32) -> Vec<String> { let r: f32 = 1.0; vec![1.5.to_string(), (n as f64).to_string(), f64::to_string(&score), score.to_string(), r.to_string(), n.to_string()] }', { 'float-to-string': 5 }],
    ['float constants and calls through an f32:: or f64:: path', 'fn f() -> Vec<String> { vec![f64::INFINITY.to_string(), f64::from(1).to_string(), f32::from_bits(1)\n.to_string(), (f64::MAX).to_string(), std::primitive::f64::from(1).to_string(), f64::MANTISSA_DIGITS.to_string()] }', { 'float-to-string': 5 }],
    ['grouped float literals and names', 'fn f(x: f64, n: u8) -> Vec<String> { vec![(-0.0_f64).to_string(), (x).to_string(), (&x).to_string(), (n).to_string(), (n as u64).to_string()] }', { 'float-to-string': 3 }],
    ['a return before a grouped float', 'fn f(x: f64, n: u32) -> String { if n > 1 { return (n as f64).to_string(); } return (x).to_string(); }', { 'float-to-string': 2 }],
    ['exponent and suffixed literals', 'fn f() -> Vec<String> { vec![1e21f64.to_string(), 1.5e-3.to_string(), 2f32.to_string(), 1_f64.to_string(), (1.).to_string(), 1e+_2.to_string(), 7.to_string(), 0x1e5.to_string()] }', { 'float-to-string': 6 }],
    ['const, static and field declarations', 'const LIMIT: f64 = 0.5;\nstatic mut LAST: f32 = 0.0;\nstruct S { pub ratio: f32, pub(crate) id: u64 }\nfn f(s: &S) -> Vec<String> { vec![LIMIT.to_string(), LAST.to_string(), s.ratio.to_string(), s.id.to_string()] }', { 'float-to-string': 3 }],
    ['a float name declared anywhere counts, even beside a same-named integer', 'fn a(value: f64) -> String { { let value: u64 = 0; let _ = value; } value.to_string() }\nstruct S { value: f32 }\nfn b(value: u64, s: &S) -> String { s.value.to_string() }', { 'float-to-string': 2 }],
    ['a long comment between a typed name and its call does not hide it', 'fn f(x: f64) -> String { x /* ' + 'c'.repeat(300) + ' */ .to_string() }', { 'float-to-string': 1 }],
  ];
  let failed = 0;
  for (const [name, src, want] of cases) {
    const got = countText(src);
    const expected = Object.fromEntries(RULES.map((r) => [r, want[r] ?? 0]));
    const ok = RULES.every((r) => got[r] === expected[r]);
    if (!ok) failed++;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'}  ${name}${ok ? '' : `: got ${JSON.stringify(got)}, want ${JSON.stringify(expected)}`}\n`);
  }
  const counts = new Map([['a.rs\tstr-trim', 2], ['b.rs\tstr-trim', 1]]);
  const table = new Map([['a.rs\tstr-trim', { max: 1, note: '' }], ['c.rs\tto-lowercase', { max: 3, note: '' }]]);
  const { over, under } = compare(counts, table);
  const compareOk = over.length === 2 && over.some((o) => o.key === 'a.rs\tstr-trim') && over.some((o) => o.key === 'b.rs\tstr-trim')
    && under.length === 1 && under[0].key === 'c.rs\tto-lowercase';
  if (!compareOk) failed++;
  process.stdout.write(`${compareOk ? 'ok  ' : 'FAIL'}  growth and unlisted files fail, a lower count is a note\n`);
  // A symbolic link under the store's src is an error, not a skip: a linked module is still compiled.
  const tmp = mkdtempSync(join(tmpdir(), 'text-rule-ratchet-'));
  let linkOk = false;
  let skipped = false;
  try {
    const src = join(tmp, SRC_REL);
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'real.rs'), 'fn f(s: &str) -> &str { s.trim() }\n');
    writeFileSync(join(tmp, 'shared.rs'), 'fn g(s: &str) -> &str { s.trim() }\n');
    const clean = [...measure(tmp)];
    try {
      symlinkSync(join(tmp, 'shared.rs'), join(src, 'linked.rs'));
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
      skipped = true; // this platform cannot create links, so there is nothing to follow
    }
    let refused = skipped;
    if (!skipped) {
      try {
        measure(tmp);
      } catch (e) {
        refused = /symbolic link/.test(e.message);
      }
    }
    linkOk = clean.length === 1 && refused;
  } catch {
    linkOk = false;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (!linkOk) failed++;
  process.stdout.write(`${linkOk ? 'ok  ' : 'FAIL'}  a symbolic link under src is refused${skipped ? ' (skipped: this platform cannot create links)' : ''}\n`);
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
