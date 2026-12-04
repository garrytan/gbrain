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
 *     resolved to their declarations), or a member the code branches on (`member === 'name'`); a mention in a comment, a string or a
 *     type is no guard, nor is a lookup of a number or a literal key.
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
  ['matchHeadStems', 'a pure function of its heads and terms (served-remote-g1-facts-recall)'],
  ['normalizeFenceLines', 'a pure fence-line normalization of the bodies and timelines it is given (served-remote-g1-body)'],
]);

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

interface TableFacts { keys: Set<string>; spreads: string[] }
interface FileFacts {
  tables: Map<string, TableFacts>;
  functions: Map<string, Set<string>>;
  imports: Map<string, { from: string; name: string }>;
  looked: Set<string>;
}

/**
 * The members among `members` that the guard files `sources` guard, from their code and no text: a key of a guard table that dispatch
 * consumes, or a member the code branches on explicitly (`member === 'name'`, `case 'name'` of a switch on `member`). A guard table is a
 * `Record` to a scope or a guard: a declaration's value, or the return of a function typed so. A declared table is consumed when its own
 * file, or a file that imports it, looks `member` up in it (`TABLE[member]` or `Object.hasOwn(TABLE, member)`: the member is the
 * operand, so `TABLE[0]`, `TABLE['name']` and `Object.hasOwn(TABLE, 'name')` look up nothing); a function's table is consumed when a
 * consumed table spreads a call of the function (`...fn(kit)`), the function being one that the table's file declares or imports. A
 * reference is resolved to its declaration, in the file or through its import, never by a bare name across files. A name in a comment, a
 * string, a call argument, a string-literal union (the key type of a table), a type reference (`BrainEngine['name']`), a key of a nested
 * object, or a key of a table that nothing looks a member up in is no guard.
 */
export function guardedNames(sources: GuardSources, members: readonly string[]): Set<string> {
  const named = new Set<string>();
  const files = new Map<string, FileFacts>();
  const keysOf = (table: ts.Expression | undefined): TableFacts => {
    const found: TableFacts = { keys: new Set<string>(), spreads: [] };
    while (table && (ts.isParenthesizedExpression(table) || ts.isAsExpression(table) || ts.isSatisfiesExpression(table))) table = table.expression;
    if (!table || !ts.isObjectLiteralExpression(table)) return found;
    for (const prop of table.properties) {
      if (ts.isSpreadAssignment(prop)) {
        if (ts.isCallExpression(prop.expression) && ts.isIdentifier(prop.expression.expression)) found.spreads.push(prop.expression.expression.text);
        continue;
      }
      if (!prop.name) continue;
      if (ts.isIdentifier(prop.name)) found.keys.add(prop.name.text);
      else { const text = asString(prop.name); if (text !== undefined) found.keys.add(text); }
    }
    return found;
  };
  const isMember = (node: ts.Node): boolean => ts.isIdentifier(node) && node.text === 'member';
  const sourceMap = typeof sources === 'string' ? { 'guard.ts': sources } : sources;
  for (const [name, source] of Object.entries(sourceMap)) {
    const tree = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
    const facts: FileFacts = { tables: new Map(), functions: new Map(), imports: new Map(), looked: new Set() };
    files.set(posix.normalize(name), facts);
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
        for (const spec of node.importClause.namedBindings.elements) {
          facts.imports.set(spec.name.text, { from: posix.normalize(posix.join(posix.dirname(name), node.moduleSpecifier.text)), name: (spec.propertyName ?? spec.name).text });
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isGuardTable(node.type)) facts.tables.set(node.name.text, keysOf(node.initializer));
      if (ts.isFunctionDeclaration(node) && node.name && isGuardTable(node.type) && node.body) {
        const keys = facts.functions.get(node.name.text) ?? new Set<string>();
        const returns = (n: ts.Node): void => { if (ts.isReturnStatement(n)) for (const k of keysOf(n.expression).keys) keys.add(k); else if (!ts.isFunctionLike(n) || n === node) ts.forEachChild(n, returns); };
        returns(node);
        facts.functions.set(node.name.text, keys);
      }
      if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && isMember(node.argumentExpression)) facts.looked.add(node.expression.text);
      if (ts.isCallExpression(node) && node.expression.getText() === 'Object.hasOwn' && node.arguments[0] && ts.isIdentifier(node.arguments[0]) && node.arguments[1] && isMember(node.arguments[1])) facts.looked.add(node.arguments[0].text);
      if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)) {
        const text = isMember(node.left) ? asString(node.right) : isMember(node.right) ? asString(node.left) : undefined;
        if (text !== undefined) named.add(text);
      }
      if (ts.isSwitchStatement(node) && isMember(node.expression)) {
        for (const clause of node.caseBlock.clauses) if (ts.isCaseClause(clause)) { const text = asString(clause.expression); if (text !== undefined) named.add(text); }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  /** The file and name that `local`, as `file` refers to it, is declared under (a declaration of the file, or through its import). */
  const declaredAs = (file: string, local: string, kind: 'tables' | 'functions'): { file: string; name: string } | undefined => {
    const here = files.get(file);
    if (!here) return undefined;
    if (here[kind].has(local)) return { file, name: local };
    const imported = here.imports.get(local);
    if (!imported) return undefined;
    const target = [imported.from, `${imported.from}.ts`, imported.from.replace(/\.js$/, '.ts')].find(path => files.get(path)?.[kind].has(imported.name));
    return target ? { file: target, name: imported.name } : undefined;
  };
  const consumedFunctions = new Set<string>();
  const consumedTables = new Set<string>();
  for (const [file, facts] of files) {
    for (const local of facts.looked) {
      const table = declaredAs(file, local, 'tables');
      const id = table && `${table.file}#${table.name}`;
      if (!table || consumedTables.has(id!)) continue;
      consumedTables.add(id!);
      const found = files.get(table.file)!.tables.get(table.name)!;
      for (const key of found.keys) named.add(key);
      for (const spread of found.spreads) {
        const fn = declaredAs(table.file, spread, 'functions');
        if (fn) consumedFunctions.add(`${fn.file}#${fn.name}`);
      }
    }
  }
  for (const id of consumedFunctions) {
    const [file, name] = id.split('#') as [string, string];
    for (const key of files.get(file)!.functions.get(name) ?? []) named.add(key);
  }
  return new Set(members.filter(m => named.has(m)));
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
    classed: tsvMembers(readFileSync(join(root, HAND_FILE), 'utf8')),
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
