/**
 * The owner's persistence socket bounds connections still sending their frame (the slow-loris guard in
 * persistence-ipc-backpressure.test.ts) and admitted requests. Requests waiting on their own work, such as writes
 * waiting for their commit, must not make the listener close other callers' connections unread: before, a ninth
 * connection was destroyed at accept, which the CLI reported as "The local persistence owner is unavailable" for a
 * read and "Submission state is unknown" for a write, with ten CLI commands at once beside a live PGLite serve.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PERSISTENCE_IPC_MAX_CONNECTIONS, requestPersistenceCapabilities, requestPersistenceOperation, startPersistenceIpcServer,
  type PersistenceIpcRequest,
} from '../src/core/persistence/ipc.ts';

const brainId = '10000000-0000-4000-8000-000000000001';
const request = (n: number, slug: string): PersistenceIpcRequest => ({
  version: 1, kind: 'operation', brain_id: brainId, operation: 'put_page',
  params: { request_id: `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`, slug, content: 'Example' },
  registration: { id: '30000000-0000-4000-8000-000000000001', credential: 'a'.repeat(64), lane: 'cli' },
  routing: { source: null, cwd: '/' },
});

test('requests waiting on their own work leave the owner answering other callers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ipc-busy-slots-'));
  const socketPath = join(dir, 'write.sock');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const dispatched: string[] = [];
  const binding = await startPersistenceIpcServer(socketPath, {
    brainId, dispatch: async req => {
      const slug = String(req.params.slug);
      dispatched.push(slug);
      if (slug.startsWith('held')) await held;
      return { status: 'accepted', slug };
    },
  });
  expect(binding).not.toBeNull();
  try {
    // Every admitted slot is taken by a request whose work has not finished.
    const inFlight = Array.from({ length: PERSISTENCE_IPC_MAX_CONNECTIONS }, (_, i) => requestPersistenceOperation(socketPath, request(i, `held-${i}`), 30_000));
    for (let i = 0; i < 200 && dispatched.length < PERSISTENCE_IPC_MAX_CONNECTIONS; i++) await new Promise(r => setTimeout(r, 25));
    expect(dispatched.length).toBe(PERSISTENCE_IPC_MAX_CONNECTIONS);

    // The owner still answers a capabilities probe ...
    expect((await requestPersistenceCapabilities(socketPath)).brain_id).toBe(brainId);
    // ... and a ninth request waits for a slot instead of failing.
    const ninth = requestPersistenceOperation(socketPath, request(99, 'ninth'), 10_000);
    await new Promise(r => setTimeout(r, 300));
    expect(dispatched).not.toContain('ninth');
    release();
    expect(await ninth).toEqual({ status: 'accepted', slug: 'ninth' });
    expect((await Promise.all(inFlight)).map(r => (r as { status: string }).status)).toEqual(Array(PERSISTENCE_IPC_MAX_CONNECTIONS).fill('accepted'));
    expect(dispatched.filter(slug => slug === 'ninth')).toHaveLength(1);
  } finally {
    release();
    const serverClosed = binding!.server.listening ? once(binding!.server, 'close') : Promise.resolve();
    binding!.close();
    await serverClosed;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('a ninth request still ends with a typed, not-admitted refusal at its deadline when no slot frees', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ipc-busy-slots-'));
  const socketPath = join(dir, 'write.sock');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let dispatches = 0;
  const binding = await startPersistenceIpcServer(socketPath, {
    brainId, dispatch: async () => { dispatches++; await held; return { status: 'accepted' }; },
  });
  try {
    const inFlight = Array.from({ length: PERSISTENCE_IPC_MAX_CONNECTIONS }, (_, i) => requestPersistenceOperation(socketPath, request(i, `held-${i}`), 30_000));
    for (let i = 0; i < 200 && dispatches < PERSISTENCE_IPC_MAX_CONNECTIONS; i++) await new Promise(r => setTimeout(r, 25));
    await expect(requestPersistenceOperation(socketPath, request(99, 'ninth'), 1_000)).rejects.toMatchObject({ code: 'queue_capacity' });
    expect(dispatches).toBe(PERSISTENCE_IPC_MAX_CONNECTIONS);
    release();
    await Promise.all(inFlight);
  } finally {
    release();
    const serverClosed = binding!.server.listening ? once(binding!.server, 'close') : Promise.resolve();
    binding!.close();
    await serverClosed;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
