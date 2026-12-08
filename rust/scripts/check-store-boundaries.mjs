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
//                                                                (--edges and --allowlist exit 1 on source errors)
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
// Prelude and primitive type names a serde conversion key may name without an import.
const PRELUDE_TYPES = new Set(['String', 'Vec', 'Option', 'Result', 'Box', 'bool', 'char', 'str', 'f32', 'f64',
  ...['8', '16', '32', '64', '128', 'size'].flatMap(n => ['u' + n, 'i' + n])]);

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
        literals.push({ t: 'STRING', value: src.slice(j + 1, end < 0 ? n : end), raw: true, pos: i });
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
      literals.push({ t: 'STRING', value, escaped: src.slice(i + 1, j).includes('\\'), pos: i });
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
  const re = /(?:r#)?[\p{ID_Start}_][\p{ID_Continue}]*|::|\.\.=|\.\.|[{}();#\[\]$*,]|\S/gu;
  let m;
  while ((m = re.exec(stripped)) !== null) tokens.push({ t: m[0].replace(/^r#/, '').normalize('NFC'), pos: m.index, rawIdent: m[0].startsWith('r#') });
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
    if (toks[i]?.t === '$' && toks[i + 1]?.t === 'crate') i++;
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
  const domainOf = loadData(resolve(crateDir, '../../..'))?.domainOf ?? new Map();
  const topModules = new Set();
  const edges = [];
  const diagnostics = [];
  const files = new Set();
  const cache = new Map();
  const scopes = [];
  const references = [];
  const crateAliases = new Set();
  const exportedMacros = new Map();
  const macroCalls = [];
  const macroDefinitions = [];
  const activeFiles = new Set();
  let work = 0;
  let testHidden = 0; // counts test-only bindings a production lookup skipped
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
  // Only a regular file whose real path stays under rust/ is ever read; load() reports a refusal.
  const rustRoot = realpathSync(resolve(crateDir, '../..'));
  const outsideRust = (physical) => { const c = relative(rustRoot, physical); return c === '..' || c.startsWith('../') || c.startsWith('..\\'); };
  const readableSource = (file) => { const physical = realpathSync(file); return !outsideRust(physical) && statSync(physical).isFile(); };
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
    references.push({ scope, segs, file, pos, test, noTest: scope.noTest, ...extra });
  };
  const load = (file, scope, directory, inheritedTest = scope.test) => {
    if (!existsSync(file)) {
      // A missing target cannot silently remove production or test dependencies.
      diagnostics.push({ file: relative(crateDir, file), line: 1, code: 'missing_source', message: 'literal source target does not exist' });
      return;
    }
    const physical = realpathSync(file);
    if (outsideRust(physical)) {
      diagnostics.push({ file: relative(crateDir, file), line: 1, code: 'source_outside_rust', message: 'loaded source must remain under rust/' });
      return;
    }
    if (!statSync(physical).isFile()) {
      diagnostics.push({ file: relative(crateDir, file), line: 1, code: 'source_not_file', message: 'loaded source must be a regular file' });
      return;
    }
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
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].rawIdent && ['in', 'as', 'const', 'mut', 'return'].includes(toks[i].t)) diagnostic(file, toks[i].pos, 'banned_raw_keyword_path', 'raw identifiers spelled like path keywords are not supported');
      if (toks[i].t === 'extern' && toks[i + 1]?.t === 'crate' && toks[i + 2]?.t === 'self') diagnostic(file, toks[i].pos, 'banned_extern_self', 'extern crate self is not supported');
      if ((toks[i].t === '::' && toks[i + 1]?.t === '$') ||
          (['concat_idents', 'paste'].includes(toks[i].t) && toks[i + 1]?.t === '!')) {
        diagnostic(file, toks[i].pos, 'computed_macro_path', 'macro-computed path cannot be resolved safely');
      }
    }
    const matching = (start, open, close) => {
      let depth = 0;
      for (let j = start; j < toks.length; j++) {
        if (toks[j].t === open) depth++;
        else if (toks[j].t === close && --depth === 0) return j;
      }
      return toks.length - 1;
    };
    const innerTest = (list, at) => {
      while (list[at]?.t === '#' && list[at + 1]?.t === '!' && list[at + 2]?.t === '[') {
        let end = at + 2;
        for (let depth = 0; end < list.length; end++) if (list[end].t === '[') depth++; else if (list[end].t === ']' && --depth === 0) break;
        const compact = list.slice(at + 3, end).filter(t => t.value === undefined).map(t => t.t).join('');
        if (compact === 'test' || isTestCfg(/^cfg\((.*)\)$/.exec(compact)?.[1])) return true;
        at = end + 1;
      }
      return false;
    };
    const scanPaths = (start, stop, current, test, extra = {}) => {
      const before = references.length;
      let local = null; // use items inside macro tokens bind in a scope below the caller
      for (let i = start; i < stop; i++) {
        if (toks[i].t === '#' && (toks[i + 1]?.t === '[' || (toks[i + 1]?.t === '!' && toks[i + 2]?.t === '['))) {
          const open = toks[i + 1].t === '[' ? i + 1 : i + 2;
          const end = matching(open, '[', ']');
          const attr = toks.slice(open + 1, end), text = attr.filter(t => t.value === undefined).map(t => t.t).join('');
          if (attr.some(t => t.t === 'serde')) diagnostic(file, toks[i].pos, 'banned_macro_serde_attribute', 'serde metadata inside macro tokens is not supported');
          if (attr.some(t => t.t === 'path')) diagnostic(file, toks[i].pos, 'banned_macro_path_attribute', 'path attributes inside macro tokens are not supported');
          if (attr.some(t => t.t === 'macro_use')) diagnostic(file, toks[i].pos, 'banned_macro_use', 'macro_use attributes are not supported');
          if (attr.some(t => t.t === 'macro_export')) diagnostic(file, toks[i].pos, 'banned_macro_export', 'macro_export attributes are not supported');
          if (['cfg', 'cfg_attr'].includes(attr[0]?.t) && /\b(?:any|all)\(\)/.test(text)) diagnostic(file, toks[i].pos, 'empty_cfg_predicate', 'empty any()/all() predicates are not supported');
        }
        // Macro tokens can emit a module in any spelling, and are scanned in the caller's scope,
        // so every module declaration inside a macro definition or argument is refused.
        if (toks[i].t === 'mod') diagnostic(file, toks[i].pos, 'banned_macro_module', 'module declarations inside macros are not supported');
        if (toks[i].t === 'include' && toks[i + 1]?.t === '!') diagnostic(file, toks[i].pos, 'banned_include', 'include! source loading is not supported');
        if (toks[i].t === 'use') {
          const tree = parseUseTree(toks, i + 1);
          for (const p of tree.paths) {
            addRef(current, p.segs, file, toks[i].pos, test, { ...extra, mention: true, macroUse: true });
            local ??= makeScope(current, current.module, current.owner, test, current.directory);
            // Resolve token imports in the caller: sibling globs otherwise cause recursive search blow-up.
            const ref = { scope: current, segs: p.segs, file, pos: toks[i].pos, test };
            if (p.segs.at(-1) === '*') local.globs.push(ref);
            else bind(local, p.alias ?? (p.segs.at(-1) === 'self' ? p.segs.at(-2) : p.segs.at(-1)), { kind: 'import', ref, file, pos: toks[i].pos, test });
          }
          if (extra.macroBody && tree.paths.some(p => (p.segs[0] === 'crate' && (p.segs.length === 1 || ['*', 'self'].includes(p.segs[1]))) || (['self', 'super'].includes(p.segs[0]) && p.segs.at(-1) === '*'))) diagnostic(file, toks[i].pos, 'banned_macro_domain_path', 'macro body root aliases and globs cannot prove a single domain');
          if (tree.paths.some(p => p.segs.includes('include'))) diagnostic(file, toks[i].pos, 'aliased_include', 'include imports are not supported');
          // A re-export emitted by a macro has no binding, so its importers would lose the real owner.
          if (toks[i - 1]?.t === 'pub' || (toks[i - 1]?.t === ')' && toks.slice(Math.max(start, i - 6), i).some(t => t.t === 'pub'))) diagnostic(file, toks[i].pos, 'banned_macro_reexport', 'macro tokens cannot re-export items with pub use');
        }
        const absolute = toks[i].t === '::' && (i === start || !isIdent(toks[i - 1]?.t) || ['mut', 'return', 'const', 'as', 'in'].includes(toks[i - 1]?.t));
        const first = absolute ? i + 1 : i;
        if (!isIdent(toks[first]?.t) || (toks[first - 1]?.t === '$' && toks[first].t !== 'crate')) continue;
        if (!absolute && toks[first + 1]?.t !== '::') {
          if (toks[first - 1]?.t !== '::' && toks[first - 1]?.t !== '.' && toks[first + 1]?.t !== ':' &&
              !['mod', 'fn', 'struct', 'enum', 'type', 'trait', 'const', 'static', 'union', 'let', 'as', 'extern', 'crate'].includes(toks[first - 1]?.t)) {
            addRef(current, [toks[first].t], file, toks[first].pos, test, { bare: true, ...extra, mention: toks[first + 1]?.t === '!' });
          }
          continue;
        }
        if (!absolute && toks[first - 1]?.t === '::') continue;
        const segs = absolute ? ['::', toks[first].t] : [toks[first].t];
        let j = first + 1;
        while (j < stop && toks[j]?.t === '::' && isIdent(toks[j + 1]?.t)) { segs.push(toks[j + 1].t); j += 2; }
        if (segs.at(-1) === 'include' && toks[j]?.t === '!') diagnostic(file, toks[first].pos, 'banned_include', 'include! source loading is not supported');
        addRef(current, segs, file, toks[first].pos, test, { ...extra, mention: toks[j]?.t === '!' });
        i = j - 1;
      }
      // Paths in the same macro tokens also resolve through those use items.
      // The policy loop reads a macro-token import once, through its copy in the local scope.
      if (local) for (const ref of references.slice(before)) if (ref.scope === current) { references.push({ ...ref, scope: local }); delete ref.macroUse; }
    };
    const walk = (start, stop, current, dir, testContext, fields = false) => {
      let structBody = false, fieldDepth = 0;
      let pendingTest = false;
      let pendingNoTest = false;
      let conditionalBinding = false;
      let macroExport = false;
      let macroUse = false;
      let pathAttrs = [];
      let conditionalPath = false;
      const test = () => testContext || pendingTest;
      // Attributes apply to one item; a skipped macro body or invocation ends that item.
      const resetItem = () => { pendingTest = false; pendingNoTest = false; conditionalBinding = false; pathAttrs = []; conditionalPath = false; macroExport = false; macroUse = false; };
      for (let i = start; i < stop; i++) {
        const tok = toks[i].t;
        const prev = toks[i - 1]?.t;
        // Field attributes end at the field separator, not at the next semicolon.
        if (fields && ['<', '(', '['].includes(tok)) fieldDepth++;
        if (fields && ([')', ']'].includes(tok) || (tok === '>' && prev !== '-'))) fieldDepth--;
        if (fields && tok === ',' && fieldDepth === 0) resetItem();
        if (tok === '#' && (toks[i + 1]?.t === '[' || (toks[i + 1]?.t === '!' && toks[i + 2]?.t === '['))) {
          const open = toks[i + 1].t === '[' ? i + 1 : i + 2;
          const end = matching(open, '[', ']');
          const attr = toks.slice(open + 1, end);
          const compact = attr.filter(t => t.value === undefined).map(t => t.t).join('');
          if (compact === 'test' || isTestCfg(/^cfg\((.*)\)$/.exec(compact)?.[1])) {
            pendingTest = true;
            if (open === i + 2) testContext = true; // an inner #![cfg(test)] covers the rest of its module
          }
          if (compact === 'cfg(not(test))') pendingNoTest = true;
          const serdeToken = attr.some(t => t.t === 'serde');
          const attrName = attr.some((t, n) => t.t === 'serde' && attr[n + 1]?.t === '(') ? 'serde' : attr[0]?.t;
          if (['cfg', 'cfg_attr'].includes(attr[0]?.t)) {
            if (/\b(?:any|all)\(\)/.test(compact)) diagnostic(file, toks[i].pos, 'empty_cfg_predicate', 'empty any()/all() predicates are not supported');
            if (!pendingTest && (attr[0].t === 'cfg' || attr.slice(1).some(t => t.t === 'cfg'))) conditionalBinding = true;
          }
          if (attr.some(t => t.t === 'macro_use')) diagnostic(file, toks[i].pos, 'banned_macro_use', 'macro_use attributes are not supported');
          if (attr.some(t => t.t === 'macro_export')) diagnostic(file, toks[i].pos, 'banned_macro_export', 'macro_export attributes are not supported');
          if (attrName === 'macro_export' || (attrName === 'cfg_attr' && attr.some(t => t.t === 'macro_export'))) macroExport = true;
          if (attrName === 'macro_use') macroUse = true;
          for (let k = 0; k < attr.length; k++) {
            const value = attr[k];
            // The identifier STRING shares the literal tag, so only tokens with literal text count.
            if (value.t !== 'STRING' || typeof value.value !== 'string') continue;
            const key = attr[k - 2]?.t;
            const parents = [];
            for (let at = 0; at < k; at++) {
              if (attr[at].t === '(') parents.push(attr[at - 1]?.t);
              else if (attr[at].t === ')') parents.pop();
            }
            // A cfg_attr that also carries serde metadata still names a module path outside serde(...).
            const cfgOuter = attr[0]?.t === 'cfg_attr' && !parents.includes('serde');
            if (cfgOuter && serdeToken && key !== 'path') continue;
            if (parents.some(p => ['rename', 'rename_all', 'rename_all_fields'].includes(p))) continue;
            if (attr[k - 1]?.t === '=' && key === 'path' && (['path', 'cfg_attr'].includes(attrName) || cfgOuter)) {
              if (value.escaped) { diagnostic(file, value.pos, 'escaped_path_string', 'escaped module paths are not supported'); continue; }
              if (value.raw || !/^[A-Za-z0-9_-]+\.rs$/.test(value.value) || attrName !== 'path') {
                diagnostic(file, value.pos, 'banned_module_path', 'module paths must name a plain relative file in the same directory');
                continue;
              }
              conditionalPath ||= attrName === 'cfg_attr';
              pathAttrs.push(value.value);
              continue;
            }
            if (['doc', 'should_panic', 'must_use', 'deprecated'].includes(attrName) || (attr[k - 1]?.t === '=' && ['doc', 'must_use', 'deprecated', 'note', 'reason', 'expected', 'message', 'should_panic', 'rename', 'rename_all', 'rename_all_fields', 'alias', 'tag', 'content', 'expecting', 'borrow'].includes(key))) continue;
            // Only literal contents in a real attribute are examined. Comments and raw
            // documentation strings cannot mask an adjacent serde attribute.
            if (attrName === 'serde' && key === 'crate') {
              if (value.escaped || !/^(::)?[A-Za-z_][A-Za-z0-9_]*(::[A-Za-z_][A-Za-z0-9_]*)*$/.test(value.value)) diagnostic(file, value.pos, 'invalid_attribute_path', 'serde crate paths require a plain identifier path');
              else if (!value.value.startsWith('::')) addRef(current, value.value.split('::'), file, value.pos, test(), { namespace: 'module' });
              continue;
            }
            // serde from/try_from/into name a type: generic type text is read like bound text.
            const typeText = attrName === 'serde' && ['from', 'try_from', 'into'].includes(key) && !isIdent(value.value);
            const boundType = typeText || key === 'bound' || (attrName === 'serde' && attr.some(t => t.t === 'bound') && ['serialize', 'deserialize'].includes(key));
            const pathKey = attrName === 'serde' || ['with', 'deserialize_with', 'serialize_with', 'default', 'bound', 'remote', 'from', 'try_from', 'into'].includes(key);
            if (boundType && (value.escaped || value.value.includes('r#'))) {
              diagnostic(file, value.pos, 'invalid_bound_path', 'escaped or raw bound paths are not supported');
              continue;
            }
            if (pathKey && !boundType && !/^(::)?[A-Za-z_][A-Za-z0-9_]*(::[A-Za-z_][A-Za-z0-9_]*)*$/.test(value.value)) {
              diagnostic(file, value.pos, value.escaped ? 'escaped_path_string' : 'invalid_attribute_path', 'attribute paths require a plain identifier path without whitespace or comments');
              continue;
            }
            if (pathKey && value.escaped) {
              diagnostic(file, value.pos, 'escaped_path_string', 'escaped attribute paths are not supported');
              continue;
            }
            if (pathKey && value.value.startsWith('::')) {
              diagnostic(file, value.pos, 'absolute_attribute_path', 'use a plain crate:: attribute path');
              continue;
            }
            if (pathKey && isIdent(value.value)) {
              if (['from', 'try_from', 'into', 'remote'].includes(key) && PRELUDE_TYPES.has(value.value)) continue;
              addRef(current, [value.value], file, value.pos, test(), { attrBare: true, namespace: key === 'with' ? 'module' : ['from', 'try_from', 'into', 'remote'].includes(key) ? 'type' : 'value' });
              continue;
            }
            if (boundType && /(?:^|[^\p{ID_Continue}])::/u.test(value.value)) {
              diagnostic(file, value.pos, 'absolute_attribute_path', 'absolute bound paths are not supported');
              continue;
            }
            const parts = tokenize(stripRust(value.value));
            for (let n = 0; n < parts.length; n++) {
              if (!isIdent(parts[n].t) || parts[n + 1]?.t !== '::' || parts[n - 1]?.t === '::') continue;
              const segs = [parts[n].t];
              let j = n + 1;
              while (parts[j]?.t === '::' && isIdent(parts[j + 1]?.t)) { segs.push(parts[j + 1].t); j += 2; }
              addRef(current, segs, file, value.pos, test(), { attr: true, exact: boundType });
              n = j - 1;
            }
          }
          scanPaths(open + 1, end, current, test());
          i = end;
          continue;
        }
        if (tok === 'mod' && isIdent(toks[i + 1]?.t) && prev !== '::') {
          const name = toks[i + 1].t;
          const form = toks[i + 2]?.t;
          if (form !== '{' && form !== ';') continue;
          // An inner #![cfg(test)] in every possible target file, #[path] ones included, makes a test module.
          const plainTargets = !pathAttrs.length || conditionalPath ? [join(dir, name + '.rs'), join(dir, name, 'mod.rs')] : [];
          const fileTargets = form === ';' ? [...pathAttrs.map(p => resolve(current.module === scope.module ? dirname(file) : dir, p)), ...plainTargets].filter(existsSync) : [];
          const modTest = test() || (form === '{' && innerTest(toks, i + 3)) || (fileTargets.length > 0 && fileTargets.every(t => readableSource(t) && innerTest(tokensFor(t).toks, 0)));
          // An inline module in a lib.rs block is no top-level module, so its file modules are.
          const blockRoot = (current.module === root && current !== root) || !!current.module.blockRoot;
          const atRoot = current === root || (blockRoot && form === ';');
          const topLevel = atRoot && !modTest;
          if (topLevel || (atRoot && form === ';' && domainOf.has(name))) topModules.add(name);
          const owner = topLevel || (atRoot && form === ';' && domainOf.has(name)) ? name : current.owner;
          const child = makeScope(null, null, owner, modTest, join(dir, name));
          child.moduleParent = current.module;
          child.noTest = current.noTest || pendingNoTest;
          child.blockRoot = form === '{' && blockRoot;
          bind(current, name, { kind: 'module', value: child, test: modTest, conditional: conditionalBinding, file, pos: toks[i].pos });
          if (macroUse) macroCalls.push({ scope: current, owner: name, file, pos: toks[i].pos });
          macroUse = false;
          if (form === '{') {
            const end = matching(i + 2, '{', '}');
            const inlineDirs = pathAttrs.length ? pathAttrs.map(p => resolve(current.module === scope.module ? dirname(file) : dir, p)) : [join(dir, name)];
            if (conditionalPath) inlineDirs.push(join(dir, name));
            for (const inlineDir of new Set(inlineDirs)) walk(i + 3, end, child, inlineDir, test());
            i = end;
          } else {
            let targets = pathAttrs.length ? pathAttrs.map(p => resolve(current.module === scope.module ? dirname(file) : dir, p))
              : [join(dir, name + '.rs'), join(dir, name, 'mod.rs')].filter(existsSync);
            if (conditionalPath) targets.push(...[join(dir, name + '.rs'), join(dir, name, 'mod.rs')].filter(existsSync));
            if (!targets.length) targets.push(join(dir, name + '.rs'));
            for (const target of new Set(targets)) {
              // External #[path] follows its physical containing directory. Ordinary
              // foo.rs children live below foo/, and mod.rs children beside mod.rs.
              const childDir = pathAttrs.some(p => resolve(current.module === scope.module ? dirname(file) : dir, p) === target) ? dirname(target)
                : target.endsWith('/mod.rs') ? dirname(target) : target.replace(/\.rs$/, '');
              load(target, child, childDir, test());
            }
            i += 2;
          }
          pendingTest = false;
          pendingNoTest = false;
          conditionalBinding = false;
          pathAttrs = [];
          conditionalPath = false;
          continue;
        }
        if (tok === 'include' && toks[i + 1]?.t === '!') {
          diagnostic(file, toks[i].pos, 'banned_include', 'include! source loading is not supported');
        }
        if (tok === 'extern' && toks[i + 1]?.t === 'crate' && toks[i + 2]?.t === 'self' && toks[i + 3]?.t === 'as') {
          if (current === root) crateAliases.add(toks[i + 4]?.t);
          bind(current, toks[i + 4]?.t, { kind: 'module', value: root, test: test() });
          i += 4;
          continue;
        }
        if (tok === 'use' && prev !== '::' && prev !== '.') {
          const tree = parseUseTree(toks, i + 1);
          if (tree.paths.some(p => p.segs.includes('include'))) diagnostic(file, toks[i].pos, 'aliased_include', 'include imports require an explicit include! call');
          let visibility = i - 1;
          if (toks[visibility]?.t === ')') {
            while (visibility >= start && toks[visibility]?.t !== '(') visibility--;
            visibility--;
          }
          const publicUse = toks[visibility]?.t === 'pub';
          for (const { segs, alias } of tree.paths) {
            const ref = { scope: current, segs, file, pos: toks[i].pos, test: test(), noTest: current.noTest || pendingNoTest, isUse: true, publicUse };
            references.push(ref);
            if (segs.at(-1) === '*') current.globs.push(ref);
            else {
              const name = alias ?? (segs.at(-1) === 'self' ? segs.at(-2) : segs.at(-1));
              bind(current, name, { kind: 'import', ref, publicUse, conditional: conditionalBinding, file, pos: toks[i].pos, test: test() });
            }
          }
          i = tree.end - 1;
          continue;
        }
        if (tok === 'macro_rules' && toks[i + 1]?.t === '!' && isIdent(toks[i + 2]?.t)) {
          const name = toks[i + 2].t;
          bind(current, name, { kind: 'item', owner: current.owner, valueOnly: true, macroOnly: true, test: test() });
          if (macroExport) exportedMacros.set(name, current.owner);
          macroExport = false;
          const open = toks[i + 3]?.t;
          if (['(', '[', '{'].includes(open)) {
            const end = matching(i + 3, open, { '(': ')', '[': ']', '{': '}' }[open]);
            const body = toks.slice(i + 4, end);
            const generated = [];
            for (let k = 0; k < body.length; k++) {
              const afterRepeat = ['*', '+', '?'].includes(body[k - 1]?.t) && (body[k - 2]?.t === ')' || body[k - 3]?.t === ')');
              if (afterRepeat && body[k].t === '::') diagnostic(file, body[k].pos, 'banned_macro_metavariable_path', 'macro paths cannot start with a repetition group');
              // A `::` repetition separator (`$($c)::*`) joins metavariables into a path.
              if (body[k].t === '::' && body[k - 1]?.t === ')' && ['*', '+', '?'].includes(body[k + 1]?.t)) diagnostic(file, body[k].pos, 'banned_macro_metavariable_path', 'macro paths cannot be joined by a repetition separator');
              if (body[k].t === 'include' || (body[k].t === '$' && isIdent(body[k + 1]?.t) && body[k + 2]?.t === '!') || (afterRepeat && body[k].t === '!' && ['(', '[', '{'].includes(body[k + 1]?.t))) {
                diagnostic(file, body[k].pos, 'banned_macro_loader', 'macro bodies cannot name include or invoke a metavariable');
              }
              if (body[k].t === 'use') {
                for (const p of parseUseTree(toks, i + 4 + k + 1).paths) generated.push(p.segs.at(-1) === '*' ? '*' : p.alias ?? (p.segs.at(-1) === 'self' ? p.segs.at(-2) : p.segs.at(-1)));
                const endUse = body.findIndex((t, n) => n > k && t.t === ';');
                if (body.slice(k, endUse < 0 ? body.length : endUse).some((t, n, a) => t.t === '$' && a[n + 1]?.t !== 'crate')) diagnostic(file, body[k].pos, 'banned_macro_metavariable_path', 'macro use trees cannot contain metavariable segments');
              }
              if (body[k].t === '$' && isIdent(body[k + 1]?.t) && body[k + 1].t !== 'crate' &&
                  (body[k - 1]?.t === '::' || body[k + 2]?.t === '::' || body[k - 1]?.t === 'use')) {
                diagnostic(file, body[k].pos, 'banned_macro_metavariable_path', 'macro use/path tokens cannot contain metavariable segments');
              }
              if (['struct', 'enum', 'type', 'trait', 'fn', 'const', 'static', 'mod', 'union'].includes(body[k].t)) {
                const at = body[k].t === 'static' && body[k + 1]?.t === 'mut' ? k + 2 : k + 1;
                if (isIdent(body[at]?.t)) generated.push(body[at].t);
                else if (body[at]?.t === '$') generated.push('*');
              }
            }
            macroDefinitions.push({ name, module: current.module, owner: current.owner, file, pos: toks[i].pos, generated });
            scanPaths(i + 4, end, current, test(), { macroBody: true });
            i = end;
            resetItem();
            continue;
          }
        }
        if (isIdent(tok) && toks[i + 1]?.t === '!' && ['(', '[', '{'].includes(toks[i + 2]?.t)) {
          const open = toks[i + 2].t;
          const end = matching(i + 2, open, { '(': ')', '[': ']', '{': '}' }[open]);
          macroCalls.push({ scope: current, name: tok, file, pos: toks[i].pos });
          // Macro arguments never create lexical bindings, even if they resemble items.
          scanPaths(i + 3, end, current, test());
          i = end;
          resetItem();
          continue;
        }
        const itemName = tok === 'static' && toks[i + 1]?.t === 'mut' ? toks[i + 2]?.t : toks[i + 1]?.t;
        if (['struct', 'enum', 'type', 'trait', 'fn', 'const', 'static', 'union'].includes(tok) && isIdent(itemName) && prev !== "'" && prev !== '*') {
          if (tok === 'struct') structBody = true;
          // An enum glob brings in only its variants, so record them for glob lookup.
          let variants;
          if (tok === 'enum') {
            variants = [];
            let open = i + 2;
            while (open < stop && toks[open].t !== '{' && toks[open].t !== ';') open++;
            const close = toks[open]?.t === '{' ? matching(open, '{', '}') : open;
            for (let k = open + 1, expect = true; k < close; k++) {
              const t = toks[k].t;
              if (t === '#' && toks[k + 1]?.t === '[') { k = matching(k + 1, '[', ']'); continue; }
              if (['(', '{', '['].includes(t)) { k = matching(k, t, { '(': ')', '{': '}', '[': ']' }[t]); expect = false; continue; }
              if (t === ',') { expect = true; continue; }
              if (expect && isIdent(t)) variants.push(t);
              expect = false;
            }
          }
          bind(current, itemName, { kind: 'item', owner: current.owner, valueOnly: ['fn', 'const', 'static'].includes(tok), typeOnly: ['type', 'trait', 'enum', 'union'].includes(tok), conditional: conditionalBinding, file, pos: toks[i].pos, test: test(), variants });
        }
        if (tok === '::' && isIdent(toks[i + 1]?.t) && (!isIdent(prev) || ['mut', 'return', 'const', 'as', 'in'].includes(prev))) {
          const segs = ['::', toks[i + 1].t];
          let j = i + 2;
          while (toks[j]?.t === '::' && isIdent(toks[j + 1]?.t)) { segs.push(toks[j + 1].t); j += 2; }
          if (segs.at(-1) === 'include' && toks[j]?.t === '!') diagnostic(file, toks[i].pos, 'banned_include', 'include! source loading is not supported');
          addRef(current, segs, file, toks[i].pos, test());
          if (toks[j]?.t === '!' && ['(', '[', '{'].includes(toks[j + 1]?.t)) {
            const open = toks[j + 1].t;
            const end = matching(j + 1, open, { '(': ')', '[': ']', '{': '}' }[open]);
            scanPaths(j + 2, end, current, test());
            i = end;
            resetItem();
          } else i = j - 1;
          continue;
        }
        if (isIdent(tok) && !['mut', 'return', 'const', 'as', 'in'].includes(tok) && toks[i + 1]?.t === '::' && (prev !== '::' || !isIdent(toks[i - 2]?.t)) && (prev !== '.' || ['crate', 'self', 'super'].includes(tok)) && !(prev === 'in' && toks[i - 2]?.t === '(' && toks[i - 3]?.t === 'pub')) {
          const segs = prev === '::' ? ['::', tok] : [tok];
          let j = i + 1;
          while (toks[j]?.t === '::' && isIdent(toks[j + 1]?.t)) { segs.push(toks[j + 1].t); j += 2; }
          if (toks[j]?.t === '!' && segs.at(-1) === 'include') diagnostic(file, toks[i].pos, 'banned_include', 'include! source loading is not supported');
          if (toks[j]?.t === '!') macroCalls.push({ scope: current, name: segs.at(-1), file, pos: toks[i].pos });
          addRef(current, segs, file, toks[i].pos, test());
          if (toks[j]?.t === '!' && ['(', '[', '{'].includes(toks[j + 1]?.t)) {
            const open = toks[j + 1].t;
            const end = matching(j + 1, open, { '(': ')', '[': ']', '{': '}' }[open]);
            scanPaths(j + 2, end, current, test());
            i = end;
            resetItem();
          } else i = j - 1;
          continue;
        }
        if (isIdent(tok) && prev !== '.' && prev !== '::' && toks[i + 1]?.t !== ':' &&
            !['mod', 'fn', 'struct', 'enum', 'type', 'trait', 'const', 'static', 'union', 'let', 'as', 'extern', 'crate'].includes(prev)) {
          addRef(current, [tok], file, toks[i].pos, test(), { bare: true });
        }
        if (tok === '{') {
          const end = matching(i, '{', '}');
          const block = makeScope(current, current.module, current.owner, test(), dir);
          block.noTest = current.noTest || pendingNoTest;
          walk(i + 1, end, block, dir, test(), structBody);
          structBody = false;
          i = end;
          pendingTest = false;
          pendingNoTest = false;
          conditionalBinding = false;
          pathAttrs = [];
          conditionalPath = false;
        } else if (tok === ';') {
          structBody = false;
          pendingTest = false;
          pendingNoTest = false;
          conditionalBinding = false;
          pathAttrs = [];
          conditionalPath = false;
        }
      }
    };
    walk(0, toks.length, scope, directory, inheritedTest);
    activeFiles.delete(physical);
  };
  load(join(srcDir, 'lib.rs'), root, srcDir);
  // Fail closed: a source file that no module declaration reached was never checked.
  const sources = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.rs') ? [join(dir, e.name)] : []);
  for (const source of sources(srcDir)) if (!files.has(source)) diagnostics.push({ file: relative(crateDir, source), line: 1, code: 'unloaded_source', message: 'source file is not reached from lib.rs through a plain module declaration' });

  const unique = values => {
    const map = new Map();
    for (const v of values) {
      const key = v.kind === 'module' ? 'm' + v.value.id : 'i' + v.owner + ':' + !!v.valueOnly + ':' + !!v.typeOnly + ':' + !!v.macroOnly + ':' + !!v.external + ':' + !!v.externalModuleCandidate;
      const old = map.get(key);
      map.set(key, old?.variants && v.variants ? { ...v, variants: [...old.variants, ...v.variants] } : v);
    }
    return [...map.values()];
  };
  const terminal = owner => ({ kind: 'item', owner });
  const seenResolution = new Set();
  const inside = (consumer, owner) => {
    for (let module = consumer.module; module; module = module.moduleParent) if (module === owner.module) return true;
    return false;
  };
  const lookup = (scope, name, test, trail, lexical = true, namespace = 'any', consumer = scope) => {
    const key = `${scope.id}:${name}:${test}:${lexical}:${namespace}:${consumer.id}`;
    if (trail.has(key)) return [];
    if (++work > MAX_WORK) throw new Error('resolution_limit: boundary resolver work limit exceeded');
    const next = new Set(trail).add(key);
    const entries = (scope.bindings.get(name) ?? []).filter(e => (!e.test || test || (testHidden++, false)) && (!['type', 'module'].includes(namespace) || !e.valueOnly) && (e.kind !== 'import' || e.publicUse || inside(consumer, scope)));
    const explicit = unique(entries.flatMap(entry => {
      if (entry.kind === 'import') {
        const targets = resolvePath(entry.ref.segs, entry.ref.scope, test, next, 'any');
        // An import that names no local module is an external crate item, not a missing local one.
        if (!targets.length && !localRoot(entry.ref.segs, entry.ref.scope, test, next)) return [{ kind: 'item', owner: null, external: true }];
        return targets.filter(target => !(['type', 'module'].includes(namespace) && target.valueOnly));
      }
      return [entry];
    }));
    // A final identifier can name one item in each namespace. Do not let an
    // explicit value suppress a type that arrives through a glob, or vice versa.
    const matchingExplicit = explicit.filter(e => namespace === 'value' ? e.kind !== 'module' && !e.typeOnly && !e.macroOnly : namespace === 'module' ? e.kind === 'module' : true);
    if (matchingExplicit.length && namespace !== 'any' && (namespace !== 'type' || matchingExplicit.some(e => e.kind === 'module'))) return matchingExplicit;
    const found = [];
    for (const glob of scope.globs) {
      if ((glob.test && !test && ++testHidden) || (!glob.publicUse && !inside(consumer, scope))) continue;
      for (const target of resolvePath(glob.segs.slice(0, -1), glob.scope, test, next)) {
        // An external item reached through a glob of a local module depends on that module.
        if (target.kind === 'module') found.push(...lookup(target.value, name, test, next, false, namespace, consumer).map(f => f.external ? { ...terminal(target.value.owner), externalModuleCandidate: true } : f));
        else if (!target.variants || target.variants.includes(name)) found.push(target);
      }
    }
    if (found.length || explicit.length) return unique([...matchingExplicit, ...found, ...explicit.filter(e => e.external || e.externalModuleCandidate)]).filter(e => namespace === 'value' ? e.kind !== 'module' && !e.typeOnly && !e.macroOnly : namespace === 'module' ? e.kind === 'module' || e.external || e.externalModuleCandidate : true);
    return lexical && scope.parent ? lookup(scope.parent, name, test, next, true, namespace, consumer) : [];
  };
  // A path is local-rooted when its first segment names this crate or a binding in scope.
  const localRoot = (segs, scope, test, trail = new Set()) => ['crate', 'self', 'super'].includes(segs[0]) || crateAliases.has(segs[segs[0] === '::' ? 1 : 0]) ||
    lookup(scope, segs[0], test, trail, true, segs.length > 1 ? 'type' : 'any').length > 0;
  const resolvePath = (segments, scope, test, trail = new Set(), namespace = 'any') => {
    let segs = segments.slice();
    const absolute = segs[0] === '::';
    if (absolute) {
      segs.shift();
      if (!crateAliases.has(segs[0])) return [];
    }
    const crateAlias = crateAliases.has(segs[0]);
    let candidates;
    if (segs[0] === 'crate' || (absolute && crateAlias)) { candidates = [{ kind: 'module', value: root }]; segs.shift(); }
    else if (segs[0] === 'self' || segs[0] === 'super') candidates = [{ kind: 'module', value: scope.module }];
    else {
      const first = segs.shift();
      candidates = lookup(scope, first, test, trail, true, segs.length > 0 ? 'type' : namespace);
      if (!candidates.length && crateAlias) candidates = [{ kind: 'module', value: root }];
      // Unresolved bare names are external crates or type parameters, not root aliases.
    }
    for (let index = 0; index < segs.length; index++) {
      const name = segs[index];
      if (name === '*') break;
      candidates = unique(candidates.flatMap(candidate => {
        if (candidate.kind !== 'module') return [candidate]; // associated item keeps the defining owner
        const module = candidate.value;
        if (name === 'self') return [candidate];
        if (name === 'super') return module.moduleParent ? [{ kind: 'module', value: module.moduleParent }] : [];
        // An external item reached through a local module depends on that module.
        const found = lookup(module, name, test, trail, false, index < segs.length - 1 ? 'type' : namespace).map(f => f.external ? { ...terminal(module.owner), externalModuleCandidate: true } : f);
        // Unknown items in an explicit local module still belong to that module.
        return found.length ? found : namespace === 'exact' ? [] : [{ ...terminal(module.owner), unknown: true, module }];
      }));
    }
    return candidates;
  };
  const expandGlob = (module, test, consumer, visited = new Set()) => {
    if (visited.has(module.id)) return [];
    const next = new Set(visited).add(module.id);
    const all = module === root ? [] : [{ kind: 'module', value: module }];
    for (const name of module.bindings.keys()) {
      if (module === root && !(module.bindings.get(name) ?? []).some(e => e.kind === 'import')) continue;
      all.push(...lookup(module, name, test, new Set(), false, 'any', consumer));
    }
    for (const glob of module.globs) {
      if ((glob.test && !test && ++testHidden) || (!glob.publicUse && !inside(consumer, module))) continue;
      for (const target of resolvePath(glob.segs.slice(0, -1), glob.scope, test)) {
        if (target.kind === 'module') all.push(...expandGlob(target.value, test, consumer, next));
        else all.push(target);
      }
    }
    return unique(all);
  };
  for (const scope of scopes) {
    for (const [name, entries] of scope.bindings) {
      const conditional = entries.find(e => e.conditional);
      const lexicalGlobs = [];
      for (let at = scope; at; at = at.parent) lexicalGlobs.push(...at.globs);
      const globBinding = lexicalGlobs.some(glob => resolvePath(glob.segs.slice(0, -1), glob.scope, true).some(t => t.kind === 'module' && lookup(t.value, name, true, new Set(), false).length));
      let outerBinding = false;
      for (let parent = scope.parent; parent && !outerBinding; parent = parent.parent) outerBinding = parent.bindings.has(name);
      if (conditional && (outerBinding || globBinding || crateAliases.has(name) || entries.some(e => !e.conditional))) {
        diagnostic(conditional.file, conditional.pos, 'conditional_binding_shadow', `conditional binding ${name} can shadow a glob or crate alias`);
      }
    }
  }
  // A macro whose name is never invoked or mentioned cannot generate the item an import names.
  const mentioned = new Set([...macroCalls.map(c => c.name), ...references.filter(r => r.isUse || r.mention).flatMap(r => r.segs)]);
  for (const ref of references.filter(r => r.isUse || r.macroUse)) {
    const name = ref.segs.at(-1);
    const importTargets = unique((ref.test ? [true] : ref.noTest ? [false] : [false, true]).flatMap(view => resolvePath(ref.segs, ref.scope, view)));
    if (ref.segs.at(-1) === '*' && importTargets.some(t => t.kind === 'module' && macroDefinitions.some(d => d.generated.length && macroCalls.some(c => c.name === d.name && c.scope === t.value && (() => { for (let at = c.scope; at; at = at.moduleParent) if (at === d.module) return true; return false; })())))) {
      diagnostic(ref.file, ref.pos, 'banned_generated_item_import', 'globs cannot import from a module with macro-generated items');
    }
    for (const def of macroDefinitions) {
      if (mentioned.has(def.name) && importTargets.some(t => t.unknown && (() => { for (let at = t.module; at; at = at.moduleParent) if (at === def.module) return true; return false; })()) && (def.generated.includes(name) || def.generated.includes('*'))) diagnostic(ref.file, ref.pos, 'banned_generated_item_import', 'items defined by macro_rules cannot be imported or aliased');
    }
    const macroTarget = resolvePath(ref.segs, ref.scope, ref.test).some(t => t.macroOnly);
    if (ref.publicUse && macroTarget) {
      const localNeed = ref.segs.join('::') === 'need' && ref.scope.owner === 'seed' && relative(crateDir, ref.file).split('\\').join('/') === 'src/seed/follow/remove_core.rs' &&
        /^pub\(super\)\s+use\s+need\s*;/.test(cache.get(ref.file).src.slice(Math.max(0, ref.pos - 11)));
      if (!localNeed) diagnostic(ref.file, ref.pos, 'banned_macro_reexport', 'macro re-exports are not supported except the existing same-domain need helper');
    }
  }

  for (const call of macroCalls) {
    const owner = call.owner ?? exportedMacros.get(call.name);
    if (owner && domainOf.get(owner) !== domainOf.get(call.scope.owner)) diagnostic(call.file, call.pos, 'macro_export_cross_domain', `macro owner ${owner} differs from consumer ${call.scope.owner}`);
  }
  for (const ref of references) {
    const key = `${ref.scope.id}:${ref.segs.join('::')}:${ref.test}:${ref.file}:${ref.pos}`;
    if (seenResolution.has(key)) continue;
    seenResolution.add(key);
    // Production code is also compiled into test builds, where a test-only binding can shadow
    // what production resolution found. Resolve again as test code only when one was skipped.
    const owners = new Set();
    const hiddenBefore = testHidden;
    for (const view of ref.test ? [true] : ref.noTest ? [false] : [false, true]) {
      const first = view === ref.test;
      if (!first && hiddenBefore === testHidden) break;
      let targets = resolvePath(ref.segs, ref.scope, view, new Set(), ref.exact ? 'exact' : ref.namespace ?? 'any');
      if (first) {
        // A crate-root macro body is in scope in child modules, where super:: names a sibling module.
        if (ref.macroBody && ref.scope.module === root && ref.segs[0] === 'super') diagnostic(ref.file, ref.pos, 'banned_macro_domain_path', 'crate-root macro bodies cannot name super:: paths');
        if (ref.exact && !targets.length && localRoot(ref.segs, ref.scope, ref.test)) diagnostic(ref.file, ref.pos, 'unresolved_bound_path', 'bound paths must resolve exactly');
        if (ref.attrBare && !targets.length) diagnostic(ref.file, ref.pos, 'bare_attribute_path', `unresolved attribute path ${ref.segs[0]}`);
        if (ref.isUse && exportedMacros.has(ref.segs.at(-1)) && domainOf.get(exportedMacros.get(ref.segs.at(-1))) !== domainOf.get(ref.scope.owner)) diagnostic(ref.file, ref.pos, 'macro_export_cross_domain', 'imported macro crosses domains');
      }
      if (ref.bare) targets = targets.filter(target => target.kind !== 'module');
      if (ref.segs.at(-1) === '*') {
        // Root globs expose re-exported items, not every top-level module eagerly.
        // Expand chained glob bindings once per visited module and also check bare consumers.
        targets = targets.flatMap(target => target.kind === 'module' ? expandGlob(target.value, view, ref.scope) : [target]);
      }
      for (const target of new Map(unique(targets).map(t => [t.kind === 'module' ? t.value.owner : t.owner, t])).values()) {
        const to = target.kind === 'module' ? target.value.owner : target.owner;
        if (target.external || to === ref.scope.owner || (!first && owners.has(to))) continue;
        owners.add(to);
        // A crate-root macro body resolves at its call site, so any path to another domain is banned there.
        if (ref.macroBody && (['crate', '::'].includes(ref.segs[0]) || ref.scope.module === root) && domainOf.get(to) !== domainOf.get(ref.scope.owner)) diagnostic(ref.file, ref.pos, 'banned_macro_domain_path', 'macro_rules body names a path owned by another domain');
        edges.push({ from: ref.scope.owner, to, file: relative(crateDir, ref.file).split(/[\\/]/).join('/'),
          line: lineAt(cache.get(ref.file).src, ref.pos), test: view, item: ref.segs[0] === '::' ? '::' + ref.segs.slice(1).join('::') : ref.segs.join('::') });
      }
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
  const baselineRows = readTsv(join(dataDir, 'baseline.tsv'));
  if (!domainRows || !allowRows) return null;
  // A short row (a missing tab) would map a module to `undefined` and silently drop its edges.
  for (const [file, rows] of [['domains.tsv', domainRows], ['allowlist.tsv', allowRows]]) {
    const bad = rows.find((r) => r.length !== 2 || r.some((c) => c.trim() === ''));
    if (bad) return { error: `${DATA_REL}/${file}: every row needs exactly two tab-separated fields, got ${JSON.stringify(bad.join('\t'))}` };
  }
  const domainOf = new Map([[ROOT_MODULE, CORE]]);
  for (const [module, domain] of domainRows) domainOf.set(module, domain);
  const allowed = new Set(allowRows.map(([from, to]) => `${from}\t${to}`));
  const policy = [];
  if (allowed.size !== allowRows.length) policy.push('duplicate_allowance: allowlist.tsv contains duplicate rows');
  if (allowRows.length > 685) policy.push('allowance_cap: allowlist.tsv exceeds the frozen 685-row ceiling');
  if (!baselineRows) policy.push('missing_baseline: baseline.tsv is required');
  else {
    const baseline = new Set(baselineRows.map(([from, to]) => `${from}\t${to}`));
    if (baselineRows.some(row => row.length !== 2 || row.some(cell => !cell.trim())) || baseline.size !== baselineRows.length || baselineRows.length > 685) {
      policy.push('invalid_baseline: baseline.tsv must contain unique two-field rows within the frozen ceiling');
    }
    for (const pair of allowed) if (!baseline.has(pair)) policy.push(`outside_baseline: ${pair.replaceAll('\t', ' -> ')}`);
  }
  const appendix = join(root, 'docs/designs/RUST_STORE_CRATE_BOUNDARIES.md');
  if (existsSync(appendix)) {
    const text = readFileSync(appendix, 'utf8').split(/## Appendix A[^\n]*\n/)[1] ?? '';
    const pairs = [...text.matchAll(/^\| `([^`]+)` \| `([^`]+)` \|/gm)].map(m => `${m[1]}\t${m[2]}`);
    const docs = new Set(pairs);
    if (docs.size !== pairs.length) policy.push('duplicate_appendix: Appendix A contains duplicate owner pairs');
    if (docs.size !== allowed.size || [...docs].some(pair => !allowed.has(pair))) policy.push('appendix_mismatch: Appendix A must equal allowlist.tsv');
  }
  return { domainOf, allowed, policy };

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
  const used = new Set(crossDomainEdges(analysis, data.domainOf).map(e => `${e.from}\t${e.to}`));
  for (const pair of data.allowed) if (!used.has(pair)) data.policy.push(`unused_allowance: ${pair.replaceAll('\t', ' -> ')}`);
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

export function selfTest(fixtures = join(dirname(SCRIPT), 'store-boundaries', 'fixtures')) {
  let failed = 0;
  const run = (name) =>
    spawnSync(process.execPath, [SCRIPT, '--root', join(fixtures, name)], { encoding: 'utf8', env: { ...process.env, GBRAIN_GUARD_ROOT: '' } });
  const good = run('good');
  if (good.status !== 0) {
    failed++;
    process.stdout.write(`FAIL  good fixture should pass (exit ${good.status})\n${good.stdout}${good.stderr}`);
  } else process.stdout.write('ok    good fixture passes\n');
  const badNames = readdirSync(fixtures).filter((n) => n.startsWith('bad')).sort();
  if (!badNames.length) {
    process.stdout.write('FAIL  self-test needs at least one bad fixture\n');
    failed++;
  }
  for (const name of badNames) {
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
    if (!want.length || bad.status !== 1 || missing.length || extra.length) {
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
  if (args.mode === 'self-test') return process.argv.includes('--root')
    ? selfTest(join(args.root, DATA_REL, 'fixtures')) : selfTest();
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
    // Rows from a tree with analysis errors or unmapped modules can be incomplete, so fail.
    for (const d of analysis.diagnostics ?? []) process.stderr.write(`FAIL  ${CRATE_REL}/${d.file}:${d.line} [${d.code}] ${d.message}\n`);
    if (unmapped.length) process.stderr.write(`unmapped top-level modules: ${unmapped.join(', ')}\n`);
    return analysis.diagnostics?.length || unmapped.length ? 1 : 0;
  }
  let status = 0;
  for (const message of data.policy) {
    status = 1;
    process.stdout.write(`FAIL  policy: ${message}\n`);
  }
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
        `Move the code into the domain that owns it or take its shared contract from core.\n` +
        `The allowance set may only shrink within ${DATA_REL}/baseline.tsv; update Appendix A when removing a pair.\n`,
    );
  }
  if (status === 0) {
    const edges = crossDomainEdges(analysis, data.domainOf);
    process.stdout.write(`ok: ${analysis.files.length} files, ${edges.length} cross-domain imports, all on the allowlist\n`);

  }
  return status;
}

// Set the exit code and let the event loop drain: process.exit() could cut a piped stdout short.
if (process.argv[1] && resolve(process.argv[1]) === SCRIPT) process.exitCode = main();
