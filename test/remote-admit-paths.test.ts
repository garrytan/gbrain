/**
 * The admit paths of a remote read (multi-user lane L3, slice g4):
 * scripts/remote-read-guard-sweep.ts lists the members of OWNER_IPC_REMOTE_READS that take an argument and have no pin
 * row, class or guard. That list is the whole remote surface only if no other path lets a member through for a remote
 * caller. This file pins every such path, so a new one fails here until it is added to the sweep or ruled out in writing.
 *
 * 1. Protects: (a) the closed set of admit sets that routes.ts exports for a remote caller; (b) the exact functions that
 *    consult them (the owner's and the served session's refusal, both clients) and how each consults them; (c) that no
 *    function that consults them admits a member by a name written in it except the four pinned socket-only liveness
 *    comparisons; (d) the two non-read sets, each member ruled out of the sweep with its reason; (e) the probe token's
 *    one member; (f) whole operations, which are operations of
 *    a closed list and never an engine member.
 * 2. Fails on: a new `OWNER_IPC_REMOTE_*` export, a new file or function that consults one, a set consulted in a new way
 *    (a new spread, a loop, a lookup other than `.has`), an unclassified member-name comparison in a refusal function,
 *    a changed side write or transaction setting, a probe member that takes an argument or is not a remote read, a whole operation
 *    admitted on a `call` frame or for a member other than the owner's run-operation member.
 * 3. Seam: real source files, parsed with the TypeScript AST, and real exports. The socket predicate alone gets a
 *    minimal store-mode object (no store or I/O); its admission/refusal implementation is not replaced.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as ts from 'typescript';
import { guardedNames, loadSweepInputs } from '../scripts/remote-read-guard-sweep.ts';
import { OWNER_RUN_OPERATION } from '../src/core/rust-engine/owner-ipc/forwarded-names.ts';
import * as routes from '../src/core/rust-engine/owner-ipc/routes.ts';
import { PROBE_TOKEN_MEMBER } from '../src/core/rust-engine/served/auth.ts';
import { ownerRemoteRefusal } from '../src/core/rust-engine/owner-ipc/remote-check.ts';
import { REMOTE_WHOLE_OPERATIONS, remoteWholeOperationCall } from '../src/core/rust-engine/served/remote-whole-ops.ts';

const ROOT = join(import.meta.dir, '..');
const SRC = join(ROOT, 'src');
const ADMIT = /^OWNER_IPC_REMOTE_/;
const ENGINE_DIR = 'src/core/rust-engine/';

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}

const parse = (path: string): ts.SourceFile => ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);

/** The innermost function a node sits in, as its name; an anonymous callback takes the name of the function around it. */
function enclosingFunction(node: ts.Node): ts.Node | undefined {
  for (let up: ts.Node | undefined = node.parent; up; up = up.parent) {
    if ((ts.isFunctionDeclaration(up) || ts.isMethodDeclaration(up)) && up.name) return up;
    if (ts.isVariableDeclaration(up) && up.initializer && (ts.isArrowFunction(up.initializer) || ts.isFunctionExpression(up.initializer))) return up;
  }
  return undefined;
}

/** The innermost function of any kind (a callback too) around a node: the smallest body that holds a lookup. */
function innermostCallable(node: ts.Node): ts.Node | undefined {
  for (let up: ts.Node | undefined = node.parent; up; up = up.parent) if (ts.isFunctionLike(up)) return up;
  return undefined;
}

const functionName = (fn: ts.Node | undefined): string => !fn ? '(top level)'
  : ts.isVariableDeclaration(fn) ? fn.name.getText() : (fn as ts.FunctionDeclaration).name!.getText();

interface Reference { file: string; fn: string; use: string; node: ts.Node }

/**
 * Every reference to an admit set outside a plain import and outside the declaration itself, as `file | function | SET.use`.
 * An import under another name, a namespace import of routes.ts and a set named by a string are references too, so a set
 * cannot be reached by a name this scan does not read.
 */
function admitReferences(): Reference[] {
  const found: Reference[] = [];
  for (const path of sourceFiles(SRC)) {
    const text = readFileSync(path, 'utf8');
    if (!text.includes('OWNER_IPC_REMOTE_') && !/owner-ipc\/routes|\.\/routes\.ts/.test(text)) continue;
    const file = relative(ROOT, path);
    const add = (node: ts.Node, use: string): void => { found.push({ file, fn: functionName(enclosingFunction(node)), use, node }); };
    const visit = (node: ts.Node): void => {
      const declaration = ts.isIdentifier(node) && ts.isVariableDeclaration(node.parent) && node.parent.name === node;
      if (ts.isImportSpecifier(node) && node.propertyName && ADMIT.test(node.propertyName.text)) add(node, `${node.propertyName.text} (imported as ${node.name.text})`);
      else if (ts.isNamespaceImport(node) && /(^|\/)routes\.ts$/.test((node.parent.parent.moduleSpecifier as ts.StringLiteral).text)) add(node, 'routes.ts (namespace import)');
      else if (ts.isStringLiteralLike(node) && ADMIT.test(node.text) && !ts.isImportDeclaration(node.parent)) add(node, `${node.text} (named by a string)`);
      else if (ts.isIdentifier(node) && ADMIT.test(node.text) && !ts.isImportSpecifier(node.parent) && !declaration) {
        const parent = node.parent;
        const use = ts.isPropertyAccessExpression(parent) && parent.expression === node && ts.isCallExpression(parent.parent) ? `${node.text}.${parent.name.text}`
          : `${node.text} (not a lookup)`;
        add(node, use);
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(path));
  }
  return found;
}

/** A list of string literals, as an array or a Set of one: `['a', 'b']`, `new Set(['a'])`. */
const isLiteralList = (n: ts.Node | undefined): boolean => !!n && (ts.isArrayLiteralExpression(n) ? n.elements.length > 0 && n.elements.every(e => ts.isStringLiteralLike(e))
  : ts.isNewExpression(n) && n.expression.getText() === 'Set' && isLiteralList(n.arguments?.[0]));

/**
 * Comparisons and lookups that name a member by a string written in the code: `member === 'x'`, `.has('x')`, `case 'x'` on a
 * member, and a member looked up in a written list (`['x'].includes(member)`, `new Set([...]).has(member)`, or a const in the
 * same file that holds such a list, however far from its use).
 */
function memberNameLiterals(fn: ts.Node): string[] {
  const hits: string[] = [];
  const lists = new Set<string>();
  const declared = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isLiteralList(node.initializer)) lists.add(node.name.text);
    ts.forEachChild(node, declared);
  };
  declared(fn.getSourceFile());
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(node.operatorToken.kind)) {
      const sides = [node.left, node.right];
      const literal = sides.some(s => ts.isStringLiteralLike(s));
      const memberSide = sides.some(s => /^(member|name|fn)$/.test(s.getText()) || /\.member$/.test(s.getText()));
      if (literal && memberSide) hits.push(node.getText());
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(has|includes)$/.test(node.expression.name.text)
      && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]!) && !/^caps$/.test(node.expression.expression.getText())) hits.push(node.getText());
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(has|includes)$/.test(node.expression.name.text)
      && node.arguments.length === 1 && /^(member|name|fn)$|\.member$/.test(node.arguments[0]!.getText())) {
      const recv = node.expression.expression;
      if (isLiteralList(recv) || (ts.isIdentifier(recv) && !ADMIT.test(recv.text) && lists.has(recv.text))) hits.push(node.getText());
    }
    if (ts.isSwitchStatement(node) && /^(member|name)$/.test(node.expression.getText())) {
      for (const clause of node.caseBlock.clauses) if (ts.isCaseClause(clause)) hits.push(`case ${clause.expression.getText()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return hits;
}

describe('the admit sets of a remote caller', () => {
  test('routes.ts exports exactly these remote sets, and nothing else with remote in its name', () => {
    const named = Object.keys(routes).filter(k => /remote/i.test(k)).sort();
    expect(named).toEqual(['OWNER_IPC_REMOTE_DENY', 'OWNER_IPC_REMOTE_HAND_READS', 'OWNER_IPC_REMOTE_READS', 'OWNER_IPC_REMOTE_SIDE_WRITES',
      'OWNER_IPC_REMOTE_TXN_SETTINGS', 'OWNER_IPC_REMOTE_TYPED_READS']);
    const exported = parse(join(SRC, 'core/rust-engine/owner-ipc/routes.ts')).statements
      .filter(ts.isVariableStatement).flatMap(s => s.declarationList.declarations.map(d => d.name.getText())).filter(n => ADMIT.test(n)).sort();
    expect(exported).toEqual(named);
  });

  test('the reads a remote caller may send are the hand reads and the typed reads, and no set but those two feeds them', () => {
    expect([...routes.OWNER_IPC_REMOTE_READS].sort()).toEqual([...new Set([...routes.OWNER_IPC_REMOTE_HAND_READS, ...routes.OWNER_IPC_REMOTE_TYPED_READS])].sort());
    for (const set of [routes.OWNER_IPC_REMOTE_SIDE_WRITES, routes.OWNER_IPC_REMOTE_TXN_SETTINGS]) {
      expect([...set].filter(m => routes.OWNER_IPC_REMOTE_READS.has(m))).toEqual([]);
    }
  });

  test('only these functions consult an admit set, with each use pinned', () => {
    // One entry per reference, so a second lookup of a set in the same function is a change too.
    const uses = admitReferences().map(r => `${r.file.replace(ENGINE_DIR, '')} | ${r.fn} | ${r.use}`).sort();
    expect(uses).toEqual([
      'owner-ipc/client.ts | installOwnerClient | OWNER_IPC_REMOTE_READS.has',
      'owner-ipc/client.ts | request | OWNER_IPC_REMOTE_READS.has',
      'owner-ipc/remote-check.ts | ownerRemoteRefusal | OWNER_IPC_REMOTE_READS.has',
      'owner-ipc/remote-check.ts | ownerRemoteRefusal | OWNER_IPC_REMOTE_SIDE_WRITES.has',
      // The two lists that feed OWNER_IPC_REMOTE_READS (its only source); a new list must be added to that union and to the sweep.
      'owner-ipc/routes.ts | (top level) | OWNER_IPC_REMOTE_HAND_READS (not a lookup)',
      'owner-ipc/routes.ts | (top level) | OWNER_IPC_REMOTE_TYPED_READS (not a lookup)',
      // Classification of a retry (read or write), not an admit: the set only adds members to the reads that may be re-run.
      'owner-ipc/routes.ts | ownerMemberOnlyReads | OWNER_IPC_REMOTE_READS.has',
      'served/client.ts | request | OWNER_IPC_REMOTE_READS.has',
      'served/client.ts | request | OWNER_IPC_REMOTE_SIDE_WRITES.has',
      'served/remote-member-policy.ts | readsAs | OWNER_IPC_REMOTE_READS.has',
      'served/remote-member-policy.ts | remoteMemberPolicy | OWNER_IPC_REMOTE_SIDE_WRITES.has',
      'served/session.ts | remoteCallRefusal | OWNER_IPC_REMOTE_READS.has',
      'served/session.ts | remoteCallRefusal | OWNER_IPC_REMOTE_SIDE_WRITES.has',
      'served/session.ts | remoteCallRefusal | OWNER_IPC_REMOTE_TXN_SETTINGS.has',
      // Refusal classification only: enumerates the reads, then gates reads outside its closed floor classes.
      'served/remote-trust-floor.ts | readsRefusedUnderFloor | OWNER_IPC_REMOTE_READS (not a lookup)',
      'served/remote-trust-floor.ts | remoteTrustFloorGate | OWNER_IPC_REMOTE_READS.has',
    ].sort());
  });

  test('only the two socket receipt liveness checks compare member names, exactly four comparisons', () => {
    const named = new Map<string, string[]>();
    for (const r of admitReferences()) {
      const fn = innermostCallable(r.node);
      if (fn) named.set(`${r.file} | ${r.fn} | ${fn.getStart()}`, memberNameLiterals(fn));
    }
    // T-C4 is a socket-only exception, not a served-wire admit or a general literal allowlist. Keep the file,
    // function, direction and count of all four comparisons pinned; another function with the same name is extra.
    const literals = [...named].filter(([, hits]) => hits.length > 0)
      .map(([key, hits]) => [key.replace(ENGINE_DIR, '').replace(/ \| \d+$/, ''), hits]).sort();
    expect(literals).toEqual([
      ['owner-ipc/client.ts | request', ["member !== 'readCredentialMemberId'", "member !== 'readLiveMember'"]],
      ['owner-ipc/remote-check.ts | ownerRemoteRefusal', ["member === 'readCredentialMemberId'", "member === 'readLiveMember'"]],
    ]);
    expect(named.size).toBeGreaterThanOrEqual(6);
  });

  test('the pinned receipt liveness exceptions admit only the owner socket, never the served wire', () => {
    // The real predicate reads only the store's mode here; no live store or native addon is required.
    const engine = { openStoreIfOpen: () => ({ multiuser: true }) };
    for (const member of ['readCredentialMemberId', 'readLiveMember']) {
      expect(routes.OWNER_IPC_REMOTE_READS.has(member)).toBe(false);
      const frame = { t: 'call', remote: true };
      expect(ownerRemoteRefusal(engine, frame, member, true, false)).toBeNull();
      expect(ownerRemoteRefusal(engine, frame, member, true, true)).toMatchObject({ code: 'engine_capability_missing' });
    }
    for (const servedWire of [false, true]) {
      expect(ownerRemoteRefusal(engine, { t: 'call', remote: true }, 'notARemoteMember', true, servedWire))
        .toMatchObject({ code: 'engine_capability_missing' });
    }
  });

  test('a name written in a refusal function is found by the finder (it is not blind)', () => {
    const fn = (source: string): ts.Node => parse_(source).statements.at(-1)!;
    const parse_ = (source: string): ts.SourceFile => ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
    expect(memberNameLiterals(fn("function f(member: string) { if (member === 'readAny') return null; }"))).toEqual(["member === 'readAny'"]);
    expect(memberNameLiterals(fn("function f(member: string) { return new Set(['a']).has('readAny'); }"))).toEqual(["new Set(['a']).has('readAny')"]);
    expect(memberNameLiterals(fn("function f(member: string) { switch (member) { case 'readAny': return 1; } }"))).toEqual(["case 'readAny'"]);
    expect(memberNameLiterals(fn("function f(member: string) { return ['readAny'].includes(member); }"))).toEqual(["['readAny'].includes(member)"]);
    expect(memberNameLiterals(fn("function f(member: string) { return new Set(['a', 'readAny']).has(member); }"))).toEqual(["new Set(['a', 'readAny']).has(member)"]);
    expect(memberNameLiterals(fn("const NAMES = new Set(['readAny']); function f(member: string) { return NAMES.has(member); }"))).toEqual(['NAMES.has(member)']);
    expect(memberNameLiterals(fn("function f(kind: string, member: string) { return kind === 'call' && OWNER_IPC_REMOTE_READS.has(member); }"))).toEqual([]);
  });
});

describe('the members that are admitted without being a read', () => {
  // Why neither is on the sweep: a side write is a write whose argument is scope-checked by the server; a transaction
  // setting takes no member argument. Each member below needs its reason to stay out of OWNER_IPC_REMOTE_READS.
  const SIDE_WRITES = new Map([
    ['bumpPageRetrievals', 'a usage stamp for page ids; a key of PAGE_ID_GUARDS (served/remote-member-policy.ts)'],
    ['insertRetrievalEvents', 'a usage stamp with the page slugs; a `member ===` branch (served/retrieval-event-policy.ts)'],
    ['upsertSessionState', 'the delta session cursor write; a `member ===` branch binds source, client namespace and session id to the claim (served/remote-member-policy.ts sideWritePolicy, served/session-state-policy.ts)'],
    ['ageOutSessionState', 'the delta first-wake session garbage collection; a `member ===` branch pins its one argument (served/session-state-policy.ts)'],
    ['capSessionStatePerClient', 'the delta first-wake per-client session cap; a `member ===` branch pins its one argument (served/session-state-policy.ts)'],
  ]);

  test('the side writes are exactly these five, and the server guards the argument of each', () => {
    expect([...routes.OWNER_IPC_REMOTE_SIDE_WRITES].sort()).toEqual([...SIDE_WRITES.keys()].sort());
    const guardFiles = ['served/remote-member-policy.ts', 'served/retrieval-event-policy.ts']
      .map(f => readFileSync(join(SRC, 'core/rust-engine', f), 'utf8'));
    const guarded = new Set(guardFiles.flatMap(source => [...guardedNames(source, [...SIDE_WRITES.keys()])]));
    expect([...guarded].sort()).toEqual([...SIDE_WRITES.keys()].sort());
  });

  test('the transaction setting is one member, outside every read list, and takes no scope argument', () => {
    expect([...routes.OWNER_IPC_REMOTE_TXN_SETTINGS]).toEqual(['beginSnapshotRead']);
    expect(Object.hasOwn(routes.OWNER_IPC_REMOTE_DENY, 'beginSnapshotRead')).toBe(true);
    for (const engine of ['postgres-engine.ts', 'pglite-engine.ts']) {
      const declaration = readFileSync(join(SRC, 'core', engine), 'utf8').match(/^\s*beginSnapshotRead\(([^)]*)\)/m);
      expect(declaration?.[1]).toBe('opts?: { readOnly?: boolean }');
    }
  });

  test('a transaction setting crosses only inside a held transaction', () => {
    const source = readFileSync(join(SRC, 'core/rust-engine/served/session.ts'), 'utf8');
    expect(source).toContain("if (kind === 'call' && inTxn && OWNER_IPC_REMOTE_TXN_SETTINGS.has(member)) return null;");
  });
});

describe('the probe token and whole operations', () => {
  test('the probe token may call one member; it is a read with no parameter, so it takes no scope', () => {
    expect(PROBE_TOKEN_MEMBER).toBe('readPersistenceBrainId');
    expect(routes.OWNER_IPC_REMOTE_READS.has(PROBE_TOKEN_MEMBER)).toBe(true);
    expect(loadSweepInputs(ROOT).params.get(PROBE_TOKEN_MEMBER)).toEqual([]);
  });

  test('a whole operation is a `fn` frame of the owner\'s run-operation member with a name of the closed list, never a member', () => {
    const args = (name: string): unknown[] => [name, {}, {}, { auth: undefined }];
    const names = Object.keys(REMOTE_WHOLE_OPERATIONS);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(Object.hasOwn(routes.OWNER_IPC_REMOTE_READS, name) || routes.OWNER_IPC_REMOTE_READS.has(name)).toBe(false);
      expect(remoteWholeOperationCall('call', OWNER_RUN_OPERATION, args(name))).toBe(false);
      expect(remoteWholeOperationCall('fn', 'readSourceRow', args(name))).toBe(false);
    }
    expect(remoteWholeOperationCall('fn', OWNER_RUN_OPERATION, args('not_an_operation'))).toBe(false);
  });
});
