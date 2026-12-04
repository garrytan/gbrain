#!/usr/bin/env bun
/**
 * The remote read guard sweep (multi-user lane L3, slice g4; coordinator ruling EMBER-L3-g4S5-findings:1736-PST).
 *
 * Every member of OWNER_IPC_REMOTE_READS (the frozen hand list and the typed additions, owner-ipc/routes.ts) is one a remote
 * client may call with arguments it chose. This lists each such member that takes a declared parameter and has none of:
 *   - a row of test/fixtures/served-member-lists/a1-arg-guards.tsv (a known open hazard),
 *   - a row of test/fixtures/served-member-lists/a1-hand-reads.tsv (a hand read with a class),
 *   - a guard in a server guard file (served/remote-*.ts, served/retrieval-event-policy.ts): a key of a table of scopes or guards that dispatch consumes
 *     (a `Record` to a scope or a guard) or a member the code branches on (`member === 'name'`); a mention in a comment, a string or a
 *     type is no guard.
 * A member with no declared parameter takes nothing from the client, and the text-only functions below take only text, so neither is listed.
 * A member whose declaration is not found is listed (no argument is not proven). The rule reads parameters, not what the store does
 * with them: a listed member is one nobody has classified, not one that leaks.
 *
 * Usage: `bun scripts/remote-read-guard-sweep.ts` prints each listed member with its parameters and the count, and exits 1 when the count is not 0.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

/**
 * The members among `members` that the guard files `sources` guard, from their code and no text: a key of a guard table that dispatch
 * consumes, or a member the code branches on explicitly (`member === 'name'`, `case 'name'` of a switch on `member`). A guard table is a
 * `Record` to a scope or a guard: a declaration's value, or the return of a function typed so. A declared table is consumed when code
 * looks a member up in it (`TABLE[member]` or `Object.hasOwn(TABLE, member)`, in its file); a function's table is consumed when a
 * consumed table spreads a call of the function (`...fn(kit)`, in any of the files). A name in a comment, a string, a call argument,
 * a string-literal union (the key type of a table), a type reference (`BrainEngine['name']`), a key of a nested object, or a key of a
 * table that nothing looks a member up in is no guard.
 */
export function guardedNames(sources: string | readonly string[], members: readonly string[]): Set<string> {
  const named = new Set<string>();
  const functionTables = new Map<string, Set<string>>();
  const consumedFunctions = new Set<string>();
  const keysOf = (table: ts.Expression | undefined): { keys: Set<string>; spreads: string[] } => {
    const found = { keys: new Set<string>(), spreads: [] as string[] };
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
  for (const source of typeof sources === 'string' ? [sources] : sources) {
    const tree = ts.createSourceFile('guard.ts', source, ts.ScriptTarget.Latest, true);
    const tables = new Map<string, { keys: Set<string>; spreads: string[] }>();
    const looked = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isGuardTable(node.type)) tables.set(node.name.text, keysOf(node.initializer));
      if (ts.isFunctionDeclaration(node) && node.name && isGuardTable(node.type) && node.body) {
        const keys = functionTables.get(node.name.text) ?? new Set<string>();
        const returns = (n: ts.Node): void => { if (ts.isReturnStatement(n)) for (const k of keysOf(n.expression).keys) keys.add(k); else if (!ts.isFunctionLike(n) || n === node) ts.forEachChild(n, returns); };
        returns(node);
        functionTables.set(node.name.text, keys);
      }
      if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression)) looked.add(node.expression.text);
      if (ts.isCallExpression(node) && node.expression.getText() === 'Object.hasOwn' && node.arguments[0] && ts.isIdentifier(node.arguments[0])) looked.add(node.arguments[0].text);
      if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)) {
        const name = isMember(node.left) ? asString(node.right) : isMember(node.right) ? asString(node.left) : undefined;
        if (name !== undefined) named.add(name);
      }
      if (ts.isSwitchStatement(node) && isMember(node.expression)) {
        for (const clause of node.caseBlock.clauses) if (ts.isCaseClause(clause)) { const name = asString(clause.expression); if (name !== undefined) named.add(name); }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    for (const [name, table] of tables) {
      if (!looked.has(name)) continue;
      for (const key of table.keys) named.add(key);
      for (const fn of table.spreads) consumedFunctions.add(fn);
    }
  }
  for (const fn of consumedFunctions) for (const key of functionTables.get(fn) ?? []) named.add(key);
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
  const guarded = guardedNames(files.map(f => readFileSync(join(root, GUARD_DIR, f), 'utf8')), remote);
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
