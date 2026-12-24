/**
 * #12507: the owner socket's slots. A request waiting for its own commit must not use up the slots new callers need to be
 * read, and a caller the listener cannot take gets a typed refusal that proves it was not admitted, never a bare close
 * (which a client can only report as an unknown submission).
 */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net, { type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maybeDelegateLocalAdministration, maybeDelegateLocalOperation } from '../src/core/persistence/local-client.ts';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import {
  PERSISTENCE_IPC_MAX_CONNECTIONS, PERSISTENCE_LISTENER_CAPACITY, PersistenceIpcTransportError, requestPersistenceCapabilities, requestPersistenceOperation,
  persistenceSocketPathForConfig, requestPersistenceProjectionStatus, startPersistenceIpcServer, type PersistenceIpcBinding, type PersistenceIpcRequest,
} from '../src/core/persistence/ipc.ts';
import { OperationError, provesNotAdmitted } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';
import { pendingReceiptOf, replayWhilePending } from '../src/core/persistence/write-wait.ts';

const BRAIN = '10000000-0000-4000-8000-000000000001';
const uuid = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const dirs: string[] = [];
const bindings: PersistenceIpcBinding[] = [];

afterEach(async () => {
  for (const binding of bindings.splice(0)) {
    const closed = binding.server.listening ? once(binding.server, 'close') : Promise.resolve();
    binding.close();
    await closed;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function socketPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ipc-slots-'));
  dirs.push(dir);
  return join(dir, 'write.sock');
}
const write = (n: number, extra: Partial<PersistenceIpcRequest> = {}): PersistenceIpcRequest => ({
  version: 1, kind: 'operation', brain_id: BRAIN, operation: 'put_page', params: { request_id: uuid(n), slug: 'example', content: 'Example' },
  registration: { id: '30000000-0000-4000-8000-000000000001', credential: 'a'.repeat(64), lane: 'cli' }, routing: { source: null, cwd: tmpdir() }, ...extra,
});

/** An owner whose requests run until released, with what it dispatched in order. */
async function heldOwner() {
  const path = socketPath();
  const dispatched: PersistenceIpcRequest[] = [];
  const release: Array<() => void> = [];
  let holding = true;
  const binding = await startPersistenceIpcServer(path, {
    brainId: BRAIN, projectionStatus: async () => ({ pending: 0, failed: 0, oldest_age_seconds: null }),
    dispatch: async request => {
      dispatched.push(request);
      if (holding) await new Promise<void>(resolve => release.push(resolve));
      return { id: request.params.request_id };
    },
  });
  bindings.push(binding!);
  const full = Array.from({ length: PERSISTENCE_IPC_MAX_CONNECTIONS }, (_, i) => requestPersistenceOperation(path, write(i)));
  while (dispatched.length < PERSISTENCE_IPC_MAX_CONNECTIONS) await Bun.sleep(5);
  return { path, dispatched, full, releaseOne: () => release.shift()!(), releaseAll: () => { holding = false; for (const done of release.splice(0)) done(); } };
}

test('with every request slot running, a capabilities probe is answered and a ninth write waits for a slot and runs once', async () => {
  const owner = await heldOwner();
  expect((await requestPersistenceCapabilities(owner.path)).brain_id).toBe(BRAIN);
  let settled = false;
  const ninth = requestPersistenceOperation(owner.path, write(9), 10_000).finally(() => { settled = true; });
  await Bun.sleep(150);
  expect(settled).toBe(false);
  expect(owner.dispatched).toHaveLength(PERSISTENCE_IPC_MAX_CONNECTIONS);
  owner.releaseOne();
  while (owner.dispatched.length === PERSISTENCE_IPC_MAX_CONNECTIONS) await Bun.sleep(5);
  owner.releaseAll();
  expect(await ninth).toEqual({ id: uuid(9) });
  await Promise.all(owner.full);
  expect(owner.dispatched.filter(r => r.params.request_id === uuid(9))).toHaveLength(1);
});

test('when no slot frees, the write ends with a typed refusal of that attempt, and the transport alone claims nothing about earlier ones', async () => {
  const owner = await heldOwner();
  const error = await requestPersistenceOperation(owner.path, write(9), 600).then(() => null, e => e);
  expect(error).toBeInstanceOf(OperationError);
  expect(provesNotAdmitted(error)).toBe(false);
  expect((error as OperationError).toJSON()).toMatchObject({ error: 'queue_capacity', detail: PERSISTENCE_LISTENER_CAPACITY, retryable: true });
  const status = await requestPersistenceProjectionStatus(owner.path, 600).then(() => null, e => e);
  expect(status).toMatchObject({ code: 'queue_capacity', detail: PERSISTENCE_LISTENER_CAPACITY });
  owner.releaseAll();
  await Promise.all(owner.full);
  expect(owner.dispatched.some(r => r.params.request_id === uuid(9))).toBe(false);
});

test('a write admitted late asks the owner to wait only for what is left of its deadline', async () => {
  const owner = await heldOwner();
  const ninth = requestPersistenceOperation(owner.path, write(9, { write_wait_ms: 5_000 }), 20_000);
  await Bun.sleep(1_200);
  owner.releaseAll();
  await ninth;
  await Promise.all(owner.full);
  const wait = owner.dispatched.find(r => r.params.request_id === uuid(9))!.write_wait_ms!;
  expect(wait).toBeLessThan(4_500);
  expect(wait).toBeGreaterThan(0);
});

test('more callers at once than the listener reads all get an answer', async () => {
  const path = socketPath();
  let running = 0;
  let most = 0;
  bindings.push((await startPersistenceIpcServer(path, { brainId: BRAIN, dispatch: async request => {
    most = Math.max(most, ++running);
    await Bun.sleep(10);
    running--;
    return { id: request.params.request_id };
  } }))!);
  const answers = await Promise.all(Array.from({ length: 60 }, (_, i) => requestPersistenceOperation(path, write(i))));
  expect(answers).toEqual(Array.from({ length: 60 }, (_, i) => ({ id: uuid(i) })));
  expect(most).toBeLessThanOrEqual(PERSISTENCE_IPC_MAX_CONNECTIONS);
});

test('an answer lost after admission is still unknown and is never sent again', async () => {
  const path = socketPath();
  let dispatches = 0;
  bindings.push((await startPersistenceIpcServer(path, { brainId: BRAIN, dispatch: async () => { dispatches++; bindings[0]!.close(); return {}; } }))!);
  const error = await requestPersistenceOperation(path, write(1), 2_000).then(() => null, e => e);
  expect(error).toBeInstanceOf(PersistenceIpcTransportError);
  expect((error as PersistenceIpcTransportError).toJSON()).toMatchObject({ submission_status: 'unknown', request_id: uuid(1) });
  expect(dispatches).toBe(1);
});

test('callers that stop reading their replies keep their slots, so unread replies never exceed them', async () => {
  const path = socketPath();
  let dispatches = 0;
  bindings.push((await startPersistenceIpcServer(path, { brainId: BRAIN, dispatch: async () => { dispatches++; return { page: 'x'.repeat(8 * 1024 * 1024) }; } }))!);
  const stalled: Socket[] = [];
  for (let i = 0; i < PERSISTENCE_IPC_MAX_CONNECTIONS; i++) {
    const socket = net.createConnection(path);
    stalled.push(socket);
    socket.on('error', () => {});
    socket.pause();
    await once(socket, 'connect');
    socket.write(JSON.stringify(write(i)) + '\n');
  }
  while (dispatches < PERSISTENCE_IPC_MAX_CONNECTIONS) await Bun.sleep(5);
  const refused = await requestPersistenceOperation(path, write(9), 600).then(() => null, e => e);
  expect(refused).toMatchObject({ code: 'queue_capacity', detail: PERSISTENCE_LISTENER_CAPACITY });
  expect(dispatches).toBe(PERSISTENCE_IPC_MAX_CONNECTIONS);
  for (const socket of stalled) socket.destroy();
  expect(await requestPersistenceOperation(path, write(9), 10_000)).toMatchObject({ page: expect.any(String) });
}, 20_000);

test('a caller that never reads its reply and never leaves loses its slot at the drain deadline', async () => {
  const real = globalThis.setTimeout;
  const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) =>
    real(run, ms === 30_000 ? 1_000 : ms, ...args as [])) as typeof setTimeout);
  const stalled: Socket[] = [];
  try {
    const path = socketPath();
    bindings.push((await startPersistenceIpcServer(path, { brainId: BRAIN, dispatch: async request =>
      ({ page: request.params.request_id === uuid(9) ? 'x' : 'x'.repeat(8 * 1024 * 1024) }) }))!);
    for (let i = 0; i < PERSISTENCE_IPC_MAX_CONNECTIONS; i++) {
      const socket = net.createConnection(path);
      stalled.push(socket);
      socket.on('error', () => {});
      socket.pause();
      await once(socket, 'connect');
      socket.write(JSON.stringify(write(i)) + '\n');
    }
    expect(await requestPersistenceOperation(path, write(9), 12_000)).toEqual({ page: 'x' });
  } finally {
    timers.mockRestore();
    for (const socket of stalled) socket.destroy();
  }
}, 20_000);

for (const [name, request, sent] of [
  ['the call\'s own wait_ms', { params: { request_id: uuid(9), slug: 'example', content: 'Example', wait_ms: 20_000 } }, 20_000],
  ['the put_pages default', { operation: 'put_pages', params: { request_id: uuid(9), pages: [] } }, 25_000],
] as const) {
  test(`a write admitted late waits no longer than the caller still will: ${name}`, async () => {
    const owner = await heldOwner();
    const ninth = requestPersistenceOperation(owner.path, write(9, { write_wait_ms: 5_000, ...request } as never), 20_000);
    await Bun.sleep(300);
    owner.releaseAll();
    await Promise.all([ninth, ...owner.full]);
    const wait = owner.dispatched.find(r => r.params.request_id === uuid(9))!.params.wait_ms as number;
    expect(wait).toBeLessThanOrEqual(5_000);
    expect(wait).toBeLessThan(sent);
  });
}

test('an invalid wait_ms reaches the owner as given, so waiting for a slot never turns its refusal into a write', async () => {
  const owner = await heldOwner();
  const ninth = requestPersistenceOperation(owner.path, write(9, { write_wait_ms: 5_000, params: { request_id: uuid(9), slug: 'example', content: 'Example', wait_ms: 30_001 } }), 20_000);
  await Bun.sleep(300);
  owner.releaseAll();
  await Promise.all([ninth, ...owner.full]);
  expect(owner.dispatched.find(r => r.params.request_id === uuid(9))!.params.wait_ms).toBe(30_001);
});

test('a write admitted earlier keeps its pending receipt when its replay finds no room: never "nothing was written"', async () => {
  const path = socketPath();
  let holding = false;
  const release: Array<() => void> = [];
  bindings.push((await startPersistenceIpcServer(path, { brainId: BRAIN, dispatch: async request => {
    if (request.params.request_id !== uuid(99)) { await new Promise<void>(resolve => release.push(resolve)); return {}; }
    const pending = new OperationError('write_pending', 'The write is queued.', 'Read its receipt.');
    pending.writeRequest = { request_id: uuid(99), state: 'queued', retry_after_ms: 50 } as never;
    throw pending;
  } }))!);
  let others: Array<Promise<unknown>> = [];
  const error = await replayWhilePending(async () => {
    try { return await requestPersistenceOperation(path, write(99), 1_000); } finally {
      if (!holding) {
        holding = true;
        others = Array.from({ length: PERSISTENCE_IPC_MAX_CONNECTIONS }, (_, i) => requestPersistenceOperation(path, write(i)));
        while (release.length < PERSISTENCE_IPC_MAX_CONNECTIONS) await Bun.sleep(5);
      }
    }
  }, 10_000).then(() => null, e => e);
  for (const done of release) done();
  await Promise.all(others);
  expect(pendingReceiptOf(error)).toMatchObject({ request_id: uuid(99), state: 'queued' });
  expect(provesNotAdmitted(error)).toBe(false);
}, 20_000);

test('a caller past the unread-frame slots reads the refusal even though its own frame is never read', async () => {
  const path = socketPath();
  bindings.push((await startPersistenceIpcServer(path, { brainId: BRAIN, dispatch: async () => ({}) }))!);
  const slow: Socket[] = [];
  for (let i = 0; i < PERSISTENCE_IPC_MAX_CONNECTIONS; i++) {
    const socket = net.createConnection(path);
    slow.push(socket);
    await once(socket, 'connect');
    socket.write('{"version":1');
  }
  const refused = net.createConnection({ path, allowHalfOpen: true });
  let answer = '';
  refused.on('error', () => {});
  refused.on('data', data => { answer += data; });
  await once(refused, 'connect');
  refused.write('x'.repeat(4096)); // and never ends its side
  const closedInTime = await Promise.race([once(refused, 'end').then(() => true), Bun.sleep(10_000).then(() => false)]);
  expect(closedInTime).toBe(true);
  expect(slow.every(socket => !socket.destroyed)).toBe(true);
  refused.destroy();
  for (const socket of slow) socket.destroy();
  expect(JSON.parse(answer)).toMatchObject({ ok: false, error: { error: 'queue_capacity', detail: PERSISTENCE_LISTENER_CAPACITY } });
}, 15_000);

/** What `gbrain put` does beside a serve: the real client route, with this process holding the datastore lock as a serve. */
test('a refused retry never says the write was not admitted: its first attempt may be saved, and the same request_id then returns that one save', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ipc-retry-'));
  dirs.push(dir);
  const config = { engine: 'pglite' as const, database_path: join(dir, 'db') };
  const folder = join(dir, '.gbrain', 'persistence');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${BRAIN}.cli.json`), JSON.stringify({ id: '30000000-0000-4000-8000-000000000001', credential: 'a'.repeat(64), lane: 'cli' }), { mode: 0o600 });
  const lock = await acquireLock(config.database_path, { timeoutMs: 1000 });
  writeFileSync(lock.lockPath!, JSON.stringify({ ...JSON.parse(readFileSync(lock.lockPath!, 'utf8')), subcommand: 'serve' }));
  try {
    await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host' }, async () => {
      const saved = new Map<string, number>();
      const release: Array<() => void> = [];
      let loseReply = true;
      const path = persistenceSocketPathForConfig(config)!;
      bindings.push((await startPersistenceIpcServer(path, {
        brainId: BRAIN,
        administer: async () => ({}),
        dispatch: async request => {
          if (request.operation === 'list_pages') { await new Promise<void>(resolve => release.push(resolve)); return []; }
          const id = request.params.request_id as string;
          if (!saved.has(id)) saved.set(id, 1);
          if (loseReply) { loseReply = false; await new Promise<void>(resolve => release.push(resolve)); }
          return { id };
        },
      }))!);
      const put = (params: Record<string, unknown>, newRequestId?: boolean) => maybeDelegateLocalOperation('put_page', params, config, { brain: 'host', cwd: dir, timeoutMs: 600, writeWaitMs: 0, newRequestId })
        .then(r => (r as { result: unknown }).result, e => e);
      const first: Record<string, unknown> = { slug: 'example', content: 'Example' };
      expect(await put(first)).toMatchObject({ sent: true });
      release.splice(0).forEach(done => done());
      await Bun.sleep(50);

      const holders = Array.from({ length: PERSISTENCE_IPC_MAX_CONNECTIONS }, () => requestPersistenceOperation(path, write(1, { operation: 'list_pages', params: {} })));
      while (release.length < PERSISTENCE_IPC_MAX_CONNECTIONS) await Bun.sleep(5);
      // Retried in this process, and by a new command that was given the id.
      for (const params of [{ ...first }, { ...first, request_id: String(first.request_id).toUpperCase() }, { ...first, request_id: 'given-by-the-user' }]) {
        const refused = await put(params);
        expect(refused).toMatchObject({ code: 'queue_capacity', detail: PERSISTENCE_LISTENER_CAPACITY, retryable: true, requestId: params.request_id });
        expect(provesNotAdmitted(refused)).toBe(false);
        expect(`${refused.message} ${refused.suggestion}`).toContain('unknown');
        expect(`${refused.message} ${refused.suggestion}`).not.toContain('wrote nothing');
      }
      // Purges and source or writer administration keep their ID too; a status poll is no write, so it claims nothing.
      const limits = { timeoutMs: 600 };
      for (const send of [
        () => maybeDelegateLocalOperation('purge_fact', { id: 42, confirm: '12345678', request_id: uuid(7) }, config, { brain: 'host', cwd: dir, ...limits }),
        () => maybeDelegateLocalAdministration('source_add', { id: 'notes', request_id: uuid(7) }, config, limits),
        () => maybeDelegateLocalAdministration('source_lifecycle', { action: 'archive', source_id: 'notes', request_id: uuid(7) }, config, limits),
      ]) {
        const refused = await send().then(() => null, e => e);
        expect(refused).toMatchObject({ code: 'queue_capacity', detail: PERSISTENCE_LISTENER_CAPACITY, requestId: uuid(7) });
        expect(provesNotAdmitted(refused)).toBe(false);
        expect(`${refused.message} ${refused.suggestion}`).toContain('unknown');
      }
      const poll = await maybeDelegateLocalOperation('get_write_request', { request_id: uuid(7) }, config, { brain: 'host', cwd: dir, ...limits }).then(() => null, e => e);
      expect(poll).toMatchObject({ code: 'queue_capacity', detail: PERSISTENCE_LISTENER_CAPACITY });
      expect(provesNotAdmitted(poll)).toBe(false);
      // A write never sent before is still known not to be saved.
      for (const refused of [await put({ slug: 'other', content: 'Other' }), await put({ slug: 'other', content: 'Other', request_id: uuid(99) }, true)]) {
        expect(provesNotAdmitted(refused)).toBe(true);
        expect(refused.requestId).toBeString();
      }

      release.splice(0).forEach(done => done());
      await Promise.all(holders);
      expect(await put({ ...first })).toEqual({ id: first.request_id });
      expect([...saved]).toEqual([[first.request_id as string, 1]]);
    });
  } finally { await releaseLock(lock); }
});
