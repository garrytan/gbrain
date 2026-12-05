#!/usr/bin/env bun
/**
 * Rust raw-reads guard (docs/ci-guards.md#rust-raw-reads).
 *
 * A Rust brain refuses every raw-SQL entry point with `engine_capability_missing` (`raw_sql`): the members classed
 * `raw_sql` in src/core/rust-engine/members/*.ts plus the helpers that forward to them (`scopedRawRead`,
 * `executeRawJsonb`). The raw-SQL ratchet (check-engine-raw-sql-ratchet.ts) accepts a raised row with any note, so a new
 * raw read on a path every brain runs (`gbrain sources add`, get, search, query) passed it and broke Rust brains.
 *
 * This guard looks only at the Rust-served surface (SURFACE below: the operation layer, search, and the
 * sources/sync/import/serve/init pipeline) and fails on every call to a raw entry point there, unless
 *   (a) the enclosing function keeps a Rust brain off the call: its code (comments stripped, strings kept) names a capability test (servesRawSql, requireRawSql,
 *       lacksRawSql, hasCapability; a rethrow of the refusal is not one; a comment that names one is not), or an engine-kind test covers the call (kindGuarded:
 *       `engine.kind` / `ctx.engine.kind` / a variable set from it, compared with 'postgres', 'pglite' or 'rust', in the branch
 *       a Rust brain does not take or in an early return before the call; `config.kind === 'string'`, `ref.kind` and a test
 *       after the call guard nothing), or tests that a typed Rust member is present (`typeof engine.<member> === 'function'`, member not classed raw_sql), or
 *   (b) scripts/rust-raw-reads-baseline.tsv has an exemption row, `path<TAB>function<TAB>callee<TAB>count<TAB>kind<TAB>c1<TAB>user_visible<TAB>reason`.
 * Row kinds: refusal-handled (reason cites `file:line` of the capability handling, checked), sql-only (reason cites
 * `file:line` of the engine-kind test that keeps Rust out, checked), refuse-ok (free reason why Rust may refuse),
 * known-gap (Rust refuses a path it should serve; the reason names the effect; the row leaves with a typed member).
 * Every row also says, as yes or no, whether `c1` reaches the call (C1 = `gbrain init --rust`, then import, search, query,
 * get, remember and recall over the CLI and an MCP stdio serve, default config and single source) and whether the call is
 * `user_visible` (a normal user command on a non-managed brain reaches it; no for operator, maintenance, webhook and
 * metrics paths). A c1=yes row cites the call chain as src/path.ts:LINE. A known-gap reason names the refusal the user sees
 * (`engine_capability_missing`, reason `raw_sql`) and says so where a caller rewrites it (another message, an empty or
 * wrong answer, a crash).
 * Stale rows (call gone or fewer calls), unknown kinds and empty or placeholder reasons fail. Imports are not followed:
 * nearly every module is reachable from every command, so reachability separates nothing; SURFACE is the boundary.
 * `--print` lists the sites. Seam: GBRAIN_GUARD_ROOT (fixture tree root).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { isEngineFile } from './check-engine-raw-sql-ratchet.ts';
import { tsFiles } from './lib/count-ratchet.ts';

const ROOT = process.env.GBRAIN_GUARD_ROOT ?? join(import.meta.dir, '..');
const BASELINE = 'scripts/rust-raw-reads-baseline.tsv';
const ANCHOR = 'docs/ci-guards.md#rust-raw-reads';
/** Files a Rust brain runs on its default request path. Engine files (isEngineFile) never count. */
export const SURFACE = [
  /^src\/core\/(ops|search)\//, /^src\/core\/operations\.ts$/, /^src\/mcp\//,
  /^src\/commands\/(sources|sync|import|search|query|get|serve|init)[^/]*\.ts$/,
  /^src\/core\/(page|sync|import|duplicate-import|source|search)[^/]*\.ts$/,
  // The projection-status cache every page read consults. The rest of src/core/page-state/ and src/core/persistence/ joins
  // in its own commit with every row classified (trunk lead ruling rawread-silent-A).
  /^src\/core\/page-state\/projection-status\.ts$/,
];
const KINDS = new Set(['refusal-handled', 'sql-only', 'refuse-ok', 'known-gap']);
const EXTRA_ENTRIES = ['executeRawJsonb', 'scopedRawRead'];
/** Forwarders: the helper's own body calls the entry point on behalf of its callers, who are the counted sites. */
const FORWARDERS = new Set(['src/core/ops/scoped-raw-read.ts']);
/** A test that keeps a Rust brain off the call. Matched on comment-stripped code only (blankComments). A rethrow (rethrowCapabilityRefusal) passes the refusal to the user, so it is no answer. An engine-kind test is judged on the syntax tree (kindGuarded), not by this pattern. */
const CAP_TEST = /servesRawSql|requireRawSql|lacksRawSql|hasCapability|nullUnlessCapabilityRefusal|'raw_sql'/;
/** A cited line that handles a refusal: a capability test, an engine-kind test, or a catch / rejection handler that answers without the read. */
const HANDLED = new RegExp(CAP_TEST.source + "|\\b(?:engine|eng)\\.kind\\s*[!=]==?\\s*'(?:postgres|pglite|rust)'|catch|\\.then\\(");
const PLACEHOLDER = /^(baseline|todo|tbd|fixme|legacy|n\/a|none|existing|grandfathered|pre-existing|raw sql)\b/i;

/** The raw-SQL entry points: every member the Rust member table classes `raw_sql`, plus the forwarding helpers. */
export function rawEntries(root: string): Set<string> {
  const names = new Set(EXTRA_ENTRIES);
  const dir = join(root, 'src/core/rust-engine/members');
  for (const abs of tsFiles(dir)) for (const m of readFileSync(abs, 'utf8').matchAll(/^\s+(\w+): 'raw_sql'/gm)) names.add(m[1]);
  return names;
}

/** Members a Rust brain serves from its store: every member of the table not classed raw_sql (HELD_FOR_CALLERS is empty). */
function typedMembers(root: string, raw: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const abs of tsFiles(join(root, 'src/core/rust-engine/members'))) {
    for (const m of readFileSync(abs, 'utf8').matchAll(/^\s+(\w+): '(\w+)'/gm)) if (!raw.has(m[1])) out.add(m[1]);
  }
  return out;
}

export interface Site { file: string; line: number; fn: string; callee: string }

function calleeName(e: ts.Expression): string | null {
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isElementAccessExpression(e) && (ts.isStringLiteral(e.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(e.argumentExpression))) return e.argumentExpression.text;
  if (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) return calleeName(e.expression);
  return null;
}

/** The nearest named function around `node` (a callback belongs to the function that holds it), with its name. */
function namedFn(node: ts.Node): { fn: ts.Node | undefined; name: string } {
  for (let n: ts.Node | undefined = node; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return { fn: n, name: n.name.getText() };
    const p = n.parent;
    if (ts.isFunctionLike(n) && p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && ts.isIdentifier(p.name)) return { fn: n, name: p.name.text };
  }
  return { fn: undefined, name: '<top>' };
}

const ENGINE_KINDS = new Set(['postgres', 'pglite', 'rust']);

function unwrap(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) e = e.expression;
  return e;
}

/** `engine`, `eng`, `ctx.engine`, `this.engine`: an expression whose last name is `engine` or `eng`. */
function isEngineExpr(e: ts.Expression): boolean {
  const x = unwrap(e);
  return (ts.isIdentifier(x) && (x.text === 'engine' || x.text === 'eng')) || (ts.isPropertyAccessExpression(x) && (x.name.text === 'engine' || x.name.text === 'eng'));
}

/** The engine kind: `<engine>.kind`, or a variable the function set from it (`const kind = engine.kind`, `const { kind } = engine`). */
function isEngineKind(e: ts.Expression, kindVars: Set<string>): boolean {
  const x = unwrap(e);
  return (ts.isPropertyAccessExpression(x) && x.name.text === 'kind' && isEngineExpr(x.expression)) || (ts.isIdentifier(x) && kindVars.has(x.text));
}

function engineKindVars(fn: ts.Node): Set<string> {
  const vars = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.initializer) {
      if (ts.isIdentifier(n.name) && isEngineKind(n.initializer, vars)) vars.add(n.name.text);
      if (ts.isObjectBindingPattern(n.name) && isEngineExpr(n.initializer)) for (const el of n.name.elements) if (ts.isIdentifier(el.name) && (el.propertyName ?? el.name).getText() === 'kind') vars.add(el.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(fn);
  return vars;
}

/** What `cond` is when the engine kind is 'rust': true, false, or undefined when it does not depend on the engine kind alone. Only a comparison of the engine kind with 'postgres', 'pglite' or 'rust' counts. */
function underRust(cond: ts.Expression, kindVars: Set<string>): boolean | undefined {
  const c = unwrap(cond);
  if (ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken) {
    const v = underRust(c.operand, kindVars);
    return v === undefined ? undefined : !v;
  }
  if (!ts.isBinaryExpression(c)) return undefined;
  const op = c.operatorToken.kind;
  if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
    const l = underRust(c.left, kindVars);
    const r = underRust(c.right, kindVars);
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return l === false || r === false ? false : l === true && r === true ? true : undefined;
    return l === true || r === true ? true : l === false && r === false ? false : undefined;
  }
  const eq = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
  const ne = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
  if (!eq && !ne) return undefined;
  const [a, b] = [unwrap(c.left), unwrap(c.right)];
  const lit = ts.isStringLiteral(b) && isEngineKind(a, kindVars) ? b : ts.isStringLiteral(a) && isEngineKind(b, kindVars) ? a : null;
  if (!lit || !ENGINE_KINDS.has(lit.text)) return undefined;
  return eq ? lit.text === 'rust' : lit.text !== 'rust';
}

const ends = (s: ts.Statement): boolean => ts.isReturnStatement(s) || ts.isThrowStatement(s) || ts.isContinueStatement(s) || ts.isBreakStatement(s)
  || (ts.isBlock(s) && s.statements.length > 0 && ends(s.statements[s.statements.length - 1]));

/**
 * True when an engine-kind test keeps a Rust brain off `call`: the call sits in the branch of an `if`, a `?:`, or the right side of a
 * `&&` / `||` that a Rust brain does not take, or an earlier `if` in an enclosing block returns or throws for a Rust brain.
 * `config.kind`, `ref.kind` and the like, a kind compared with another literal, and a test that follows the call or leaves a Rust brain on the call's path guard nothing.
 */
function kindGuarded(call: ts.Node, fn: ts.Node): boolean {
  const kindVars = engineKindVars(fn);
  for (let n: ts.Node = call, p: ts.Node | undefined = call.parent; p && n !== fn; n = p, p = p.parent) {
    if (ts.isIfStatement(p)) {
      if (n === p.thenStatement && underRust(p.expression, kindVars) === false) return true;
      if (n === p.elseStatement && underRust(p.expression, kindVars) === true) return true;
    } else if (ts.isConditionalExpression(p)) {
      if (n === p.whenTrue && underRust(p.condition, kindVars) === false) return true;
      if (n === p.whenFalse && underRust(p.condition, kindVars) === true) return true;
    } else if (ts.isBinaryExpression(p) && n === p.right) {
      if (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && underRust(p.left, kindVars) === false) return true;
      if (p.operatorToken.kind === ts.SyntaxKind.BarBarToken && underRust(p.left, kindVars) === true) return true;
    }
    if (ts.isBlock(p) || ts.isSourceFile(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)) {
      for (const s of p.statements) {
        if (s === n) break;
        if (ts.isIfStatement(s) && ends(s.thenStatement) && underRust(s.expression, kindVars) === true) return true;
      }
    }
  }
  return false;
}

/** The source with every comment replaced by spaces (newlines kept, so offsets and line numbers hold). Strings and templates stay. */
export function blankComments(sf: ts.SourceFile): string {
  const text = sf.text;
  const out = text.split('');
  const blank = (pos: number) => {
    for (const c of [...(ts.getLeadingCommentRanges(text, pos) ?? []), ...(ts.getTrailingCommentRanges(text, pos) ?? [])]) for (let i = c.pos; i < c.end; i++) if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' ';
  };
  const walk = (n: ts.Node) => {
    if (ts.isJSDoc(n)) return;
    const kids = n.getChildren(sf);
    if (kids.length === 0) { blank(n.pos); return; }
    for (const k of kids) walk(k);
  };
  walk(sf);
  blank(sf.endOfFileToken.pos);
  return out.join('');
}

/** True when the function around a call names a capability test, tests an engine kind that covers the call, or tests that a typed Rust member is present. */
function answersRust(fn: ts.Node | undefined, sf: ts.SourceFile, typed: Set<string>, call: ts.Node, code: string): boolean {
  if (!fn) return false;
  const text = code.slice(fn.getStart(sf), fn.end);
  if (CAP_TEST.test(text) || kindGuarded(call, fn)) return true;
  // Presence tests of a member: typeof x.m === 'function', x.m?.(, 'm' in x, if (x.m), x.m ? a : b.
  const presence = /typeof\s+[\w.?!]+\.(\w+)\s*[!=]==?\s*'function'|\.(\w+)\?\.\(|['"](\w+)['"]\s+in\s|\bif\s*\(\s*!?[\w.?]+\.(\w+)\s*\)|[\w)]\.(\w+)\s+\?\s/g;
  for (const m of text.matchAll(presence)) if (typed.has(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5])) return true;
  return false;
}

export function scanFile(text: string, rel: string, entries: Set<string>, typed: Set<string>): { sites: Site[]; unguarded: Site[] } {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const sites: Site[] = [];
  const unguarded: Site[] = [];
  let code: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = calleeName(node.expression);
      if (callee !== null && entries.has(callee) && (ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression) || EXTRA_ENTRIES.includes(callee))) {
        const { fn, name } = namedFn(node);
        const site = { file: rel, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, fn: name, callee };
        sites.push(site);
        if (!answersRust(fn, sf, typed, node, (code ??= blankComments(sf)))) unguarded.push(site);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { sites, unguarded };
}

const keyOf = (s: Site): string => [s.file, s.fn, s.callee].join('\t');

export function scanTree(root: string): Site[] {
  const entries = rawEntries(root);
  const typed = typedMembers(root, entries);
  const out: Site[] = [];
  for (const abs of tsFiles(join(root, 'src'))) {
    const rel = relative(root, abs).replace(/\\/g, '/');
    if (isEngineFile(rel) || FORWARDERS.has(rel) || !SURFACE.some((re) => re.test(rel))) continue;
    out.push(...scanFile(readFileSync(abs, 'utf8'), rel, entries, typed).unguarded);
  }
  return out;
}

/** Whether `file:line` cited in a reason names a line that matches `re` (the claim the row makes). */
function citeHolds(root: string, reason: string, re: RegExp): string | null {
  const m = /(src\/[\w./-]+\.ts):(\d+)/.exec(reason);
  if (!m) return 'the reason must cite the handling as src/path.ts:LINE';
  const p = join(root, m[1]);
  if (!existsSync(p)) return `${m[1]} does not exist`;
  const src = readFileSync(p, 'utf8');
  const lines = blankComments(ts.createSourceFile(m[1], src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)).split('\n');
  const near = lines.slice(Math.max(0, Number(m[2]) - 3), Number(m[2]) + 2).join('\n');
  return re.test(near) ? null : `${m[1]}:${m[2]} (+-2 lines) holds no ${re.source.slice(0, 60)}`;
}

export function run(root: string, argv: string[]): number {
  const sites = scanTree(root);
  if (argv.includes('--print')) {
    for (const s of sites) console.log(`${s.file}:${s.line}\t${s.fn}\t${s.callee}`);
    return 0;
  }
  const fails: string[] = [];
  const actual = new Map<string, Site[]>();
  for (const s of sites) actual.set(keyOf(s), [...(actual.get(keyOf(s)) ?? []), s]);
  const baselinePath = join(root, BASELINE);
  const allowed = new Map<string, number>();
  let gaps = 0;
  (existsSync(baselinePath) ? readFileSync(baselinePath, 'utf8') : '').split('\n').forEach((raw, i) => {
    if (raw.trim() === '' || raw.startsWith('#')) return;
    const cols = raw.split('\t');
    const [path, fn, callee, count, kind, c1, userVisible, reason = ''] = cols;
    const where = `${BASELINE}:${i + 1}`;
    const key = [path, fn, callee].join('\t');
    const found = actual.get(key)?.length ?? 0;
    if (cols.length !== 8 || !/^[1-9]\d*$/.test(count)) return void fails.push(`FAIL: ${where} malformed row: want path, function, callee, count, kind, c1, user_visible, reason (8 tab columns)`);
    if (!KINDS.has(kind)) return void fails.push(`FAIL: ${where} unknown kind ${JSON.stringify(kind)} (one of ${[...KINDS].join(', ')})`);
    const flagFails = ([['c1', c1], ['user_visible', userVisible]] as const)
      .filter(([, v]) => v !== 'yes' && v !== 'no').map(([name, v]) => `FAIL: ${where} ${name} must be yes or no, got ${JSON.stringify(v)}`);
    if (flagFails.length) return void fails.push(...flagFails);
    if (reason.trim().length < 30 || PLACEHOLDER.test(reason.trim())) return void fails.push(`FAIL: ${where} unexplained row: the reason must say why a Rust brain may refuse ${path} ${fn}()`);
    if (allowed.has(key)) return void fails.push(`FAIL: ${where} duplicate row for ${path} ${fn} ${callee}`);
    if (c1 === 'yes' && !/src\/[\w./-]+\.ts:\d+/.test(reason)) return void fails.push(`FAIL: ${where} c1=yes row must cite how C1 reaches the call as src/path.ts:LINE (and say what the user sees)`);
    if (kind === 'known-gap' && !/engine_capability_missing/.test(reason)) return void fails.push(`FAIL: ${where} known-gap reason must name the refusal the user sees (engine_capability_missing), and say where a caller rewrites it`);
    allowed.set(key, Number(count));
    if (kind === 'known-gap') gaps += Number(count);
    const bad = kind === 'refusal-handled' ? citeHolds(root, reason, HANDLED)
      : kind === 'sql-only' ? citeHolds(root, reason, /kind|postgres|pglite|isPostgres|getConnection/i) : null;
    if (bad) fails.push(`FAIL: ${where} reason does not hold: ${bad}`);
    if (found < Number(count)) fails.push(`FAIL: ${where} stale row: ${path} ${fn}() ${callee}: baseline ${count}, actual ${found}\n      Fix:  lower the row to ${found}${found === 0 ? ' (delete it)' : ''}; rows only fall`);
  });
  for (const [key, list] of actual) {
    for (const s of list.slice(allowed.get(key) ?? 0)) {
      fails.push(`FAIL: ${s.file}:${s.line} ${s.fn}() calls ${s.callee}, which a Rust brain refuses (engine_capability_missing raw_sql), on a Rust-served path\n`
        + '      Fix:  read through a typed BrainEngine member (SQL in src/core/engine-sql/<domain>.ts, Rust arm in src/core/rust-engine/store-members/), or test servesRawSql(engine) and answer a Rust brain without the call,\n'
        + `            or add a row to ${BASELINE} (kind refusal-handled | sql-only | refuse-ok) saying why a Rust brain may refuse it`);
    }
  }
  if (fails.length) {
    for (const f of fails) console.error(f);
    console.error(`Why:  a Rust brain refuses raw SQL, so every raw call on a Rust-served path needs a typed member or a written reason.\nSee:  ${ANCHOR}\ncheck-rust-raw-reads: ${fails.length} violation(s)`);
    return 1;
  }
  console.log(`check-rust-raw-reads: ok (${sites.length} raw call(s) on the Rust-served surface, explained by ${allowed.size} baseline row(s); ${gaps} known-gap)`);
  return 0;
}

if (import.meta.main) process.exit(run(ROOT, process.argv));
