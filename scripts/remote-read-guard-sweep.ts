#!/usr/bin/env bun
/**
 * The remote read guard sweep (multi-user lane L3, slice g4; coordinator ruling EMBER-L3-g4S5-findings:1736-PST).
 *
 * Every member of OWNER_IPC_REMOTE_READS (the frozen hand list and the typed additions, owner-ipc/routes.ts) is one a remote
 * client may call with arguments it chose. This lists each such member that takes a declared parameter and has none of:
 *   - a row of test/fixtures/served-member-lists/a1-arg-guards.tsv (a known open hazard),
 *   - a row of test/fixtures/served-member-lists/a1-hand-reads.tsv (a hand read with a class),
 *   - a guard in a server guard file (served/remote-*.ts, served/retrieval-event-policy.ts): a key of a table of scopes or guards (a `Record` to a scope or a
 *     guard) that dispatch looks the member up in (`TABLE[member]`, `Object.hasOwn(TABLE, member)`; the table and any helper it spreads are
 *     resolved to their declarations); a mention in a comment, a string, a branch or a type is no guard, nor is a lookup of
 *     a number or a literal key.
 * A member with no declared parameter takes nothing from the client, and the text-only functions below take only text, so neither is listed.
 * A member whose declaration is not found is listed (no argument is not proven). The rule reads parameters, not what the store does
 * with them: a listed member is one nobody has classified, not one that leaks.
 *
 * Usage: `bun scripts/remote-read-guard-sweep.ts` prints each listed member with its parameters and the count, and exits 1 when the count is not 0.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import * as ts from 'typescript';
import { OWNER_IPC_REMOTE_READS } from '../src/core/rust-engine/owner-ipc/routes.ts';

/** Remote members whose arguments are text only: each is a function of its texts, naming no source, page, member or id. */
export const TEXT_ONLY_READS: ReadonlyMap<string, string> = new Map([
  ['computeFactFingerprints', 'the SQL fingerprint of each text (gbrain_fact_fingerprint over unnest of the texts)'],
  ['wordLexemes', 'the full-text lexemes of each word (to_tsvector over unnest of the words)'],
  ['matchTextsToWebsearch', 'whether each text matches the websearch query (to_tsvector @@ websearch_to_tsquery over unnest of the texts)'],
  ['matchHeadStems', 'a pure function of its heads and terms (served-remote-g1-facts-recall)'],
  ['normalizeFenceLines', 'a pure fence-line normalization of the bodies and timelines it is given (served-remote-g1-body)'],
]);

/** Session setup reads are the guard itself, never client-forwarded remote reads. */
export const ADMISSION_READS: ReadonlyMap<string, string> = new Map([
  ['mintScope', 'admission reads (the guard itself): principal-session.ts:81 mints the server-side session handle'],
  ['scopeGrant', 'admission reads (the guard itself): principal-session.ts:82 loads the grant bound to that handle'],
  ['checkScope', 'admission reads (the guard itself): principal-session.ts:89 revalidates the stored handle before every call'],
  ['scopeCallerRecord', 'admission reads (the guard itself): principal-session.ts:105 derives caller access for the admitted call'],
]);

function assertAdmissionReadsDisjoint(remote: ReadonlySet<string>): void {
  const overlap = [...ADMISSION_READS.keys()].filter(member => remote.has(member));
  if (overlap.length > 0) throw new Error(`admission reads must stay outside OWNER_IPC_REMOTE_READS: ${overlap.join(', ')}`);
}

assertAdmissionReadsDisjoint(OWNER_IPC_REMOTE_READS);

const PIN_FILE = 'test/fixtures/served-member-lists/a1-arg-guards.tsv';
const HAND_FILE = 'test/fixtures/served-member-lists/a1-hand-reads.tsv';
const GUARD_DIR = 'src/core/rust-engine/served';

export interface SweepInputs {
  remote: readonly string[];
  pins: ReadonlySet<string>;
  classed: ReadonlySet<string>;
  guarded: ReadonlySet<string>;
  /** The declared parameters of each engine member, as `name:type`. */
  params: ReadonlyMap<string, readonly string[]>;
  textOnly: ReadonlyMap<string, string>;
}

export interface OpenRead { member: string; params: string[] }

/** The remote members with a declared parameter and no row, class, guard name or text-only reason, sorted by name. */
export function sweepRemoteReads(i: SweepInputs): OpenRead[] {
  return [...i.remote].sort().flatMap(member => {
    if (i.pins.has(member) || i.classed.has(member) || i.guarded.has(member) || i.textOnly.has(member)) return [];
    const params = i.params.get(member);
    if (params && params.length === 0) return [];
    return [{ member, params: params ? [...params] : ['?'] }];
  });
}

/** A table of guards is a `Record` (or a `Readonly` one) from member names to a scope or a guard: ARG_SCOPES, PAGE_ID_GUARDS, FACT_ID_GUARDS and the scope tables of the g4 files. */
const isGuardTable = (type: ts.TypeNode | undefined): boolean => {
  if (!type) return false;
  if (ts.isTypeReferenceNode(type) && type.typeName.getText() === 'Readonly' && type.typeArguments?.length === 1) return isGuardTable(type.typeArguments[0]);
  if (!ts.isTypeReferenceNode(type) || type.typeName.getText() !== 'Record' || type.typeArguments?.length !== 2) return false;
  return /(Scope|Guard)$/.test(type.typeArguments[1]!.getText());
};

const asString = (node: ts.Node): string | undefined => (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined);

/** The guard files by name (as dispatch imports them, such as `remote-arg-scope.ts`) and their source; a lone source is one file. */
export type GuardSources = string | Readonly<Record<string, string>>;

interface TableFacts { keys: Set<string>; spreads: ts.Expression[] }
interface Binding {
  id: string;
  file: string;
  name: string;
  table?: TableFacts;
  fn?: TableFacts;
  imported?: { from: string; name: string };
  parameter?: true;
  scope: Scope;
}
interface Scope { parent?: Scope; bindings: Map<string, Binding> }
interface ExportRef { binding?: Binding; from?: string; name?: string }
interface FileFacts {
  tree: ts.SourceFile;
  root: Scope;
  scopeAt: Map<ts.Node, Scope>;
  exports: Map<string, ExportRef>;
}

/**
 * The members among `members` that the guard files `sources` guard, from their code and no text: a key of a guard table that dispatch
 * consumes. A guard table is a
 * `Record` to a scope or a guard: a declaration's value, or the return of a function typed so. An exact `member === 'name'` branch also
 * counts only when the lexically resolved `member` parameter selects a guard-shaped return from a `Member | undefined` factory. A declared table is consumed when its own
 * file, or a file that imports it, looks `member` up in it (`TABLE[member]` or `Object.hasOwn(TABLE, member)`: the member is the
 * operand, so `TABLE[0]`, `TABLE['name']` and `Object.hasOwn(TABLE, 'name')` look up nothing); a function's table is consumed when a
 * consumed table spreads a call of the function (`...fn(kit)`). Every name is resolved to its lexical declaration at that use site;
 * imports follow named and default re-exports only when their declaration resolves, so an unresolved cycle is no guard. A reference is
 * never resolved by a bare name across files. A name in a comment, a string, a call argument, a string-literal union (the key type of a
 * table), a type reference (`BrainEngine['name']`), a key of a nested object, or a key of a table that nothing looks a member up in is no guard.
 */
export function guardedNames(sources: GuardSources, members: readonly string[]): Set<string> {
  const named = new Set<string>();
  const sourceMap = typeof sources === 'string' ? { 'guard.ts': sources } : sources;
  const files = new Map<string, FileFacts>();
  let serial = 0;

  const strip = (expression: ts.Expression | undefined): ts.Expression | undefined => {
    while (expression && (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression))) expression = expression.expression;
    return expression;
  };
  const keysOf = (expression: ts.Expression | undefined): TableFacts => {
    const found: TableFacts = { keys: new Set<string>(), spreads: [] };
    const table = strip(expression);
    if (!table || !ts.isObjectLiteralExpression(table)) return found;
    for (const prop of table.properties) {
      if (ts.isSpreadAssignment(prop)) { found.spreads.push(prop.expression); continue; }
      if (!prop.name) continue;
      if (ts.isIdentifier(prop.name)) found.keys.add(prop.name.text);
      else { const text = asString(prop.name); if (text !== undefined) found.keys.add(text); }
    }
    return found;
  };
  const addBinding = (scope: Scope, file: string, name: string, facts: Omit<Binding, 'id' | 'file' | 'name' | 'scope'>): Binding => {
    const binding: Binding = { id: `${file}:${serial++}`, file, name, scope, ...facts };
    scope.bindings.set(name, binding);
    return binding;
  };
  const resolveLocal = (scope: Scope | undefined, name: string): Binding | undefined => {
    for (let here = scope; here; here = here.parent) { const found = here.bindings.get(name); if (found) return found; }
    return undefined;
  };
  const modulePath = (file: string, specifier: string): string | undefined => {
    const from = posix.normalize(posix.join(posix.dirname(file), specifier));
    return [from, `${from}.ts`, `${from}/index.ts`, from.replace(/\.js$/, '.ts')].find(candidate => files.has(candidate));
  };

  for (const [rawName, source] of Object.entries(sourceMap)) {
    const file = posix.normalize(rawName);
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const root: Scope = { bindings: new Map() };
    const scopeAt = new Map<ts.Node, Scope>();
    const facts: FileFacts = { tree, root, scopeAt, exports: new Map() };
    files.set(file, facts);

    const predeclare = (node: ts.SourceFile | ts.Block, scope: Scope): void => {
      for (const statement of node.statements) {
        if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause) {
          const from = posix.normalize(posix.join(posix.dirname(file), statement.moduleSpecifier.text));
          if (statement.importClause.name) addBinding(scope, file, statement.importClause.name.text, { imported: { from, name: 'default' } });
          const bindings = statement.importClause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) addBinding(scope, file, bindings.name.text, {});
          if (bindings && ts.isNamedImports(bindings)) for (const spec of bindings.elements) {
            addBinding(scope, file, spec.name.text, { imported: { from, name: (spec.propertyName ?? spec.name).text } });
          }
        }
        if (ts.isFunctionDeclaration(statement) && (statement.name || ts.getModifiers(statement)?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword))) {
          const name = statement.name?.text ?? 'default';
          addBinding(scope, file, name, { fn: isGuardTable(statement.type) ? { keys: new Set(), spreads: [] } : undefined });
        }
        if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) addBinding(scope, file, declaration.name.text, { table: isGuardTable(declaration.type) ? keysOf(declaration.initializer) : undefined });
        }
      }
    };
    const visit = (node: ts.Node, scope: Scope): void => {
      scopeAt.set(node, scope);
      if (ts.isSourceFile(node)) { predeclare(node, scope); ts.forEachChild(node, child => visit(child, scope)); return; }
      if (ts.isBlock(node)) {
        const child: Scope = { parent: scope, bindings: new Map() };
        predeclare(node, child);
        scopeAt.set(node, child);
        ts.forEachChild(node, descendant => visit(descendant, child));
        return;
      }
      if (ts.isFunctionLike(node)) {
        const child: Scope = { parent: scope, bindings: new Map() };
        for (const parameter of node.parameters) if (ts.isIdentifier(parameter.name)) addBinding(child, file, parameter.name.text, { parameter: true });
        if ('body' in node && node.body) visit(node.body, child);
        return;
      }
      ts.forEachChild(node, child => visit(child, scope));
    };
    visit(tree, root);

    const returnsOf = (node: ts.Node, scope: Scope, found: TableFacts): void => {
      if (node !== tree && ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node)) {
        const returned = keysOf(node.expression);
        for (const key of returned.keys) found.keys.add(key);
        found.spreads.push(...returned.spreads);
        return;
      }
      ts.forEachChild(node, child => returnsOf(child, scopeAt.get(child) ?? scope, found));
    };
    const recordFunctions = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && (node.name || ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) && isGuardTable(node.type) && node.body) {
        const binding = resolveLocal(scopeAt.get(node) ?? root, node.name?.text ?? 'default');
        if (binding?.fn) returnsOf(node.body, scopeAt.get(node.body) ?? root, binding.fn);
      }
      ts.forEachChild(node, recordFunctions);
    };
    recordFunctions(tree);

    for (const statement of tree.statements) {
      const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
      const defaulted = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);
      if (exported && ts.isFunctionDeclaration(statement) && (statement.name || defaulted)) facts.exports.set(defaulted ? 'default' : statement.name!.text, { binding: resolveLocal(root, statement.name?.text ?? 'default') });
      if (exported && ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name)) facts.exports.set(declaration.name.text, { binding: resolveLocal(root, declaration.name.text) });
      if (ts.isExportAssignment(statement)) facts.exports.set('default', { binding: undefined });
      if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) for (const spec of statement.exportClause.elements) {
        const name = spec.name.text;
        const original = (spec.propertyName ?? spec.name).text;
        if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) facts.exports.set(name, { from: posix.normalize(posix.join(posix.dirname(file), statement.moduleSpecifier.text)), name: original });
        else facts.exports.set(name, { binding: resolveLocal(root, original) });
      }
    }
  }

  const resolveExport = (file: string, name: string, seen = new Set<string>()): Binding | undefined => {
    const target = modulePath(file, '') ?? file;
    const id = `${target}#${name}`;
    if (seen.has(id)) return undefined;
    seen.add(id);
    const ref = files.get(target)?.exports.get(name);
    if (!ref) return undefined;
    if (ref.binding) return resolveBinding(ref.binding, seen);
    const next = ref.from && ref.name && modulePath(target, ref.from);
    return next && ref.name ? resolveExport(next, ref.name, seen) : undefined;
  };
  const resolveBinding = (binding: Binding | undefined, seen = new Set<string>()): Binding | undefined => {
    if (!binding?.imported) return binding;
    const file = modulePath(binding.file, binding.imported.from);
    return file ? resolveExport(file, binding.imported.name, seen) : undefined;
  };
  const isMember = (node: ts.Node): boolean => ts.isIdentifier(node) && node.text === 'member';
  const memberParameter = (facts: FileFacts, node: ts.Identifier): boolean => resolveLocal(facts.scopeAt.get(node) ?? facts.root, node.text)?.parameter === true;
  const isMemberFactory = (node: ts.Node): boolean => {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (!ts.isFunctionLike(parent)) continue;
      const type = parent.type;
      return type !== undefined && /\bMember\b/.test(type.getText()) && /\bundefined\b/.test(type.getText());
    }
    return false;
  };
  const exactMemberComparison = (facts: FileFacts, node: ts.Expression): string | undefined => {
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return undefined;
    const literal = asString(node.right);
    return literal !== undefined && ts.isIdentifier(node.left) && isMember(node.left) && memberParameter(facts, node.left) ? literal : undefined;
  };
  const guardValue = (node: ts.Expression): boolean => ts.isCallExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node);
  const directGuardedBranch = (facts: FileFacts, node: ts.IfStatement): string | undefined => {
    const member = exactMemberComparison(facts, node.expression);
    if (member === undefined || !isMemberFactory(node)) return undefined;
    const returned = ts.isReturnStatement(node.thenStatement) ? node.thenStatement
      : ts.isBlock(node.thenStatement) ? node.thenStatement.statements.find(ts.isReturnStatement) : undefined;
    return returned?.expression && guardValue(returned.expression) ? member : undefined;
  };
  const guardedTernary = (facts: FileFacts, node: ts.ConditionalExpression): string | undefined => {
    const member = exactMemberComparison(facts, node.condition);
    return member !== undefined && isMemberFactory(node) && guardValue(node.whenTrue) ? member : undefined;
  };
  const consumedTables = new Map<string, Binding>();
  const branchGuards = new Set<string>();
  const isFileScoped = (binding: Binding): boolean => binding.scope === files.get(binding.file)?.root;

  for (const [file, facts] of files) {
    const tree = facts.tree;
    const visit = (node: ts.Node): void => {
      const scope = facts.scopeAt.get(node) ?? facts.root;
      if (ts.isIfStatement(node)) {
        const member = directGuardedBranch(facts, node);
        if (member !== undefined) branchGuards.add(member);
      }
      if (ts.isConditionalExpression(node)) {
        const member = guardedTernary(facts, node);
        if (member !== undefined) branchGuards.add(member);
      }
      if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && isMember(node.argumentExpression)) {
        const table = resolveBinding(resolveLocal(scope, node.expression.text));
        if (table?.table && isFileScoped(table)) consumedTables.set(table.id, table);
      }
      if (ts.isCallExpression(node) && node.expression.getText() === 'Object.hasOwn' && node.arguments[0] && ts.isIdentifier(node.arguments[0]) && node.arguments[1] && isMember(node.arguments[1])) {
        const table = resolveBinding(resolveLocal(scope, node.arguments[0].text));
        if (table?.table && isFileScoped(table)) consumedTables.set(table.id, table);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }

  const consumedFunctions = new Map<string, Binding>();
  const addFacts = (binding: Binding, facts: TableFacts): void => {
    for (const key of facts.keys) named.add(key);
    for (const spread of facts.spreads) {
      const expression = strip(spread);
      if (!expression || !ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)) continue;
      const scope = files.get(binding.file)?.scopeAt.get(spread) ?? files.get(binding.file)?.root;
      const fn = resolveBinding(resolveLocal(scope, expression.expression.text));
      if (fn?.fn) consumedFunctions.set(fn.id, fn);
    }
  };
  const seenTables = new Set<string>();
  const seenFunctions = new Set<string>();
  while ([...consumedTables].some(([id, binding]) => !seenTables.has(id)) || [...consumedFunctions].some(([id, binding]) => !seenFunctions.has(id))) {
    for (const [id, table] of consumedTables) if (!seenTables.has(id)) { seenTables.add(id); addFacts(table, table.table!); }
    for (const [id, fn] of consumedFunctions) if (!seenFunctions.has(id)) { seenFunctions.add(id); addFacts(fn, fn.fn!); }
  }
  return new Set(members.filter(member => named.has(member) || branchGuards.has(member)));
}

const tsvMembers = (text: string): Set<string> => new Set(text.split('\n').filter(line => line !== '' && !line.startsWith('#')).slice(1).map(line => line.split('\t')[0]!));

/** The parameters of each member declared as a method signature in engine.ts and the engine-members files. */
function declaredParams(root: string): Map<string, string[]> {
  const files = ['src/core/engine.ts', ...readdirSync(join(root, 'src/core/engine-members')).filter(f => f.endsWith('.ts')).map(f => `src/core/engine-members/${f}`)];
  const found = new Map<string, string[]>();
  for (const file of files) {
    const tree = ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isMethodSignature(node) && ts.isIdentifier(node.name)) found.set(node.name.text, node.parameters.map(p => `${p.name.getText()}:${p.type?.getText() ?? ''}`));
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return found;
}

/** The inputs of the sweep as the tree at `root` has them. */
export function loadSweepInputs(root: string): SweepInputs {
  const remote = [...OWNER_IPC_REMOTE_READS];
  const files = readdirSync(join(root, GUARD_DIR)).filter(f => /^remote-.*\.ts$/.test(f) || f === 'retrieval-event-policy.ts');
  const guarded = guardedNames(Object.fromEntries(files.map(f => [f, readFileSync(join(root, GUARD_DIR, f), 'utf8')])), remote);
  return {
    remote,
    pins: tsvMembers(readFileSync(join(root, PIN_FILE), 'utf8')),
    classed: new Set([...tsvMembers(readFileSync(join(root, HAND_FILE), 'utf8')), ...ADMISSION_READS.keys()]),
    guarded,
    params: declaredParams(root),
    textOnly: TEXT_ONLY_READS,
  };
}

if (import.meta.main) {
  const open = sweepRemoteReads(loadSweepInputs(join(import.meta.dir, '..')));
  for (const r of open) console.log(`${r.member}\t${r.params.join(', ')}`);
  console.log(`open remote reads: ${open.length}`);
  process.exit(open.length === 0 ? 0 : 1);
}
