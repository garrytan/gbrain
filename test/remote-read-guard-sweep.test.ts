/**
 * The remote read guard sweep (multi-user lane L3, slice g4; coordinator ruling EMBER-L3-g4S5-findings:1736-PST): the
 * rows of test/fixtures/served-member-lists/a1-arg-guards.tsv list only reads that have no server guard, so a read that
 * takes an argument the client chose and is on neither list nor guarded was invisible to the lock (a review found four
 * allowlisted fact readers in that state). scripts/remote-read-guard-sweep.ts compares every member of
 * OWNER_IPC_REMOTE_READS (the hand list and the typed additions) against the pin file, the hand-read class file and the
 * guard tables of served/, and lists each member with a declared parameter that has none of them.
 *
 * 1. Protects: the sweep's rule on injected lists (a member with a parameter and no row, class or named guard is listed with its
 *    parameters; a row, a class, a guard (a table key or a member branch), no parameter, or a text-only function takes it off the list; a member whose
 *    declaration is not found stays on it), the readers of the real tree (parameters from the engine member declarations,
 *    guard evidence from the dispatch tables and member branches of the served guard files, no other mention).
 * 2. Fails on: a rule change that hides a member, a reader that misses a declaration or counts a comment, a string, a type or any
 *    other mention of a member's name as a guard.
 * 3. Seam: none; the real files as they are. The sweep is a step of the A1 slice gate (scripts/a1-slice-gates.tsv) and a test here:
 *    a remote read with a parameter and no pin row, hand-read row or guard fails the real-tree test below, so a new one must be classified.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';
import { ADMISSION_READS, guardedNames, loadSweepInputs, sweepRemoteReads, type SweepInputs } from '../scripts/remote-read-guard-sweep.ts';

const ROOT = join(import.meta.dir, '..');
const inputs = (over: Partial<SweepInputs> = {}): SweepInputs => ({
  remote: ['readThing', 'listThing'], pins: new Set(), classed: new Set(), guarded: new Set(),
  params: new Map([['readThing', ['id:number']], ['listThing', ['sourceIds:string[]', 'ids:number[]']]]), textOnly: new Map(), ...over,
});

describe('the sweep rule', () => {
  test('lists a remote member that takes an argument and has no row, class or guard, with its parameters', () => {
    expect(sweepRemoteReads(inputs())).toEqual([{ member: 'listThing', params: ['sourceIds:string[]', 'ids:number[]'] }, { member: 'readThing', params: ['id:number'] }]);
  });

  test('a pin row, a hand-read class, a named guard, no parameter or a text-only function takes a member off the list', () => {
    expect(sweepRemoteReads(inputs({ pins: new Set(['readThing']) })).map(r => r.member)).toEqual(['listThing']);
    expect(sweepRemoteReads(inputs({ classed: new Set(['readThing']) })).map(r => r.member)).toEqual(['listThing']);
    expect(sweepRemoteReads(inputs({ guarded: new Set(['readThing', 'listThing']) }))).toEqual([]);
    expect(sweepRemoteReads(inputs({ params: new Map([['readThing', []], ['listThing', []]]) }))).toEqual([]);
    expect(sweepRemoteReads(inputs({ textOnly: new Map([['readThing', 'a function of its text'], ['listThing', 'a function of its text']]) }))).toEqual([]);
  });

  test('a member whose declaration is not found stays on the list: no argument is not proven', () => {
    expect(sweepRemoteReads(inputs({ remote: ['readUnknown'], params: new Map() }))).toEqual([{ member: 'readUnknown', params: ['?'] }]);
  });

  test('an admission read placed in the remote set is reported open until it receives independent evidence', () => {
    const remote = [...ADMISSION_READS.keys()];
    expect(sweepRemoteReads(inputs({ remote, params: new Map(remote.map(member => [member, ['handle:string']])) })))
      .toEqual(remote.sort().map(member => ({ member, params: ['handle:string'] })));
  });

  test('a guard is a key of a table of scopes or guards or an explicit member branch, never a comment', () => {
    const source = [
      'const SCOPES: Readonly<Record<string, ArgScope>> = {',
      '  // readCommented: nothing',
      '  readKey: (a) => a,',
      "  'readQuotedKey': scope,",
      '  ...other,',
      '  ...more(kit),',
      '};',
      'function pick(member: string) { return Object.hasOwn(SCOPES, member) ? SCOPES[member] : undefined; }',
      "export function more(kit: Kit): Record<'readReturned' | 'readUnionOnly', ArgScope> {",
      '  return { readReturned: scope } as never;',
      '}',
      'function branch(member: string) {',
      "  if (member === 'readBranch') return 1;",
      "  switch (member) { case 'readCase': return 2; }",
      '}',
    ].join('\n');
    expect([...guardedNames(source, ['readThing', 'readCommented', 'readKey', 'readQuotedKey', 'readReturned', 'readUnionOnly', 'readBranch', 'readCase'])].sort())
      .toEqual(['readKey', 'readQuotedKey', 'readReturned']);
  });
});

describe('structural member-branch guards', () => {
  const names = ['readDirect', 'readTernary', 'readOther', 'readShadow', 'readPlain'];

  test('counts only the exact member comparison that returns a guard from a member factory', () => {
    const source = [
      'type Member = (...args: unknown[]) => unknown;',
      'declare const wrap: () => Member;',
      'export function select(member: string): Member | undefined {',
      "  if (member === 'readDirect') return (...args) => wrap()(...args);",
      "  if (member === 'readPlain') return undefined;",
      "  if (other === 'readOther') return wrap();",
      "  { const member = 'readShadow'; if (member === 'readShadow') return wrap(); }",
      '  return undefined;',
      '}',
    ].join('\n');
    expect([...guardedNames(source, names)]).toEqual(['readDirect']);
  });

  test('counts only exact member ternaries that select a guard call', () => {
    const source = [
      'type Member = (...args: unknown[]) => unknown;',
      'declare const wrap: () => Member;',
      'export function select(member: string): Member | undefined {',
      "  const guarded = member === 'readDirect' ? wrap()",
      "    : member === 'readTernary' ? wrap() : undefined;",
      '  const unrelated = other === \'readOther\' ? wrap() : undefined;',
      "  const shadow = (() => { const member = 'readShadow'; return member === 'readShadow' ? wrap() : undefined; })();",
      '  return guarded ?? unrelated ?? shadow;',
      '}',
    ].join('\n');
    expect([...guardedNames(source, names)].sort()).toEqual(['readDirect', 'readTernary']);
  });
});

describe('a guard table counts only when dispatch consumes it', () => {
  const READ = ['  const scope = Object.hasOwn(SCOPES, member) ? SCOPES[member]! : undefined;'];
  const names = ['readTable', 'readSpread', 'readOrphan'];

  test('a table that nothing looks a member up in is no guard, even with the member as a key', () => {
    const source = ["const SCOPES: Readonly<Record<string, ArgScope>> = { readTable: scope };", 'export const unused = 1;'].join('\n');
    expect([...guardedNames(source, names)]).toEqual([]);
  });

  test('a table named only in a comment, a string or a type is not consumed', () => {
    const source = [
      "const SCOPES: Readonly<Record<string, ArgScope>> = { readTable: scope };",
      '// SCOPES[member] is read in dispatch',
      "const text = 'Object.hasOwn(SCOPES, member)';",
      'type Keys = keyof typeof SCOPES;',
    ].join('\n');
    expect([...guardedNames(source, names)]).toEqual([]);
  });

  test('a table that dispatch looks a member up in, by element access or hasOwn, is a guard', () => {
    const access = ["const SCOPES: Readonly<Record<string, ArgScope>> = { readTable: scope };", 'function pick(member: string) { return SCOPES[member]; }'].join('\n');
    const hasOwn = ["const SCOPES: Readonly<Record<string, ArgScope>> = { readTable: scope };", ...READ.map(l => `function pick(member: string) {\n${l}\n}`)].join('\n');
    expect([...guardedNames(access, names)]).toEqual(['readTable']);
    expect([...guardedNames(hasOwn, names)]).toEqual(['readTable']);
  });

  test('a lookup counts only with the member as its operand: a number, a literal key or another variable is no lookup of this member', () => {
    const table = "const SCOPES: Readonly<Record<string, ArgScope>> = { readTable: scope };";
    const lookups = ['SCOPES[0]', "SCOPES['metadata']", 'SCOPES[other]', 'SCOPES[member.length]', "Object.hasOwn(SCOPES, 'metadata')", 'Object.hasOwn(SCOPES, other)', 'Object.hasOwn(SCOPES)', 'Object.hasOwn(member, SCOPES)'];
    const guarded = Object.fromEntries(lookups.map(lookup => [lookup, [...guardedNames([table, `function pick(member: string, other: string) { return ${lookup}; }`].join('\n'), names)]]));
    expect(guarded).toEqual(Object.fromEntries(lookups.map(lookup => [lookup, []])));
  });

  test('Object.hasOwn(TABLE, member) alone is a lookup, with no TABLE[member] anywhere', () => {
    const source = [
      "const SCOPES: Readonly<Record<string, ArgScope>> = { readTable: scope };",
      'function pick(member: string) { if (!Object.hasOwn(SCOPES, member)) return undefined; return run(member); }',
    ].join('\n');
    expect(source).not.toContain('SCOPES[');
    expect([...guardedNames(source, names)]).toEqual(['readTable']);
  });

  test('a function that returns a table counts only when a consumed table spreads its call', () => {
    const declared = "export function more(kit: Kit): Record<'readSpread', ArgScope> { return { readSpread: scope } as never; }";
    const orphan = [declared, "const SCOPES: Readonly<Record<string, ArgScope>> = { readTable: scope };", 'function pick(member: string) { return SCOPES[member]; }'].join('\n');
    const spread = [declared, "const SCOPES: Readonly<Record<string, ArgScope>> = { ...more(kit), readTable: scope };", 'function pick(member: string) { return SCOPES[member]; }'].join('\n');
    const spreadUnread = [declared, "const SCOPES: Readonly<Record<string, ArgScope>> = { ...more(kit), readTable: scope };"].join('\n');
    expect([...guardedNames(orphan, names)]).toEqual(['readTable']);
    expect([...guardedNames(spread, names)].sort()).toEqual(['readSpread', 'readTable']);
    expect([...guardedNames(spreadUnread, names)]).toEqual([]);
  });

  test('the function and the table it joins may be in different files, when the table\'s file imports the function', () => {
    const fileA = "export function more(kit: Kit): Record<'readSpread', ArgScope> { return { readSpread: scope } as never; }";
    const fileB = ["import { more } from './a.ts';", "const SCOPES: Readonly<Record<string, ArgScope>> = { ...more(kit) };", 'function pick(member: string) { return SCOPES[member]; }'].join('\n');
    const aliased = fileB.replace("import { more }", "import { more as extra }").replace('...more(kit)', '...extra(kit)');
    expect([...guardedNames({ 'a.ts': fileA, 'b.ts': fileB }, names)]).toEqual(['readSpread']);
    expect([...guardedNames({ 'a.ts': fileA, 'b.ts': aliased }, names)]).toEqual(['readSpread']);
    expect([...guardedNames({ 'a.ts': fileA }, names)]).toEqual([]);
  });

  test('a spread helper is the one the table\'s file declares or imports, never another file\'s function of the same name', () => {
    const elsewhere = "export function more(kit: Kit): Record<'readSpread', ArgScope> { return { readSpread: scope } as never; }";
    const lookup = 'function pick(member: string) { return SCOPES[member]; }';
    const table = "const SCOPES: Readonly<Record<string, ArgScope>> = { ...more(kit) };";
    const local = "function more(kit: Kit): Record<'readTable', ArgScope> { return { readTable: scope } as never; }";
    const noImport = [table, lookup].join('\n'); // `more` is declared nowhere this file can see
    const ownFunction = [local, table, lookup].join('\n');
    const otherSource = ["import { more } from './c.ts';", table, lookup].join('\n'); // c.ts has no such function
    expect([...guardedNames({ 'a.ts': elsewhere, 'b.ts': noImport }, names)]).toEqual([]);
    expect([...guardedNames({ 'a.ts': elsewhere, 'b.ts': ownFunction }, names)]).toEqual(['readTable']);
    expect([...guardedNames({ 'a.ts': elsewhere, 'b.ts': otherSource, 'c.ts': 'export const nothing = 1;' }, names)]).toEqual([]);
  });

  test('a table is the one the lookup\'s file declares or imports, never another file\'s table of the same name', () => {
    const declared = "export const SCOPES: Readonly<Record<string, ArgScope>> = { readTable: scope };";
    const lookup = 'function pick(member: string) { return SCOPES[member]; }';
    expect([...guardedNames({ 'a.ts': declared, 'b.ts': lookup }, names)]).toEqual([]);
    expect([...guardedNames({ 'a.ts': declared, 'b.ts': ["import { SCOPES } from './a.ts';", lookup].join('\n') }, names)]).toEqual(['readTable']);
    expect([...guardedNames({ 'a.ts': declared, 'b.ts': ["import { SCOPES as TABLE } from './a.ts';", 'function pick(member: string) { return TABLE[member]; }'].join('\n') }, names)]).toEqual(['readTable']);
    expect([...guardedNames({ 'a.ts': declared, 'b.ts': ["import { SCOPES } from './elsewhere.ts';", lookup].join('\n'), 'elsewhere.ts': 'export const other = 1;' }, names)]).toEqual([]);
  });

  test('an unconsumed table leaves its member on the sweep list', () => {
    const source = "const SCOPES: Readonly<Record<string, ArgScope>> = { readOrphan: scope };";
    const open = sweepRemoteReads(inputs({ remote: ['readOrphan'], params: new Map([['readOrphan', ['id:number']]]), guarded: guardedNames(source, ['readOrphan']) }));
    expect(open.map(r => r.member)).toEqual(['readOrphan']);
  });
});

describe('an unrelated mention of a member', () => {
  const source = [
    '/** readThing is guarded below.',
    ' * listThing too */',
    'const note = 1; // readInline is meant here',
    "const label = 'readString';",
    "const names = ['readQuoted', 'readInList'];",
    "const plain = { readPlainKey: 1 };",
    "const SCOPES: Readonly<Record<string, ArgScope>> = { holder: { readNested: 1 } };",
    "const other: Record<string, string> = { readOtherTable: 'x' };",
    "function f(other: string, member: string) { refusedForm('readArgument', 'what'); return other === 'readOtherName' || member === other; }",
    "export function g(): Record<'readUnion', ArgScope> { return { readUnionKey: scope } as never; }",
    "type T = ReturnType<BrainEngine['readTyped']>;",
  ].join('\n');
  const mentioned = ['readThing', 'listThing', 'readInline', 'readString', 'readQuoted', 'readInList', 'readPlainKey', 'readNested', 'readOtherTable', 'readArgument', 'readOtherName', 'readUnion', 'readTyped'];

  test('is no guard: a comment, a string, a list, a plain object, a nested key, a call argument, another comparison, a key type or a type reference', () => {
    expect([...guardedNames(source, mentioned)]).toEqual([]);
  });

  test('leaves the member on the sweep list', () => {
    const open = sweepRemoteReads(inputs({ remote: mentioned, params: new Map(mentioned.map(m => [m, ['id:number']])), guarded: guardedNames(source, mentioned) }));
    expect(open.map(r => r.member)).toEqual([...mentioned].sort());
  });
});


describe('lexically resolved guard bindings', () => {
  const names = ['readOuter', 'readParamShadow', 'readBlockShadow', 'readNestedShadow', 'readImport', 'readDefault'];

  test('excludes parameter, block and nested shadows from global guard evidence', () => {
    const source = [
      "const SCOPES: Readonly<Record<string, ArgScope>> = { readOuter: scope };",
      'function dispatch(member: string) { return SCOPES[member]; }',
      'function parameterShadow(member: string, SCOPES: Readonly<Record<string, ArgScope>>) { return SCOPES[member]; }',
      'function blockShadow(member: string) {',
      "  { const SCOPES: Readonly<Record<string, ArgScope>> = { readBlockShadow: scope }; return Object.hasOwn(SCOPES, member); }",
      '}',
      'function nestedShadow(member: string) {',
      "  const helper = () => { const SCOPES: Readonly<Record<string, ArgScope>> = { readNestedShadow: scope }; return Object.hasOwn(SCOPES, member); };",
      '  return helper();',
      '}',
    ].join('\n');
    expect([...guardedNames(source, names)].sort()).toEqual(['readOuter']);
  });

  test('resolves an imported helper only when that exact import binding reaches the consumed table', () => {
    const sources = {
      'helpers.ts': "export function more(): Record<'readImport', ArgScope> { return { readImport: scope }; }",
      'dispatch.ts': [
        "import { more } from './helpers.ts';",
        "const SCOPES: Readonly<Record<string, ArgScope>> = { ...more() };",
        'function dispatch(member: string) { return SCOPES[member]; }',
      ].join('\n'),
    };
    expect([...guardedNames(sources, names)]).toEqual(['readImport']);
  });
});

describe('directory module resolution', () => {
  test('resolves a subdirectory index once, without joining its directory twice', () => {
    const sources = {
      'helpers/index.ts': "export function more(): Record<'readDirectory', ArgScope> { return { readDirectory: scope }; }",
      'dispatch.ts': [
        "import { more } from './helpers';",
        "const SCOPES: Readonly<Record<string, ArgScope>> = { ...more() };",
        'function pick(member: string) { return SCOPES[member]; }',
      ].join('\n'),
    };
    expect([...guardedNames(sources, ['readDirectory'])]).toEqual(['readDirectory']);
  });
});

describe('folded guard helper exports', () => {
  const names = ['readNamed', 'readDefault', 'readCycle'];

  test('follows named re-exports and default imports to their declaration, while an unresolved cycle stays unguarded', () => {
    const sources = {
      'named.ts': "export function declared(): Record<'readNamed', ArgScope> { return { readNamed: scope }; }",
      'default.ts': "export default function(): Record<'readDefault', ArgScope> { return { readDefault: scope }; }",
      'folded-named.ts': "export { declared as more } from './named.ts';",
      'folded-default.ts': "export { default } from './default.ts';",
      'cycle-a.ts': "export { more } from './cycle-b.ts';",
      'cycle-b.ts': "export { more } from './cycle-a.ts';",
      'dispatch.ts': [
        "import { more as namedMore } from './folded-named.ts';",
        "import defaultMore from './folded-default.ts';",
        "import { more as cycleMore } from './cycle-a.ts';",
        "const SCOPES: Readonly<Record<string, ArgScope>> = { ...namedMore(), ...defaultMore(), ...cycleMore() };",
        'function pick(member: string) { return SCOPES[member]; }',
      ].join('\n'),
    };
    expect([...guardedNames(sources, names)].sort()).toEqual(['readDefault', 'readNamed']);
  });
});

describe('the readers of the real tree', () => {
  const real = loadSweepInputs(ROOT);

  test('reads the parameters of the engine member declarations', () => {
    expect(real.params.get('listPooledFactRows')).toEqual(['scope:FactsTrustSql.FactPoolScope', 'filters:FactsTrustSql.FactPoolFilters | undefined', 'ids:readonly number[]']);
    expect(real.params.get('readTrustGeneration')).toEqual([]);
  });

  test('reads the pin rows, hand classes, guard tables, and exactly the principal-session admission reads', () => {
    expect(real.pins.has('aliasCanonicalRefs')).toBe(true);
    expect(real.classed.has('getPage')).toBe(true);
    expect([...ADMISSION_READS]).toEqual([
      ['mintScope', 'admission reads (the guard itself): principal-session.ts:81 mints the server-side session handle'],
      ['scopeGrant', 'admission reads (the guard itself): principal-session.ts:82 loads the grant bound to that handle'],
      ['checkScope', 'admission reads (the guard itself): principal-session.ts:89 revalidates the stored handle before every call'],
      ['scopeCallerRecord', 'admission reads (the guard itself): principal-session.ts:105 derives caller access for the admitted call'],
    ]);
    expect([...ADMISSION_READS.keys()].filter(member => real.remote.includes(member))).toEqual([]);

    const file = 'src/core/rust-engine/principal-session.ts';
    const tree = ts.createSourceFile(file, readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const calls: { member: string; receiver: string; first: string | undefined }[] = [];
    let mintedHandle = false;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const member = node.expression.name.text;
        if (ADMISSION_READS.has(member)) calls.push({ member, receiver: node.expression.expression.getText(tree), first: node.arguments[0]?.getText(tree) });
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) && node.left.text === 'handle') {
        let expression: ts.Expression = node.right;
        if (ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === 'String' && expression.arguments.length === 1) expression = expression.arguments[0]!;
        while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)) expression = expression.expression;
        if (ts.isPropertyAccessExpression(expression) && expression.name.text === 'handle') expression = expression.expression;
        while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)) expression = expression.expression;
        if (ts.isAwaitExpression(expression)) expression = expression.expression;
        if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression)) mintedHandle = expression.expression.expression.getText(tree) === 'brain' && expression.expression.name.text === 'mintScope' && expression.arguments[0]?.getText(tree) === 'bearer';
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    expect(mintedHandle).toBe(true);
    expect(calls).toEqual([
      { member: 'mintScope', receiver: 'brain', first: 'bearer' },
      { member: 'scopeGrant', receiver: 'brain', first: 'handle' },
      { member: 'checkScope', receiver: 'brain', first: 'handle' },
      { member: 'scopeCallerRecord', receiver: 'brain', first: 'handle' },
      { member: 'checkScope', receiver: 'brain', first: 'handle' },
    ]);
    expect(new Set(calls.map(call => call.member))).toEqual(new Set(ADMISSION_READS.keys()));
    for (const member of ADMISSION_READS.keys()) expect(real.classed.has(member)).toBe(true);
    expect(real.classed.has('releaseScope')).toBe(false);
    for (const member of ['listPooledFactRows', 'listNearestFacts', 'readPageTitlesById', 'readFactWrittenDates', 'readHeldHitRows']) expect({ member, guarded: real.guarded.has(member) }).toEqual({ member, guarded: true });
    expect(real.remote.length).toBeGreaterThan(280);
  });

  test('no remote read with a parameter is left without a pin row, a hand-read row or a guard: the sweep lists 0 members', () => {
    expect(sweepRemoteReads(real)).toEqual([]);
  });

  test('a guarded or pinned member is not listed', () => {
    const listed = new Set(sweepRemoteReads(real).map(r => r.member));
    for (const member of ['listPooledFactRows', 'readPageTitlesById', 'aliasCanonicalRefs', 'getPage', 'wordLexemes']) expect({ member, listed: listed.has(member) }).toEqual({ member, listed: false });
  });
});
