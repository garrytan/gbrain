#!/usr/bin/env node
// Blocks new imports across the planned domain boundaries of the gbrain-store crate.
//
// The plan (docs/designs/RUST_STORE_CRATE_BOUNDARIES.md) splits rust/crates/gbrain-store into
// domain crates after the Rust engine work branch is on master. Until then this check keeps the
// seams from growing: every top-level module of the crate belongs to one domain
// (rust/scripts/store-boundaries/domains.tsv), and an import from one domain into another fails
// unless the module pair is listed in rust/scripts/store-boundaries/allowlist.tsv. Imports into
// the `core` domain are always allowed: every crate after the split depends on core.
//
// What counts as an import: `use` declarations and `crate::` / `super::` paths in code (comments
// and strings are skipped), plus bare `module::` paths in lib.rs, where top-level modules are in
// scope by name; a renamed re-export in lib.rs (`pub use facts::X as Y;`) is followed to its module.
// Names a glob re-export (`pub use facts::*;`) brings in are not tracked. Calls to methods that
// another domain's `impl Store` block defines are NOT imports and are not checked (the design doc
// names this limit).
//
// Usage:
//   node rust/scripts/check-store-boundaries.mjs                 check the store crate of this repo
//   node rust/scripts/check-store-boundaries.mjs --root <dir>    check <dir>/rust/crates/gbrain-store
//                                                                with <dir>/rust/scripts/store-boundaries/*.tsv
//   node rust/scripts/check-store-boundaries.mjs --edges         print every cross-domain module pair (TSV)
//   node rust/scripts/check-store-boundaries.mjs --allowlist     print the allowlist rows this tree needs
//   node rust/scripts/check-store-boundaries.mjs --self-test     run the good and bad fixtures
// The root can also come from GBRAIN_GUARD_ROOT. Exit: 0 clean, 1 violations, 2 usage or setup error.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const SCRIPT = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SCRIPT), '..', '..');
const CRATE_REL = 'rust/crates/gbrain-store';
const DATA_REL = 'rust/scripts/store-boundaries';
const CORE = 'core';
const ROOT_MODULE = '(root)';

// ---------------------------------------------------------------------------------------------
// Lexing: blank out comments, string and char literals (newlines kept, so offsets and line
// numbers stay the same), then split into identifier and punctuation tokens.

const isIdentChar = (ch) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);

export function stripRust(src) {
  const out = src.split('');
  const n = src.length;
  const blank = (a, b) => {
    for (let k = a; k < b && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      let j = src.indexOf('\n', i);
      if (j < 0) j = n;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (src[j] === '/' && src[j + 1] === '*') { depth++; j += 2; }
        else if (src[j] === '*' && src[j + 1] === '/') { depth--; j += 2; }
        else j++;
      }
      blank(i, j);
      i = j;
      continue;
    }
    if ((c === 'r' || (c === 'b' && d === 'r') || (c === 'c' && d === 'r')) && !isIdentChar(src[i - 1])) {
      let j = c === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (src[j] === '#') { hashes++; j++; }
      if (src[j] === '"') {
        const close = '"' + '#'.repeat(hashes);
        const end = src.indexOf(close, j + 1);
        const stop = end < 0 ? n : end + close.length;
        blank(i, stop);
        i = stop;
        continue;
      }
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      blank(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "'") {
      if (src[i + 1] === '\\') {
        let j = i + 3;
        while (j < n && src[j] !== "'" && src[j] !== '\n') j++;
        blank(i, j + 1);
        i = j + 1;
        continue;
      }
      const cp = src.codePointAt(i + 1);
      const len = cp !== undefined && cp > 0xffff ? 2 : 1;
      if (src[i + 1 + len] === "'") {
        blank(i, i + 2 + len);
        i += 2 + len;
        continue;
      }
      i++; // a lifetime or label
      continue;
    }
    i++;
  }
  return out.join('');
}

function tokenize(stripped) {
  const tokens = [];
  // `r#facts` is the identifier `facts`: drop the raw prefix so paths resolve like the plain spelling.
  const re = /(?:r#)?[A-Za-z_][A-Za-z0-9_]*|::|[{}();#\[\]$*,]|\S/g;
  let m;
  while ((m = re.exec(stripped)) !== null) tokens.push({ t: m[0].replace(/^r#/, ''), pos: m.index });
  return tokens;
}

function lineAt(src, pos) {
  let line = 1;
  for (let k = 0; k < pos; k++) if (src.charCodeAt(k) === 10) line++;
  return line;
}

// ---------------------------------------------------------------------------------------------
// Use trees: `use a::b::{c, d::{e, f as g}, *};` -> paths [a,b,c], [a,b,d,e], [a,b,d,f] (alias g), [a,b,*].
// Each result is { segs, alias }: alias is the name an `as` clause binds, else null.

function parseUseTree(toks, start) {
  // Returns { paths, end } where end is the index after the tree.
  let i = start;
  const prefix = [];
  // A leading `::` names an extern crate (`use ::serde::X;`): keep it as the first segment so the path
  // never resolves to a local module of the same name.
  if (toks[i]?.t === '::') { prefix.push('::'); i++; }
  for (;;) {
    const tok = toks[i]?.t;
    if (tok === '{') {
      i++;
      const paths = [];
      while (i < toks.length && toks[i].t !== '}') {
        const sub = parseUseTree(toks, i);
        for (const p of sub.paths) paths.push({ segs: prefix.concat(p.segs), alias: p.alias });
        i = sub.end;
        if (toks[i]?.t === ',') i++;
        else if (toks[i]?.t !== '}') break;
      }
      if (toks[i]?.t === '}') i++;
      return { paths, end: i };
    }
    if (tok === '*') {
      prefix.push('*');
      i++;
      return { paths: [{ segs: prefix, alias: null }], end: i };
    }
    if (tok !== undefined && /^[A-Za-z_]/.test(tok)) {
      prefix.push(tok);
      i++;
      if (toks[i]?.t === '::') { i++; continue; }
      let alias = null;
      if (toks[i]?.t === 'as') {
        alias = toks[i + 1]?.t ?? null;
        i += 2;
      }
      return { paths: [{ segs: prefix, alias }], end: i };
    }
    return { paths: prefix.length ? [{ segs: prefix, alias: null }] : [], end: i };
  }
}

// `cfg(test)` and any `cfg(all(..., test, ...))` hold only in test builds; `not(test)` and `any(...)` do not.
function isTestCfg(expr) {
  if (!expr) return false;
  if (expr === 'test') return true;
  const m = /^all\((.*)\)$/.exec(expr);
  if (!m) return false;
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of m[1]) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  return parts.some(isTestCfg);
}

// ---------------------------------------------------------------------------------------------
// One file: its module path, inline module scopes, test scopes, `mod` declarations and imports.

function scanFile(src, fileModPath, isRoot, topModules) {
  const stripped = stripRust(src);
  const toks = tokenize(stripped);
  const imports = []; // { segs, scope, test, pos }
  const modDecls = []; // { name, scope, test, pathAttr }: `mod name;`
  const inlineMods = []; // { name, scope, test }: `mod name { ... }`
  const stack = [{ mod: fileModPath, test: false, block: false }];
  let pendingTest = false;
  let pendingPath = null;
  let pendingMod = null;
  const top = () => stack[stack.length - 1];

  const collectPath = (i) => {
    const segs = [toks[i].t];
    let j = i + 1;
    while (toks[j]?.t === '::' && toks[j + 1] && /^[A-Za-z_]/.test(toks[j + 1].t)) {
      segs.push(toks[j + 1].t);
      j += 2;
    }
    return { segs, end: j };
  };

  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i].t;
    const prev = toks[i - 1]?.t;
    if (tok === '#' && (toks[i + 1]?.t === '[' || (toks[i + 1]?.t === '!' && toks[i + 2]?.t === '['))) {
      const open = toks[i + 1].t === '[' ? i + 1 : i + 2;
      let depth = 0;
      let j = open;
      for (; j < toks.length; j++) {
        if (toks[j].t === '[') depth++;
        else if (toks[j].t === ']' && --depth === 0) break;
      }
      const raw = src.slice(toks[open].pos, (toks[j]?.pos ?? src.length) + 1).replace(/\s+/g, '');
      // Paths inside attribute strings are real dependencies, e.g. serde's
      // `deserialize_with = "crate::jsonb::de_opt_value"`.
      // A `doc = "..."` string is documentation text, not a dependency: drop only that value, so a
      // sibling `serde(...)` in the same `cfg_attr` is still read.
      const noDoc = raw.replace(/(?<![A-Za-z0-9_])doc="(?:[^"\\]|\\.)*"/g, '');
      for (const m of noDoc.matchAll(/"((?:crate|super|self)(?:::[A-Za-z_][A-Za-z0-9_]*)+)"/g)) {
        imports.push({ segs: m[1].split('::'), attr: true, scope: top().mod, test: pendingTest || top().test, pos: toks[i].pos });
      }
      if (toks[i + 1].t === '[') {
        if (raw === '[test]' || isTestCfg(/^\[cfg\((.*)\)\]$/.exec(raw)?.[1])) pendingTest = true;
        const pm = /^\[path="([^"]+)"\]$/.exec(raw);
        if (pm) pendingPath = pm[1];
      }
      i = j;
      continue;
    }
    if (tok === '{') {
      // Any brace that is not a `mod` body is a block (fn body, impl, ...); a `mod` inside a block stays block-local.
      stack.push({ mod: pendingMod ?? top().mod, test: pendingTest || top().test, block: pendingMod ? top().block : true });
      pendingMod = null;
      pendingTest = false;
      pendingPath = null;
      continue;
    }
    if (tok === '}') {
      if (stack.length > 1) stack.pop();
      pendingTest = false;
      pendingPath = null;
      continue;
    }
    if (tok === ';') {
      pendingTest = false;
      pendingPath = null;
      continue;
    }
    if (tok === 'mod' && toks[i + 1] && /^[A-Za-z_]/.test(toks[i + 1].t) && prev !== '::') {
      const name = toks[i + 1].t;
      if (toks[i + 2]?.t === '{') {
        inlineMods.push({ name, scope: top().mod, test: pendingTest || top().test, local: top().block });
        pendingMod = top().mod.concat(name);
      } else if (toks[i + 2]?.t === ';') {
        modDecls.push({ name, scope: top().mod, test: pendingTest || top().test, pathAttr: pendingPath });
      }
      i += 1;
      continue;
    }
    if (tok === 'use' && prev !== '::' && prev !== '.') {
      const test = pendingTest || top().test;
      const tree = parseUseTree(toks, i + 1);
      for (const { segs, alias } of tree.paths) {
        // In lib.rs the top-level modules are in scope by bare name: `use facts::X;` is `use crate::facts::X;`.
        const bare = isRoot && top().mod.length === 0 && topModules.has(segs[0]);
        imports.push({ segs: bare ? ['crate', ...segs] : segs, alias, isUse: true, local: top().block, scope: top().mod, test, pos: toks[i].pos });
      }
      i = tree.end - 1;
      continue;
    }
    if ((tok === 'crate' || tok === 'super' || tok === 'self') && toks[i + 1]?.t === '::') {
      if (prev === '$' || prev === '::' || (prev === 'in' && toks[i - 2]?.t === '(')) continue; // `pub(in crate::x)` is not an import
      const { segs, end } = collectPath(i);
      imports.push({ segs, scope: top().mod, test: pendingTest || top().test, pos: toks[i].pos });
      i = end - 1;
      continue;
    }
    // Only the crate root module sees top-level modules by bare name; a nested inline module in lib.rs does not.
    if (isRoot && top().mod.length === 0 && toks[i + 1]?.t === '::' && topModules.has(tok) && prev !== '::' && prev !== '.') {
      const { segs, end } = collectPath(i);
      imports.push({ segs: ['crate', ...segs], scope: top().mod, test: pendingTest || top().test, pos: toks[i].pos });
      i = end - 1;
      continue;
    }
  }
  return { imports, modDecls, inlineMods };
}

// ---------------------------------------------------------------------------------------------
// Crate model: every .rs file under src/, its module path, and which top-level module it is in.

function listRs(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listRs(p));
    else if (name.endsWith('.rs')) out.push(p);
  }
  return out;
}

function defaultModPath(srcDir, file) {
  const rel = relative(srcDir, file).split(/[\\/]/);
  const last = rel.pop().replace(/\.rs$/, '');
  if (rel.length === 0 && (last === 'lib' || last === 'main')) return [];
  if (last === 'mod') return rel;
  return rel.concat(last);
}

export function analyzeCrate(crateDir) {
  const srcDir = join(crateDir, 'src');
  const files = listRs(srcDir);
  const sources = new Map(files.map((f) => [f, readFileSync(f, 'utf8')]));
  const lib = join(srcDir, 'lib.rs');
  const modPath = new Map(files.map((f) => [f, defaultModPath(srcDir, f)]));
  // The top-level modules are the modules lib.rs declares at its top level: file modules (`mod x;`) and
  // inline modules (`mod x { ... }`) that are not under `#[cfg(test)]`. Inline test modules count as the
  // crate root, and a `mod x;` nested inside another module belongs to that module.
  const topModules = new Set();
  if (sources.has(lib)) {
    const declared = scanFile(sources.get(lib), [], true, new Set());
    for (const d of declared.modDecls) if (d.scope.length === 0) topModules.add(d.name);
    for (const m of declared.inlineMods) if (m.scope.length === 0 && !m.test && !m.local) topModules.add(m.name);
  }

  // First pass: `mod` declarations give #[path] targets and file-level test modules.
  const scans = new Map();
  const testFiles = new Set();
  const scanOrder = files.slice().sort((a, b) => modPath.get(a).length - modPath.get(b).length);
  for (const f of scanOrder) {
    const scan = scanFile(sources.get(f), modPath.get(f), f === lib, topModules);
    scans.set(f, scan);
    for (const decl of scan.modDecls) {
      const childPath = decl.scope.concat(decl.name);
      let target = null;
      if (decl.pathAttr) {
        target = resolve(dirname(f), decl.pathAttr);
        if (sources.has(target)) {
          modPath.set(target, childPath);
          // Re-scan the target with its real module path when it was already scanned.
          if (scans.has(target)) scans.set(target, scanFile(sources.get(target), childPath, false, topModules));
        }
      } else {
        const base = join(srcDir, ...childPath);
        target = [`${base}.rs`, join(base, 'mod.rs')].find((p) => sources.has(p)) ?? null;
      }
      // A `#[path]` target outside src/ is not scanned, so it has no module path to inherit from.
      if (target && decl.test && sources.has(target)) testFiles.add(target);
    }
  }
  // Test-ness is inherited by the files below a test module.
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of files) {
      if (testFiles.has(f)) continue;
      const mp = modPath.get(f);
      for (const t of testFiles) {
        const tp = modPath.get(t);
        if (tp.length < mp.length && tp.every((s, k) => s === mp[k])) { testFiles.add(f); grew = true; break; }
      }
    }
  }

  // Names lib.rs brings into the crate root with `use` (private ones are visible to children too), under
  // the name the declaration binds: `pub use facts::FactRecord as SharedFact;` binds `SharedFact`.
  // Names a glob re-export brings in (`pub use facts::*;`) are not tracked.
  // A function-local `use` is not a root binding, and a `#[cfg(test)]` one binds only in test builds, so
  // test aliases are kept apart from production ones.
  const rootAlias = new Map();
  const testAlias = new Map();
  const libScan = scans.get(lib);
  if (libScan) {
    // A re-export can name an earlier one (`pub use crate::SharedFact as OtherFact;`), in any order, so
    // repeat until no new binding appears. Each pass adds at least one binding or stops.
    let added = true;
    while (added) {
      added = false;
      for (const imp of libScan.imports) {
        if (!imp.isUse || imp.local || imp.scope.length !== 0) continue;
        // In the root module `self::x` and `crate::x` name the same item.
        const segs = imp.segs[0] === 'crate' || imp.segs[0] === 'self' ? imp.segs.slice(1) : imp.segs;
        const last = segs[segs.length - 1];
        const binding = imp.alias ?? last;
        if (last === '*' || binding === '_' || segs.length === 0) continue;
        const map = imp.test ? testAlias : rootAlias;
        if (map.has(binding)) continue;
        let target;
        if (topModules.has(segs[0])) {
          if (segs.length < 2 && !imp.alias) continue;
          target = segs[0];
        } else {
          // A root name bound by another re-export; a test re-export may name a production one.
          target = (imp.test ? testAlias.get(segs[0]) : undefined) ?? rootAlias.get(segs[0]);
          if (target === undefined || (segs.length < 2 && !imp.alias && binding === segs[0])) continue;
        }
        map.set(binding, target);
        added = true;
      }
    }
  }

  const resolveTarget = (segs, scope, test) => {
    let abs;
    if (segs[0] === 'crate') abs = segs.slice(1);
    else if (segs[0] === 'self') abs = scope.concat(segs.slice(1));
    else if (segs[0] === 'super') {
      let base = scope.slice();
      let k = 0;
      while (segs[k] === 'super') {
        if (base.length === 0) return null;
        base = base.slice(0, -1);
        k++;
      }
      abs = base.concat(segs.slice(k));
    } else return null; // an external crate, std, or a local name
    if (abs.length === 0 || abs[0] === '*') return ROOT_MODULE;
    if (topModules.has(abs[0])) return abs[0];
    return (test ? testAlias.get(abs[0]) : undefined) ?? rootAlias.get(abs[0]) ?? ROOT_MODULE;
  };

  const edges = []; // { from, to, file, line, test, item }
  for (const f of files) {
    const scan = scans.get(f);
    const src = sources.get(f);
    const fileTest = testFiles.has(f);
    for (const imp of scan.imports) {
      const to = resolveTarget(imp.segs, imp.scope, fileTest || imp.test);
      if (to === null) continue;
      const from = topModules.has(imp.scope[0]) ? imp.scope[0] : ROOT_MODULE;
      if (from === to) continue;
      edges.push({
        from,
        to,
        file: relative(crateDir, f).split(/[\\/]/).join('/'),
        line: lineAt(src, imp.pos),
        test: fileTest || imp.test,
        item: imp.segs.join('::'),
      });
    }
  }
  return { topModules, edges, files: files.map((f) => relative(crateDir, f).split(/[\\/]/).join('/')) };
}

// ---------------------------------------------------------------------------------------------
// Data files.

function readTsv(path) {
  if (!existsSync(path)) return null;
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim() !== '' && !l.startsWith('#'))
    .map((l) => l.split('\t'));
}

export function loadData(root) {
  const dataDir = join(root, DATA_REL);
  const domainRows = readTsv(join(dataDir, 'domains.tsv'));
  const allowRows = readTsv(join(dataDir, 'allowlist.tsv'));
  if (!domainRows || !allowRows) return null;
  // A short row (a missing tab) would map a module to `undefined` and silently drop its edges.
  for (const [file, rows] of [['domains.tsv', domainRows], ['allowlist.tsv', allowRows]]) {
    const bad = rows.find((r) => r.length !== 2 || r.some((c) => c.trim() === ''));
    if (bad) return { error: `${DATA_REL}/${file}: every row needs exactly two tab-separated fields, got ${JSON.stringify(bad.join('\t'))}` };
  }
  const domainOf = new Map([[ROOT_MODULE, CORE]]);
  for (const [module, domain] of domainRows) domainOf.set(module, domain);
  const allowed = new Set(allowRows.map(([from, to]) => `${from}\t${to}`));
  return { domainOf, allowed };
}

export function crossDomainEdges(analysis, domainOf) {
  return analysis.edges.filter((e) => {
    const a = domainOf.get(e.from);
    const b = domainOf.get(e.to);
    return a !== undefined && b !== undefined && a !== b && b !== CORE;
  });
}

export function check(root) {
  const crateDir = join(root, CRATE_REL);
  if (!existsSync(join(crateDir, 'src', 'lib.rs'))) {
    return { setupError: `no ${CRATE_REL}/src/lib.rs under ${root}` };
  }
  const data = loadData(root);
  if (!data) return { setupError: `missing ${DATA_REL}/domains.tsv or allowlist.tsv under ${root}` };
  if (data.error) return { setupError: data.error };
  const analysis = analyzeCrate(crateDir);
  const unmapped = [...analysis.topModules].filter((m) => !data.domainOf.has(m)).sort();
  const violations = crossDomainEdges(analysis, data.domainOf).filter((e) => !data.allowed.has(`${e.from}\t${e.to}`));
  return { analysis, data, unmapped, violations };
}

// ---------------------------------------------------------------------------------------------
// CLI.

function parseArgs(argv) {
  const args = { root: process.env.GBRAIN_GUARD_ROOT || REPO, mode: 'check' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') args.root = resolve(argv[++i] ?? '');
    else if (a === '--edges') args.mode = 'edges';
    else if (a === '--allowlist') args.mode = 'allowlist';
    else if (a === '--self-test') args.mode = 'self-test';
    else if (a === '--help' || a === '-h') args.mode = 'help';
    else {
      process.stderr.write(`unknown arg: ${a}\n`);
      args.mode = 'usage-error';
    }
  }
  return args;
}

function selfTest() {
  const fixtures = join(dirname(SCRIPT), 'store-boundaries', 'fixtures');
  let failed = 0;
  const run = (name) =>
    spawnSync(process.execPath, [SCRIPT, '--root', join(fixtures, name)], { encoding: 'utf8', env: { ...process.env, GBRAIN_GUARD_ROOT: '' } });
  const good = run('good');
  if (good.status !== 0) {
    failed++;
    process.stdout.write(`FAIL  good fixture should pass (exit ${good.status})\n${good.stdout}${good.stderr}`);
  } else process.stdout.write('ok    good fixture passes\n');
  for (const name of readdirSync(fixtures).filter((n) => n.startsWith('bad')).sort()) {
    const bad = run(name);
    // Every line of EXPECTED must appear in the output, and nothing else may fail.
    // Strip a trailing \r like readTsv does, so a CRLF checkout compares the same lines.
    const want = readFileSync(join(fixtures, name, 'EXPECTED'), 'utf8')
      .split('\n')
      .map((l) => l.replace(/\r$/, ''))
      .filter((l) => l.trim() !== '');
    const fails = bad.stdout
      .split('\n')
      .map((l) => l.replace(/\r$/, ''))
      .filter((l) => l.startsWith('FAIL'));
    const missing = want.filter((w) => !fails.some((l) => l.includes(w)));
    const extra = fails.filter((l) => !want.some((w) => l.includes(w)));
    if (bad.status !== 1 || missing.length || extra.length) {
      failed++;
      process.stdout.write(`FAIL  ${name} fixture: exit ${bad.status}, missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(extra)}\n${bad.stdout}${bad.stderr}`);
    } else process.stdout.write(`ok    ${name} fixture fails with ${want.length} expected finding(s)\n`);
  }
  return failed === 0 ? 0 : 1;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === 'help' || args.mode === 'usage-error') {
    process.stdout.write(readFileSync(SCRIPT, 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 25).join('\n') + '\n');
    return args.mode === 'help' ? 0 : 2;
  }
  if (args.mode === 'self-test') return selfTest();
  const result = check(args.root);
  if (result.setupError) {
    process.stderr.write(`check-store-boundaries: ${result.setupError}\n`);
    return 2;
  }
  const { analysis, data, unmapped, violations } = result;
  if (args.mode === 'edges' || args.mode === 'allowlist') {
    const groups = new Map();
    for (const e of crossDomainEdges(analysis, data.domainOf)) {
      const key = `${e.from}\t${e.to}`;
      const g = groups.get(key) ?? { from: e.from, to: e.to, count: 0, prod: 0, items: new Set(), at: `${e.file}:${e.line}` };
      g.count++;
      if (!e.test) g.prod++;
      g.items.add(e.item.replace(/^(crate|super(::super)*|self)::/, ''));
      groups.set(key, g);
    }
    const rows = [...groups.values()].sort((a, b) => (a.from + '\t' + a.to < b.from + '\t' + b.to ? -1 : 1));
    if (args.mode === 'allowlist') {
      for (const g of rows) process.stdout.write(`${g.from}\t${g.to}\n`);
    } else {
      process.stdout.write('from_domain\tfrom_module\tto_domain\tto_module\timports\ttest_only\titems\tfirst_site\n');
      for (const g of rows) {
        const items = [...g.items].sort();
        process.stdout.write(
          `${data.domainOf.get(g.from)}\t${g.from}\t${data.domainOf.get(g.to)}\t${g.to}\t${g.count}\t${g.prod === 0 ? 'yes' : 'no'}\t${items.slice(0, 6).join(', ')}${items.length > 6 ? `, +${items.length - 6} more` : ''}\t${g.at}\n`,
        );
      }
    }
    if (unmapped.length) process.stderr.write(`unmapped top-level modules: ${unmapped.join(', ')}\n`);
    return 0;
  }
  let status = 0;
  if (unmapped.length) {
    status = 1;
    for (const m of unmapped) {
      process.stdout.write(`FAIL  top-level module \`${m}\` has no domain: add a row to ${DATA_REL}/domains.tsv\n`);
    }
  }
  if (violations.length) {
    status = 1;
    for (const e of violations) {
      process.stdout.write(
        `FAIL  ${CRATE_REL}/${e.file}:${e.line} imports \`${e.item}\`: ${e.from} (${data.domainOf.get(e.from)}) -> ${e.to} (${data.domainOf.get(e.to)}) crosses a domain boundary\n`,
      );
    }
    process.stdout.write(
      `\nThe store crate splits into domain crates along these boundaries (docs/designs/RUST_STORE_CRATE_BOUNDARIES.md).\n` +
        `Move the code into the domain that owns it, take it from core, or, if the plan agrees, add the module pair\n` +
        `to ${DATA_REL}/allowlist.tsv and say in the design doc which crate the import lands in after the split.\n`,
    );
  }
  if (status === 0) {
    const edges = crossDomainEdges(analysis, data.domainOf);
    const used = new Set(edges.map((e) => `${e.from}\t${e.to}`));
    const unused = [...data.allowed].filter((k) => !used.has(k)).length;
    process.stdout.write(`ok: ${analysis.files.length} files, ${edges.length} cross-domain imports, all on the allowlist\n`);
    // Not a failure: a branch that removes an import passes, and a later cleanup drops the row.
    if (unused) process.stdout.write(`note: ${unused} allowlist row(s) match no import in this tree\n`);
  }
  return status;
}

// Set the exit code and let the event loop drain: process.exit() could cut a piped stdout short.
if (process.argv[1] && resolve(process.argv[1]) === SCRIPT) process.exitCode = main();
