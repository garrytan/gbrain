/**
 * An on-behalf-of audience (the caller access record's `audience`) must reach the process that runs the call, on the
 * first try and after the brain's owner went away and this process took over or joined the next owner. The audience
 * is not a context key of a remote whole operation (served/remote-whole-ops.ts REMOTE_CONTEXT_KEYS): it rides in the
 * caller access record the client attaches to every frame, so a retry must attach it again.
 *
 * 1. Protects: a typed read and a remote whole operation sent to an owner carry the caller's audience; the same call
 *    sent again to the next owner (after the first owner closed) carries it too; a retry that dropped it would read as
 *    the member alone instead of the person the agent speaks for.
 * 2. Fails on: a retry (`rerun`, viaOwner) that runs outside the caller's access record.
 * 3. Seam: two real owner sockets over one fake brain whose reads and `runOperation` answer with the audience the owner
 *    side saw; a real client connection re-pointed to the second owner as RustEngine's takeover does.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { ownerSocketPath } from '../src/core/rust-engine/owner-ipc/protocol.ts';
import { registerServedConnection } from '../src/core/rust-engine/served/store-returning.ts';
import { ownerHandoff } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { forwardRemoteWholeOperation } from '../src/core/rust-engine/owner-ipc/whole-op.ts';
import { callerAccessRecord, withCallerAccess } from '../src/core/search/private-visibility.ts';

const AUDIENCE = ['member:bob-example'] as const;
const person = { identity: ['member:alice-example'], audience: [...AUDIENCE], hidePrivate: true } as never;
const seen = () => (callerAccessRecord()?.audience ?? null) as readonly string[] | null;

let dir = '';
const closers: Array<() => Promise<void> | void> = [];
const ran: Record<string, Array<readonly string[] | null>> = { first: [], second: [] };

let sockets = 0;
async function owner(name: 'first' | 'second') {
  const engine = { kind: 'rust', capabilities: new Set<string>(),
    getRecentSalience: async () => { ran[name]!.push(seen()); return []; } } as unknown as BrainEngine;
  const server = await serveOwnerEngine(engine, ownerSocketPath(join(dir, `${name}-${sockets++}.rust`)), {
    wholeOperations: { runOperation: async () => { ran[name]!.push(seen()); return { result: name, notices: [], logs: [] }; } },
    forwardedOperations: ['put_page'],
  } as never);
  if (!server) throw new Error('no socket');
  closers.push(() => server.close());
  return server;
}

/** A client engine on `first`'s socket that joins `second` when it finds the first closed, as the election does. */
async function clientWithTakeover(first: Awaited<ReturnType<typeof owner>>, second: Awaited<ReturnType<typeof owner>>) {
  const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
  const connection = await connectOwner(first.socketPath);
  let uninstall = () => {};
  const rejoin = async () => {
    const next = await connectOwner(second.socketPath);
    uninstall();
    uninstall = installOwnerClient(engine, next, { rejoin });
  };
  uninstall = installOwnerClient(engine, connection, { rejoin });
  closers.push(() => uninstall());
  return { engine, connection };
}

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-audience-takeover-')); });
afterAll(async () => {
  for (const close of closers.splice(0).reverse()) await Promise.resolve(close()).catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('an on-behalf-of audience on a call sent to the brain owner', () => {
  test('a typed read carries the audience on the first try, and again to the next owner after the first one closed', async () => {
    ran.first = []; ran.second = [];
    const first = await owner('first');
    const second = await owner('second');
    const { engine, connection } = await clientWithTakeover(first, second);
    await withCallerAccess(person, () => (engine as unknown as { getRecentSalience(o: object): Promise<unknown> }).getRecentSalience({ excludePrivate: true }));
    await first.close();
    for (let i = 0; i < 500 && !connection.closed; i++) await Bun.sleep(10);
    await withCallerAccess(person, () => (engine as unknown as { getRecentSalience(o: object): Promise<unknown> }).getRecentSalience({ excludePrivate: true }));
    expect({ first: ran.first, second: ran.second }).toEqual({ first: [[...AUDIENCE]], second: [[...AUDIENCE]] });
  }, 30_000);

  test('a remote whole operation carries the audience to the owner on the first try', async () => {
    ran.first = []; ran.second = [];
    const first = await owner('first');
    const second = await owner('second');
    const { engine, connection } = await clientWithTakeover(first, second);
    const ctx = { engine, remote: true, transport: 'http', sourceId: 'default', auth: { clientId: 'bob-key', scopes: ['read', 'write'] } } as never;
    const send = () => withCallerAccess(person, () => forwardRemoteWholeOperation(ctx, 'put_page', { slug: 'notes/x', content: 'x' }));
    const before = await send().then(r => ({ ok: true as const, result: r.result }), (e: { code?: string; reason?: string }) => ({ ok: false as const, code: e.code, reason: e.reason }));
    await first.close();
    for (let i = 0; i < 500 && !connection.closed; i++) await Bun.sleep(10);
    expect({ before, firstSaw: ran.first }).toEqual({ before: { ok: true, result: 'first' }, firstSaw: [[...AUDIENCE]] });
  }, 30_000);

  /** A connection that answers its first request as an owner that is handing the brain over, and its second as the next owner. */
  function handingOver(seenBy: Array<readonly string[] | null>) {
    let calls = 0;
    return {
      hello: { t: 'hello', version: 3, pid: 1, kind: 'rust', capabilities: ['multi_writer'], serve: false },
      get closed() { return calls > 0; },
      request: async () => { calls++; seenBy.push(seen()); if (calls === 1) throw ownerHandoff('runOperation', 1); return { result: 'next', notices: [], logs: [] }; },
      pending: () => 0, close: () => {},
    };
  }

  test('a remote whole operation the owner handed over is sent again with the audience (the handoff retry)', async () => {
    const seenBy: Array<readonly string[] | null> = [];
    const engine = { kind: 'rust', capabilities: new Set(['served', 'multi_writer']) } as unknown as BrainEngine;
    registerServedConnection(engine, handingOver(seenBy));
    const ctx = { engine, remote: true, transport: 'http', sourceId: 'default', auth: { clientId: 'bob-key', scopes: ['read', 'write'] } } as never;
    const got = await withCallerAccess(person, () => forwardRemoteWholeOperation(ctx, 'put_page', { slug: 'notes/x', content: 'x' }));
    expect({ result: got.result, seenBy }).toEqual({ result: 'next', seenBy: [[...AUDIENCE], [...AUDIENCE]] });
  });

  test('a typed read the owner handed over is sent again with the audience (the viaOwner retry)', async () => {
    const seenBy: Array<readonly string[] | null> = [];
    const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
    const connection = handingOver(seenBy) as never;
    let uninstall = () => {};
    const rejoin = async () => {
      uninstall();
      (engine as unknown as Record<string, unknown>).getRecentSalience = async () => { seenBy.push(seen()); return ['next']; };
    };
    uninstall = installOwnerClient(engine, connection, { rejoin });
    const got = await withCallerAccess(person, () => (engine as unknown as { getRecentSalience(o: object): Promise<unknown> }).getRecentSalience({ excludePrivate: true }));
    expect({ got, seenBy }).toEqual({ got: ['next'], seenBy: [[...AUDIENCE], [...AUDIENCE]] });
  });
});
