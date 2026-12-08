/**
 * A member key's grant check on the served wire (served/session.ts grantMoved): it refuses a call only when the key's
 * grant really moved, and a transaction's begin and commit take the same check as an ordinary call.
 *
 * 1. Protects:
 *    - a legacy key whose conversion was skipped at hello (SKIP LOCKED: another connection held the row) authorizes
 *      with the in-memory conversion (stored revision 0, public revision 1); the next check converts the row (stored
 *      revision 1, the same grant). That move is not a moved grant: every later call, a held call, a begin and a commit
 *      run (MUST-2);
 *    - a real narrowing after such a skipped conversion still refuses grant_moved;
 *    - a check in a later second than the hello is not a moved grant (a legacy key's expiry stamp is now plus a year);
 *    - a begin and a commit refuse grant_moved once the key's grant really moved, and run while it has not (MUST-1); a
 *      rollback always runs.
 * 2. Fails on: a check that compares the stored revision alone (a skipped conversion reads as moved), or a begin or
 *    commit that skips the check.
 * 3. Seam: a real PGLite owner, a real v3 listener and raw frames. The conversion skip is injected by making the
 *    engine's conversion member answer null once, as a SKIP LOCKED skip does. A read-only transaction runs without a
 *    database transaction here, so the test can rescope the key while it is open.
 *
 * Every peer finishes its frames well inside RECHECK_MS (2 s) after its hello, so the connection's periodic recheck
 * never adopts the rescoped grant before the frame under test.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { listenServed } from '../src/core/rust-engine/served/listener.ts';
import { byteBudget, encodeLengthFrame, readLengthFrames } from '../src/core/rust-engine/served/framing.ts';
import { decodeError, decodeValue, encodeValue } from '../src/core/rust-engine/owner-ipc/codec.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { grantFromTokenRow, permissionsMirror, tokenGrantColumnArrays } from '../src/core/grants/model.ts';
import { hashToken } from '../src/core/utils.ts';

const saved = process.env.GBRAIN_RUST_MULTIUSER;
let dir = '';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let engine: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let server: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let listener: any;
let skips = 0;

type Frame = Record<string, unknown>;
interface Peer { hello: Frame; send(frame: Frame): Promise<Frame>; close(): void }

async function peer(token: string): Promise<Peer> {
  const sock = await new Promise<net.Socket>(function (resolve) {
    const s = net.createConnection({ host: '127.0.0.1', port: listener.port }, function () { resolve(s); });
  });
  const queued: Frame[] = [];
  const waiting: ((f: Frame) => void)[] = [];
  readLengthFrames(sock, {
    maxFrameBytes: function () { return 1 << 20; },
    budget: byteBudget(1 << 24),
    onFrame: function (f: Frame) { const w = waiting.shift(); if (w) w(f); else queued.push(f); },
    onBad: function () { /* none expected */ },
  } as never);
  const send = function (frame: Frame): Promise<Frame> {
    sock.write(encodeLengthFrame(frame as never)!);
    const next = queued.shift();
    return next ? Promise.resolve(next) : new Promise<Frame>(function (resolve) { waiting.push(resolve); });
  };
  const hello = await send({ t: 'hello', v: 3, version: 3, caps: ['txn'], auth: { scheme: 'bearer', token } });
  return { hello, send, close: function () { sock.destroy(); } };
}

/** 'ok', or 'error:' and the refusal reason. */
function outcome(f: Frame): string {
  if (f.ok) return 'ok';
  const e = decodeError(f.error as never) as { reason?: string; code?: string };
  return 'error:' + String(e.reason ?? e.code);
}

/** A key still on the legacy JSONB-only shape (source_grant NULL, stored revision 0), bound to the member. */
async function legacyKey(name: string): Promise<string> {
  const token = 'tok-' + name;
  await engine.executeRaw('INSERT INTO access_tokens (name, token_hash, scopes, permissions, source_grant, grant_revision, member_id) VALUES ($1,$2,$3,$4::jsonb,NULL,0,$5)',
    [name, hashToken(token), ['read'], '{}', 'bob-example']);
  return token;
}

/** A real rescope: the key loses every source. */
async function narrow(token: string): Promise<void> {
  const row = (await engine.readActiveAccessTokenByHash(hashToken(token), 'transport'))!;
  const narrowed = { ...grantFromTokenRow(row), sources: { kind: 'none' } };
  await engine.writeAccessTokenGrant(String(row.id), { scopes: null, permissions: permissionsMirror(narrowed as never, row.permissions), columns: tokenGrantColumnArrays(narrowed as never) });
}

const read = function (id: number, txn?: unknown): Frame {
  return { t: 'call', id, member: 'getPage', args: encodeValue(['notes/secret'] as never), remote: true, ...(txn === undefined ? {} : { txn }) };
};
const slugOf = function (f: Frame): string { return f.ok ? String((decodeValue(f.value as never) as { slug?: string } | null)?.slug ?? 'null') : outcome(f); };

describe('a member key\'s grant check on the served wire', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'served-grant-check-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const realTransaction = engine.transaction.bind(engine);
    engine.transaction = async function (fn: (tx: unknown) => unknown, o?: { readOnly?: boolean }) {
      return o?.readOnly ? fn(Object.assign(Object.create(engine), { _txScope: { root: engine } })) : realTransaction(fn, o);
    };
    engine.openStoreIfOpen = function () { return { multiuser: true }; };
    engine.multiuser = true;
    await addMember(engine, 'alice-example');
    await setOwner(engine, 'alice-example');
    await addMember(engine, 'bob-example');
    await engine.putPage('notes/secret', { type: 'note', title: 'S', compiled_truth: 'Body', timeline: '', frontmatter: {} });
    const convert = engine.convertLegacyAccessTokenGrant.bind(engine);
    engine.convertLegacyAccessTokenGrant = async function (...a: unknown[]) {
      if (skips > 0) { skips--; return null; }
      return convert(...a);
    };
    const verify = function (e: unknown, t: string) {
      return new GBrainOAuthProvider({ sql: sqlQueryForEngine(e as never), engine: e } as never).verifyAccessToken(t, { touch: false } as never);
    };
    server = await (serveOwnerEngine as never as (...a: unknown[]) => Promise<unknown>)(engine, join(dir, 'o.sock'),
      { served: { transactions: function () { return true; }, verify: { memberWire: function () { return true; }, verify } } });
    listener = await (listenServed as never as (...a: unknown[]) => Promise<unknown>)(server, { host: '127.0.0.1', port: 0 });
  }, 60_000);

  afterAll(async () => {
    await listener?.close();
    await server?.close();
    await engine?.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('a conversion skipped at hello never reads as a moved grant: calls, a held call, a begin and a commit run (MUST-2)', async () => {
    const token = await legacyKey('m2-skip');
    skips = 1;
    const p = await peer(token);
    try {
      expect(p.hello.t).toBe('hello');
      const first = await p.send(read(1));
      const second = await p.send(read(2));
      const begin = await p.send({ t: 'txn', id: 3, op: 'begin', read_only: true });
      const held = await p.send(read(4, begin.value));
      const commit = await p.send({ t: 'txn', id: 5, op: 'commit', txn: begin.value });
      expect({ first: slugOf(first), second: slugOf(second), begin: outcome(begin), held: slugOf(held), commit: outcome(commit) })
        .toEqual({ first: 'notes/secret', second: 'notes/secret', begin: 'ok', held: 'notes/secret', commit: 'ok' });
    } finally { p.close(); }
  }, 30_000);

  test('a real rescope after a skipped conversion still refuses grant_moved', async () => {
    const token = await legacyKey('m2-rescope');
    skips = 1;
    const p = await peer(token);
    try {
      await narrow(token);
      expect(outcome(await p.send(read(1)))).toBe('error:grant_moved');
    } finally { p.close(); }
  }, 30_000);

  test('a recheck in a later second never reads as a moved grant: a legacy key\'s expiry is stamped at each verify', async () => {
    // The provider stamps a legacy key, which never expires, with now plus one year, in whole seconds. A call checked in
    // a later second than the hello saw a different stamp and was refused grant_moved (the flake in the member-token file).
    const token = await legacyKey('m2-second');
    const p = await peer(token);
    const realNow = Date.now;
    try {
      Date.now = function () { return realNow() + 1_500; };
      const call = await p.send(read(1));
      const begin = await p.send({ t: 'txn', id: 2, op: 'begin', read_only: true });
      const held = await p.send(read(3, begin.value));
      const commit = await p.send({ t: 'txn', id: 4, op: 'commit', txn: begin.value });
      expect({ call: slugOf(call), begin: outcome(begin), held: slugOf(held), commit: outcome(commit) })
        .toEqual({ call: 'notes/secret', begin: 'ok', held: 'notes/secret', commit: 'ok' });
    } finally { Date.now = realNow; p.close(); }
  }, 30_000);

  test('a begin runs while the grant holds and refuses grant_moved once it moved; a rollback still runs (MUST-1)', async () => {
    const token = await legacyKey('m1-begin');
    const p = await peer(token);
    try {
      const open = await p.send({ t: 'txn', id: 1, op: 'begin', read_only: true });
      const before = await p.send({ t: 'txn', id: 2, op: 'begin', read_only: true });
      await narrow(token);
      const after = await p.send({ t: 'txn', id: 3, op: 'begin', read_only: true });
      const rollback = await p.send({ t: 'txn', id: 4, op: 'rollback', txn: open.value });
      expect({ open: outcome(open), before: outcome(before), after: outcome(after), rollback: outcome(rollback) })
        .toEqual({ open: 'ok', before: 'ok', after: 'error:grant_moved', rollback: 'ok' });
    } finally { p.close(); }
  }, 30_000);

  test('a commit runs while the grant holds and refuses grant_moved once it moved (MUST-1)', async () => {
    const token = await legacyKey('m1-commit');
    const p = await peer(token);
    try {
      const kept = await p.send({ t: 'txn', id: 1, op: 'begin', read_only: true });
      const keptCommit = await p.send({ t: 'txn', id: 2, op: 'commit', txn: kept.value });
      const moved = await p.send({ t: 'txn', id: 3, op: 'begin', read_only: true });
      await narrow(token);
      const movedCommit = await p.send({ t: 'txn', id: 4, op: 'commit', txn: moved.value });
      expect({ kept: outcome(kept), keptCommit: outcome(keptCommit), moved: outcome(moved), movedCommit: outcome(movedCommit) })
        .toEqual({ kept: 'ok', keptCommit: 'ok', moved: 'ok', movedCommit: 'error:grant_moved' });
    } finally { p.close(); }
  }, 30_000);
});
