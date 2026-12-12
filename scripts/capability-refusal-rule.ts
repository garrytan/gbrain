/**
 * Capability-refusal rule for the silent read-catch guard.
 *
 * A Rust brain refuses every raw-SQL statement it has not typed with the code
 * `engine_capability_missing`. A catch around that call that falls back to a
 * default turns the refusal into a quiet wrong answer: the reply looks whole,
 * but a stage, a card or a notice is missing. The rule: in a catch around a
 * raw-SQL engine call, a capability refusal must be rethrown before the
 * fallback runs (`rethrowCapabilityRefusal(err)`, `nullUnlessCapabilityRefusal`,
 * `if (isEngineCapabilityRefusal(err)) throw err`, or a plain rethrow).
 *
 * The rule is one `{ name, metric, okMarker, matcher }` entry for the guard's
 * rule list. `matcher` reads only the site fields named in
 * `CapabilityRefusalSite`, a structural subset of the guard's site context, so
 * the guard can add the entry without an adapter. Engine implementation files
 * (the engines, their SQL modules, migrations) are out of scope: Rust never
 * runs them.
 *
 * Not counted: a `.then(ok, onError)` second argument, a named `.catch(handler)` and a promise held in a
 * variable before `.catch` (the scanner builds only try/catch and inline `.catch(fn)` sites). A promise held in a
 * local and awaited or returned inside a guarded block does count (`guardsFlowingRawSqlCall`).
 */
import ts from 'typescript';

/** The site fields the matcher reads (a subset of the guard's site context). */
export interface CapabilityRefusalSite {
  kind: 'try-catch' | 'promise-catch';
  /** The try block, or the receiver of `.catch(fn)`. */
  guarded: ts.Node;
  /** The catch block statements, or the handler body (an expression body is one return statement). */
  handlerStatements: readonly ts.Statement[];
  /** The caught error's name, when the handler binds one. */
  errorName?: string;
  sourceFile: ts.SourceFile;
}

/** Engine methods that send caller SQL; Rust refuses each statement it has not typed. */
export const RAW_SQL_METHODS: ReadonlySet<string> = new Set(['executeRaw', 'executeRawDirect', 'executeRawJsonb']);

/** Bare helpers that send caller SQL on an engine passed as their first argument. */
export const RAW_SQL_FUNCTIONS: ReadonlySet<string> = new Set(['executeRawJsonb']);

const isRawSqlCall = (n: ts.CallExpression): boolean =>
  (ts.isPropertyAccessExpression(n.expression) && RAW_SQL_METHODS.has(n.expression.name.text))
  || (ts.isIdentifier(n.expression) && RAW_SQL_FUNCTIONS.has(n.expression.text));

/** Calls that rethrow a capability refusal and let any other error through to the fallback. */
const RETHROW_HELPERS: ReadonlySet<string> = new Set(['rethrowCapabilityRefusal', 'nullUnlessCapabilityRefusal']);

/** Files that implement an engine (Rust never runs them), relative to the repository root. */
export const ENGINE_IMPLEMENTATION_PATH =
  /(^|\/)src\/core\/(engine-sql|pglite-engine|postgres-engine|schema-migrations|rust-engine)\/|(^|\/)src\/core\/(pglite|postgres)-engine\.ts$|(^|\/)src\/core\/migrate\.ts$|\.generated\.ts$/;

const isPropertyName = (n: ts.Identifier): boolean =>
  (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) || (ts.isPropertyAssignment(n.parent) && n.parent.name === n);

/** A local binding: where `name` is declared and the scope it lives in. */
interface LocalDeclaration { decl: ts.Node; scope: ts.Node }

function declaredIn(scope: ts.Node, name: string): ts.Node | undefined {
  const inList = (list: ts.VariableDeclarationList): ts.Node | undefined =>
    list.declarations.find(d => ts.isIdentifier(d.name) && d.name.text === name);
  if (ts.isFunctionLike(scope)) return scope.parameters.find(p => ts.isIdentifier(p.name) && p.name.text === name);
  if (ts.isCatchClause(scope)) return scope.variableDeclaration && ts.isIdentifier(scope.variableDeclaration.name) && scope.variableDeclaration.name.text === name ? scope.variableDeclaration : undefined;
  if ((ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) && scope.initializer && ts.isVariableDeclarationList(scope.initializer)) return inList(scope.initializer);
  if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)) {
    for (const st of scope.statements) if (ts.isVariableStatement(st)) { const found = inList(st.declarationList); if (found) return found; }
  }
  return undefined;
}

/** The nearest enclosing scope that declares the identifier's name (block, loop head, catch, parameters); none for an import or a global. */
function resolveLocal(id: ts.Identifier): LocalDeclaration | undefined {
  for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
    const decl = declaredIn(scope, id.text);
    if (decl) return { decl, scope };
  }
  return undefined;
}

/**
 * Every promise-valued expression a local name holds where `id` uses it: the initializer of its declaration and each
 * `name = value` that assigns the same declaration (a block-scoped name of the same spelling elsewhere is another
 * binding). Only a value that can be a promise is followed: an awaited value (or a chain on one), a literal, a comparison, a function value, a destructuring and a compound assignment give none.
 */
function localValues(id: ts.Identifier): { key: ts.Node; values: ts.Expression[] } | undefined {
  const local = resolveLocal(id);
  if (!local) return undefined;
  // Only an expression that can evaluate to a promise (a call, a name, a member, an array of them, either branch of a
  // choice) is followed; a settled value (`await x`, a chain on one, a comparison, a literal, a function) is not.
  const holdsPromise = (e: ts.Expression): boolean => {
    const v = unparen(e);
    if (ts.isConditionalExpression(v)) return holdsPromise(v.whenTrue) || holdsPromise(v.whenFalse);
    if (ts.isBinaryExpression(v)) {
      return [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(v.operatorToken.kind)
        && (holdsPromise(v.left) || holdsPromise(v.right));
    }
    if (ts.isAsExpression(v) || ts.isNonNullExpression(v) || ts.isSatisfiesExpression(v)) return holdsPromise(v.expression);
    if (ts.isArrayLiteralExpression(v)) return true;
    if (!ts.isCallExpression(v) && !ts.isNewExpression(v) && !ts.isIdentifier(v) && !ts.isPropertyAccessExpression(v) && !ts.isElementAccessExpression(v)) return false;
    // A chain on an awaited value (`(await x).filter(..)`) is already settled: its failure was the await's.
    let root: ts.Expression = v;
    while (ts.isCallExpression(root) || ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = unparen(root.expression);
    return !ts.isAwaitExpression(root);
  };
  const values: ts.Expression[] = [];
  if (ts.isVariableDeclaration(local.decl) && local.decl.initializer && holdsPromise(local.decl.initializer)) values.push(local.decl.initializer);
  const visit = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && n.left.text === id.text
      && resolveLocal(n.left)?.decl === local.decl && holdsPromise(n.right)) values.push(n.right);
    ts.forEachChild(n, visit);
  };
  visit(local.scope);
  return { key: local.decl, values };
}

/** `e` without its enclosing parentheses. */
function unparen(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

/**
 * Whether a failure of a raw-SQL engine call inside `node` reaches its catch. A call in the guarded
 * code itself counts. A call inside a callback counts when the callback hands back the call's promise
 * (an expression body, a `return`, or an `await` in its body) and the call that receives the callback
 * is itself awaited or returned, for example `await engine.transaction(tx => Promise.all(ids.map(id =>
 * tx.executeRaw(q, [id]))))`. A callback whose promise nothing awaits (`schedule(() => e.executeRaw(q))`
 * as a statement) runs elsewhere and does not count. A promise held in a local (`const p = engine.transaction(..)`,
 * or `p = ..` later) counts where the local is awaited or returned: the name is followed to every value the
 * name's own declaration gives it (a block-scoped name of the same spelling elsewhere, and a property of that name,
 * are not the local). `node` is a try block, or the
 * receiver of `.catch(fn)`, whose promise the handler catches.
 */
function guardsFlowingRawSqlCall(node: ts.Node): boolean {
  let found = false;
  const followed = new Set<ts.Node>();
  // `p.catch(fn)` on a held promise stays uncounted, as the header says: a receiver chain that starts at a name is not followed.
  let chainRoot: ts.Node = node;
  while (ts.isCallExpression(chainRoot) || ts.isPropertyAccessExpression(chainRoot) || ts.isElementAccessExpression(chainRoot)) chainRoot = unparen(chainRoot.expression);
  const followLocals = !ts.isIdentifier(chainRoot);
  // `flows`: the value of `n` reaches the catch (awaited, returned, or the `.catch` receiver).
  const visit = (n: ts.Node, flows: boolean, inCallback: boolean): void => {
    if (found) return;
    if (n !== node && ts.isFunctionLike(n)) {
      if (!flows) return;
      const body = (n as ts.FunctionLikeDeclarationBase).body;
      if (!body) return;
      visit(body, !ts.isBlock(body), true);
      return;
    }
    if (ts.isCallExpression(n) && isRawSqlCall(n)
      && (!inCallback || flows)) {
      found = true;
      return;
    }
    if (flows && followLocals && ts.isIdentifier(n) && !isPropertyName(n)) {
      const local = localValues(n);
      if (local && !followed.has(local.key)) {
        followed.add(local.key);
        for (const value of local.values) visit(value, true, false);
        if (found) return;
      }
    }
    // A statement starts a new value; await and return hand a value to the enclosing promise; other
    // expressions (call arguments, arrays, `.then` chains, parentheses) pass on whether theirs flows.
    let childFlows = ts.isStatement(n) || ts.isBlock(n) ? false : flows;
    if (ts.isAwaitExpression(n) || ts.isReturnStatement(n)) childFlows = true;
    ts.forEachChild(n, (c) => visit(c, childFlows, inCallback));
  };
  visit(node, !ts.isBlock(node), false);
  return found;
}

/**
 * Pass 2 of `guardsRawSqlCall`: whether `node` runs a raw-SQL engine call whose failure reaches the catch. A function declaration or a
 * callback nothing awaits runs elsewhere and does not count. A callback inside an awaited call
 * (`await tx(async t => t.executeRaw(..))`, `await Promise.all(xs.map(x => e.executeRaw(..)))`) does:
 * its rejection rejects the awaited call. `awaited` starts true when `node` is the receiver of a
 * `.catch(fn)`, since the whole chain rejects into the handler.
 */
function guardsAwaitedRawSqlCall(node: ts.Node, awaited: boolean): boolean {
  let found = false;
  const visit = (n: ts.Node, inAwait: boolean): void => {
    if (found) return;
    if (n !== node && ts.isFunctionLike(n) && !(inAwait && (ts.isArrowFunction(n) || ts.isFunctionExpression(n)))) return;
    if (ts.isCallExpression(n) && isRawSqlCall(n)) {
      found = true;
      return;
    }
    // A callback body starts a fresh scope: what it awaits counts, what it merely starts does not.
    const next = n !== node && ts.isFunctionLike(n) ? false : inAwait || ts.isAwaitExpression(n);
    ts.forEachChild(n, c => visit(c, next));
  };
  visit(node, awaited);
  return found;
}

/**
 * Whether a failure of a raw-SQL engine call inside `node` reaches its catch: true when either pass finds a call.
 * The flow pass follows a callback's returned promise (see `guardsFlowingRawSqlCall`); the awaited pass counts every
 * call inside a callback of an awaited call, so a promise a callback keeps in a local before returning it still
 * counts. `awaited` starts true when `node` is the receiver of a `.catch(fn)`.
 */
export function guardsRawSqlCall(node: ts.Node, awaited = false): boolean {
  const found = guardsFlowingRawSqlCall(node) || guardsAwaitedRawSqlCall(node, awaited);
  return found;
}

const isName = (e: ts.Expression, name: string | undefined): boolean => !!name && ts.isIdentifier(e) && e.text === name;

/** `rethrowCapabilityRefusal(err)` / `nullUnlessCapabilityRefusal(err)` on the caught error. */
function isRethrowHelperCall(e: ts.Expression, errorName: string | undefined): boolean {
  return ts.isCallExpression(e) && ts.isIdentifier(e.expression) && RETHROW_HELPERS.has(e.expression.text)
    && e.arguments.length >= 1 && isName(e.arguments[0]!, errorName);
}

/** `isEngineCapabilityRefusal(err)`, optionally inside `||` or parentheses (`&&` and `!` are not recognised). */
function testsCapabilityRefusal(e: ts.Expression, errorName: string | undefined): boolean {
  if (ts.isParenthesizedExpression(e)) return testsCapabilityRefusal(e.expression, errorName);
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    return testsCapabilityRefusal(e.left, errorName) || testsCapabilityRefusal(e.right, errorName);
  }
  return ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'isEngineCapabilityRefusal'
    && e.arguments.length >= 1 && isName(e.arguments[0]!, errorName);
}

/** An unconditional `throw`: the caught error or a wrapper of it; either way the failure is not silent. */
function isThrow(s: ts.Statement): boolean {
  return ts.isThrowStatement(s);
}

function thenRethrows(s: ts.Statement): boolean {
  if (isThrow(s)) return true;
  return ts.isBlock(s) && s.statements.length > 0 && isThrow(s.statements[0]!);
}

/** A `return` of a fallback anywhere in `s` (not in a nested function); returning a rethrow helper's result is not a fallback. */
function returnsFallback(s: ts.Node, errorName: string | undefined): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found || ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && !(n.expression && isRethrowHelperCall(n.expression, errorName))) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(s);
  return found;
}

/**
 * Whether the handler lets a capability refusal through before any fallback: one of its leading
 * statements, before the first return, branch or assignment, rethrows it. A bare block is read as
 * its statements; a switch ends the search outright (a case can shadow or overwrite the caught error and answer
 * first), and any other statement that can return a fallback on some path (a loop, a labelled block) ends it too,
 * since that path skips the later check.
 */
export function handlerRethrowsCapabilityRefusal(site: CapabilityRefusalSite): boolean {
  const { errorName } = site;
  const scan = (body: readonly ts.Statement[]): boolean | undefined => {
    for (const s of body) {
      if (ts.isBlock(s)) {
        const inner = scan(s.statements);
        if (inner !== undefined) return inner;
        continue;
      }
      if (isThrow(s)) return true;
      if (ts.isExpressionStatement(s) && isRethrowHelperCall(s.expression, errorName)) return true;
      if (ts.isReturnStatement(s) && s.expression && isRethrowHelperCall(s.expression, errorName)) return true;
      if (ts.isIfStatement(s) && testsCapabilityRefusal(s.expression, errorName) && thenRethrows(s.thenStatement)) return true;
      // Logging, locals and other side effects may come first; the first answer or branch ends the search.
      if (ts.isReturnStatement(s) || ts.isIfStatement(s) || ts.isSwitchStatement(s) || ts.isTryStatement(s)) return false;
      if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) && s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) return false;
      if (returnsFallback(s, errorName)) return false;
    }
    return undefined;
  };
  return scan(site.handlerStatements) === true;
}

/** True for a violation: a catch around a raw-SQL engine call whose handler can swallow a capability refusal. */
export function capabilityRefusalSwallowed(site: CapabilityRefusalSite): boolean {
  if (ENGINE_IMPLEMENTATION_PATH.test(site.sourceFile.fileName.replace(/\\/g, '/'))) return false;
  return guardsRawSqlCall(site.guarded, site.kind === 'promise-catch') && !handlerRethrowsCapabilityRefusal(site);
}

export const CAPABILITY_REFUSAL_RULE = {
  name: 'capability-refusal-rethrow',
  metric: 'capability_refusal_swallowed',
  okMarker: 'capability-refusal-ok',
  matcher: (site: CapabilityRefusalSite): boolean => capabilityRefusalSwallowed(site),
} as const;
