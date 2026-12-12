#!/usr/bin/env bun
/**
 * Remote-flag read ratchet (docs/ci-guards.md#remote-flag-reads). This header
 * is its documentation; `bun run check:remote-flag-reads`, in `bun run verify`
 * (scripts/run-verify-parallel.sh), next to `check:remote-privacy-reads`.
 *
 * A local `gbrain <op> --as <member>` preview runs op handlers with
 * `ctx.remote === false`, so a read-visibility decision keyed on `ctx.remote`
 * leaks to the preview. Visibility is decided with `appliesHiddenCitationPolicy(ctx)`,
 * `worldOnlyFacts(...)` or `readerSourceScope(ctx)`. The reads of `ctx.remote`
 * that remain are write-trust, transport, or still-open read-visibility rows;
 * scripts/remote-flag-reads-baseline.tsv names each one and the list only
 * shrinks.
 *
 * Scope: every `.ts` file under src/ (src/core, src/cli, src/mcp, src/commands
 * and the rest) and under plugins/ (`.d.ts` excluded), so a new read anywhere in
 * the source fails, not only in an op.
 *
 * What counts, in code AND in comments and doc comments (a comment that still
 * says "keyed on ctx.remote" counts, so prose goes away with the read it
 * describes), one count per `remote` token:
 *   - `ctx.remote`, `ctx?.remote`, `opts.remote`, `opts?.remote`
 *     (regex `\b(?:ctx|opts)\??\.remote\b`);
 *   - any compared `remote` (`x.remote === ...`, `remote !== ...`; regex
 *     `\bremote\s*[!=]==`);
 *   - a `remote` compared from the other side (`false === c.remote`, `true !== remote`;
 *     regex `[!=]==\s*(?:[\w$]+\??\.)*remote\b`, not followed by `.`, `(` or `[`, so
 *     `s !== remote.sha` on a git remote object is not a read);
 *   - `isRemoteCaller(` (its calls and its definition), and a call spelled with
 *     whitespace, a comment or an optional call before the paren
 *     (`isRemoteCaller (ctx)`, `isRemoteCaller?.(ctx)`), found with the compiler API;
 *   - a destructured `remote` binding in code (`const { remote } = ctx`,
 *     `({ remote }: OperationContext) =>`, `{ remote: r }`), found with the
 *     TypeScript compiler API.
 *   - `ctx['remote']`, `ctx["remote"]`, `opts['remote']`, `ctx?.['remote']`
 *     (regex, at the `remote` token);
 *   - a computed destructured key (`const { ['remote']: r } = ctx`) and an
 *     assignment target (`({ remote: r } = ctx)`, `({ remote } = ctx)`);
 *   - `.remote`, `?.remote` and `['remote']` on a parameter or annotated
 *     variable whose type names an operation context (OperationContext,
 *     ForwardedOperationContext, any `...OpCtx`, an import alias of one, a local
 *     `type`/`interface` built on one, including `interface P extends OperationContext`,
 *     through Readonly/Partial/unions), and on
 *     the first parameter of an operation object's `handler`;
 *   - `isRemoteCaller` under another name: `import { isRemoteCaller as x }`,
 *     `export { isRemoteCaller as y }` (and a re-export of y elsewhere),
 *     `const { isRemoteCaller: q } = ...`, `const f = isRemoteCaller`: the
 *     aliasing site counts one, and so does every call of the alias in that or
 *     an importing file (an alias exported as `export const f = isRemoteCaller` or
 *     `const f = isRemoteCaller; export { f }` is followed into its importers); a bare reference (`guard(member, fn, isRemoteCaller)`)
 *     counts one too, and so does `isRemoteCaller.call(...)`, `.apply(...)` and
 *     `.bind(...)` (bare or through an alias).
 *   - a context-typed parameter is in scope in the whole function, so a later
 *     parameter's default value (`(c: OperationContext, r = c.remote) =>`) is a read.
 * An uncompared `reader.remote` is not counted. Limits of the syntactic scan
 * (no type checker): a flag read through `const c = ctx; c.remote`, through a
 * callback typed only by context (any callback other than `handler`), through a
 * computed key that is not a literal, or through a namespace import's alias
 * call (`ns.alias(`) is not seen.
 *
 * Keying: an occurrence belongs to its enclosing unit, named by the TypeScript
 * compiler API: an operation object (an object literal with a string `name` and
 * a `handler`) as `op:<name>`; a function or method as its name (class members
 * as `Class.member`); a function assigned to a variable or property as that
 * name; a top-level declaration as its name; anything else as `<module>`. A
 * doc comment is counted with the declaration that follows it. Rows carry no
 * line numbers.
 *
 * Baseline: scripts/remote-flag-reads-baseline.tsv, rows
 * `path<TAB>unit<TAB>count<TAB>class<TAB>note[<TAB>comments]`, byte-sorted by path then unit,
 * under the header lines `# ceiling: N` (every row) and `# ceiling-ops: M` (the
 * rows under src/core/ops/, src/core/verbs.ts and src/core/verbs/, the scope the
 * ratchet had before it covered all of src), and the scope-change lines
 * (below). Classes: WRITE-TRUST (the read gates a
 * write, so a preview may not widen it), TRANSPORT (the read is about the
 * transport: stdio versus HTTP, a recorded `remote` field, or a policy helper
 * choosing the credential grant ladder), COMMENT (every read of the unit sits
 * in a comment). OPEN (a read-visibility read still to be converted to the
 * helpers above) is only what the create path writes; the check fails it.
 *
 * Rules (every violation is reported, then one exit):
 *   1. a unit with more reads than its row (or no row)    -> FAIL (new read)
 *   2. a row whose count is now lower (or no reads at all) -> FAIL (stale; shrink it)
 *   3. the rows sum above the ceiling in the header       -> FAIL (the list grew)
 *   4. the ceiling is above the rows' sum                 -> FAIL (stale; lower it)
 *   5. a duplicate, malformed, unsorted or unknown-class row, or a missing
 *      or malformed ceiling                               -> FAIL
 *   6. rules 3 and 4 again for the ops and verbs rows against `ceiling-ops`,
 *      so that subtotal cannot grow while the whole total stays under its
 *      ceiling                                            -> FAIL
 *   7. comment reads and code reads are kept apart, for every class: a COMMENT
 *      row whose unit reads the flag in code; a WRITE-TRUST or TRANSPORT row
 *      whose unit reads it in comments only (it is COMMENT); a row whose unit
 *      has more code reads than the row allows, which is its count minus the
 *      optional sixth column `comments` (how many of the count sit in comments;
 *      left out when 0). So a comment read cannot be swapped for a code read in
 *      any row, and the allowance only goes down (rule 8). The other way
 *      round fails too: a row that allows more code reads than its unit has
 *      (a slot that went from code to a comment) is stale, so it cannot go back
 *      to code; --prune sets the column to count minus code reads.  -> FAIL
 *   8. history: in a git checkout, every version of the file is compared with
 *      the last version that existed before it (see "History" below). A
 *      version that raised either ceiling (an old file with no ceiling-ops
 *      counts its ceiling as the ops ceiling), added a row, raised a row's
 *      count or code allowance (count minus comments), or changed the class of a row (the only class changes are
 *      OPEN -> any class, and any class -> COMMENT, which rule 7 then checks),
 *      fails; so does a commit that deletes the file, a deleted working-tree
 *      file, a version that removes `# ceiling-ops:` once the file had it (a
 *      remove-then-re-add would pass for the one-time widening), and a checkout
 *      whose history cannot be read (a shallow clone). SCANNER_VERSION may
 *      never decrease across the history of this script, and this script is
 *      never deleted or renamed (in a commit or the working tree). Only a scope change
 *      may raise the whole ceiling and add rows; nothing ever raises
 *      ceiling-ops. A `# scope-change:` line that is neither the pinned sha nor
 *      a well-formed marker fails.                        -> FAIL
 *   9. a row with an empty note, the note TODO or GUESS, or
 *      the class OPEN                                     -> FAIL
 *
 * History (rule 8). The walk is `git log --first-parent --full-history -m
 * --reverse -- <baseline>`: first-parent, because a merge (or a squash) is ONE
 * change to the line it lands on, so the net change of a side branch is judged
 * and the order its commits were made in cannot hide anything (a merge that
 * puts an old, higher version back differs from its first parent and fails);
 * --full-history and -m so no commit that touches the file, merges included,
 * is simplified away. The last version that
 * existed is tracked across the walk, so deleting the file in one commit and
 * re-creating it with a higher ceiling in the next is compared with the file as
 * it was before the deletion (and the deletion itself fails). The working tree
 * is compared with HEAD's file, or with the last version that existed. Where
 * git cannot answer (a shallow clone: `git rev-parse --is-shallow-repository`
 * is true; a failing git command) the check FAILS and says how to fetch the
 * full history, because skipping it would let a rewritten history through. CI
 * jobs that run `bun run verify` therefore check out with `fetch-depth: 0`
 * and never follow it with a depth-limited fetch (that makes a full clone
 * shallow again). A fixture tree (GBRAIN_GUARD_ROOT that is not a git top
 * level) has no history to check.
 *
 * The script a step is judged with is its text as of the previous commit in the
 * walk (the one that gave the earlier baseline its bytes), not as of the first
 * parent of the commit that changes the baseline next, so a scanner version
 * lowered in one commit and restored in the next gets no marker.
 *
 * Scope change (the only way the whole ceiling or a row may rise). A commit that
 * widens what the scanner counts (new patterns, a wider scope) bumps
 * `SCANNER_VERSION` in this file and adds, in the same commit, one marker line
 * to the baseline per widening:
 *     # scope-change: scanner=<N> ceiling=<from>-><to> <reason>
 * The marker is matched by CONTENT, never by commit sha, so it survives a squash
 * merge (a squash is one step from the old file to the new, and a marker chain
 * covers several widenings in it). A marker is honoured only where, in the step
 * that adds it, (1) the SCANNER_VERSION of this file after the step is the
 * marker's `scanner` and above the version before the step (the highest this
 * script declared up to the previous baseline version) and above every
 * marker already in the file (several new markers need strictly rising
 * versions), (2) `from` is the ceiling before the step,
 * each next `from` is the previous `to`, and the last `to` is the ceiling after
 * it, and (3) `to` is above `from`. A marker that fails any of these excuses
 * nothing and is itself a violation. A committed marker line is never edited,
 * moved or removed (the file's `# scope-change:` lines may only grow at the end).
 * Rows may be added and raised only in such a step, and every row still has to
 * match the tree's reads, so the rise is exactly what the widened scanner
 * found. ceiling-ops never rises, with or without a marker. A bare
 * `# scope-change: <40-hex sha>` line excuses nothing (a sha named after the
 * fact is forgeable); the one sha pinned in this file is kept as a historical
 * note, any other fails. The one-time step that introduced ceiling-ops (the file
 * had none, the new one has it: the widening to all of src) is excused by its
 * shape, which no later version of the file can imitate.
 * What a marker cannot prove: that the rise IS only what the new scanner found.
 * Whoever edits this script and the baseline in one commit can still lie, so a
 * change to this script and its SCANNER_VERSION is reviewed as the code that
 * defines the guard.
 *
 * Modes (the only flags; any other flag fails, and no flag raises a ceiling):
 *   --prune            shrink the file: lower counts to the current reads and
 *                      drop rows with no reads; the ceilings become the new
 *                      sums. It REFUSES (exit 1, file untouched) when the tree
 *                      has a read the file does not allow, when the kept rows
 *                      sum above either ceiling, when a unit reads the flag in
 *                      code more often than its row allows (count minus
 *                      comments: a shrink never raises the code allowance),
 *                      or when the shrunk file would still fail the check.
 *   --write            the create path, only where no file exists: every unit
 *                      becomes a row classed OPEN with note TODO, which rule 9
 *                      fails until a person classes each row; rule 8 fails the created file where
 *                      its ceilings or rows rise over the last committed ones.
 *                      Where the file exists it refuses to overwrite it, and the
 *                      write itself is exclusive (a file another process created
 *                      since the check is refused, never truncated).
 *
 * Seam: GBRAIN_GUARD_ROOT (fixture tree root; baseline read from
 * <root>/scripts/remote-flag-reads-baseline.tsv).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import ts from 'typescript';

const ROOT = process.env.GBRAIN_GUARD_ROOT ?? join(import.meta.dir, '..');
export const BASELINE_REL = 'scripts/remote-flag-reads-baseline.tsv';
const ANCHOR = 'docs/ci-guards.md#remote-flag-reads';
export const CLASSES = new Set(['WRITE-TRUST', 'TRANSPORT', 'COMMENT', 'OPEN']);
/** The scanner's version. A scope-change marker names the version it was written for; the commit adding it must set this number to it. */
export const SCANNER_VERSION = 2;
const SCRIPT_REL = 'scripts/check-remote-flag-reads.ts';
/** The one commit that widened the scope to all of src before markers existed; a `# scope-change: <sha>` line is only honoured as a note when it names this sha. */
const PINNED_SCOPE_CHANGE = '3491526282f94143d00e83f36f03e5e3cd494634';
/** `# scope-change: scanner=<N> ceiling=<from>-><to> <reason>`: one marker per scanner widening, matched by content, never by commit sha. */
const MARKER_RE = /^# scope-change: scanner=(\d+) ceiling=(\d+)->(\d+) (\S.*)$/;
const OPS_SCOPE = (path: string): boolean => path.startsWith('src/core/ops/') || path === 'src/core/verbs.ts' || path.startsWith('src/core/verbs/');
/** Text patterns; each counts the position of its `remote` token (or of `isRemoteCaller`), so one token is one read. */
const READS: Array<{ re: RegExp; at: (m: RegExpMatchArray) => number }> = [
  { re: /\b(?:ctx|opts)\??\.remote\b/g, at: (m) => (m.index ?? 0) + m[0].length - 'remote'.length },
  { re: /\b(?:ctx|opts)(?:\?\.)?\[\s*(['"`])remote\1\s*\]/g, at: (m) => (m.index ?? 0) + m[0].indexOf('remote') },
  { re: /\bremote(?=\s*[!=]==)/g, at: (m) => m.index ?? 0 },
  { re: /[!=]==\s*(?:[\w$]+\??\.)*remote\b(?!\s*[.(\[]|\?\.)/g, at: (m) => (m.index ?? 0) + m[0].length - 'remote'.length },
  { re: /\bisRemoteCaller\(/g, at: (m) => m.index ?? 0 },
];
const FIX = 'decide read visibility with appliesHiddenCitationPolicy(ctx), worldOnlyFacts(...) or readerSourceScope(ctx), never with ctx.remote (a local `--as <member>` preview runs with ctx.remote === false)';

export interface UnitReads { path: string; unit: string; count: number; lines: number[]; codeLines: number[] }

// ---- scan -------------------------------------------------------------------

function tsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

interface Unit { start: number; end: number; name: string }

const isFn = (n: ts.Node | undefined): boolean => !!n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

function propName(name: ts.PropertyName | undefined, sf: ts.SourceFile): string | null {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name)) return name.text;
  return name.getText(sf);
}

/** The op name of an operation object literal: a string-literal `name` property next to a `handler`. */
function opName(obj: ts.ObjectLiteralExpression, sf: ts.SourceFile): string | null {
  let name: string | null = null;
  let hasHandler = false;
  for (const p of obj.properties) {
    const key = ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) ? propName(p.name, sf) : null;
    if (key === 'handler') hasHandler = true;
    if (key === 'name' && ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer)) name = p.initializer.text;
  }
  return hasHandler ? name : null;
}

/** Every named unit of a file with its full range (leading comments included). */
export function unitsOf(sf: ts.SourceFile): Unit[] {
  const units: Unit[] = [];
  const add = (node: ts.Node, name: string): void => { units.push({ start: node.getFullStart(), end: node.end, name }); };
  const visit = (n: ts.Node): void => {
    const top = n.parent === sf;
    if (top) {
      if (ts.isFunctionDeclaration(n) && n.name) add(n, n.name.text);
      else if (ts.isVariableStatement(n)) {
        const first = n.declarationList.declarations[0];
        add(n, first && ts.isIdentifier(first.name) ? first.name.text : '<module>');
      } else if ((ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n)) && n.name) add(n, n.name.text);
    }
    if (ts.isClassDeclaration(n) && n.name) {
      for (const m of n.members) {
        if (ts.isConstructorDeclaration(m)) add(m, `${n.name.text}.constructor`);
        else if (ts.isClassStaticBlockDeclaration(m)) add(m, `${n.name.text}.static`);
        else if (m.name) add(m, `${n.name.text}.${propName(m.name as ts.PropertyName, sf)}`);
      }
    } else if (ts.isFunctionDeclaration(n) && n.name && !top) add(n, n.name.text);
    else if (ts.isVariableDeclaration(n) && !top && n.parent.parent.parent !== sf && ts.isIdentifier(n.name) && isFn(n.initializer)) add(n, n.name.text);
    else if (ts.isPropertyAssignment(n) && isFn(n.initializer)) {
      const key = propName(n.name, sf);
      if (key && key !== 'handler') add(n, key);
    } else if (ts.isMethodDeclaration(n) && ts.isObjectLiteralExpression(n.parent)) {
      const key = propName(n.name, sf);
      if (key && key !== 'handler') add(n, key);
    } else if (ts.isObjectLiteralExpression(n)) {
      const op = opName(n, sf);
      if (op) add(n, `op:${op}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return units;
}

const isJsDoc = (n: ts.Node): boolean => n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode;

/** Whether `pos` sits in a comment: in a token's leading trivia, or inside a JSDoc node. */
export function inComment(sf: ts.SourceFile, pos: number): boolean {
  let node: ts.Node = sf;
  for (;;) {
    if (isJsDoc(node)) return true;
    const child = node.getChildren(sf).find((c) => c.getFullStart() <= pos && pos < c.end);
    if (!child) return node !== sf && pos < node.getStart(sf);
    if (!isJsDoc(child) && pos < child.getStart(sf)) return true;
    node = child;
  }
}

const RC = 'isRemoteCaller';
/** A type name that stands for an operation context: OperationContext, ForwardedOperationContext, OpCtx, ... */
const CONTEXT_TYPE = /(?:Operation|Op)(?:Context|Ctx)$/;

/** The string a property key or element argument spells, when it is a literal: `remote`, 'remote', "remote", `remote`, ['remote']. */
function literalKey(n: ts.Node | undefined): string | null {
  if (!n) return null;
  if (ts.isComputedPropertyName(n)) return literalKey(n.expression);
  return ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : null;
}
const keyIsRemote = (n: ts.Node | undefined): boolean => !!n && (ts.isComputedPropertyName(n) ? literalKey(n) === 'remote' && !ts.isIdentifier(n.expression) : (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === 'remote');

/** Whether an object literal is the target of a destructuring assignment (`({ remote: r } = ctx)`, `for ({ remote } of xs)`, a nested pattern). */
function isAssignTarget(n: ts.Node): boolean {
  const p = n.parent;
  if (!p) return false;
  if (ts.isBinaryExpression(p)) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === n;
  if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === n;
  if (ts.isPropertyAssignment(p)) return p.initializer === n && isAssignTarget(p.parent);
  if (ts.isArrayLiteralExpression(p)) return isAssignTarget(p);
  if (ts.isSpreadElement(p) || ts.isParenthesizedExpression(p)) return isAssignTarget(p);
  return false;
}

/** The context-type names a file can use: the standard ones, their import aliases, and local aliases or extensions of them. */
function contextTypes(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const mentions = (t: ts.Node | undefined): boolean => {
    let hit = false;
    const walk = (n: ts.Node): void => {
      if (ts.isTypeReferenceNode(n)) {
        const id = ts.isQualifiedName(n.typeName) ? n.typeName.right : n.typeName;
        if (CONTEXT_TYPE.test(id.text) || names.has(id.text)) hit = true;
      } else if (ts.isExpressionWithTypeArguments(n)) { // an interface's `extends` and a class's `implements`
        const id = ts.isPropertyAccessExpression(n.expression) ? n.expression.name : n.expression;
        if (ts.isIdentifier(id) && (CONTEXT_TYPE.test(id.text) || names.has(id.text))) hit = true;
      }
      ts.forEachChild(n, walk);
    };
    if (t) walk(t);
    return hit;
  };
  const decls: ts.Node[] = [];
  const collect = (n: ts.Node): void => {
    if (ts.isImportSpecifier(n) && CONTEXT_TYPE.test((n.propertyName ?? n.name).text)) names.add(n.name.text);
    else if (ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) decls.push(n);
    ts.forEachChild(n, collect);
  };
  collect(sf);
  for (let round = 0; round < 4; round++) {
    for (const d of decls) {
      if (ts.isTypeAliasDeclaration(d) && mentions(d.type)) names.add(d.name.text);
      else if (ts.isInterfaceDeclaration(d) && d.heritageClauses?.some((h) => h.types.some((t) => mentions(t)))) names.add(d.name.text);
    }
  }
  (names as Set<string> & { mentions?: (t: ts.Node | undefined) => boolean }).mentions = mentions;
  return names;
}

/**
 * Every position of a `remote` read that only the syntax tree can see:
 *   - a destructured binding or assignment target (`const { remote } = ctx`,
 *     `({ remote: r }: OperationContext) =>`, `{ ['remote']: r }`, `({ remote } = ctx)`);
 *   - `.remote`, `?.remote` and `['remote']` on an identifier declared with an operation-context type
 *     (a parameter or a variable annotated OperationContext, an import alias of it, a local alias or
 *     extension of it) and on the first parameter of an operation's `handler`;
 *   - `isRemoteCaller` reached under another name: `import { isRemoteCaller as x }`,
 *     `export { isRemoteCaller as y }` (also through a re-export in another file, by exported name),
 *     `const { isRemoteCaller: q } = ...`, `const f = isRemoteCaller`, and every call of or bare
 *     reference to such a name, or a bare reference to `isRemoteCaller` itself (`xs.filter(isRemoteCaller)`).
 */
function astReads(sf: ts.SourceFile, aliasExports: ReadonlySet<string>): { positions: number[]; exported: Set<string> } {
  const out: number[] = [];
  const exported = new Set<string>();
  const types = contextTypes(sf);
  const mentions = (types as Set<string> & { mentions?: (t: ts.Node | undefined) => boolean }).mentions!;
  const aliases = new Set<string>();
  const typed: Array<{ name: string; scope: ts.Node }> = [];

  // pass 1: aliases and typed names
  const declare = (n: ts.Node): void => {
    if (ts.isImportSpecifier(n)) {
      const imported = (n.propertyName ?? n.name).text;
      if (imported === RC && n.name.text !== RC) { aliases.add(n.name.text); out.push((n.propertyName ?? n.name).getStart(sf)); }
      else if (aliasExports.has(imported)) aliases.add(n.name.text);
    } else if (ts.isExportSpecifier(n)) {
      const from = (n.propertyName ?? n.name).text;
      if (from === RC && n.name.text !== RC) { exported.add(n.name.text); out.push((n.propertyName ?? n.name).getStart(sf)); }
      else if (from !== RC && (aliases.has(from) || aliasExports.has(from))) exported.add(n.name.text); // `export { a as b }` and the same-name `export { a }`
    } else if (ts.isBindingElement(n) && n.propertyName && literalKey(n.propertyName) === RC && ts.isIdentifier(n.name) && n.name.text !== RC) {
      aliases.add(n.name.text); out.push(n.propertyName.getStart(sf));
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isIdentifier(n.initializer) && (n.initializer.text === RC || aliases.has(n.initializer.text))) {
      aliases.add(n.name.text);
      // `export const f = isRemoteCaller` (also `export let f = ..., g = 1`): importers see it under its own name
      const list = n.parent;
      if (ts.isVariableDeclarationList(list) && ts.isVariableStatement(list.parent) && list.parent.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) exported.add(n.name.text);
    }
    if (ts.isParameter(n) && ts.isIdentifier(n.name) && (n.parent as ts.FunctionLikeDeclaration).body && mentions(n.type)) typed.push({ name: n.name.text, scope: n.parent }); // the whole function: a later parameter's default value reads it too
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && mentions(n.type)) {
      let scope: ts.Node = n.parent;
      while (scope.parent && !ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isModuleBlock(scope)) scope = scope.parent;
      typed.push({ name: n.name.text, scope });
    }
    if (ts.isObjectLiteralExpression(n) && opName(n, sf) !== null) {
      for (const p of n.properties) {
        const fn = ts.isPropertyAssignment(p) && propName(p.name, sf) === 'handler' && isFn(p.initializer) ? (p.initializer as ts.ArrowFunction | ts.FunctionExpression)
          : ts.isMethodDeclaration(p) && propName(p.name, sf) === 'handler' ? p : undefined;
        const first = fn?.parameters[0];
        if (fn?.body && first && ts.isIdentifier(first.name)) typed.push({ name: first.name.text, scope: fn });
      }
    }
    ts.forEachChild(n, declare);
  };
  // alias declarations can follow their use in source order (hoisting), so run the declaration pass until it stops growing
  let size = -1;
  for (let round = 0; round < 3 && size !== aliases.size + exported.size; round++) { size = aliases.size + exported.size; out.length = 0; typed.length = 0; declare(sf); }

  // pass 2: reads
  const visit = (n: ts.Node): void => {
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && keyIsRemote(n.propertyName ?? n.name)) out.push((n.propertyName ?? n.name).getStart(sf));
    else if (ts.isObjectLiteralExpression(n) && isAssignTarget(n)) {
      for (const p of n.properties) {
        if (ts.isShorthandPropertyAssignment(p) && p.name.text === 'remote') out.push(p.name.getStart(sf));
        else if (ts.isPropertyAssignment(p) && keyIsRemote(p.name)) out.push(p.name.getStart(sf));
      }
    } else if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.name.text === 'remote' && typed.some((t) => t.name === (n.expression as ts.Identifier).text && t.scope.pos <= n.pos && n.end <= t.scope.end)) {
      out.push(n.name.getStart(sf));
    } else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === 'remote') {
      const id = n.expression;
      if (ts.isIdentifier(id) && (id.text === 'ctx' || id.text === 'opts' || typed.some((t) => t.name === id.text && t.scope.pos <= n.pos && n.end <= t.scope.end))) out.push(n.argumentExpression.getStart(sf) + 1);
    } else if (ts.isIdentifier(n) && (aliases.has(n.text) || n.text === RC) && isValueUse(n)) {
      out.push(n.getStart(sf)); // a direct call is counted by the textual scan too, at the same position (positions are a set), so `isRemoteCaller (ctx)` and `isRemoteCaller?.(ctx)` count once
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { positions: out, exported };
}

/** Whether an identifier is a use of a value, not a declaration, an import/export specifier, or a key. */
function isValueUse(id: ts.Identifier): boolean {
  const p = id.parent;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
  if (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isParameter(p)) return p.name !== id;
  if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p)) return false;
  if (ts.isVariableDeclaration(p)) return p.name !== id;
  if (ts.isBindingElement(p)) return p.name !== id && p.propertyName !== id;
  if (ts.isPropertyAssignment(p)) return p.name !== id;
  if (ts.isPropertyAccessExpression(p)) return p.name === id || (p.expression === id && ['call', 'apply', 'bind'].includes(p.name.text)); // isRemoteCaller.call(null, ctx) is a use of the function
  return true;
}

export function scanSource(path: string, text: string, aliasExports: ReadonlySet<string> = new Set()): UnitReads[] {
  const aliasMentioned = [...aliasExports].some((a) => text.includes(a));
  if (!/remote|RemoteCaller/.test(text) && !aliasMentioned) return [];
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const positions = new Set<number>();
  for (const { re, at } of READS) for (const m of text.matchAll(re)) positions.add(at(m));
  for (const pos of astReads(sf, aliasExports).positions) positions.add(pos);
  if (!positions.size) return [];
  const units = unitsOf(sf).sort((a, b) => (a.end - a.start) - (b.end - b.start));
  const out = new Map<string, UnitReads>();
  for (const pos of [...positions].sort((a, b) => a - b)) {
    const unit = units.find((u) => u.start <= pos && pos < u.end)?.name ?? '<module>';
    const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
    const hit = out.get(unit) ?? { path, unit, count: 0, lines: [], codeLines: [] };
    hit.count++;
    hit.lines.push(line);
    if (!inComment(sf, pos)) hit.codeLines.push(line);
    out.set(unit, hit);
  }
  return [...out.values()];
}

function scopeFiles(root: string): string[] {
  return [...tsFiles(join(root, 'src')), ...tsFiles(join(root, 'plugins'))];
}

/** The names under which a file exports `isRemoteCaller` (or an alias of it), across the whole scope, until no new one appears. */
function aliasExportsOf(files: Array<{ path: string; text: string }>): Set<string> {
  const names = new Set<string>();
  for (let round = 0; round < 5; round++) {
    const before = names.size;
    for (const f of files) {
      if (!f.text.includes(RC) && ![...names].some((n) => f.text.includes(n))) continue;
      const sf = ts.createSourceFile(f.path, f.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      for (const n of astReads(sf, names).exported) names.add(n);
    }
    if (names.size === before) break;
  }
  return names;
}

export function scanTree(root: string): UnitReads[] {
  const files = scopeFiles(root).map((abs) => ({ path: relative(root, abs).replace(/\\/g, '/'), text: readFileSync(abs, 'utf8') }));
  const aliasExports = aliasExportsOf(files);
  return files.flatMap((f) => scanSource(f.path, f.text, aliasExports));
}

// ---- baseline ---------------------------------------------------------------

export interface Row { lineNo: number; raw: string; path: string; unit: string; count: number; cls: string; note: string; comments: number; problem: string | null }
export interface Baseline {
  ceiling: number | null; ceilingProblem: string | null;
  ceilingOps: number | null; ceilingOpsProblem: string | null;
  scopeChange: string | null; scopeChangeProblem: string | null;
  /** Every `# scope-change:` line in file order (the legacy sha line and the content markers), raw. */
  scopeLines: string[];
  markers: Marker[]; markerProblems: string[];
  rows: Row[];
}
export interface Marker { raw: string; lineNo: number; index: number; scanner: number; from: number; to: number }

const byteCompare = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const keyOf = (path: string, unit: string): string => `${path}\t${unit}`;

export function parseBaseline(text: string): Baseline {
  let ceiling: number | null = null;
  let ceilingProblem: string | null = "missing the header line '# ceiling: <N>'";
  let ceilingOps: number | null = null;
  let ceilingOpsProblem: string | null = "missing the header line '# ceiling-ops: <N>'";
  let scopeChange: string | null = null;
  let scopeChangeProblem: string | null = null;
  const scopeLines: string[] = [];
  const markers: Marker[] = [];
  const markerProblems: string[] = [];
  const rows: Row[] = [];
  text.split('\n').forEach((raw, i) => {
    if (raw.trim() === '') return;
    if (raw.startsWith('#')) {
      const m = /^#\s*ceiling:\s*(\S*)\s*$/.exec(raw);
      if (m) {
        if (/^\d+$/.test(m[1]) && ceiling === null) { ceiling = Number(m[1]); ceilingProblem = null; }
        else ceilingProblem = ceiling === null ? `ceiling '${m[1]}' is not a non-negative integer` : 'more than one ceiling line';
      }
      const o = /^#\s*ceiling-ops:\s*(\S*)\s*$/.exec(raw);
      if (o) {
        if (/^\d+$/.test(o[1]) && ceilingOps === null) { ceilingOps = Number(o[1]); ceilingOpsProblem = null; }
        else ceilingOpsProblem = ceilingOps === null ? `ceiling-ops '${o[1]}' is not a non-negative integer` : 'more than one ceiling-ops line';
      }
      const sc = /^#\s*scope-change:\s*(\S*)\s*$/.exec(raw);
      if (sc) {
        scopeLines.push(raw);
        if (scopeChange !== null || scopeChangeProblem) scopeChangeProblem = 'more than one scope-change line (one entry only)';
        else if (!/^[0-9a-f]{40}$/.test(sc[1])) scopeChangeProblem = `scope-change '${sc[1]}' is not a full 40-hex commit sha`;
        else if (sc[1] !== PINNED_SCOPE_CHANGE) scopeChangeProblem = `scope-change '${sc[1]}' is not the one commit pinned in the script (a commit sha named in the file excuses nothing; a scope change is a content marker, see the script header)`;
        else scopeChange = sc[1];
      } else if (/^#\s*scope-change:/.test(raw)) {
        scopeLines.push(raw);
        const mk = MARKER_RE.exec(raw);
        if (mk) markers.push({ raw, lineNo: i + 1, index: scopeLines.length - 1, scanner: Number(mk[1]), from: Number(mk[2]), to: Number(mk[3]) });
        else markerProblems.push(`line ${i + 1}: '${raw}' is neither the pinned legacy sha nor '# scope-change: scanner=<N> ceiling=<from>-><to> <reason>'`);
      }
      return;
    }
    const [path = '', unit = '', count = '', cls = '', note = '', comments = '', ...extra] = raw.split('\t');
    const hasComments = raw.split('\t').length > 5;
    const problem = !path || !unit || !count || !cls || extra.length ? "use 'path<TAB>unit<TAB>count<TAB>class<TAB>note[<TAB>comments]'"
      : !/^[1-9]\d*$/.test(count) ? `count '${count}' is not a positive integer`
      : !CLASSES.has(cls) ? `unknown class '${cls}' (one of ${[...CLASSES].join(', ')})`
      : hasComments && !(/^[1-9]\d*$/.test(comments) && Number(comments) <= Number(count)) ? `comments column '${comments}' is not an integer from 1 to the count ${count} (leave the column out when no read of the unit sits in a comment)`
      : null;
    rows.push({ lineNo: i + 1, raw, path, unit, count: Number(count) || 0, cls, note, comments: hasComments ? Number(comments) || 0 : 0, problem });
  });
  return { ceiling, ceilingProblem, ceilingOps, ceilingOpsProblem, scopeChange, scopeChangeProblem, scopeLines, markers, markerProblems, rows };
}

export function renderBaseline(ceiling: number, rows: Array<{ path: string; unit: string; count: number; cls: string; note: string; comments?: number }>, scopeLines: string[] = []): string {
  const sorted = [...rows].sort((a, b) => byteCompare(keyOf(a.path, a.unit), keyOf(b.path, b.unit)));
  const ops = rows.filter((r) => OPS_SCOPE(r.path)).reduce((s, r) => s + r.count, 0);
  return [
    '# Remote flag read ratchet baseline (docs/ci-guards.md#remote-flag-reads).',
    '# Enforced by scripts/check-remote-flag-reads.ts via `bun run check:remote-flag-reads` (in verify).',
    '# Counts every caller-flag read in src/ and plugins/ (`ctx.remote`, `ctx?.remote`, `opts.remote`, a compared `remote ===`/`!==`, a destructured `{ remote }`, `ctx[\'remote\']`, `.remote` on an operation-context typed parameter, `isRemoteCaller(` and its aliases), code and comments, per (path, enclosing unit).',
    '# Rows: path<TAB>unit<TAB>count<TAB>class<TAB>note[<TAB>comments], byte-sorted by path then unit. comments = how many of the count sit in comments (left out when 0); the rest are code reads, and a row never allows more code reads than count minus comments.',
    '#   class  WRITE-TRUST | TRANSPORT | COMMENT | OPEN (an open read-visibility row, to be converted; see the script header); every row names its reason',
    '# The list only shrinks: the rows may not sum above the ceiling, and the ceiling may only be lowered.',
    '# ceiling-ops pins the rows under src/core/ops/ and src/core/verbs the same way, on its own.',
    '# Never raise a ceiling or a count or add a row; the check fails any commit that does, except a scope change: a commit that widens the scanner (SCANNER_VERSION) and adds one marker line below.',
    '# A marker is `# scope-change: scanner=<N> ceiling=<from>-><to> <reason>`, matched by content and never edited or removed once committed.',
    ...scopeLines,
    `# ceiling: ${ceiling}`,
    `# ceiling-ops: ${ops}`,
    ...sorted.map((r) => [r.path, r.unit, r.count, r.cls, r.note, ...(r.comments ? [r.comments] : [])].join('\t')),
    '',
  ].join('\n');
}

// ---- evaluation -------------------------------------------------------------

export interface Evaluation { violations: string[]; total: number; opsTotal: number; baseline: Baseline; hits: UnitReads[] }

// ---- history ----------------------------------------------------------------

interface GitResult { ok: boolean; out: string; err: string }

function git(root: string, args: string[]): GitResult {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? '', err: (r.stderr ?? '').trim() || (r.error ? String(r.error.message) : '') };
}

/** Thrown when git cannot answer; the history check turns it into one failure (it never skips). */
class HistoryError extends Error {}

function gitOut(root: string, args: string[]): string {
  const r = git(root, args);
  if (!r.ok) throw new HistoryError(`git ${args.join(' ')} failed: ${r.err || 'no output'}`);
  return r.out;
}

/** The text of `path` at `rev`, or null where the commit has no such file. Any other git failure throws. */
function blobAt(root: string, rev: string, path: string): string | null {
  const tree = gitOut(root, ['ls-tree', '--name-only', rev, '--', path]);
  return tree.trim() === '' ? null : gitOut(root, ['show', `${rev}:${path}`]);
}

/** The SCANNER_VERSION a script text declares; 0 for no script (or none declared). */
export function scannerVersionOf(script: string | null): number {
  const m = script === null ? null : /^export const SCANNER_VERSION = (\d+);/m.exec(script);
  return m ? Number(m[1]) : 0;
}

/** The two ceilings of a file; an old file with no ceiling-ops pinned only the ops and verbs scope, so its ceiling is that one too. */
function ceilingsOf(text: string): { all: number; ops: number } {
  const b = parseBaseline(text);
  const all = b.ceiling ?? Number.POSITIVE_INFINITY;
  return { all, ops: b.ceilingOps ?? (/^#\s*ceiling-ops:/m.test(text) ? Number.POSITIVE_INFINITY : all) };
}

/**
 * Class changes of an existing row: an OPEN row may be classed, and any row may
 * become COMMENT (rule 7 then proves every read of its unit sits in a comment).
 * Nothing else: a COMMENT row never turns into a live class, and WRITE-TRUST
 * and TRANSPORT never swap, so a read cannot be re-labelled to escape review.
 */
const CLASS_STEPS_ALLOWED = (from: string, to: string): boolean => (from === 'OPEN' && to !== 'OPEN') || (to === 'COMMENT' && from !== 'COMMENT');
const classFix = `a row keeps its class: only an OPEN row may be classed, and any row may become COMMENT (rule 7 then proves its reads sit in comments); a COMMENT row that gained a live read needs the read converted: ${FIX}`;

/**
 * One step of the allowlist's history, `before` (the last committed version)
 * to `after`. Returns every rule-8 violation of the step: a row that is new or
 * counted higher, a row whose class changed, a ceiling that rose, and an
 * edited or removed scope-change marker. A scope change (see the header)
 * excuses the rises of the whole ceiling and of rows, never `ceiling-ops`.
 */
function step(before: string, after: string, scripts: { floor: number; after: string | null }, where: string): string[] {
  const was = parseBaseline(before);
  const now = parseBaseline(after);
  const a = ceilingsOf(before);
  const b = ceilingsOf(after);
  const out: string[] = [];

  const kept = was.scopeLines.every((line, i) => now.scopeLines[i] === line);
  if (!kept) out.push(`FAIL: ${BASELINE_REL}:1 a scope-change marker was edited or removed in ${where}\n      Fix:  a committed '# scope-change:' line never changes and is never deleted; restore it`);

  // A scope change: new markers that chain from the old ceiling to the new one, each for a scanner version this very step introduced.
  const fresh = kept ? now.markers.filter((m) => m.index >= was.scopeLines.length) : [];
  const problems: string[] = [];
  // The highest version the script declared up to the previous baseline version (scannerFloorAt), never a missing script's 0.
  const svBefore = scripts.floor;
  const svAfter = scannerVersionOf(scripts.after);
  let from = a.all;
  // Marker versions strictly rise across the file: a new one is above the script before the step and above every marker already committed.
  const markerMax = Math.max(0, ...was.markers.map((m) => m.scanner));
  let floor = Math.max(svBefore, markerMax);
  fresh.forEach((m, i) => {
    if (m.to <= m.from) problems.push(`the scope-change marker on line ${m.lineNo} raises nothing (ceiling ${m.from}->${m.to})`);
    if (m.scanner <= floor) {
      problems.push(i === 0
        ? (m.scanner <= svBefore
          ? `the scope-change marker added in ${where} needs the scanner to be widened in the same commit: it names scanner=${m.scanner}, and ${SCRIPT_REL} was already at SCANNER_VERSION ${svBefore} before it`
          : `the scope-change marker added in ${where} names scanner=${m.scanner}, at or below the scanner version ${markerMax} an earlier marker already names (marker versions strictly rise)`)
        : `more than one new scope-change marker names scanner version ${m.scanner} in ${where}; each marker needs its own, higher, scanner version`);
    }
    if (m.from !== from) problems.push(`the scope-change marker on line ${m.lineNo} starts from ceiling ${m.from}, but the ceiling before it was ${from} in ${where}`);
    from = m.to;
    floor = Math.max(floor, m.scanner);
  });
  if (fresh.length && svAfter !== floor) {
    problems.push(`the scope-change marker added in ${where} needs the scanner to be widened in the same commit: ${SCRIPT_REL} must set SCANNER_VERSION to ${floor} (it says ${svAfter})`);
  }
  if (fresh.length && from !== b.all) problems.push(`the scope-change marker says ceiling ${fresh[0].from}->${from} but the ceiling went ${a.all}->${b.all} in ${where}`);
  for (const p of problems) out.push(`FAIL: ${BASELINE_REL}:1 ${p}\n      Fix:  a scope change adds one marker per scanner widening, naming the exact ceilings, in the commit that raises SCANNER_VERSION in ${SCRIPT_REL}`);

  // The one-time widening to all of src (round 19) turned a file with no ceiling-ops into one with it; that step may raise the whole ceiling and add rows.
  const hadOps = /^#\s*ceiling-ops:/m.test(before);
  const hasOps = /^#\s*ceiling-ops:/m.test(after);
  // Once a version of the file has ceiling-ops it never loses it: removing it in one commit and re-adding it in the next would reach the excuse below.
  if (hadOps && !hasOps) out.push(`FAIL: ${BASELINE_REL}:1 removed '# ceiling-ops:' in ${where}\n      Fix:  the ceiling-ops header is never removed once the file has it (a later re-add would pass for the one-time widening to all of src); restore it`);
  const widening = !hadOps && hasOps;
  const excused = widening || (fresh.length > 0 && problems.length === 0);

  const rows = new Map(was.rows.filter((r) => !r.problem).map((r) => [keyOf(r.path, r.unit), r]));
  for (const r of now.rows) {
    if (r.problem) continue;
    const prior = rows.get(keyOf(r.path, r.unit));
    if (prior === undefined) {
      if (!excused) out.push(`FAIL: ${BASELINE_REL}:${r.lineNo} a new row ${r.path} ${r.unit} (${r.count}) appeared in ${where}\n      Fix:  the allowlist never gains a key; convert the read instead: ${FIX}`);
      continue;
    }
    if (r.count > prior.count && !excused) out.push(`FAIL: ${BASELINE_REL}:${r.lineNo} the row ${r.path} ${r.unit} rose from ${prior.count} to ${r.count} in ${where}\n      Fix:  a row only goes down; convert the read instead: ${FIX}`);
    if (r.count <= prior.count && r.count - r.comments > prior.count - prior.comments && !excused) {
      out.push(`FAIL: ${BASELINE_REL}:${r.lineNo} the row ${r.path} ${r.unit} allows more code reads (from ${prior.count - prior.comments} to ${r.count - r.comments}) in ${where}\n      Fix:  a row's code allowance (count minus comments) only goes down, so a comment read cannot be turned into a code read; keep or raise the comments column`);
    }
    if (r.cls !== prior.cls && !CLASS_STEPS_ALLOWED(prior.cls, r.cls)) {
      out.push(`FAIL: ${BASELINE_REL}:${r.lineNo} the row ${r.path} ${r.unit} changed class from ${prior.cls} to ${r.cls} in ${where}\n      Fix:  ${classFix}`);
    }
  }
  if (b.all > a.all && !excused) out.push(`FAIL: ${BASELINE_REL}:1 the ceiling rose from ${a.all} to ${b.all} in ${where}\n      Fix:  a ceiling only goes down; only a scope change (a '# scope-change:' marker in the commit that widens the scanner) may raise it`);
  if (b.ops > a.ops) out.push(`FAIL: ${BASELINE_REL}:1 the ceiling-ops rose from ${a.ops} to ${b.ops} in ${where}\n      Fix:  ceiling-ops only goes down; no commit may raise it`);
  return out;
}

/** The script's versions along the first-parent history (null where a commit deleted or renamed it), oldest first. */
interface ScriptStep { sha: string; version: number | null }
function scriptHistory(root: string): ScriptStep[] {
  return [...new Set(gitOut(root, ['log', '--first-parent', '--full-history', '-m', '--reverse', '--format=%H', '--', SCRIPT_REL]).split('\n').filter(Boolean))]
    .map((sha) => { const text = blobAt(root, sha, SCRIPT_REL); return { sha, version: text === null ? null : scannerVersionOf(text) }; });
}

/**
 * The highest SCANNER_VERSION the script declared at or before `rev` on the first-parent line: the version a step that
 * starts from `rev` is judged against. A commit that deleted, renamed or lowered the script never lowers it, so restoring the
 * script at the same version with a marker is no widening.
 */
function scannerFloorAt(root: string, history: ScriptStep[], order: Map<string, number>, rev: string): number {
  const at = order.get(gitOut(root, ['rev-parse', '--verify', `${rev}^{commit}`]).trim());
  if (at === undefined) throw new HistoryError(`commit ${rev} is not on the first-parent line of HEAD`);
  let max = 0;
  for (const s of history) {
    const i = order.get(s.sha);
    if (i !== undefined && i <= at && s.version !== null) max = Math.max(max, s.version);
  }
  return max;
}

/**
 * SCANNER_VERSION never goes down across the history of the script itself: a
 * commit that lowers it (and a later one that restores it) would hand the
 * restoring commit a marker the version before it never allowed. The script is
 * never deleted or renamed either, in a commit or in the working tree: a step
 * whose script is missing would start from no version at all. Same walk as the
 * allowlist's (first parent, merges kept), then the working tree.
 */
function scannerVersionViolations(root: string, history: ScriptStep[]): string[] {
  const out: string[] = [];
  let last: number | null = null;
  for (const { sha, version } of history) {
    if (version === null) {
      if (last !== null) out.push(`FAIL: ${SCRIPT_REL}:1 commit ${sha} deleted or renamed ${SCRIPT_REL}\n      Fix:  the scanner script is never deleted or renamed (the next marker step would start from no scanner version); restore it at its path`);
      continue;
    }
    if (last !== null && version < last) out.push(`FAIL: ${SCRIPT_REL}:1 SCANNER_VERSION decreased from ${last} to ${version} in commit ${sha}\n      Fix:  the scanner version only goes up (a marker is honoured only above the version before it); restore the number`);
    last = version;
  }
  const disk = join(root, SCRIPT_REL);
  const head = blobAt(root, 'HEAD', SCRIPT_REL);
  if (head !== null && !existsSync(disk)) {
    out.push(`FAIL: ${SCRIPT_REL}:1 the working tree deleted or renamed ${SCRIPT_REL}\n      Fix:  git checkout ${SCRIPT_REL}`);
  } else if (head !== null) {
    const now = scannerVersionOf(readFileSync(disk, 'utf8'));
    if (now < scannerVersionOf(head)) out.push(`FAIL: ${SCRIPT_REL}:1 SCANNER_VERSION decreased from ${scannerVersionOf(head)} to ${now} in the working tree\n      Fix:  the scanner version only goes up; restore the number`);
  }
  return out;
}

const unreadable = (why: string): string => `FAIL: ${BASELINE_REL}:1 history cannot be read: ${why}\n      Fix:  fetch the full history before running this check (git fetch --unshallow; in GitHub Actions use actions/checkout with fetch-depth: 0, and do not follow it with a depth-limited fetch)`;

/**
 * Rule 8. Walks the first-parent history of the allowlist (every commit on the
 * checked-out line whose file differs from its first parent, oldest first) and
 * then the working tree. It tracks the last version that existed: a commit that
 * deletes the file fails, and every later version is judged against that last
 * one, so deleting the file and re-creating it with a higher ceiling is the
 * same rise as editing it. First parent, because a merge counts as one change
 * to the line it lands on, whatever order the merged branch committed in.
 * Outside a git checkout whose top level is the guarded root (a fixture tree),
 * there is no history to check. In a checkout whose history cannot be read (a
 * shallow clone, a git failure) it fails closed rather than skipping.
 */
export function historyViolations(root: string, text: string | null): string[] {
  const top = git(root, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return existsSync(join(root, '.git')) ? [unreadable(`git could not open the checkout (${top.err || 'no answer'})`)] : [];
  if (realpathSync(top.out.trim()) !== realpathSync(root)) return [];
  try {
    if (!git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok) return [];
    if (gitOut(root, ['rev-parse', '--is-shallow-repository']).trim() === 'true') {
      return [unreadable('this is a shallow clone, so the commits before its cut-off are missing and a deleted, re-created or raised allowlist could hide there')];
    }
    const out: string[] = [];
    const history = scriptHistory(root);
    const order = new Map(gitOut(root, ['rev-list', '--first-parent', '--reverse', 'HEAD']).split('\n').filter(Boolean).map((sha, i) => [sha, i] as const));
    let prior: string | null = null;
    // The commit that gave `prior` its bytes: the script a step starts from is the script as of that commit, not as of the first parent of the commit that changes the file next.
    let priorSha: string | null = null;
    for (const sha of new Set(gitOut(root, ['log', '--first-parent', '--full-history', '-m', '--reverse', '--format=%H', '--', BASELINE_REL]).split('\n').filter(Boolean))) {
      const after = blobAt(root, sha, BASELINE_REL);
      if (after === null) {
        if (prior !== null) out.push(`FAIL: ${BASELINE_REL}:1 commit ${sha} deleted ${BASELINE_REL}\n      Fix:  the allowlist is never deleted (a later copy would escape the comparison with its past); restore it`);
        continue;
      }
      if (prior !== null && priorSha !== null) {
        out.push(...step(prior, after, { floor: scannerFloorAt(root, history, order, priorSha), after: blobAt(root, sha, SCRIPT_REL) }, `commit ${sha}`));
      }
      prior = after;
      priorSha = sha;
    }
    const head = blobAt(root, 'HEAD', BASELINE_REL) ?? prior;
    if (head !== null && text === null) out.push(`FAIL: ${BASELINE_REL}:1 the working tree deleted ${BASELINE_REL}\n      Fix:  git checkout ${BASELINE_REL}`);
    else if (head !== null && text !== null && head !== text) {
      const disk = join(root, SCRIPT_REL);
      out.push(...step(head, text, { floor: scannerFloorAt(root, history, order, priorSha ?? 'HEAD'), after: existsSync(disk) ? readFileSync(disk, 'utf8') : null }, 'the working tree'));
    }
    out.push(...scannerVersionViolations(root, history));
    return out;
  } catch (e) {
    if (e instanceof HistoryError) return [unreadable(e.message)];
    throw e;
  }
}

export function evaluate(root: string, baselineText: string | null): Evaluation {
  const baseline = parseBaseline(baselineText ?? '');
  const hits = scanTree(root);
  const violations: string[] = [];
  const listed = new Map<string, Row>();
  let total = 0;
  let opsTotal = 0;
  let prev: string | null = null;

  if (baselineText === null) violations.push(`FAIL: ${BASELINE_REL}:1 baseline file missing\n      Fix:  git checkout ${BASELINE_REL}`);
  else {
    if (baseline.ceilingProblem) violations.push(`FAIL: ${BASELINE_REL}:1 ${baseline.ceilingProblem}\n      Fix:  the header carries '# ceiling: <N>', the pinned sum of the rows`);
    if (baseline.ceilingOpsProblem) violations.push(`FAIL: ${BASELINE_REL}:1 ${baseline.ceilingOpsProblem}\n      Fix:  the header carries '# ceiling-ops: <N>', the pinned sum of the src/core/ops and src/core/verbs rows`);
    if (baseline.scopeChangeProblem) violations.push(`FAIL: ${BASELINE_REL}:1 ${baseline.scopeChangeProblem}\n      Fix:  name only the one commit that widened the ratchet's scope`);
    for (const problem of baseline.markerProblems) violations.push(`FAIL: ${BASELINE_REL}:1 malformed scope-change line, ${problem}\n      Fix:  a scope change is '# scope-change: scanner=<N> ceiling=<from>-><to> <reason>' (see the script header); correct or remove the line`);
  }

  for (const row of baseline.rows) {
    const where = `${BASELINE_REL}:${row.lineNo}`;
    if (row.problem) {
      violations.push(`FAIL: ${where} malformed row '${row.raw.replace(/\t/g, ' ')}'\n      Fix:  ${row.problem}`);
      continue;
    }
    const key = keyOf(row.path, row.unit);
    if (listed.has(key)) {
      violations.push(`FAIL: ${where} duplicate row '${key.replace(/\t/g, ' ')}'\n      Fix:  merge the two rows into one (or: bun scripts/check-remote-flag-reads.ts --prune)`);
      continue;
    }
    if (prev !== null && byteCompare(prev, key) >= 0) {
      violations.push(`FAIL: ${where} row '${key.replace(/\t/g, ' ')}' is out of byte order\n      Fix:  sort the rows by path then unit (or: bun scripts/check-remote-flag-reads.ts --prune)`);
    }
    prev = key;
    if (['', 'TODO', 'GUESS'].includes(row.note.trim())) {
      violations.push(`FAIL: ${where} row '${key.replace(/\t/g, ' ')}' has no reason (note '${row.note}')\n      Fix:  give the row a one-line reason for its class, or convert the read`);
    }
    if (row.cls === 'OPEN') {
      violations.push(`FAIL: ${where} row '${key.replace(/\t/g, ' ')}' is OPEN: an open read-visibility read\n      Fix:  ${FIX}; or, where the read gates a write, is about the transport or sits in a comment, class it WRITE-TRUST, TRANSPORT or COMMENT with its reason`);
    }
    listed.set(key, row);
    total += row.count;
    if (OPS_SCOPE(row.path)) opsTotal += row.count;
  }

  const found = new Map(hits.map((h) => [keyOf(h.path, h.unit), h]));
  for (const [key, row] of listed) {
    const hit = found.get(key);
    if (!hit) {
      violations.push(`FAIL: ${BASELINE_REL}:${row.lineNo} stale row: ${row.path} ${row.unit} no longer reads ctx.remote\n      Fix:  delete this row; the allowlist only shrinks (or: bun scripts/check-remote-flag-reads.ts --prune)`);
    } else if (hit.count < row.count) {
      violations.push(`FAIL: ${hit.path}:${hit.lines[0]} stale row: ${hit.unit} reads ctx.remote ${hit.count} time(s), the allowlist says ${row.count}\n      Fix:  lower the row to ${hit.count} and the ceiling with it (or: bun scripts/check-remote-flag-reads.ts --prune)`);
    }
    if (hit && row.cls !== 'COMMENT' && row.cls !== 'OPEN') {
      const allowed = row.count - row.comments;
      if (hit.codeLines.length === 0) {
        violations.push(`FAIL: ${BASELINE_REL}:${row.lineNo} ${row.path} ${row.unit} is classed ${row.cls} but reads ctx.remote only in comments: class it COMMENT\n      Fix:  a unit with no code read is COMMENT (a comment is prose, not a decision); change the class and keep the reason accurate`);
      } else if (hit.codeLines.length > allowed && hit.count <= row.count) {
        violations.push(`FAIL: ${hit.path}:${hit.codeLines[0]} ${row.path} ${row.unit} reads ctx.remote in code ${hit.codeLines.length} time(s), the row allows ${allowed} (count ${row.count}, ${row.comments} of them in comments)\n      Fix:  a comment read cannot stand in for a code read: convert the new code read, or restore the comment; ${FIX}`);
      } else if (hit.codeLines.length < allowed && hit.count >= row.count) {
        violations.push(`FAIL: ${BASELINE_REL}:${row.lineNo} ${row.path} ${row.unit} allows ${allowed} code read(s) but the unit reads ctx.remote in code ${hit.codeLines.length} time(s) (count ${row.count}, ${row.comments} of them in comments)\n      Fix:  raise the comments column to ${row.count - hit.codeLines.length} (or: bun scripts/check-remote-flag-reads.ts --prune); an unused code slot must not stay free for a later code read to take the place of a comment`);
      }
    }
    if (hit && row.cls === 'COMMENT' && hit.codeLines.length) {
      violations.push(`FAIL: ${BASELINE_REL}:${row.lineNo} ${row.path} ${row.unit} is classed COMMENT but reads ctx.remote in code (lines ${hit.codeLines.join(', ')})\n      Fix:  class the row by its code read (WRITE-TRUST or TRANSPORT) with a reason, or convert the read`);
    }
  }
  for (const hit of hits) {
    const row = listed.get(keyOf(hit.path, hit.unit));
    if (row && hit.count <= row.count) continue;
    violations.push(`FAIL: ${hit.path}:${hit.lines[0]} ${hit.count} ctx.remote read(s) in ${hit.unit} (lines ${hit.lines.join(', ')}), the allowlist allows ${row?.count ?? 0}\n      Fix:  ${FIX}`);
  }

  if (baseline.ceiling !== null) {
    if (total > baseline.ceiling) {
      violations.push(`FAIL: ${BASELINE_REL}:1 the allowlist grew: its rows sum to ${total}, the ceiling is ${baseline.ceiling}\n      Fix:  remove the added rows or counts; the ceiling is pinned and never raised. Convert the read instead: ${FIX}`);
    } else if (total < baseline.ceiling && !baseline.rows.some((r) => r.problem)) {
      violations.push(`FAIL: ${BASELINE_REL}:1 stale ceiling: the rows sum to ${total}, the ceiling is ${baseline.ceiling}\n      Fix:  lower '# ceiling:' to ${total} (or: bun scripts/check-remote-flag-reads.ts --prune)`);
    }
  }
  if (baseline.ceilingOps !== null) {
    if (opsTotal > baseline.ceilingOps) {
      violations.push(`FAIL: ${BASELINE_REL}:1 the ops and verbs allowlist grew: its rows sum to ${opsTotal}, the ceiling-ops is ${baseline.ceilingOps}\n      Fix:  remove the added rows or counts under src/core/ops and src/core/verbs; ceiling-ops is pinned and never raised. ${FIX}`);
    } else if (opsTotal < baseline.ceilingOps && !baseline.rows.some((r) => r.problem)) {
      violations.push(`FAIL: ${BASELINE_REL}:1 stale ceiling-ops: the ops and verbs rows sum to ${opsTotal}, the ceiling-ops is ${baseline.ceilingOps}\n      Fix:  lower '# ceiling-ops:' to ${opsTotal} (or: bun scripts/check-remote-flag-reads.ts --prune)`);
    }
  }
  violations.push(...historyViolations(root, baselineText));
  return { violations, total, opsTotal, baseline, hits };
}

// ---- modes ------------------------------------------------------------------

type Kept = { path: string; unit: string; count: number; cls: string; note: string; comments: number };

/**
 * The shrunk file (--prune, and --write on an existing file): lower counts and
 * drop rows with no reads. Throws, so nothing is written, when the tree has a
 * read the allowlist does not allow (a new key or a higher count), when the
 * kept rows sum above either ceiling, or when the shrunk file does not pass the
 * check. Never raises a count, adds a row or raises a ceiling.
 */
export function shrunkBaseline(root: string, existing: string): string {
  const ev = evaluate(root, existing);
  const old = ev.baseline;
  const rows = new Map(old.rows.filter((r) => !r.problem).map((r) => [keyOf(r.path, r.unit), r]));
  const treeTotal = ev.hits.reduce((s, h) => s + h.count, 0);
  if (old.ceiling !== null && treeTotal > old.ceiling) {
    throw new Error(`refusing to write: the tree reads ctx.remote ${treeTotal} time(s), above the ceiling ${old.ceiling}. Convert reads to appliesHiddenCitationPolicy(ctx) instead.`);
  }
  const grown = ev.hits.filter((h) => h.count > (rows.get(keyOf(h.path, h.unit))?.count ?? 0));
  if (grown.length) {
    throw new Error(`refusing to write: ${grown.map((h) => `${h.path} ${h.unit} reads ctx.remote ${h.count} time(s), the allowlist allows ${rows.get(keyOf(h.path, h.unit))?.count ?? 0}`).join('; ')}. --write and --prune only remove or lower rows. Convert reads to appliesHiddenCitationPolicy(ctx) instead.`);
  }
  const hitsByKey = new Map(ev.hits.map((h) => [keyOf(h.path, h.unit), h]));
  const kept: Kept[] = [];
  for (const row of rows.values()) {
    const hit = hitsByKey.get(keyOf(row.path, row.unit));
    const count = Math.min(row.count, hit?.count ?? 0);
    // A live row's comments column is the exact count of its reads that sit in comments (count minus the code reads), so a slot that went from code to a comment cannot go back to code; a COMMENT row keeps its column.
    const comments = row.cls === 'COMMENT' || !hit ? Math.min(row.comments, hit ? hit.lines.length - hit.codeLines.length : 0) : count - Math.min(count, hit.codeLines.length);
    // A shrink never raises the executable-read allowance (count minus comments): a unit that reads the flag in code more often than its row allows is a violation to fix, not one to re-count into a smaller comment column.
    const allowance = row.count - row.comments;
    if (hit && count - comments > allowance) {
      throw new Error(`refusing to write: ${row.path} ${row.unit} reads ctx.remote in code ${hit.codeLines.length} time(s), the row allows ${allowance} (count ${row.count}, ${row.comments} of them in comments). --prune never raises the code allowance; restore the comment or convert the new code read to appliesHiddenCitationPolicy(ctx) instead.`);
    }
    if (count > 0) kept.push({ path: row.path, unit: row.unit, count, cls: row.cls, note: row.note, comments });
  }
  const total = kept.reduce((s, r) => s + r.count, 0);
  const ops = kept.filter((r) => OPS_SCOPE(r.path)).reduce((s, r) => s + r.count, 0);
  if (old.ceiling === null || total > old.ceiling) {
    throw new Error(`refusing to write: the kept rows sum to ${total}, above the ceiling ${old.ceiling ?? '(missing)'}. A shrink never raises the ceiling.`);
  }
  if (old.ceilingOps === null || ops > old.ceilingOps) {
    throw new Error(`refusing to write: the kept src/core/ops and src/core/verbs rows sum to ${ops}, above the ceiling-ops ${old.ceilingOps ?? '(missing)'}. A shrink never raises ceiling-ops.`);
  }
  const text = renderBaseline(total, kept, old.scopeLines);
  const after = evaluate(root, text).violations;
  if (after.length) throw new Error(`refusing to write: the shrunk allowlist would still fail:\n${after.join('\n')}`);
  return text;
}

/** The create path: a new file from the tree, only where none exists. New keys are OPEN with note TODO, which the check fails until each row is classed. */
export function createdBaseline(root: string): string {
  const rows = scanTree(root).map((h) => ({ path: h.path, unit: h.unit, count: h.count, cls: 'OPEN', note: 'TODO', comments: h.lines.length - h.codeLines.length }));
  return renderBaseline(rows.reduce((s, r) => s + r.count, 0), rows);
}

const FLAGS = new Set(['--write', '--prune']);

if (import.meta.main) {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => !FLAGS.has(a));
  if (unknown.length) {
    console.error(`check-remote-flag-reads: unknown flag '${unknown[0]}' (the only flags are --write and --prune; no flag raises a ceiling)`);
    process.exit(1);
  }
  const baselinePath = join(ROOT, BASELINE_REL);
  const text = existsSync(baselinePath) ? readFileSync(baselinePath, 'utf8') : null;
  if (args.length) {
    if (text === null && args.includes('--prune')) {
      console.error(`FAIL: ${BASELINE_REL}:1 baseline file missing; create it with --write`);
      process.exit(1);
    }
    try {
      if (text !== null && args.includes('--write')) {
        throw new Error(`refusing to overwrite ${BASELINE_REL}: --write only creates the allowlist where none exists (the one scope-change commit). Shrink an existing one with --prune; convert reads to appliesHiddenCitationPolicy(ctx) instead.`);
      }
      const written = text === null ? createdBaseline(ROOT) : shrunkBaseline(ROOT, text);
      mkdirSync(dirname(baselinePath), { recursive: true });
      // The create path is exclusive ('wx'): a baseline another process created since the existence check above (and may already have classed) is refused, never truncated.
      try {
        writeFileSync(baselinePath, written, text === null ? { flag: 'wx' } : undefined);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`refusing to overwrite ${BASELINE_REL}: it was created while this ran; --write only creates the allowlist where none exists. Shrink an existing one with --prune.`);
        throw e;
      }
    } catch (e) {
      console.error(`check-remote-flag-reads: ${(e as Error).message}`);
      process.exit(1);
    }
    console.log(`check-remote-flag-reads: ${text === null ? 'created' : 'shrank'} ${BASELINE_REL}`);
    process.exit(0);
  }
  const ev = evaluate(ROOT, text);
  if (ev.violations.length) {
    for (const v of ev.violations) console.error(v);
    console.error('Why:  a local `gbrain <op> --as <member>` preview runs handlers with ctx.remote === false, so a read-visibility decision keyed on ctx.remote leaks to the preview. The allowlist only shrinks.');
    console.error(`See:  ${ANCHOR}`);
    console.error(`check-remote-flag-reads: ${ev.violations.length} violation(s)`);
    process.exit(1);
  }
  console.log(`check-remote-flag-reads: ok (${ev.baseline.rows.length} rows, ${ev.total} reads, ceiling ${ev.baseline.ceiling}); ops and verbs ${ev.opsTotal} reads, ceiling-ops ${ev.baseline.ceilingOps}`);
}
