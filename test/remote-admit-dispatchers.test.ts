/**
 * Every path that reaches an engine member or the store for a served or remote caller (multi-user lane L3, slice g4;
 * review G11). test/remote-admit-paths.test.ts pins the admit sets and the functions that look a member up in them. That
 * is the whole remote surface only if no frame kind, dispatcher branch or admission predicate lets a member through
 * without a lookup. This file pins those, each with a one-line reason, so a new one fails here until it is ruled on.
 *
 * 1. Protects: (a) the frame kinds the server side reads (the served session's switch, the owner socket's switch, the
 *    follower frames) and the order in the served call path: a remote refusal runs before the dispatcher or a held
 *    transaction is reached; (b) the held-transaction dispatcher (which branches pick a method, which members it can
 *    reach) and the transaction begin; (c) the follower capability and the store members it uses; (d) the owner-side
 *    admission predicate, the principal kinds and the local-versus-remote predicates, and every refusal-returning
 *    function; (e) callbacks, which settle a pending call and never name a member; plus the one other door, the
 *    principal session of the HTTP front. Also: the transaction frame's ops, calls and the position a commit answers;
 *    the follower's store reach through every function it calls; the owner dispatcher's choice of what to run after the
 *    remote check; the commit position reads (ruled in one const) and the owner-only gate of the HTTP front with no
 *    store; and, per server file, the exact set of `receiver.property` accesses on a store or an engine member.
 * 2. Fails on: a new frame kind, switch case or `.t` comparison in server-side code; a changed statement in the served
 *    call path, the held-transaction dispatcher, the transaction begin, the follower guard, the owner-side predicate
 *    or the callback handler; a new place that reaches the store or an engine member (a call to a sink in the lists
 *    below); a new function that returns `Error | null`; a changed principal kind; an admitted member that names a
 *    store method (`brain.x`, `x.y`); a third op in the transaction frame; a store access (or a repeat of one) added
 *    anywhere the follower session reaches, or in any server file, on a receiver named like a store or an engine member.
 *    Limits: a store held in a variable the name list does not know (`s`, `replica`) and not accessed through an engine
 *    method name; a dynamic callee in the follower call graph beyond a callback called at once; client modules (client*.ts);
 *    a changed meaning behind an unchanged statement (the body of a function called from a pinned one); a table lookup or a
 *    branch is not proof that a guard is enforced.
 * 3. Seam: none; the real source files, read with the TypeScript AST (comments and spacing do not count), and the real exports.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as ts from 'typescript';
import { OWNER_RUN_OPERATION } from '../src/core/rust-engine/owner-ipc/forwarded-names.ts';
import * as routes from '../src/core/rust-engine/owner-ipc/routes.ts';
import { remoteWholeOperationCall } from '../src/core/rust-engine/served/remote-whole-ops.ts';
import { SERVED_BRAIN_CALL, SERVED_STORE_CALL, SERVED_STORE_KEYS } from '../src/core/rust-engine/served/store-returning.ts';

const ROOT = join(import.meta.dir, '..');
const ENGINE = join(ROOT, 'src/core/rust-engine');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}

/** The server side: the served and owner-socket modules (not the clients) and the HTTP front's principal session. */
const serverFiles = (): string[] => [...sourceFiles(join(ENGINE, 'served')), ...sourceFiles(join(ENGINE, 'owner-ipc')), join(ENGINE, 'principal-session.ts')]
  .filter(path => !/(^|\/)client[^/]*\.ts$/.test(path)).sort();
const rel = (path: string): string => relative(ENGINE, path);
const parsed = new Map<string, ts.SourceFile>();
function parse(path: string): ts.SourceFile {
  if (!parsed.has(path)) parsed.set(path, ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true));
  return parsed.get(path)!;
}
const served = (name: string): ts.SourceFile => parse(join(ENGINE, name));

/** The source of a node with comments dropped and every run of space as one space: a comment or a re-wrap changes nothing. */
function code(node: ts.Node): string {
  const sf = node.getSourceFile();
  let out = '';
  const walk = (n: ts.Node): void => {
    if (ts.isJSDoc(n)) return;
    const kids = n.getChildren(sf);
    if (kids.length === 0) out += `${/\s|\//.test(sf.text.slice(n.getFullStart(), n.getStart(sf))) ? ' ' : ''}${n.getText(sf)}`;
    else kids.forEach(walk);
  };
  walk(node);
  return out.replace(/\s+/g, ' ').trim();
}

/** The innermost named function around a node (an anonymous callback takes the name of the one around it). */
function enclosing(node: ts.Node): string {
  for (let up: ts.Node | undefined = node.parent; up; up = up.parent) {
    if ((ts.isFunctionDeclaration(up) || ts.isMethodDeclaration(up)) && up.name) return up.name.getText();
    if (ts.isVariableDeclaration(up) && up.initializer && (ts.isArrowFunction(up.initializer) || ts.isFunctionExpression(up.initializer))) return up.name.getText();
  }
  return '(top level)';
}

/** The one function of this name in the file (a declaration, a method, or a variable holding an arrow or function). */
function functionNamed(sf: ts.SourceFile, name: string): ts.FunctionLikeDeclaration {
  const found: ts.FunctionLikeDeclaration[] = [];
  const visit = (n: ts.Node): void => {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name?.getText() === name && n.body) found.push(n);
    else if (ts.isVariableDeclaration(n) && n.name.getText() === name && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) found.push(n.initializer);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  expect(found.map(f => code(f).slice(0, 40))).toHaveLength(1);
  return found[0]!;
}

const statements = (fn: ts.FunctionLikeDeclaration): string[] => ts.isBlock(fn.body!) ? fn.body.statements.map(code) : [code(fn.body!)];

/** Every node of a kind inside `root`, in source order. */
function collect<T extends ts.Node>(root: ts.Node, is: (n: ts.Node) => n is T): T[] {
  const found: T[] = [];
  const visit = (n: ts.Node): void => { if (is(n)) found.push(n); ts.forEachChild(n, visit); };
  visit(root);
  return found;
}

/** An access path with parentheses, `as`, `satisfies`, `!` and `?.` dropped (`(store.brain as any)?.getPage` is `store.brain.getPage`), and a computed key as `[?]`. */
function flat(n: ts.Expression): string {
  if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n) || ts.isSatisfiesExpression(n)) return flat(n.expression);
  if (ts.isPropertyAccessExpression(n)) return `${flat(n.expression)}.${n.name.text}`;
  if (ts.isElementAccessExpression(n)) return `${flat(n.expression)}${ts.isStringLiteralLike(n.argumentExpression) ? `.${n.argumentExpression.text}` : '[?]'}`;
  return n.getText();
}

/** The method names of the engine interface and its member files (src/core/engine.ts, src/core/engine-members/*.ts). */
function engineMemberNames(): Set<string> {
  const names = new Set<string>();
  const core = join(ROOT, 'src/core');
  for (const path of [join(core, 'engine.ts'), ...sourceFiles(join(core, 'engine-members'))]) {
    for (const n of collect(parse(path), ts.isMethodSignature)) if (ts.isIdentifier(n.name)) names.add(n.name.text);
    for (const n of collect(parse(path), ts.isPropertySignature)) if (ts.isIdentifier(n.name) && n.type && ts.isFunctionTypeNode(n.type)) names.add(n.name.text);
  }
  return names;
}

/** A receiver whose last name says it holds a store, an engine or a transaction of one. */
const STORE_RECEIVER = /(^|\.)(store|brain|engine|rust|parent|tx|readBrain|follower)$/;

/**
 * Every access `receiver.name` in `root` where the receiver is named like a store (STORE_RECEIVER) or `name` is a method of the engine interface,
 * as `receiver.name` with ` xN` for a repeat; a computed key on such a receiver is `receiver[?]`. Parentheses, casts and `!` are dropped.
 */
function reach(root: ts.Node, members: Set<string>): string[] {
  const count = new Map<string, number>();
  const note = (key: string): void => { count.set(key, (count.get(key) ?? 0) + 1); };
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n)) {
      const receiver = flat(n.expression).replace(/\s+/g, ' ').slice(0, 48);
      if (STORE_RECEIVER.test(receiver) || members.has(n.name.text)) note(`${receiver}.${n.name.text}`);
    } else if (ts.isElementAccessExpression(n)) {
      const receiver = flat(n.expression).replace(/\s+/g, ' ').slice(0, 48);
      const key = ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : null;
      if (key === null ? STORE_RECEIVER.test(receiver) : STORE_RECEIVER.test(receiver) || members.has(key)) note(`${receiver}${key === null ? '[?]' : `.${key}`}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return [...count].map(([key, n]) => n > 1 ? `${key} x${n}` : key).sort();
}

/** Each key of `reasons` is an exact entry found in the code, and each carries a reason. */
function expectRuled(found: string[], reasons: Record<string, string>): void {
  expect([...found].sort()).toEqual(Object.keys(reasons).sort());
  for (const [entry, reason] of Object.entries(reasons)) expect({ entry, reason: reason.length >= 12 }).toEqual({ entry, reason: true });
}

/**
 * The ruling on the commit position (Garry Tan, provisional, pending a second review): the position reads are trunk-owned and stay as they are.
 * One const, so a change of ruling is one edit.
 */
const POSITION_READ_REASON = 'aggregate commit counter, disclosed by design on write results and min_position waits (I-2); no content';

/** Every call in `files` whose callee name is in `names`, as `file | function | callee` (a repeat adds `xN`). */
function calls(files: string[], names: RegExp, element = false): string[] {
  const count = new Map<string, number>();
  for (const path of files) {
    const visit = (n: ts.Node): void => {
      let callee: string | undefined;
      if (ts.isCallExpression(n)) {
        const c = n.expression;
        const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : '';
        if (names.test(name)) callee = ts.isIdentifier(c) ? name : c.getText().replace(/^\(.*\)\./s, '(...).').slice(0, 48);
      } else if (element && ts.isElementAccessExpression(n) && /engine/i.test(n.expression.getText())) callee = `[${n.argumentExpression.getText()}] on engine`;
      if (callee) { const key = `${rel(path)} | ${enclosing(n)} | ${callee}`; count.set(key, (count.get(key) ?? 0) + 1); }
      ts.forEachChild(n, visit);
    };
    visit(parse(path));
  }
  return [...count].map(([key, n]) => n > 1 ? `${key} x${n}` : key);
}

describe('(a) the frame kinds and the served call path', () => {
  /** Frame kinds read by server-side code, grouped per function as `file | function | kinds`. */
  const kindsRead = (): string[] => {
    const per = new Map<string, string[]>();
    for (const path of serverFiles().filter(p => !/follower-apply\.ts$/.test(p))) {
      const add = (n: ts.Node, kind: string): void => { const key = `${rel(path)} | ${enclosing(n)}`; per.set(key, [...per.get(key) ?? [], kind]); };
      const visit = (n: ts.Node): void => {
        if (ts.isBinaryExpression(n) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(n.operatorToken.kind)) {
          for (const [side, other] of [[n.left, n.right], [n.right, n.left]] as const) if (ts.isStringLiteralLike(other) && /(^|\.)t$/.test(side.getText())) add(n, other.text);
        }
        if (ts.isCaseClause(n) && ts.isSwitchStatement(n.parent.parent) && /(^|\.)t$/.test(n.parent.parent.expression.getText())) add(n, `case ${(n.expression as ts.StringLiteral).text}`);
        ts.forEachChild(n, visit);
      };
      visit(parse(path));
    }
    return [...per].map(([key, kinds]) => `${key} | ${[...new Set(kinds)].sort().map(k => { const n = kinds.filter(x => x === k).length; return n > 1 ? `${k} x${n}` : k; }).join(', ')}`);
  };

  test('server-side code reads exactly these frame kinds (`t` values), each ruled', () => {
    expectRuled(kindsRead(), {
      'owner-ipc/remote-check.ts | ownerRemoteRefusal | fn': 'a whole operation: refused on the socket, run on the served wire only from the closed list (served/remote-whole-ops.ts)',
      'owner-ipc/server.ts | admit | fn x4': 'the owner dispatcher tells a whole operation from a member (the writer lane, the gate member, the operation table); the remote refusal ran before',
      'owner-ipc/server.ts | lineSender | result': 'a check on the owner\'s own outgoing answer, not on an incoming frame',
      'owner-ipc/server.ts | onConnection | case call, case cancel, case fn, case hello': 'the v2 socket switch: call and fn go to admit (owner-side check inside), cancel names an id, hello is the handshake; any other kind destroys the socket',
      'served/follower-frames.ts | decodeReplDetach | repl_detach': 'follower frame validator: carries a replica id, no member',
      'served/follower-frames.ts | decodeReplFollow | repl_follow': 'follower frame validator: carries a cursor, no member',
      'served/follower-frames.ts | decodeReplMark | repl_mark': 'follower frame validator: a mark the primary sends, no member',
      'served/follower-frames.ts | decodeReplRecords | repl_records': 'follower frame validator: records the primary sends, no member',
      'served/follower-frames.ts | decodeSnapshotBegin | repl_snap_begin': 'follower frame validator: a snapshot header the primary sends, no member',
      'served/follower-frames.ts | decodeSnapshotChunk | repl_snap_chunk': 'follower frame validator: snapshot bytes the primary sends, no member',
      'served/follower-frames.ts | end | repl_snap_end': 'follower frame validator: the snapshot end the primary sends, no member',
      'served/follower-serve.ts | connectOnce | hello, refused x2, repl_ack, repl_detached, repl_mark': 'the replica side of a follower connection: reads the primary\'s answers to its own frames; a primary reads no caller frame here',
      'served/follower-serve.ts | detachReplicaAt | hello, refused x2, repl_detached': 'the replica side: detaches from a primary and reads that primary\'s answers',
      'served/follower-serve.ts | primaryFollowerSession | repl_ack, repl_detach, repl_follow, repl_snap_window': 'the primary side of a follower: only an owner token gets here (section c); the frames name no member',
      'served/follower-serve.ts | sendSnapshot | repl_snap_begin': 'the primary checks its own outgoing snapshot header',
      'served/session.ts | callFields | fn': 'validates a whole-operation name before it enters the served switch queue',
      'served/session.ts | onFrame | case call, case cancel, case cbresult, case fn, case hello, case repl_ack, case repl_detach, case repl_follow, case repl_snap_window, case txn, hello': 'the served frame switch, ruled kind by kind in the next test',
      'served/session.ts | prepareCall | fn': 'names a whole operation by `name`, not `member`; its refusal is remoteCallRefusal',
      'served/session.ts | writeLengthFrame | result': 'a check on the session\'s own outgoing answer, not on an incoming frame',
    });
  });

  // Each kind the served switch handles, with the code it runs (comments and spacing aside) and why none lets a remote
  // caller reach a member except through prepareCall's refusal.
  const SERVED_SWITCH: Record<string, { body: string; reason: string }> = {
    'call, fn': { reason: 'the only kinds that name a member: each validates its fields and goes through prepareCall, whose remote refusal runs first (next test)',
      body: "{ const { id, member } = callFields(frame); if (member === null || !Number.isInteger(id)) { refuseMalformed(id, 'frame', 'call_fields'); return; } if (refusedReusedId(id, member, true)) return; const abort = new AbortController(); queued.set(id, abort); chain = chain.then(() => prepareCall(frame, tail, bytes, abort)).catch(error => replyDirect(id, member, error)).finally(() => { if (queued.get(id) === abort) queued.delete(id); }); return; }" },
    cancel: { reason: 'names an id already admitted: validates it, then aborts queued or preparing work and takes no member', body: "{ const id = wireId(frame.id); if (!Number.isInteger(id)) { refuseMalformed(id, 'frame', 'cancel_id'); return; } queued.get(id)?.abort(); preparing.get(id)?.abort(); side.cancel(calls, id); cancelInTransaction(id); return; }" },
    cbresult: { reason: 'a callback answer: settles a pending call of this connection, takes no member (section e)', body: 'onCallbackResult(frame, tail); return;' },
    txn: { reason: 'a transaction frame (begin, commit, rollback): takes no member; field validation and the probe-token check run in onTxnFrame, and calls inside the transaction arrive as `call` frames',
      body: "{ const held = principal; void onTxnFrame(frame, probeCallRefusal(principal, 'txn', 'transaction', frame), held?.kind === 'member_token' ? () => txnGrantRefusal(side.engine, token!, held, opts.verify) : undefined).catch(refuseConnection); return; }" }, // a member key's begin and commit take the ordinary call's grant check (MUST-1)
    'repl_follow, repl_ack, repl_snap_window, repl_detach': { reason: 'follower frames: the follower session exists only for an owner token (section c); no member', body: 'follower?.onFrame(frame, tail); return;' },
    hello: { reason: 'a second hello is refused: the connection is closed', body: "refuseConnection(servedProtocol('frame_malformed', 'reason=second_hello')); return;" },
    default: { reason: 'an unknown kind is ignored (I-7): nothing runs', body: 'return;' },
  };

  function switchBodies(): Record<string, string> {
    const sw = collect(functionNamed(served('served/session.ts'), 'onFrame'), ts.isSwitchStatement).find(s => s.expression.getText() === 'frame.t')!;
    const out: Record<string, string> = {};
    let labels: string[] = [];
    for (const clause of sw.caseBlock.clauses) {
      labels.push(ts.isCaseClause(clause) ? (clause.expression as ts.StringLiteral).text : 'default');
      if (clause.statements.length === 0) continue;
      out[labels.join(', ')] = clause.statements.map(code).join(' ');
      labels = [];
    }
    return out;
  }

  test('the served frame switch handles exactly these kinds, each with this code', () => {
    expect(switchBodies()).toEqual(Object.fromEntries(Object.entries(SERVED_SWITCH).map(([k, v]) => [k, v.body])));
  });
});

describe('(a, b) the served call path: the remote refusal runs before the dispatcher or a held transaction', () => {
  const prepare = (): string[] => statements(functionNamed(served('served/session.ts'), 'prepareCall'));
  const refusalAt = (stmts: string[]): number => stmts.findIndex(s => s.startsWith('if (remoteRefused)'));

  test('prepareCall decides local or remote and refuses, in this order, before anything else runs', () => {
    const stmts = prepare();
    expect(stmts.slice(0, refusalAt(stmts) + 1)).toEqual([
      'const prepared = principal!, frame = prepared.claim ? { ...sent, claim: prepared.claim } : sent;', // a member key: the stored claim, never the frame's
      'const id = Number(frame.id);',
      "const kind = frame.t === 'fn' ? 'fn' : 'call';",
      "const member = String(kind === 'fn' ? frame.name : frame.member);",
      'if (abort.signal.aborted || closed || refusedReusedId(id, member)) return;',
      'const stale = staleCredential() ?? probeCallRefusal(principal!, kind, member, frame);', // a probe token: one member only
      'if (stale) { replyDirect(id, member, stale); return; }',
      "if (frame.min_position !== undefined && !caps.has('positions')) { replyDirect(id, member, servedPositionRefused(member, 'unsupported')); return; }", // refuse before admission: an unsupported client cannot turn min_position into a wait
      'let remote: boolean;',
      // Local versus remote (served/auth.ts effectiveRemote): the frame's mark, or the credential's floor.
      'try { remote = effectiveRemote(principal!, frame.remote, member); } catch (error) { replyDirect(id, member, error); return; }',
      // The refusal: a remote frame crosses only if remoteCallRefusal says so. A frame that is not remote (the unmarked owner) is not asked.
      'const remoteRefused = remote ? remoteCallRefusal(kind, member, frame.args, principal!, frame.txn !== undefined) : null;',
      'if (remoteRefused) { replyDirect(id, member, remoteRefused); return; }',
    ]);
  });

  test('the dispatcher and the held-transaction runner are reached only after that refusal, and never from another statement', () => {
    const stmts = prepare();
    const at = refusalAt(stmts);
    expect(at).toBeGreaterThan(0);
    const sinkIn = (s: string): string[] => ['runInTransaction(', 'side.admit(', 'remoteCallRefusal('].filter(sink => s.includes(sink));
    expect(stmts.slice(0, at - 1).flatMap(sinkIn)).toEqual([]); // before the refusal: no sink
    expect(stmts[at - 1]).toContain('remoteCallRefusal(');
    expect(stmts.slice(at + 1).map(sinkIn).filter(hits => hits.includes('remoteCallRefusal('))).toEqual([]); // no second, weaker refusal
    expect(stmts.slice(at + 1).flatMap(sinkIn).sort()).toEqual(['runInTransaction(', 'side.admit(']);
  });

  test('a call in a held transaction is picked up by this branch of prepareCall', () => {
    const held = prepare().find(s => s.startsWith('if (frame.txn !== undefined)'))!;
    // Reason: a held call is dispatched on the transaction's handle by runInTransaction (section b), after the refusal above.
    // The frame's stored_slug goes with it only as a claim, which runInTransaction checks (served/stored-slug-claim.ts).
    expect(held).toBe("if (frame.txn !== undefined) { let claim: MemberClaim | null; try { claim = frameMemberClaim(member, frame.claim); } catch (error) { replyDirect(id, member, error); return; } const scoped = frame.scope && typeof frame.scope === 'object' ? (frame.scope as { sv?: unknown }).sv : undefined; if (principal!.kind === 'member_token' && await grantMoved(side.engine, token!, prepared, opts.verify, member)) { replyDirect(id, member, servedAuthRefused('grant_moved', member)); return; } void runInTransaction(id, member, String(frame.txn), args, remote, scoped === undefined ? undefined : <T>(fn: () => T) => withEngineScope(scopeFor(scoped), fn), { access, deadlineAt: typeof frame.deadline_at === 'number' ? frame.deadline_at : undefined, claim, memberKey: principal!.kind === 'member_token', ...(typeof frame.stored_slug === 'string' ? { storedSlug: frame.stored_slug } : {}) }); return; }");
  });
});

describe('(b) held transactions: the dispatcher inside a transaction and the transaction begin', () => {
  const callsFile = (): ts.SourceFile => served('served/session-calls.ts');
  const admitted = (): string[] => [...new Set([...routes.OWNER_IPC_REMOTE_READS, ...routes.OWNER_IPC_REMOTE_SIDE_WRITES, ...routes.OWNER_IPC_REMOTE_TXN_SETTINGS])];

  test('the held dispatcher picks its method by these branches only, and a plain member must be one the owner forwards', () => {
    const run = functionNamed(callsFile(), 'runRegistered');
    // Reasons: `brain.x` runs a store method of the transaction's own store (SERVED_BRAIN_METHODS); `x.y` a method of a store a member
    // returns (STORE_RETURNING_MEMBERS); the third picks a plain member the owner forwards, on the handle, under remoteMemberPolicy.
    // Everything else is the call's own checks (shape, abort, deadline, lost commit). A remote caller reaches none of the first two (next test).
    expect(collect(run, ts.isIfStatement).map(i => code(i.expression))).toEqual([
      "member.startsWith('brain.')",
      '!servedBrainMethod(name)',
      'dot > 0 && STORE_MEMBERS_RETURNING.has(member.slice(0, dot))',
      "Object.hasOwn(OWNER_IPC_ROUTES, member) && (OWNER_IPC_ROUTES as Record<string, string>)[member] === 'forward'",
      "typeof method !== 'function'",
      '!Array.isArray(decoded)',
      'claimed', // the stored-slug claim held: only then does the call carry its stored slug to a callback
      'controller.signal.aborted',
      'frameOpts.deadlineAt !== undefined && Date.now() >= frameOpts.deadlineAt',
      'open.rerun && noteLostConflict(open.rerun.state, error)',
    ]);
  });

  test('no member a remote caller may send is a store-returning member or a `brain.x` store method, so those held calls are for served owners only', () => {
    // Reason: held `brain.*` and `member.method` calls (session-calls.ts runRegistered) are reached only from a `call` frame that
    // passed remoteCallRefusal; that function admits a member only by an exact lookup in the three sets, and no set holds a dotted name.
    expect(admitted().filter(m => m.includes('.') || m.startsWith('brain.'))).toEqual([]);
    expect(admitted().length).toBeGreaterThan(0);
  });

  test('the transaction begin takes no member: it opens a transaction on the connection\'s engine or a held parent, after these checks', () => {
    const frame = functionNamed(callsFile(), 'onTxnFrame');
    const begin = (frame.body as ts.Block).statements.find((s): s is ts.IfStatement => ts.isIfStatement(s) && code(s.expression) === "op === 'begin'")!;
    const inner = (begin.thenStatement as ts.Block).statements.map(code);
    expect(inner.slice(0, 4)).toEqual([
      "if (!caps.has('txn')) { replyDirect(id, 'transaction', ownerIpcRefusal('transaction', 'transactions do not cross the connection to this brain server yet')); return; }",
      'const parentRef = txn;',
      'const parent = parentRef === undefined ? side.engine : txns.get(parentRef)?.engine;', // the engine this connection already reaches, or its own open transaction
      "if (!parent) { replyDirect(id, 'transaction', ownerIpcRefusal('transaction', 'its parent transaction is not open on this connection')); return; }",
    ]);
    expect(collect(begin, (n): n is ts.CallExpression => ts.isCallExpression(n) && /\.transaction$/.test(n.expression.getText())).map(c => `${c.expression.getText()}(callback, ${c.arguments.slice(1).map(code).join(', ')})`)).toEqual(['parent.transaction(callback, options)']);
    // The stale-credential check before it, and the handle the callback keeps for the held calls.
    expect(statements(frame).slice(0, 9)).toEqual([
      'const id = wireId(frame.id);',
      'const txn = wireTxnRef(frame.txn);',
      "if (!Number.isInteger(id) || txn === null) { refuseMalformed(id, 'transaction', 'txn_fields'); return; }",
      "if (refusedReusedId(id, 'transaction')) return;",
      "if (ctx.callOpen?.(id) || ctx.callQueued?.(id)) { replyDirect(id, 'transaction', reusedId(id, 'transaction')); return; }",
      "if (probeRefusal) { replyDirect(id, 'transaction', probeRefusal); return; }",
      'const op = frame.op;',
      "const stale = op === 'rollback' ? null : (grantRefusal ? await grantRefusal() : null) ?? ctx.staleCredential();", // a member key's moved grant refuses too (MUST-1)
      "if (stale && op === 'begin') { replyDirect(id, 'transaction', stale); return; }",
    ]);
  });
});

describe('(c) the follower capability', () => {
  const follower = (): ts.FunctionLikeDeclaration => functionNamed(served('served/follower-serve.ts'), 'primaryFollowerSession');

  test('a connection follows only if the server offers it, the wire is the network and the credential is an owner token', () => {
    // Reason: a follower is a replica of the whole brain: it needs the owner token. A member key or a probe token never gets one.
    expect(statements(follower()).slice(0, 2)).toEqual([
      "if (!ctx.opts || !ctx.offered || !ctx.network || ctx.principal.kind !== 'owner_token') return null;",
      // The one `openStoreIfOpen('follower')`: the store the primary already holds open, never a new one; no store, no follower.
      "const store = (ctx.engine as { openStoreIfOpen?: (member: string) => RustStore | null }).openStoreIfOpen?.('follower') ?? null;",
    ]);
  });

  test('the follower session is built in one place, for the principal that authenticated, and its frames go to it from the `repl_*` cases only', () => {
    expect(calls([join(ENGINE, 'served/session.ts')], /^primaryFollowerSession$/)).toEqual(['served/session.ts | done | primaryFollowerSession']);
    const text = readFileSync(join(ENGINE, 'served/session.ts'), 'utf8');
    expect(text.match(/primaryFollowerSession\(\{[^}]*\}\)/)![0]).toContain('principal: who');
    expect([...text.matchAll(/follower\?\.onFrame\(/g)]).toHaveLength(1); // the `repl_*` case of the served switch
  });

  test('the replication store is reached directly through these members of the store only (the functions it calls are the next test)', () => {
    const used = new Set<string>();
    for (const access of collect(follower(), ts.isPropertyAccessExpression)) {
      const text = flat(access);
      if (/^store\.(?:brain\.)?\w+$/.test(text) && text !== 'store.brain') used.add(text);
    }
    // Reason: attach, detach and ack keep the replica table; commitLog and multiuser are flags. None reads or writes a page, fact or link.
    expect([...used].sort()).toEqual(['store.brain.attachReplica', 'store.brain.detachReplica', 'store.brain.reportReplicaAck', 'store.commitLog', 'store.multiuser']);
  });

  type FollowerDeclaration = { id: string; name: string; file: string; fn: ts.FunctionLikeDeclaration };
  type ImportedHelper = { file: string; name?: string; namespace?: string };

  /** Top-level follower helpers keyed by declaration identity, never just their spelling. */
  const followerFunctions = (): { declarations: Map<string, FollowerDeclaration>; imports: Map<string, Map<string, ImportedHelper>> } => {
    const declarations = new Map<string, FollowerDeclaration>();
    const imports = new Map<string, Map<string, ImportedHelper>>();
    for (const file of ['follower-serve.ts', 'follower-apply.ts', 'follower-frames.ts']) {
      const source = served(`served/${file}`);
      const imported = new Map<string, ImportedHelper>();
      imports.set(file, imported);
      for (const st of source.statements) {
        if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.importClause) {
          const target = st.moduleSpecifier.text.replace(/^\.\//, '').replace(/\.ts$/, '.ts');
          if (st.importClause.name) imported.set(st.importClause.name.text, { file: target, name: 'default' });
          const bindings = st.importClause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) imported.set(bindings.name.text, { file: target, namespace: bindings.name.text });
          if (bindings && ts.isNamedImports(bindings)) for (const spec of bindings.elements) imported.set(spec.name.text, { file: target, name: (spec.propertyName ?? spec.name).text });
        }
        if (ts.isFunctionDeclaration(st) && st.name && st.body) declarations.set(`${file}:${st.pos}`, { id: `${file}:${st.pos}`, name: st.name.text, file, fn: st });
      }
    }
    return { declarations, imports };
  };
  /** primaryFollowerSession and every lexically resolved follower helper it reaches, to any depth. Unknown calls stay unclassified. */
  function reachedFromPrimary(): { names: string[]; unresolved: string[] } {
    const { declarations, imports } = followerFunctions();
    const byFileAndName = new Map<string, FollowerDeclaration>();
    for (const item of declarations.values()) byFileAndName.set(`${item.file}:${item.name}`, item);
    const root = [...declarations.values()].find(item => item.name === 'primaryFollowerSession')!;
    const seen = new Map<string, FollowerDeclaration>([[root.id, root]]);
    const queue = [root];
    const unresolved = new Set<string>();
    const localShadows = (fn: ts.FunctionLikeDeclaration, name: string): boolean =>
      fn.parameters.some(parameter => parameter.name.getText() === name) || collect(fn.body!, ts.isVariableDeclaration).some(declaration => declaration.name.getText() === name);
    while (queue.length) {
      const current = queue.pop()!;
      for (const c of collect(current.fn, ts.isCallExpression)) {
        const callee = c.expression;
        let target: FollowerDeclaration | undefined;
        if (ts.isIdentifier(callee) && !localShadows(current.fn, callee.text)) {
          target = byFileAndName.get(`${current.file}:${callee.text}`);
          const imported = imports.get(current.file)?.get(callee.text);
          if (!target && imported?.name) target = byFileAndName.get(`${imported.file}:${imported.name}`);
        } else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
          const imported = imports.get(current.file)?.get(callee.expression.text);
          if (imported?.namespace) target = byFileAndName.get(`${imported.file}:${callee.name.text}`);
        }
        if (target) { if (!seen.has(target.id)) { seen.set(target.id, target); queue.push(target); } continue; }
        // An identifier matching a helper but hidden by a local declaration is an unresolved handoff, never a name-based edge.
        if (ts.isIdentifier(callee) && [...declarations.values()].some(item => item.name === callee.text)) unresolved.add(`${current.name} | ${callee.text}`);
      }
    }
    return { names: [...seen.values()].map(item => item.name).sort(), unresolved: [...unresolved].sort() };
  }

  test('the functions the primary follower session reaches are these, and it calls nothing else that cannot be named', () => {
    // Reason: the walk follows each call of a plain name to a function declared in follower-serve.ts, follower-apply.ts or follower-frames.ts, to any
    // depth. A new function that gets reached, or a callee that is a map entry or a computed value (not a name, not a member, not a callback called at
    // once), fails here, so its store access is read before it is allowed. The frame codecs and `wireError` touch no store.
    const { names, unresolved } = reachedFromPrimary();
    expect(names).toEqual([
      'decodeReplDetach', 'decodeReplFollow', 'encodeReplMark', 'encodeReplRecords', 'encodeSnapshotBegin', 'encodeSnapshotChunk', 'encodeSnapshotEnd',
      'hashFile', 'lineageOf', 'position', 'positionOf', 'primaryFollowerSession', 'primaryRecordsFrame', 'primarySnapshotStream', 'wireError',
    ]);
    // Imported and member calls are deliberately not reclassified as a follower helper. A changed local helper name is an unresolved handoff,
    // and must be classified here before it can disappear from the follower inventory.
    expect(unresolved).toEqual([]);
  });

  test('the store is reached from the functions the primary follower session reaches through exactly these members, and handed on to exactly these', () => {
    const { declarations } = followerFunctions();
    const reach: Record<string, string[]> = {};
    const handedOn: string[] = [];
    for (const name of reachedFromPrimary().names) {
      const fn = [...declarations.values()].find(item => item.name === name)!.fn;
      const used = new Set<string>();
      for (const access of [...collect(fn, ts.isPropertyAccessExpression), ...collect(fn, ts.isElementAccessExpression)]) {
        const text = flat(access);
        if (/^store(\.\w+|\[\?\])/.test(text) && text !== 'store.brain') used.add(text);
      }
      if (used.size) reach[name] = [...used].sort();
      for (const c of collect(fn, ts.isCallExpression)) if (c.arguments.some(a => flat(a) === 'store')) handedOn.push(`${name} | ${code(c.expression)}`);
    }
    // Reason (owner token only: primaryFollowerSession returns null for any other principal, pinned above). primaryRecordsFrame reads the raw commit
    // log after the follower's position and primarySnapshotStream copies the whole brain: both serve a replica of the whole brain, which an owner
    // token is. Attach, detach and ack keep the replica table; commitLog and multiuser are flags.
    expect(reach).toEqual({
      primaryFollowerSession: ['store.brain.attachReplica', 'store.brain.detachReplica', 'store.brain.reportReplicaAck', 'store.commitLog', 'store.multiuser'],
      primaryRecordsFrame: ['store.brain.readCommitLogRaw'],
      primarySnapshotStream: ['store.snapshotTo'],
    });
    expect(handedOn.sort()).toEqual(['primaryFollowerSession | primaryRecordsFrame', 'primaryFollowerSession | primarySnapshotStream']);
  });
});

describe('(d) the admission predicates: owner side, local versus remote, and every function that returns a refusal', () => {
  const ownerCheck = (): ts.FunctionLikeDeclaration => functionNamed(parse(join(ENGINE, 'owner-ipc/remote-check.ts')), 'ownerRemoteRefusal');

  test('the owner-side predicate admits a frame only in these steps (checking off, a local caller, a whole operation, a side write, a read)', () => {
    expect(statements(ownerCheck())).toEqual([
      // Off (a brain not in multi-user mode, a v2 owner with remote checking off): every frame runs, as before multi-user mode.
      'if (!ownerRemoteCheckOn(engine)) return null;',
      'const marked = frame.remote === true;',
      // A connection that is remote must mark each frame; the mark is never trusted to say local.
      "if (principalRemote === true && !marked) { return ownerIpcRefusal(member, 'the frame says the caller is local, but its connection is a remote caller\\'s'); }",
      // On the served wire the served session passes no principal (undefined): the frame's mark decides; an unmarked frame is local, the brain owner's.
      'const remote = principalRemote ?? marked;',
      'if (!remote) return null;',
      // Whole operations: the closed list, served wire only.
      "if (frame.t === 'fn') return servedWire && remoteWholeOperationCall('fn', member, frame.args) ? null : ownerIpcRefusal(member, 'a remote caller\\'s whole operation is not run by the brain owner');",
      // The scope-checked usage stamp, served wire only.
      'if (servedWire && OWNER_IPC_REMOTE_SIDE_WRITES.has(member)) return null;',
      "if (!servedWire && (member === 'readCredentialMemberId' || member === 'readLiveMember')) return null;",
      "if (!OWNER_IPC_REMOTE_READS.has(member)) return ownerIpcRefusal(member, 'a remote caller\\'s write is not run by the brain owner');",
      'return null;',
    ]);
  });

  test('the owner-side predicate runs in one place, ahead of the owner\'s method lookup, for the v2 socket and for the served wire', () => {
    const admit = statements(functionNamed(served('owner-ipc/server.ts'), 'admit'));
    const at = admit.findIndex(s => s.includes('ownerRemoteRefusal('));
    expect(admit.slice(at, at + 2)).toEqual([
      'const remoteRefusal = ownerRemoteRefusal(engine, frame, member, undefined, served !== undefined && served !== null);',
      'if (remoteRefusal) { refuse(remoteRefusal); return; }',
    ]);
    expect(admit.slice(0, at).filter(s => /remoteMemberPolicy\(|OWNER_IPC_ROUTES|wholeOperations\[/.test(s))).toEqual([]);
    expect(calls(serverFiles(), /^ownerRemoteRefusal$/)).toEqual(['owner-ipc/server.ts | admit | ownerRemoteRefusal']);
  });

  test('after the owner-side check, a whole operation is run only from the operation table and a member only if the ROUTES table forwards it, under the member guards', () => {
    // Reason: `admit` is the one place the owner picks what to run. Whole operations (`fn` frames): a name must be an own key of the operation table,
    // a v3-only one only on the served wire, a local-socket-only one never from a network client; otherwise the owner does not run it. Members
    // (`call` frames): the ROUTES table must say `forward` and the engine must have a method of that name; the method is then wrapped by
    // remoteMemberPolicy, in `served` mode on the served wire and `socket` mode on the v2 socket, which scopes a remote caller's reads.
    // Both branches come after `ownerRemoteRefusal` (the previous test), so a remote caller meets the closed list before this lookup.
    const admit = statements(functionNamed(served('owner-ipc/server.ts'), 'admit'));
    const at = admit.findIndex(s => s.includes('ownerRemoteRefusal('));
    expect(admit.slice(at + 2, at + 4)).toEqual([
      'let target: (...args: unknown[]) => Promise<unknown>;',
      "if (frame.t === 'fn') { const operation = Object.hasOwn(wholeOperations, member) && (served || !V3_ONLY_OPERATIONS.has(member)) && !(served?.network && LOCAL_SOCKET_ONLY_OPERATIONS.has(member)) ? wholeOperations[member] : undefined; if (!operation) { refuse(ownerIpcRefusal(member, 'the owner does not run this operation for other processes')); return; } target = (...args) => operation(engine, ...args); } else { const route = (OWNER_IPC_ROUTES as Record<string, string>)[member]; const method = (engine as unknown as Record<string, unknown>)[member]; if (route !== 'forward' || typeof method !== 'function') { refuse(ownerIpcRefusal(member, 'it is not sent across the owner socket')); return; } target = remoteMemberPolicy(engine, member, method as (...a: unknown[]) => Promise<unknown>, served ? served.trustedRoute() : 'socket', served?.memberKey === true); }",
    ]);
    // Nothing between the refusal and the lookup, and nothing else in `admit` reads the operation table or the routes.
    expect(admit.filter(s => /wholeOperations|OWNER_IPC_ROUTES|remoteMemberPolicy/.test(s)).length).toBe(1);
  });

  test('the owner check is on when the store, or with no store the environment, says multi-user; off, a v2 frame is not checked', () => {
    const remoteCheck = parse(join(ENGINE, 'owner-ipc/remote-check.ts'));
    expect(statements(functionNamed(remoteCheck, 'ownerRemoteCheckOn'))).toEqual([
      'const store = servedStore(engine);',
      'return store ? storeMultiuser(store) : rustMultiuserFromEnv();',
    ]);
    expect(statements(functionNamed(remoteCheck, 'servedStore'))).toEqual([
      'const open = (engine as { openStoreIfOpen?: (member: string) => object | null }).openStoreIfOpen;',
      "return typeof open === 'function' ? open.call(engine, 'ownerRemoteCheck') : null;", // the store the owner already holds open, never a new one
    ]);
  });

  test('a call is local or remote by these predicates: the frame mark, the credential\'s floor, and the owner floor', () => {
    // Local: a frame not marked remote on a credential whose floor is not remote (the unmarked served owner path). A credential whose
    // floor is remote (a member key) cannot send an unmarked frame; it is refused remote_mismatch.
    expect(statements(functionNamed(served('served/auth.ts'), 'effectiveRemote'))).toEqual([
      'const remote = claimed === true;',
      "if (!remote && principal.floorRemote) throw servedAuthRefused('remote_mismatch', member);",
      'return remote || principal.floorRemote;',
    ]);
    expect(statements(functionNamed(served('served/session.ts'), 'ownerFloor'))).toEqual([
      "return (principal.kind === 'local_owner' || principal.kind === 'owner_token') && !principal.floorRemote && (principal as { record?: unknown }).record === undefined;",
    ]);
    // A probe token: one member (`readPersistenceBrainId`, a read with no argument), no transaction, no caller record.
    expect(statements(functionNamed(served('served/auth.ts'), 'probeCallRefusal'))).toEqual([
      "if (principal.kind !== 'probe_token') return null;",
      "const allowed = kind === 'call' && member === PROBE_TOKEN_MEMBER && frame.txn === undefined && frame.access === undefined;",
      "return allowed ? null : servedAuthRefused('probe_only', member);",
    ]);
    // The v2 socket (no served hooks): a frame marked remote runs as a remote caller; an unmarked one runs as the owner's own.
    expect(statements(functionNamed(served('owner-ipc/server.ts'), 'runInCallerScope'))).toEqual([
      'if (served) return served.wrapRun(scoped);',
      'return remote === true ? withRemoteCaller(true, scoped) : scoped();',
    ]);
  });

  test('the served remote refusal admits a frame only in these steps, so an unmarked owner is the one caller it is never asked about', () => {
    expect(statements(functionNamed(served('served/session.ts'), 'remoteCallRefusal'))).toEqual([
      // A whole operation of the closed list: the owner's floor or a member key; any other principal is refused.
      "if (remoteWholeOperationCall(kind, member, args)) { return ownerFloor(principal) || principal.kind === 'member_token' ? null : ownerIpcRefusal(member, 'a remote whole operation of a principal other than the brain owner or a member key is refused'); }",
      // The two member sets a remote caller may call (a scope-guarded read; a scope-checked usage stamp).
      "if (kind === 'call' && (OWNER_IPC_REMOTE_SIDE_WRITES.has(member) || OWNER_IPC_REMOTE_READS.has(member))) return null;",
      // A setting of the caller's own transaction, only inside a held transaction.
      "if (kind === 'call' && inTxn && OWNER_IPC_REMOTE_TXN_SETTINGS.has(member)) return null;",
      "return ownerIpcRefusal(member, kind === 'fn' ? 'a remote caller\\'s whole operation is not sent to the brain owner' : 'a remote caller\\'s write is not sent to the brain owner');",
    ]);
  });

  test('the principal kinds and which of them are remote by their credential', () => {
    const kinds: string[] = [];
    for (const literal of collect(served('served/auth.ts'), ts.isObjectLiteralExpression)) {
      const props = new Map(literal.properties.filter(ts.isPropertyAssignment).map(p => [p.name.getText(), code(p.initializer)]));
      if (props.has('kind') && props.has('floorRemote')) kinds.push(`${props.get('kind')} floorRemote=${props.get('floorRemote')}`);
    }
    // Local: the owner (on this host or by token) and the probe's one read. Remote by credential: a member key.
    expect(kinds.sort()).toEqual(["'local_owner' floorRemote=false", "'member_token' floorRemote=true", "'owner_token' floorRemote=false", "'probe_token' floorRemote=false"]);
  });

  test('the served client applies the same closed admission check before it serializes or sends a call', () => {
    const request = functionNamed(served('served/client.ts'), 'request');
    const body = statements(request);
    const refusal = body.findIndex(statement => statement.startsWith('if (remote && !remoteWholeOperationCall('));
    const encode = body.findIndex(statement => statement.startsWith('try { wireArgs = encodeCallArgs('));
    expect(refusal).toBeGreaterThanOrEqual(0);
    expect(encode).toBeGreaterThan(refusal);
    expect(body[refusal]).toBe("if (remote && !remoteWholeOperationCall(kind, member, args) && !(kind === 'call' && OWNER_IPC_REMOTE_SIDE_WRITES.has(member)) && (kind === 'fn' || !OWNER_IPC_REMOTE_READS.has(member)) && !ropts.txn) { return Promise.reject(ownerIpcRefusal(member, kind === 'fn' ? 'a remote caller\\'s whole operation is not sent to the brain owner' : 'a remote caller\\'s write is not sent to the brain owner')); }");
    // The engine proxy's request callsites bind literal protocol kinds and synthetic members; client*.ts stays out of REACH,
    // but these declarations prevent a same-spelled local `request` helper from quietly becoming a forwarding path.
    expect(collect(served('served/engine.ts'), ts.isCallExpression).filter(call => code(call.expression) === 'connection.request').map(code).sort()).toEqual([
      // Carbon round 7 K2 / neon N5: a method of a store a member returns goes to the innermost nested transaction when
      // called from inside a nested callback, as the forwarded members do (it was `{ txn: ref }`, which deadlocked). Since
      // B2/B3 the txn comes from sentThrough (pinned below), which refuses an ended handle first.
      "connection.request('call', `${member}.${prop}`, args, { txn })",
      // Carbon round 7 K2 / neon N5: a store stand-in method (`brain.<method>`) the same way (it was `{ txn: ref }`).
      "connection.request('call', `brain.${prop}`, args, { txn })",
      // Every forwarded transaction member goes to the innermost nested transaction when called from inside a nested
      // callback (Astra M19, carbon C3); a txn call, like the others. lockPageKeys keeps its own txn call (it refuses there).
      "connection.request('call', member, args, { txn })",
      "connection.request('call', member, args, { txn: ref })",
      "connection.request('fn', SERVED_BRAIN_CALL, [prop, args])",
      "connection.request('fn', SERVED_STORE_CALL, [member, prop, args])",
      "connection.request('fn', SERVED_STORE_KEYS, [member])",
    ]);
    // Each `{ txn }` call is the send callback of sentThrough, and sentThrough sends to the innermost open nested transaction.
    const txnSends = collect(served('served/engine.ts'), ts.isCallExpression)
      .filter(call => code(call.expression) === 'connection.request' && code(call).endsWith('{ txn })'));
    expect(txnSends.length).toBe(3);
    for (const call of txnSends) {
      const arrow = call.parent;
      expect(ts.isArrowFunction(arrow) && ts.isCallExpression(arrow.parent) && code(arrow.parent.expression) === 'sentThrough').toBe(true);
    }
    expect(statements(functionNamed(served('served/engine.ts'), 'sentThrough')).at(-1))
      .toBe('return refusal ? Promise.reject(refusal) : send(String(innermostNestedChild(ref) ?? ref));');
  });

  test('the functions that decide a caller\'s admission are these, wherever they are called from', () => {
    const named = new Set<string>();
    for (const path of serverFiles()) {
      for (const fn of collect(parse(path), (n): n is ts.FunctionLikeDeclaration => ts.isFunctionLike(n))) {
        const name = ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) ? fn.name?.getText()
          : ts.isVariableDeclaration(fn.parent) ? fn.parent.name.getText() : ts.isPropertyAssignment(fn.parent) ? fn.parent.name.getText() : undefined;
        if (name && fn.body && /Error \| null/.test(fn.type?.getText() ?? '')) named.add(`${rel(path)} | ${name}`);
      }
    }
    expectRuled([...named], {
      'owner-ipc/remote-check.ts | ownerRemoteRefusal': 'the owner side: refuses a remote frame whose member is not a read, side write or closed-list whole operation',
      'served/auth.ts | probeCallRefusal': 'a probe token may make one call, `readPersistenceBrainId`; everything else is `probe_only`',
      'served/remote-whole-ops.ts | credentialRefusal': 'refuses an untrusted claimed credential before its remote whole operation runs',
      'served/session.ts | remoteCallRefusal': 'the served side: the same rule for a remote frame, before the dispatcher or a held transaction',
      'served/session.ts | staleCredential': 'refuses once a credential expired or its recheck failed; it admits nothing, only stops work',
      'served/session.ts | txnGrantRefusal': 'refuses a member key\'s begin or commit once its grant moved, by the ordinary call\'s rule (MUST-1); it admits nothing, only stops work',
    });
    // Every caller of those predicates in src, one reason each: the client asks it only to decide what to mark or refuse itself.
    expectRuled(calls(sourceFiles(join(ROOT, 'src')), /^(ownerRemoteRefusal|remoteCallRefusal|probeCallRefusal|effectiveRemote|ownerRemoteCheckOn|ownerFloor|remoteWholeOperationCall|runInCallerScope)$/), {
      'owner-ipc/remote-check.ts | ownerHelloCapabilities | ownerRemoteCheckOn': 'the owner\'s hello lists the remote check when it is on, so a client marks its frames',
      'owner-ipc/remote-check.ts | ownerRemoteRefusal | ownerRemoteCheckOn': 'the off switch: with the check off the owner admits every frame (the v2 path with remote checking off)',
      'owner-ipc/remote-check.ts | ownerRemoteRefusal | remoteWholeOperationCall': 'the closed list of whole operations, on the served wire only',
      'owner-ipc/server.ts | admit | ownerRemoteRefusal': 'the one owner-side check, ahead of the method lookup, for the socket and the served wire',
      'owner-ipc/server.ts | admit | runInCallerScope': 'the call runs in the caller\'s scope: the served session\'s, or the v2 frame\'s remote mark',
      'served/client.ts | request | remoteWholeOperationCall': 'the served client refuses an unlisted whole operation itself before it sends',
      'served/session.ts | onFrame | probeCallRefusal': 'a probe token may not open a transaction',
      'served/session.ts | prepareCall | effectiveRemote': 'local or remote: the frame\'s mark or the credential\'s floor',
      'served/session.ts | prepareCall | probeCallRefusal': 'a probe token\'s one call',
      'served/session.ts | prepareCall | remoteCallRefusal': 'the served remote refusal, before the dispatcher or a held transaction',
      'served/session.ts | remoteCallRefusal | ownerFloor': 'a closed-list whole operation from the owner\'s floor or a member key',
      'served/session.ts | remoteCallRefusal | remoteWholeOperationCall': 'the closed list of whole operations',
    });
  }, 30_000); // parses every file of src: slow on a cold cache
});

describe('(e) callbacks', () => {
  test('a callback answer settles a pending call of this connection and names no member: it runs only these steps', () => {
    // Reason: `callbacks` holds only promises this server made when it sent a `cbcall` for a call it already admitted; the answer
    // resolves or rejects that promise (after a credential check). No member, no store, no engine call.
    expect(statements(functionNamed(served('served/session-calls.ts'), 'onCallbackResult'))).toEqual([
      "const cb = typeof frame.cb === 'number' ? callbacks.get(frame.cb) : undefined;",
      'if (!cb) return;',
      'callbacks.delete(frame.cb as number);',
      'clearTimeout(cb.timer);',
      'const stale = ctx.staleCredential();',
      'if (stale) { cb.reject(stale); return; }',
      'try { const raw = (frame.ok === true ? frame.value : frame.error) as Wire; const restored = tail ? restoreTail(raw, tail) : raw; if (frame.ok === true) cb.resolve(decodeValue(restored)); else cb.reject(decodeError(restored)); } catch (error) { cb.reject(error); }',
    ]);
  });

  test('a function or a transaction handle reaches a call only by these decoders, and a decoded function only writes a frame or waits for an answer', () => {
    expectRuled(calls(serverFiles(), /^decodeValue$/), {
      'owner-ipc/codec.ts | decodeError | decodeValue x3': 'the codec decoding its own error and value shapes',
      'owner-ipc/codec.ts | decodePlain | decodeValue': 'the codec decoding its own value shapes',
      'owner-ipc/codec.ts | decodeTagged | decodeValue x3': 'the codec decoding its own tagged shapes',
      'owner-ipc/codec.ts | decodeValue | decodeValue': 'the codec itself',
      'owner-ipc/frame-access.ts | frameAccessWire | decodeValue': 'reads the caller record of a frame to check it against the principal\'s',
      'owner-ipc/server.ts | admit | decodeValue x2': 'the owner dispatcher decodes a call\'s arguments (functions become callbacks) and its access record, after the remote refusal',
      'served/session-calls.ts | onCallbackResult | decodeValue': 'a callback answer resolves a pending promise',
      'served/session-calls.ts | runInTransaction | decodeValue': 'a held call\'s access record (checked as an object with an identity list)',
      'served/session-calls.ts | runRegistered | decodeValue': 'a held call\'s arguments: functions become callbacks, a `txref` becomes a handle this connection holds',
      'served/session.ts | memberWholeOperation | decodeValue': 'a member key\'s whole operation: the grant replaces the context',
    });
    // The callbacks a decoded function becomes: they write a `cb` or `cbcall` frame, or wait for the answer, and call nothing else.
    const names = new Set(collect(functionNamed(served('served/session-calls.ts'), 'rebuildFunction'), ts.isCallExpression).map(c => c.expression.getText()));
    // None names an engine member or a store: timers, the pending-callback table, argument encoding, the frame writer, and `heldRowHook`
    // (the policy's own decide hook, kept by the client).
    expect([...names].sort()).toEqual(['Array.isArray', 'callbacks.delete', 'callbacks.set', 'caps.has', 'clearTimeout', 'ctx.closed', 'encodeCallbackArgs',
      'encodeValue', 'finish', 'heldRowHook', 'input.map', 'reject', 'resolve', 'servedCallbackTimeout', 'setTimeout', 'timer.unref', 'txns.delete', 'types.indexOf', 'writeFrame']);
  });
});

describe('every place server-side code reaches the store or an engine member', () => {
  test('these are all the calls that open a store, open a transaction, hand a frame to the dispatcher, or index the engine by a member name', () => {
    const found = calls(serverFiles(), /^(admit|runInTransaction|transaction|storeFor|openStoreIfOpen|openStore|primaryFollowerSession|remoteMemberPolicy|openPrincipalSession|withRemoteCaller)$/, true);
    const reasons: Record<string, string> = {
      'owner-ipc/owner-ops.ts | handedOverIfClosing | (...).openStoreIfOpen': 'owner side: reads whether the store is multi-user, for a whole operation of the closed list',
      'owner-ipc/owner-ops.ts | ownerWholeOperations | [member] on engine x2': 'owner side: the dynamic engine lookups of SERVED_STORE_KEYS and SERVED_STORE_CALL, each naming a member that must be in STORE_RETURNING_MEMBERS (served/store-returning.ts); served-owner operations, outside the remote whole-operation allowlist (served/remote-whole-ops.ts)',
      'owner-ipc/owner-ops.ts | ownerWholeOperations | rust.storeFor': 'owner side: SERVED_BRAIN_CALL opens the store to run one method of SERVED_BRAIN_METHODS; a served-owner operation, outside the remote whole-operation allowlist (served/remote-whole-ops.ts)',
      'owner-ipc/owner-ops.ts | runOperation | (...).openStoreIfOpen': 'owner side: reads whether the store is multi-user before the operation runs',
      'owner-ipc/routes.ts | memberCapability | [member] on engine': 'a lookup of a member\'s capability name in a table; it runs nothing',
      'owner-ipc/server.ts | admit | [member] on engine': 'the owner dispatcher: looks up the method of a member the ROUTES table forwards, after the remote refusal',
      'owner-ipc/server.ts | admit | remoteMemberPolicy': 'the owner dispatcher wraps the method in the per-member scope guards (served/remote-member-policy.ts)',
      'owner-ipc/server.ts | onConnection | admit': 'the v2 socket frame switch: call and fn frames, owner-side check inside admit',
      'owner-ipc/server.ts | runInCallerScope | withRemoteCaller': 'a v2 frame marked remote runs as a remote caller, so the member guards apply',
      'owner-ipc/server.ts | servedSideOf | admit': 'the served session\'s way into the owner dispatcher: the same admit',
      'owner-ipc/whole-op.ts | forwardRemoteWholeOperation | withRemoteCaller': 'the client side of a whole operation: marks its own request remote',
      'principal-session.ts | run | admit': 'the HTTP front\'s principal session: admits the MCP tool name by the grant, then runs it under the store\'s caller record (last test)',
      'served/auth.ts | memberPrincipal | (...).openStoreIfOpen': 'builds a member key\'s principal from the store: reads the multi-user flag, runs no member',
      'served/follower-serve.ts | primaryFollowerSession | (...).openStoreIfOpen': 'the follower capability: the owner token only (section c)',
      'served/http-session.ts | rustHttpServing | engine.openStoreIfOpen': 'the HTTP front asks whether the store is multi-user',
      'served/http-session.ts | withHttpPrincipalSession | openPrincipalSession': 'the HTTP front opens a principal session (last test)',
      'served/http-session.ts | withHttpPrincipalSession | rust.openStoreIfOpen x2': 'the HTTP front finds the store it opens a session on',
      'served/http-session.ts | withHttpPrincipalSession | rust.storeFor': 'the HTTP front waits for the store when this process is taking the brain over',
      'served/owner-token.ts | mintOwnerServerToken | engine.transaction': 'the command that mints an owner token, run by the operator on the host, not a wire caller',
      'served/positions.ts | storePositionReader | (engine as { openStoreIfOpen?: (member: string) ': POSITION_READ_REASON,
      'served/remote-member-policy.ts | inOneSnapshot | engine.transaction': 'a guarded remote read on an ordinary frame runs its check and its answer in one read-only transaction that always rolls back (M11); nothing commits and no writer is held',
      'served/serve-listen.ts | startRustListen | (...).openStoreIfOpen': 'the listener reads the store\'s multi-user flag at start',
      'served/session-calls.ts | onTxnFrame | parent.transaction': 'the transaction begin (section b): takes no member',
      'served/session-calls.ts | runRegistered | (...).storeFor': 'held `brain.x`: a store method on the transaction\'s store, for a served owner only (section b)',
      'served/session-calls.ts | runRegistered | [member.slice(0, dot)] on engine': 'held `x.y`: a method of a store a member returns, for a served owner only (section b)',
      'served/session-calls.ts | runRegistered | [member] on engine': 'held plain member, after the served remote refusal and under remoteMemberPolicy (section b)',
      'served/session-calls.ts | runRegistered | remoteMemberPolicy': 'the same per-member scope guards as the ordinary call, on the transaction handle',
      'served/session-calls.ts | runRegistered | withRemoteCaller': 'a held call of a remote caller runs marked remote, so the member guards apply',
      'served/session-replica.ts | afterCommit | o.gate.admit': 'the replica gate: holds an answer until a replica holds the write; admits no member',
      'served/session-replica.ts | answerCommitted | o.gate.admit': 'the replica gate: holds an answer until a replica holds the write; admits no member',
      'served/session-replica.ts | answerStored | o.gate.admit': 'the replica gate: holds an answer until a replica holds the write; admits no member',
      'served/session.ts | done | primaryFollowerSession': 'the follower capability is built once the connection authenticated (section c)',
      'served/session.ts | prepareCall | runInTransaction': 'the held-transaction runner, after the remote refusal (section a, b)',
      'served/session.ts | prepareCall | side.admit': 'the owner dispatcher, after the remote refusal (section a)',
      'served/session.ts | prepareCall | withRemoteCaller': 'a remote frame runs marked remote (the served wrapRun), so the member guards apply',
      'served/session.ts | stateOf | (...).openStoreIfOpen': 'the session\'s server state reads the store\'s position reader and gate; takes no member',
      'served/store-returning.ts | servedBrainFor | [SERVED_BRAIN] on engine': 'a symbol-keyed registry of the stores a served owner call returned; not a member name',
      'served/store-returning.ts | servedConnectionOf | [SERVED_CONNECTION] on engine': 'a symbol-keyed registry of connections; not a member name',
      'served/store-returning.ts | unregisterServedBrain | [SERVED_BRAIN] on engine': 'a symbol-keyed registry of the stores a served owner call returned; not a member name',
      'served/store-returning.ts | unregisterServedConnection | [SERVED_CONNECTION] on engine': 'a symbol-keyed registry of connections; not a member name',
      'served/stored-slug-claim.ts | storedSlugClaimHolds | withRemoteCaller': 'the stored-slug claim check reads its page as the frame\'s caller: the remote mark it runs under is the frame\'s own, never a widening',
    };
    expectRuled(found, reasons);
    // The owner's dynamic engine lookups are those of the served-owner whole operations SERVED_STORE_KEYS and SERVED_STORE_CALL (a member
    // named by the call, checked against STORE_RETURNING_MEMBERS), not those of the remote whole-operation allowlist; that list admits only
    // the run-operation member and its approved forms, so a remote caller reaches none of the three served-owner operations.
    expect(reasons['owner-ipc/owner-ops.ts | ownerWholeOperations | [member] on engine x2']).toMatch(/SERVED_STORE_KEYS.*SERVED_STORE_CALL.*STORE_RETURNING_MEMBERS.*outside the remote whole-operation allowlist/);
    expect(reasons['owner-ipc/owner-ops.ts | ownerWholeOperations | rust.storeFor']).toMatch(/SERVED_BRAIN_CALL.*outside the remote whole-operation allowlist/);
    // The arguments are a form the run-operation member admits, so only the member name refuses them.
    const form = ['put_page', {}, {}, {}];
    expect(remoteWholeOperationCall('fn', OWNER_RUN_OPERATION, form)).toBe(true);
    for (const name of [SERVED_STORE_KEYS, SERVED_STORE_CALL, SERVED_BRAIN_CALL]) expect({ name, remote: remoteWholeOperationCall('fn', name, form) }).toEqual({ name, remote: false });
    expect(remoteWholeOperationCall('call', OWNER_RUN_OPERATION, form)).toBe(false);
    expect(remoteWholeOperationCall('fn', OWNER_RUN_OPERATION, ['no_such_operation', {}, {}, {}])).toBe(false);
  });
});

describe('the other door: the HTTP front\'s principal session', () => {
  test('a principal session admits an MCP operation by its own declared scope, and a store member only if it reads or the grant writes', () => {
    const session = parse(join(ENGINE, 'principal-session.ts'));
    const admit = statements(functionNamed(session, 'admit'));
    // Reason: `member` here is the MCP tool name the HTTP dispatcher passes (mcp/session-dispatch.ts runInSession), never an engine member a
    // client named, so this door has no member list of its own: a tool is admitted by its declared scope. It runs on the process that
    // owns the store, under the caller record the store derives for the principal (principal-session.ts `run`), not over the owner wire.
    expect(admit).toEqual([
      "if (released) throw denied('reason=released');",
      'try { await brain.checkScope(handle); } catch (error) { released ||= storeDropped(error); asDenied(error, `reason=revalidate member=${member}`); }',
      'if (member === SESSION_CHECK_MEMBER) return;',
      'const op = Object.hasOwn(operationsByName, member) ? operationsByName[member] : undefined;',
      "if (op ? !operationScopesAllowed(grant.scopes, op) : !ownerMemberOnlyReads(member) && !writes) { throw denied(`reason=${op ? 'operation_scope' : 'read_only_grant'} member=${member}`); }",
    ]);
    expect(calls(serverFiles(), /^openPrincipalSession$/)).toEqual(['served/http-session.ts | withHttpPrincipalSession | openPrincipalSession']);
  });
});

describe('the transaction frame: its ops, its calls and the position a commit answers', () => {
  const onTxn = (): ts.FunctionLikeDeclaration => functionNamed(served('served/session-calls.ts'), 'onTxnFrame');
  const afterBegin = (): string[] => { const stmts = statements(onTxn()); return stmts.slice(stmts.findIndex(s => s.startsWith("if (op === 'begin')")) + 1); };

  test('a txn frame has these ops and no other branch: begin, commit, rollback', () => {
    // Reason: `frame.op` is read once, into `op`; every comparison of it names one of three ops. Begin opens a transaction (next test), commit and
    // rollback end one the connection holds. None names a member: calls inside a transaction arrive as `call` frames behind remoteCallRefusal.
    expect(collect(onTxn(), ts.isPropertyAccessExpression).filter(a => /(^|\.)op$/.test(a.getText())).map(a => a.getText())).toEqual(['frame.op']);
    const ops = collect(onTxn(), ts.isBinaryExpression).filter(b => /^(frame\.)?op$/.test(b.left.getText()) && ts.isStringLiteral(b.right)).map(b => (b.right as ts.StringLiteral).text);
    expect([...new Set(ops)].sort()).toEqual(['begin', 'commit', 'rollback']);
    expect(ops).toHaveLength(6);
  });

  test('the ops after begin: an open transaction of this connection is committed or rolled back, and any other op rolls it back', () => {
    // Reason: `txns` and `txnSettled` hold only transactions this connection began, so a ref names one of its own. `commit` ends it with its writes; the
    // else branch (rollback, or an op no branch names) discards them. Nothing here runs a member or reaches a store: the only read is committedPosition.
    expect(afterBegin()).toEqual([
      "if (txn === undefined) { replyDirect(id, 'transaction', ownerIpcRefusal('transaction', 'its transaction is not open on this connection')); return; }",
      'const ref = txn;',
      'const open = txns.get(ref);',
      'const settled = txnSettled.get(ref);',
      "if (!open?.end || !settled) { replyDirect(id, 'transaction', ownerIpcRefusal('transaction', 'it is not open on this connection')); return; }",
      "if (stale) { open.end.rollback(stale); void settled.then(() => undefined, () => undefined).finally(() => replyDirect(id, 'transaction', stale)); return; }",
      "if (op === 'commit') open.end.commit(); else open.end.rollback(Object.assign(new Error('rolled back by the client'), { rolledBackByClient: true }));",
      "void settled.then( async () => { if (op !== 'commit') { writeFrame({ t: 'result', id, ok: true, value: null }); return; } const position = await committedPosition(open.engine); const refused = open.gated && ctx.afterCommit ? await ctx.afterCommit(positionWire(position), ctx.redactReplicationPositions()) : null; writeFrame(refused ? { t: 'result', id, ok: false, error: encodeErr(refused) } : { t: 'result', id, ok: true, value: encodeValue(ctx.caps().has('positions') ? position : null) }); }, (error: unknown) => writeFrame(op === 'rollback' && (error as { rolledBackByClient?: boolean })?.rolledBackByClient ? { t: 'result', id, ok: true, value: null } : { t: 'result', id, ok: false, error: encodeErr(error) }), );",
    ]);
  });

  test('the transaction frame calls exactly these functions: a new call, of a store or anything else, fails here', () => {
    // Reason: bookkeeping of this connection's transactions (maps, timers, a rerun record), the frame writers, the credential check, and the one store
    // door of the begin, `parent.transaction`. The commit reads one position, through committedPosition (next test).
    expect([...new Set(collect(onTxn(), ts.isCallExpression).map(c => code(c.expression)))].sort()).toEqual([
      'Date.now', 'Number.isInteger', 'Object.assign', 'caps.has', 'clearTimeout', 'committedPosition', 'ctx.afterCommit', 'ctx.callOpen', 'ctx.callQueued',
      'ctx.caps', 'ctx.caps().has', 'ctx.closed', 'ctx.redactReplicationPositions', 'ctx.staleCredential', 'encodeErr', 'encodeValue', 'ended.catch', 'grantRefusal', 'newTransactionRerun', 'open.end.commit', 'open.end.rollback',
      'ownerIpcRefusal', 'parent.transaction', 'positionWire', 'randomUUID', 'refuseMalformed', 'refusedReusedId', 'replyDirect', 'reruns.delete', 'reruns.get', 'reruns.keys',
      'reruns.keys().next', 'reruns.set', 'reusedId', 'rollback', 'servedTransactionConflict', 'servedTransactionDeadline', 'setTimeout', 'settled.catch',
      'settled.then', 'settled.then(() => undefined, () => undefined).finally', 'timer.unref', 'txnSettled.delete', 'txnSettled.get', 'txnSettled.set',
      'txns.delete', 'txns.get', 'txns.set', 'wireId', 'wireTxnRef', 'withTransactionDeadline', 'withTransactionRerun', 'writeFrame',
    ]);
  });

  test('a commit answers the position its own transaction committed at, never the log\'s newest', () => {
    // Reason: committedPosition reads `lastCommitPosition` of the engine the transaction callback received (`open.engine`). On that engine the member
    // answers the position the transaction committed at, kept on its scope (store-members/commit-log.ts), not a read of the log: a caller learns where
    // its own commit landed (the write result carries the same number), and no other caller's commit.
    expect(statements(functionNamed(served('served/session-calls.ts'), 'committedPosition'))).toEqual([
      'const read = (engine as { lastCommitPosition?: () => Promise<unknown> } | null)?.lastCommitPosition;',
      "if (typeof read !== 'function') return null;",
      'try { return (await read.call(engine)) ?? null; } catch { return null; }',
    ]);
    const member = statements(functionNamed(parse(join(ENGINE, 'store-members/commit-log.ts')), 'lastCommitPosition'));
    expect(member.slice(0, 3)).toEqual([
      "if (!engine.capabilities.has('commit_log')) throw capabilityMissing('commit_log', 'lastCommitPosition');",
      'if (engine._txScope) return engine._txScope.committedAt ?? null;',
      "const store = await storeOf(engine, 'lastCommitPosition', []);",
    ]);
    expect(collect(onTxn(), ts.isCallExpression).filter(c => code(c.expression) === 'committedPosition').map(c => code(c))).toEqual(['committedPosition(open.engine)']);
  });
});

describe('the commit position reads and the HTTP front with no store', () => {
  test('the commit position is read by these calls only, each ruled, and `min_position` is read behind the remote refusal', () => {
    const files = serverFiles();
    const found = [...calls(files, /^(storePositionReader|waitForPosition|notePosition|positions|reader|comparePositions|lastCommitPosition|commitPosition)$/),
      ...calls([join(ENGINE, 'served/positions.ts')], /^read$/)];
    // Reason (all but the last two of the first group): the position is an aggregate counter of the brain's commits, not a page, fact or link. A
    // remote member key can make the server read it (a `min_position` and a short deadline; the refusal error echoes `published=`), and the same
    // number goes out on every write result. Ruled to stay (see POSITION_READ_REASON). `comparePositions` in the replica gate and the wait compare
    // two numbers and read nothing.
    expectRuled(found, {
      'served/positions.ts | storePositionReader | open.brain.lastCommitPosition': POSITION_READ_REASON,
      'served/positions.ts | waitForPosition | read': POSITION_READ_REASON,
      'served/positions.ts | waitForPosition | comparePositions': 'compares two positions already read; reads nothing',
      'served/replica-gate.ts | check | comparePositions x2': 'compares two positions already read; reads nothing',
      'served/session-replica.ts | notePosition | o.positions': POSITION_READ_REASON,
      'served/session.ts | stateOf | storePositionReader': POSITION_READ_REASON,
      'served/session.ts | prepareCall | reader': POSITION_READ_REASON,
      'served/session.ts | prepareCall | waitForPosition': POSITION_READ_REASON,
      'served/session.ts | prepareCall | replica.notePosition': POSITION_READ_REASON,
    });
    // The wait is one block of prepareCall, entered only for a call the client sent with `min_position` and `positions` offered, and it sits after the
    // remote refusal: a frame that the closed list refuses never gets here. The member it runs is the call's own, so the block adds no member.
    const stmts = statements(functionNamed(served('served/session.ts'), 'prepareCall'));
    const refusal = stmts.findIndex(s => s.startsWith('if (remoteRefused)'));
    const block = stmts.findIndex(s => s.includes('waitForPosition('));
    expect(refusal).toBeGreaterThan(0);
    expect(block).toBeGreaterThan(refusal);
    expect(stmts.filter(s => /\bmin_position\b/.test(s))).toHaveLength(2);
    // Unsupported position waits refuse before remote admission; a supported wait remains after it. Either path is a capability gate,
    // never a member admission or a store read.
    expect(collect(functionNamed(served('served/session.ts'), 'prepareCall'), ts.isIfStatement).map(i => code(i.expression)).filter(t => /position/.test(t)))
      .toEqual(["frame.min_position !== undefined && !caps.has('positions')", "frame.min_position !== undefined && caps.has('positions')"]);
    // The reader is the store's published position and nothing else: these are every member of the open store it touches.
    const reader = functionNamed(served('served/positions.ts'), 'storePositionReader');
    expect([...new Set(collect(reader, ts.isPropertyAccessExpression).map(flat).filter(t => /^(store|open)\./.test(t)))].sort())
      .toEqual(['open.brain', 'open.brain.commitPosition', 'open.brain.lastCommitPosition', 'open.commitLog', 'store.brain', 'store.commitLog', 'store.readBrain']);
    // A write result carries the position (session.ts settle), only for a call that wrote; a read result never does.
    expect(code(collect(functionNamed(served('served/session.ts'), 'prepareCall'), ts.isVariableDeclaration).find(d => d.name.getText() === 'position')!))
      .toBe("position = outcome.ok && call.write ? await replica.notePosition(outcome, caps.has('positions')) : null");
  });

  test('a front with no store admits only the credential bound to the brain\'s owner member; every other credential gets permission_denied', () => {
    // Reason: ownerOnlyGate is the one admission of the HTTP front when this process holds no store (a served client, or an owner's client). It reads the
    // brain's owner member id and verifies the request's live legacy-token row is still bound to that owner at the handler's revision; every other
    // credential gets the session's one `permission_denied` (principal-session.ts denied). No other member's key gets in on this front (ruled 2026-11-28).
    const gate = functionNamed(served('served/http-session.ts'), 'ownerOnlyGate');
    expect(statements(gate)).toEqual([
      "const { readOwnerMemberId } = await import('../../access/owner.ts');",
      'let owner: string | null;',
      'try { owner = await readOwnerMemberId(engine); } catch (error) { return { session: { run: () => Promise.reject(error) }, admitted: false }; }',
      'let live = false;',
      "if (owner && typeof member?.id === 'string' && member.id === owner && credential?.kind === 'legacy_token' && typeof credential.id === 'string' && bearer && engine.readActiveAccessTokenByHash) { try { live = ownerKeyIsLive(await engine.readActiveAccessTokenByHash((await import('../../utils.ts')).hashToken(bearer), 'transport'), owner, credential.id, grantRevision); } catch (error) { return { session: { run: () => Promise.reject(error) }, admitted: false }; } }",
      "if (live) return { session: front === 'owner_client' ? undefined : { run: (_member, _opts, fn) => fn() }, admitted: true };",
      "const { denied } = await import('../principal-session.ts');",
      "const who = credential?.kind === 'oauth_client' ? 'credential_kind=oauth_client' : `credential_member=${typeof member?.id === 'string' ? 'other' : 'none'}`;",
      "const refusal = denied(`front=${front} owner_member=${owner ? 'set' : 'unset'} ${who}`);",
      'return { session: { run: () => Promise.reject(refusal) }, admitted: false };',
    ]);
    expect([...new Set(collect(gate, ts.isCallExpression).map(c => code(c.expression)))].sort())
      .toEqual(["(await import('../../utils.ts')).hashToken", 'Promise.reject', 'denied', 'engine.readActiveAccessTokenByHash', 'fn', 'import', 'ownerKeyIsLive', 'readOwnerMemberId']);
    // The owner lookup must be the throwing read: a config fault rejects this request rather than treating it as no owner.
    const ownerRead = functionNamed(parse(join(ROOT, 'src/core/access/owner.ts')), 'readOwnerMemberId');
    const ownerBody = statements(ownerRead);
    expect(ownerBody).toEqual([
      'const raw = (await engine.getConfig(OWNER_MEMBER_KEY))?.trim();',
      'return raw && ACCESS_ID_RE.test(raw) ? raw : null;',
    ]);
    // Keep this separate from the source-body pin: the HTTP gate must bind its call to this declaration identity, not a same-named helper.
    expect(collect(gate, ts.isCallExpression).filter(c => code(c.expression) === 'readOwnerMemberId').map(code)).toEqual(['readOwnerMemberId(engine)']);
    expect(ownerBody.join(' ')).toContain('await engine.getConfig(OWNER_MEMBER_KEY)');
    // Where the front is told to use it: only when there is no store of this process and the brain is multi-user.
    const withSession = statements(functionNamed(served('served/http-session.ts'), 'withHttpPrincipalSession'));
    expect(withSession.filter(s => s.includes('ownerOnlyGate('))).toEqual([
      "if (front) { const gate = await ownerOnlyGate(engine as OwnerGateEngine, front, member, bearer, grantRevision, credential); const result = await fn(gate.session); if (!gate.admitted) return result; return (await import('./post-call-recheck.ts')).withheldIfMoved(result, { engine: rust as never, bearer: bearer!, member, grantRevision, credentialId: String(credential!.id) }, readOnly); }",
    ]);
    expect(withSession.filter(s => /^const (store|front) =/.test(s))).toEqual([
      "const store = rust.openStoreIfOpen?.('serveHttp');",
      'const front = store ? null : storelessFront(rust);',
    ]);
    expect(statements(functionNamed(served('served/http-session.ts'), 'storelessFront'))).toEqual([
      "if (servedMultiuserClient(engine)) return 'served';",
      "if (engine.ownerRole === 'client' && engine.ownerStoreMultiuser === true) return 'owner_client';",
      'return null;',
    ]);
    expectRuled(calls(serverFiles(), /^(ownerOnlyGate|storelessFront|readOwnerMemberId)$/), {
      'served/http-session.ts | rustHttpServing | storelessFront': 'the HTTP front asks whether it serves in multi-user mode with no store of its own',
      'served/http-session.ts | withHttpPrincipalSession | storelessFront': 'picks the front, only when this process has no store',
      'served/http-session.ts | withHttpPrincipalSession | ownerOnlyGate': 'the storeless front admits the owner member\'s credential only (pinned above)',
      'served/http-session.ts | ownerOnlyGate | readOwnerMemberId': 'reads which member owns the brain, then verifies a live owner credential; no content',
      'served/post-call-recheck.ts | stillHeld | readOwnerMemberId': 'rechecks the same owner identity after an admitted storeless-front call before returning its result',
      'served/remote-identity-scope.ts | ownerBound | readOwnerMemberId': 'a guard read after the remote refusal: whether an identity is the brain owner\'s, to scope what a remote caller sees',
    });
  });
});


/** Per file of the server side, why the receiver.property accesses on a store or an engine member are there; the list is exact (a new one, or a repeat, fails). */
const REACH: Record<string, { reason: string; reach: string[] }> = {
  "owner-ipc/owner-ops.ts": {
    reason: "owner-side whole operations, run behind the pinned dispatch (admit) and the closed remote list; the dynamic lookups are the served-owner operations, which a remote caller cannot name",
    reach: ['brain[?]', 'engine.kind x2', 'engine.openStoreIfOpen x2', 'engine[?] x2', 'rust._admit', 'rust.multiuser', 'rust.storeFor x2', 'store.multiuser', 'store[?] x2'],
  },
  "owner-ipc/remote-check.ts": {
    reason: "the owner-side check reads whether the open store is multi-user; it runs no member",
    reach: ['engine.openStoreIfOpen'],
  },
  "owner-ipc/server.ts": {
    reason: "the owner dispatcher: capability and kind reads, and the member lookup pinned after the remote refusal",
    reach: ['engine.capabilities', 'engine.kind', 'engine[?]'],
  },
  "principal-session.ts": {
    reason: "the HTTP front's principal session: the store's scope calls for one grant (mint, check, release, caller record); admission is the pinned scope check",
    reach: ['brain.checkScope x2', 'brain.mintScope', 'brain.releaseScope x2', 'brain.scopeCallerRecord', 'brain.scopeGrant'],
  },
  "served/auth.ts": {
    reason: "credential checks: config rows that list owner and probe tokens and their expiries, and the open store's multi-user flag; no page, fact or link",
    reach: ['engine.getConfig x3', 'engine.openStoreIfOpen'],
  },
  "served/engine.ts": {
    reason: "held-transaction bookkeeping of page keys on the handle, and the store proxy for a held transaction; no remote member list",
    reach: ['store[?]', 'tx._heldPageKeys'],
  },
  "served/follower-apply.ts": {
    reason: "the follower's two sides. The primary's reads (raw commit log, snapshot copy) are for an owner token only, pinned in the follower tests; the `follower.` calls are the follower's own side, which a primary never runs",
    reach: ['store.brain', 'store.brain.readCommitLogRaw', 'store.snapshotTo', 'this.follower.allowInstallOver x2', 'this.follower.applyRaw', 'this.follower.exportDivergedTail x2', 'this.follower.installSnapshot x2'],
  },
  "served/follower-serve.ts": {
    reason: "the follower capability, an owner token only (primaryFollowerSession returns null for any other principal): the replica table, the commit-log flags, and the follower's own cursor and lineage",
    reach: ['ctx.engine.openStoreIfOpen', 'opts.follower.cursor', 'opts.follower.lineage x2', 'opts.follower.notePrimaryAcked', 'store.brain x4', 'store.brain.attachReplica x2', 'store.brain.detachReplica', 'store.brain.reportReplicaAck', 'store.commitLog', 'store.multiuser'],
  },
  "served/http-session.ts": {
    reason: "the HTTP front: what store or owner this process has, to pick the principal session or the owner-only gate (both pinned)",
    reach: ['engine.kind', 'engine.openStoreIfOpen', 'engine.ownerRole', 'engine.ownerStoreMultiuser', 'engine.readActiveAccessTokenByHash x2', 'rust.addon', 'rust.kind', 'rust.openStoreIfOpen x2', 'rust.ownerRole', 'rust.storeFor x2'],
  },
  "served/owner-token.ts": {
    reason: "minting and revoking owner tokens: a command the operator runs on the host, not a wire caller",
    reach: ['engine.revokeAccessTokensNamed', 'engine.setConfig x2', 'engine.transaction'],
  },
  "served/positions.ts": {
    reason: POSITION_READ_REASON,
    reach: ['engine.openStoreIfOpen', 'open.brain.commitPosition', 'open.brain.lastCommitPosition x2', 'store.brain', 'store.commitLog', 'store.readBrain'],
  },
  "served/remote-arg-scope.ts": {
    reason: "guard reads that decide what a remote caller may see (page refs, bounded default-core page classification, core-edit notices, name variants, belief history, writer rows); they run after remoteCallRefusal, under the caller's scope",
    reach: ['engine.filterPageIdsByFrontmatter', 'engine.getPage', 'engine.listPageRefsByIds x3', 'engine.listPendingCoreEditNotices', 'engine.listVisibleNameVariantCandidates', 'engine.pageAwaitsRederive', 'engine.readBeliefHistoryRows', 'engine.readLocalWriterRow', 'engine.readPageSnapshot'],
  },
  "served/post-call-recheck.ts": {
    reason: "the storeless HTTP front rechecks its admitted owner key after the call, withholding a moved credential's answer",
    reach: ['engine.readActiveAccessTokenByHash x2'],
  },
  "served/remote-claim.ts": {
    reason: "guard reads of the stored write grant, live member binding and may_act_for of a token or OAuth client, to build the caller's claim after remoteCallRefusal; the client's full row carries its private_pages/private_facts grant axes, and the store's may_act_for is what an attested audience resolves against",
    reach: ['engine.readAccessTokenWriteGrant x2', 'engine.readMayActFor', 'engine.readOAuthClientWriteGrant', 'engine.readOauthClient'],
  },
  "served/remote-fact-readable.ts": {
    reason: "guard reads that decide which fact rows a remote caller may see, after remoteCallRefusal",
    reach: ['engine.factReadableUnder', 'engine.getConfig', 'engine.listFactRowsByIds'],
  },
  "served/remote-identity-scope.ts": {
    reason: "guard reads that scope pages naming the reader and a write request's own row, after remoteCallRefusal",
    reach: ['engine.listPagesNamingReader', 'engine.readWriteRequestById'],
  },
  "served/remote-member-policy.ts": {
    reason: "guard reads of versions, page refs and guest-ref pages that the per-member policy needs to scope a remote read, after remoteCallRefusal; and the read-only transaction that runs a guarded read's check and answer in one snapshot (M11), always rolled back; and for a --as preview (no claim, no grant) the guest-ref pages under its own floor, each checked for a pending re-derivation as the remote scope checks it (A6)",
    reach: ['engine.getVersions', 'engine.listPageRefsByIds', 'engine.pageAwaitsRederive', 'engine.readGuestRefPages x2', 'engine.transaction'],
  },
  "served/remote-output-guard.ts": {
    reason: "guard reads page references and policy-filtered core rows before returning remote fact quotes or version history",
    reach: ['engine.filterPageIdsByFrontmatter', 'engine.listPageRefsByIds'],
  },
  "served/remote-registry-guard.ts": {
    reason: "a member-key guard reads only granted source rows and permitted config values",
    reach: ['engine.getConfigValues', 'engine.listGuestSourceIds', 'engine.readSourceRow'],
  },
  "served/remote-whole-ops.ts": {
    reason: "the closed remote whole-operation list reads the engine's capability set",
    reach: ['engine.capabilities'],
  },
  "served/replica-gate.ts": {
    reason: "the replica gate: the store's replica coverage and ack settings, which hold a write answer until a replica has it; it admits no member",
    reach: ['store.brain x7', 'store.brain.replicaAckSettings x3', 'store.brain.replicaCover x4', 'store.commitLog'],
  },
  "served/retrieval-event-policy.ts": {
    reason: "reads the stored retrieval event row for the id a usage stamp names, to scope the stamp after remoteCallRefusal",
    reach: ['typed.readRetrievalEvent'],
  },
  "served/serve-listen.ts": {
    reason: "the listener at start: capability, kind, the owner server and the multi-user flag; registers its own close",
    reach: ['engine.capabilities', 'engine.kind', 'engine.openStoreIfOpen', 'engine.ownerServer', 'engine.registerBeforeDisconnect'],
  },
  "served/session-calls.ts": {
    reason: "the served session's held-transaction calls: pinned in section (b) and the transaction frame tests; a commit reads its own transaction's position",
    reach: ['engine.lastCommitPosition', 'open.engine.multiuser', 'open.engine.storeFor', 'open.engine[?] x2', 'parent.transaction', 'v.getPage', 'v.transaction'],
  },
  "served/session.ts": {
    reason: "the session: the store's multi-user flag and the follower capability (the follower tests pin who gets one)",
    reach: ['engine.openStoreIfOpen', 'follower.close', 'follower.onFrame'],
  },
  "served/store-returning.ts": {
    reason: "symbol-keyed registries of the stores a served owner call returned; not member names",
    reach: ['engine[?] x4'],
  },
  "served/stored-slug-claim.ts": {
    reason: "the owner's stored-slug claim check reads one page snapshot per claimed source, only for a listed write member, inside the caller's member claim, remote mark and access record",
    reach: ['reader.readPageSnapshot x2'],
  },
};

describe('every access to a store or an engine member, per file', () => {
  test('each server file reaches the store and the engine through exactly these accesses, each file ruled', () => {
    // The names: a receiver named like a store, an engine, a transaction or a follower, or a property that is a method of the engine interface.
    // A new access, a repeat of one (the count shows as xN), or a file that gains its first one, fails here, so it is read before it is allowed.
    const members = engineMemberNames();
    expect(members.size).toBeGreaterThan(2000);
    for (const name of ['getPage', 'putPage', 'listPageRefsByIds', 'readBeliefHistoryRows', 'lastCommitPosition']) expect(members.has(name)).toBe(true);
    const found: Record<string, string[]> = {};
    for (const path of serverFiles()) { const r = reach(parse(path), members); if (r.length) found[rel(path)] = r; }
    expect(found).toEqual(Object.fromEntries(Object.entries(REACH).map(([file, { reach: list }]) => [file, list])));
    for (const [file, { reason }] of Object.entries(REACH)) expect({ file, reason: reason.length >= 24 }).toEqual({ file, reason: true });
  });

  test('the reach finder sees a store member through a cast, a bracket, a string key and an engine method name, and misses other names', () => {
    const probe = (source: string): string[] => reach(ts.createSourceFile('probe.ts', source, ts.ScriptTarget.Latest, true), new Set(['getPage']));
    expect(probe('(store.brain as any).readAll(); store!.brain?.listAll();')).toEqual(['store.brain x2', 'store.brain.listAll', 'store.brain.readAll']);
    expect(probe('store.brain[name](); engine[member]();')).toEqual(['engine[?]', 'store.brain', 'store.brain[?]']);
    expect(probe('thing.getPage(1); thing.getPage(2);')).toEqual(['thing.getPage x2']);
    expect(probe("thing['getPage'](1); store['x'](); other['y']();")).toEqual(['store.x', 'thing.getPage']);
    expect(probe('s.listAll(); replica.listAll();')).toEqual([]); // a store behind a name the list does not know, and not an engine method: a known limit
  });

  test('the reach finder keeps unknown aliases unclassified instead of widening a receiver-name regex', () => {
    const probe = (source: string): string[] => reach(ts.createSourceFile('probe.ts', source, ts.ScriptTarget.Latest, true), new Set());
    // A future lexical-propagation helper must resolve declaration identities, respect this inner shadow, handle destructuring and stop on the cycle.
    // Until then these are deliberately unclassified: guessing from variable spellings would turn a static inventory into a false proof.
    expect(probe('const storeAlias = engine; storeAlias.readAll(); { const storeAlias = other; storeAlias.readAll(); } const { brain: nested } = storeAlias; nested.readAll(); let a = b; let b = a; a.readAll();')).toEqual([]);
  });
});
