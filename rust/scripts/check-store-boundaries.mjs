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
// Resolves use trees, namespace aliases, explicit/glob re-exports, literal $crate paths,
// attribute paths, and literal module/include loading through logical lexical scopes.
// Test code is checked under its enclosing domain. Root test modules remain facade code.
// This is not rustc: generated macro paths and type-directed method dispatch are not resolved.
// Usage:
//   node rust/scripts/check-store-boundaries.mjs                 check the store crate of this repo
//   node rust/scripts/check-store-boundaries.mjs --root <dir>    check <dir>/rust/crates/gbrain-store
//                                                                with <dir>/rust/scripts/store-boundaries/*.tsv
//   node rust/scripts/check-store-boundaries.mjs --edges         print every cross-domain module pair (TSV)
//   node rust/scripts/check-store-boundaries.mjs --allowlist     print the allowlist rows this tree needs
//   node rust/scripts/check-store-boundaries.mjs --self-test     run the good and bad fixtures
// The root can also come from GBRAIN_GUARD_ROOT. Exit: 0 clean, 1 violations, 2 usage or setup error.

import { existsSync, readFileSync, readdirSync, statSync, realpathSync } from 'node:fs';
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

const isIdentChar = (ch) => ch !== undefined && /[\p{ID_Continue}]/u.test(ch);
const isIdent = (text) => text !== undefined && /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(text);

export function stripRust(src, literals = []) {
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
        literals.push({ t: 'STRING', value: src.slice(j + 1, end < 0 ? n : end), pos: i });
        blank(i, stop);
        i = stop;
        continue;
      }
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      let value;
      try { value = JSON.parse(src.slice(i, j + 1)); } catch { value = src.slice(i + 1, j); }
      literals.push({ t: 'STRING', value, pos: i });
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
  const re = /(?:r#)?[\p{ID_Start}_][\p{ID_Continue}]*|::|[{}();#\[\]$*,]|\S/gu;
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
    if (tok !== undefined && isIdent(tok)) {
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

// Logical scopes are separate from physical sources: #[path] and include! can load one
// file more than once. Resolution follows bindings before selecting a domain owner.
export function analyzeCrate(crateDir) {
  crateDir = resolve(crateDir);
  const srcDir = join(crateDir, 'src');
  const topModules = new Set();
  const edges = [];
  const diagnostics = [];
  const files = new Set();
  const cache = new Map();
  const scopes = [];
  const references = [];
  const activeFiles = new Set();
  let work = 0;
  const MAX_WORK = 2_000_000;
  const makeScope = (parent, module, owner, test, directory) => {
    const scope = { id: scopes.length, parent, module: null, moduleParent: null, owner, test,
      directory, bindings: new Map(), globs: [] };
    scope.module = module ?? scope;
    scopes.push(scope);
    return scope;
  };
  const root = makeScope(null, null, ROOT_MODULE, false, srcDir);
  const diagnostic = (file, pos, code, message) => {
    diagnostics.push({ file: relative(crateDir, file), line: lineAt(readFileSync(file, 'utf8'), pos), code, message });
  };
  const bind = (scope, name, entry) => {
    if (!name || name === '_') return;
    const entries = scope.bindings.get(name) ?? [];
    entries.push(entry);
    scope.bindings.set(name, entries);
  };
  const tokensFor = (file) => {
    if (cache.has(file)) return cache.get(file);
    const src = readFileSync(file, 'utf8');
    const strings = [];
    const toks = tokenize(stripRust(src, strings)).concat(strings).sort((a, b) => a.pos - b.pos);
    const data = { src, toks };
    cache.set(file, data);
    return data;
  };
  const addRef = (scope, segs, file, pos, test, extra = {}) => {
    references.push({ scope, segs, file, pos, test, ...extra });
  };
  const load = (file, scope, directory, inheritedTest = scope.test) => {
    if (!existsSync(file)) {
      // A missing target cannot silently remove production or test dependencies.
      diagnostics.push({ file: relative(crateDir, file), line: 1, code: 'missing_source', message: 'literal source target does not exist' });
      return;
    }
    const physical = realpathSync(file);
    if (activeFiles.has(physical)) {
      diagnostics.push({ file: relative(crateDir, file), line: 1, code: 'recursive_source', message: 'recursive module or include loading' });
      return;
    }
    if (scopes.length > 200_000 || activeFiles.size >= 128) {
      diagnostics.push({ file: relative(crateDir, file), line: 1, code: 'source_limit', message: 'module instance or nesting limit exceeded' });
      return;
    }
    activeFiles.add(physical);
    files.add(file);
    const { src, toks } = tokensFor(file);
    const matching = (start, open, close) => {
      let depth = 0;
      for (let j = start; j < toks.length; j++) {
        if (toks[j].t === open) depth++;
        else if (toks[j].t === close && --depth === 0) return j;
      }
      return toks.length - 1;
    };
    const walk = (start, stop, current, dir, testContext) => {
      let pendingTest = false;
      let pathAttrs = [];
      const test = () => testContext || pendingTest;
      for (let i = start; i < stop; i++) {
        const tok = toks[i].t;
        const prev = toks[i - 1]?.t;
        if (tok === '#' && (toks[i + 1]?.t === '[' || (toks[i + 1]?.t === '!' && toks[i + 2]?.t === '['))) {
          const open = toks[i + 1].t === '[' ? i + 1 : i + 2;
          const end = matching(open, '[', ']');
          const attr = toks.slice(open + 1, end);
          const compact = attr.filter(t => t.t !== 'STRING').map(t => t.t).join('');
          if (compact === 'test' || isTestCfg(/^cfg\((.*)\)$/.exec(compact)?.[1])) pendingTest = true;
          for (let k = 0; k < attr.length; k++) {
            const value = attr[k];
            if (value.t !== 'STRING') continue;
            const key = attr[k - 2]?.t;
            if (attr[k - 1]?.t === '=' && key === 'path') {
              pathAttrs.push(value.value);
              continue;
            }
            if (attr[k - 1]?.t === '=' && key === 'doc') continue;
            // Only literal contents in a real attribute are examined. Comments and raw
            // documentation strings cannot mask an adjacent serde attribute.
            const parts = tokenize(value.value);
            for (let n = 0; n < parts.length; n++) {
              if (!isIdent(parts[n].t) || parts[n + 1]?.t !== '::' || parts[n - 1]?.t === '::') continue;
              const segs = [parts[n].t];
              let j = n + 1;
              while (parts[j]?.t === '::' && isIdent(parts[j + 1]?.t)) { segs.push(parts[j + 1].t); j += 2; }
              addRef(current, segs, file, value.pos, test(), { attr: true });
              n = j - 1;
            }
          }
          i = end;
          continue;
        }
        if (tok === 'mod' && isIdent(toks[i + 1]?.t) && prev !== '::') {
          const name = toks[i + 1].t;
          const form = toks[i + 2]?.t;
          if (form !== '{' && form !== ';') continue;
          const topLevel = current === root && !test();
          if (topLevel || (current === root && form === ';')) topModules.add(name);
          const owner = topLevel || (current === root && form === ';') ? name : current.owner;
          const child = makeScope(null, null, owner, test(), join(dir, name));
          child.moduleParent = current.module;
          bind(current, name, { kind: 'module', value: child, test: test() });
          if (form === '{') {
            const end = matching(i + 2, '{', '}');
            walk(i + 3, end, child, join(dir, name), test());
            i = end;
          } else {
            const targets = pathAttrs.length ? pathAttrs.map(p => resolve(current.module === scope.module ? dirname(file) : dir, p))
              : [join(dir, name + '.rs'), join(dir, name, 'mod.rs')].filter(existsSync);
            if (!targets.length) targets.push(join(dir, name + '.rs'));
            for (const target of new Set(targets)) {
              // External #[path] follows its physical containing directory. Ordinary
              // foo.rs children live below foo/, and mod.rs children beside mod.rs.
              const childDir = pathAttrs.length ? dirname(target)
                : target.endsWith('/mod.rs') ? dirname(target) : target.replace(/\.rs$/, '');
              load(target, child, childDir, test());
            }
            i += 2;
          }
          pendingTest = false;
          pathAttrs = [];
          continue;
        }
        if (tok === 'include' && toks[i + 1]?.t === '!' && toks[i + 2]?.t === '(') {
          const end = matching(i + 2, '(', ')');
          const arg = toks.slice(i + 3, end).filter(t => t.t !== ',');
          if (arg.length === 1 && arg[0].t === 'STRING') load(resolve(dirname(file), arg[0].value), current, dir, test());
          else diagnostic(file, toks[i].pos, 'computed_include', 'include! requires a literal path for boundary analysis');
          i = end;
          continue;
        }
        if (tok === 'extern' && toks[i + 1]?.t === 'crate' && toks[i + 2]?.t === 'self' && toks[i + 3]?.t === 'as') {
          bind(current, toks[i + 4]?.t, { kind: 'module', value: root, test: test() });
          i += 4;
          continue;
        }
        if (tok === 'use' && prev !== '::' && prev !== '.') {
          const tree = parseUseTree(toks, i + 1);
          for (const { segs, alias } of tree.paths) {
            const ref = { scope: current, segs, file, pos: toks[i].pos, test: test(), isUse: true };
            references.push(ref);
            if (segs.at(-1) === '*') current.globs.push(ref);
            else {
              const name = alias ?? (segs.at(-1) === 'self' ? segs.at(-2) : segs.at(-1));
              bind(current, name, { kind: 'import', ref, test: test() });
            }
          }
          i = tree.end - 1;
          continue;
        }
        if (['struct', 'enum', 'type', 'trait', 'fn', 'const', 'static', 'union'].includes(tok) && isIdent(toks[i + 1]?.t)) {
          bind(current, toks[i + 1].t, { kind: 'item', owner: current.owner, test: test() });
        }
        if (isIdent(tok) && toks[i + 1]?.t === '::' && prev !== '::' && prev !== '.' && !(prev === 'in' && toks[i - 2]?.t === '(')) {
          const segs = [tok];
          let j = i + 1;
          while (toks[j]?.t === '::' && isIdent(toks[j + 1]?.t)) { segs.push(toks[j + 1].t); j += 2; }
          addRef(current, segs, file, toks[i].pos, test());
          i = j - 1;
          continue;
        }
        if (tok === '{') {
          const end = matching(i, '{', '}');
          const block = makeScope(current, current.module, current.owner, test(), dir);
          walk(i + 1, end, block, dir, test());
          i = end;
          pendingTest = false;
          pathAttrs = [];
        } else if (tok === ';') {
          pendingTest = false;
          pathAttrs = [];
        }
      }
    };
    walk(0, toks.length, scope, directory, inheritedTest);
    activeFiles.delete(physical);
  };
  load(join(srcDir, 'lib.rs'), root, srcDir);

  const unique = values => [...new Map(values.map(v => [v.kind === 'module' ? 'm' + v.value.id : 'i' + v.owner, v])).values()];
  const terminal = owner => ({ kind: 'item', owner });
  const seenResolution = new Set();
  const lookup = (scope, name, test, trail, lexical = true) => {
    const key = `${scope.id}:${name}:${test}:${lexical}`;
    if (trail.has(key)) return [];
    if (++work > MAX_WORK) throw new Error('resolution_limit: boundary resolver work limit exceeded');
    const next = new Set(trail).add(key);
    const entries = (scope.bindings.get(name) ?? []).filter(e => !e.test || test);
    // A test-only binding does not replace a production binding during production analysis.
    if (entries.length) return unique(entries.flatMap(entry => {
      if (entry.kind === 'import') return resolvePath(entry.ref.segs, entry.ref.scope, test, next);
      return [entry];
    }));
    const found = [];
    for (const glob of scope.globs) {
      if (glob.test && !test) continue;
      for (const target of resolvePath(glob.segs.slice(0, -1), glob.scope, test, next)) {
        if (target.kind === 'module') found.push(...lookup(target.value, name, test, next, false));
      }
    }
    if (found.length) return unique(found);
    return lexical && scope.parent ? lookup(scope.parent, name, test, next, true) : [];
  };
  const resolvePath = (segments, scope, test, trail = new Set()) => {
    let segs = segments.slice();
    if (segs[0] === '::') return [];
    let candidates;
    if (segs[0] === 'crate') { candidates = [{ kind: 'module', value: root }]; segs.shift(); }
    else if (segs[0] === 'self' || segs[0] === 'super') candidates = [{ kind: 'module', value: scope.module }];
    else {
      candidates = lookup(scope, segs.shift(), test, trail);
      // Unresolved bare names are external crates or type parameters, not root aliases.
    }
    for (const name of segs) {
      if (name === '*') break;
      candidates = unique(candidates.flatMap(candidate => {
        if (candidate.kind !== 'module') return [candidate]; // associated item keeps the defining owner
        const module = candidate.value;
        if (name === 'self') return [candidate];
        if (name === 'super') return module.moduleParent ? [{ kind: 'module', value: module.moduleParent }] : [];
        const found = lookup(module, name, test, trail, false);
        // Unknown items in an explicit local module still belong to that module.
        return found.length ? found : [terminal(module.owner)];
      }));
    }
    return candidates;
  };
  for (const ref of references) {
    const key = `${ref.scope.id}:${ref.segs.join('::')}:${ref.test}:${ref.file}:${ref.pos}`;
    if (seenResolution.has(key)) continue;
    seenResolution.add(key);
    let targets = resolvePath(ref.segs, ref.scope, ref.test);
    if (ref.segs.at(-1) === '*') {
      // Importing the root namespace does not import every item eagerly. Its names
      // resolve at each consumer. A domain glob also exposes re-exported owners.
      targets = targets.flatMap(target => {
        if (target.kind !== 'module' || target.value === root) return [];
        const all = [target];
        for (const name of target.value.bindings.keys()) all.push(...lookup(target.value, name, ref.test, new Set(), false));
        return all;
      });
    }
    for (const target of unique(targets)) {
      const to = target.kind === 'module' ? target.value.owner : target.owner;
      if (to === ref.scope.owner) continue;
      edges.push({ from: ref.scope.owner, to, file: relative(crateDir, ref.file).split(/[\\/]/).join('/'),
        line: lineAt(cache.get(ref.file).src, ref.pos), test: ref.test, item: ref.segs.join('::') });
    }
  }
  return { topModules, edges, diagnostics, files: [...files].map(f => relative(crateDir, f).split(/[\\/]/).join('/')) };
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
  let analysis;
  try { analysis = analyzeCrate(crateDir); }
  catch (error) { return { setupError: `source_analysis_failed: ${error.message}` }; }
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
  for (const d of analysis.diagnostics ?? []) {
    status = 1;
    process.stdout.write(`FAIL  ${CRATE_REL}/${d.file}:${d.line} [${d.code}] ${d.message}\n`);
  }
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
