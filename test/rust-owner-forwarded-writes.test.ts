/**
 * A journaled write a client of a Rust brain's owner sends whole (owner-ipc/whole-op.ts `forwardOwnerOperation`, the
 * owner's `runOperation` in owner-ops.ts) when its answer never comes back, when the owner is older than the client,
 * and for the one write that stays in process.
 *
 * 1. Protects: a forwarded save whose caller stopped waiting (cancel, closed connection) carries a request id the error
 *    names, so a retry with that id gives exactly one take, timeline entry or fact; the read that confirms it, and the
 *    retry itself, wait while the earlier call still runs. An owner that does not list an operation in its hello
 *    refuses it at the client, typed, and runs nothing. extract_facts is never sent (its text would reach the owner's
 *    model provider).
 * 2. Fails on: an `outcome_unknown` error with no request id, a retry that writes a second row, a confirming read that
 *    answers while the abandoned write can still commit, a write run by an owner that did not say it runs it, or an
 *    extract_facts call that reaches the owner.
 * 3. Existing coverage: test/rust-owner-ipc-orphans.test.ts holds store-member reads behind a store-member write; no
 *    test covered a registry operation sent whole. test/rust-owner-client-writes.serial.test.ts runs the saves end to
 *    end with real processes but cannot stop a call halfway.
 * 4. Seam: a real PGLite owner served on a real owner socket with the real `ownerWholeOperations`; its `runOperation`
 *    waits on a gate the test opens, so the test can stop waiting while the owner still runs the write.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { ownerWholeOperations } from '../src/core/rust-engine/owner-ipc/owner-ops.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { serveOwnerEngine, type OwnerWholeOperation } from '../src/core/rust-engine/owner-ipc/server.ts';
import { ownerSocketPath } from '../src/core/rust-engine/owner-ipc/protocol.ts';
import { OWNER_FORWARDED_OPERATIONS } from '../src/core/rust-engine/owner-ipc/whole-op.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import type { OperationError } from '../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';

type Handler = (ctx: never, params: Record<string, unknown>) => Promise<unknown>;
let operations: Record<string, Handler>;

const silentLogger = { info() {}, warn() {}, error() {} };
const localCtx = (engine: BrainEngine) =>
  ({ engine, sourceId: 'default', config: { engine: engine.kind }, remote: false, dryRun: false, logger: silentLogger }) as never;
const page = (title: string) => `---\ntitle: ${title}\ntype: note\n---\nA page.\n`;

/** Polls `done` every 10 ms for up to 5 s; the caller asserts the state it waited for. */
async function until(done: () => boolean): Promise<void> { for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(10); }

/** A client engine in this process: a bare object with the owner members installed, as RustEngine.connect does. */
async function clientOf(socketPath: string): Promise<{ engine: BrainEngine; close: () => void }> {
  const connection = await connectOwner(socketPath);
  const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
  return { engine, close: installOwnerClient(engine, connection) };
}

interface Served { socketPath: string; stats(): { active: number; queued: number }; close(): Promise<void> }

/** The owner's whole operations, with runOperation counted and held at a gate while `held` is true. */
function gatedOperations() {
  const real = ownerWholeOperations({ config: { engine: 'pglite' } as never }) as Record<string, OwnerWholeOperation>;
  const state = { ran: 0, held: false, open: () => {}, gate: Promise.resolve() };
  const close = () => {
    if (state.held) return;
    state.held = true; state.gate = new Promise<void>(resolve => { state.open = () => { state.held = false; resolve(); }; }); };
  const wrapped: Record<string, OwnerWholeOperation> = { ...real, runOperation: async (engine, ...args) => {
    state.ran++;
    await state.gate;
    return real.runOperation!(engine, ...args);
  } };
  return { state, close, wrapped };
}

describe('a forwarded write whose caller stopped waiting', () => {
  let dir: string;
  let owner: PGLiteEngine;
  let served: Served;
  let gated: ReturnType<typeof gatedOperations>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-owner-forwarded-'));
    owner = new PGLiteEngine();
    await owner.connect({ database_path: join(dir, 'owner.pglite') });
    await owner.initSchema();
    operations = Object.fromEntries(Object.entries((await import('../src/core/operations.ts')).operationsByName).map(([name, op]) => [name, op.handler as unknown as Handler]));
    for (const slug of ['retry/takes', 'retry/timeline', 'retry/remember', 'retry/held']) {
      await operations.put_page!(localCtx(owner), { slug, content: page(slug), request_id: crypto.randomUUID() });
    }
    gated = gatedOperations();
    const server = await serveOwnerEngine(owner, ownerSocketPath(join(dir, 'brain.rust')),
      { wholeOperations: gated.wrapped, forwardedOperations: [...OWNER_FORWARDED_OPERATIONS] } as never);
    if (!server) throw new Error('no socket');
    served = server as unknown as Served;
  }, 120_000);

  afterAll(async () => {
    gated?.state.open();
    await served?.close();
    await disposePersistenceConsumer(owner);
    await owner?.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Starts `op` on a client, waits until the owner runs it, then cancels it; returns the client's error. */
  async function abandoned(op: string, params: Record<string, unknown>): Promise<OperationError> {
    const client = await clientOf(served.socketPath);
    try {
      const controller = new AbortController();
      const ranBefore = gated.state.ran;
      const first = withRequestSignal(controller.signal, () => operations[op]!(localCtx(client.engine), params)).then(() => null, e => e as OperationError);
      await until(() => gated.state.ran > ranBefore);
      controller.abort();
      const error = await first;
      expect(error).not.toBeNull();
      return error!;
    } finally { client.close(); }
  }

  const requestIdOf = (error: OperationError) => /\brequest_id=(\S+)/.exec(String(error.detail ?? ''))?.[1];

  // Value: protects=the read a lost answer's advice names never says "not there" for a write the owner still runs; fails_when=listTakes answers while the abandoned takes_add can still commit (red-team finding: an empty read, then a second take); why_new=forwarded writes ran as runOperation, which held no read back; seam=gated runOperation on a real owner socket; no_claim=how long an owner runs a write
  test('the confirming read waits until the abandoned takes_add has ended, then sees its take', async () => {
    gated.close();
    const ranBefore = gated.state.ran;
    const error = await abandoned('takes_add', { slug: 'retry/held', claim: 'a held claim', kind: 'take', holder: 'alice-example' });
    expect(gated.state.ran).toBe(ranBefore + 1);
    expect(error).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
    const reader = await clientOf(served.socketPath);
    try {
      let readAt = 0;
      const read = reader.engine.listTakes({ page_slug: 'retry/held' }).then(rows => { readAt = Date.now(); return rows; });
      await Bun.sleep(200);
      expect(readAt).toBe(0);
      const openedAt = Date.now();
      gated.state.open();
      const rows = await read;
      expect(readAt).toBeGreaterThanOrEqual(openedAt);
      expect(rows.map(row => row.claim)).toEqual(['a held claim']);
    } finally { reader.close(); }
  }, 60_000);

  const cases: Array<{ op: string; params: Record<string, unknown>; count: () => Promise<number> }> = [
    { op: 'takes_add', params: { slug: 'retry/takes', claim: 'a claim made once', kind: 'take', holder: 'alice-example' },
      count: async () => (await owner.listTakes({ page_slug: 'retry/takes' })).length },
    { op: 'add_timeline_entry', params: { slug: 'retry/timeline', date: '2026-01-02', summary: 'an event logged once' },
      count: async () => (await owner.getTimeline('retry/timeline')).length },
    { op: 'remember', params: { fact: 'a fact remembered once', entity: 'retry/remember', content_origin: 'user_said', provenance: 'test' },
      count: async () => (await owner.listFactsByEntity('default', 'retry/remember')).filter(f => f.fact === 'a fact remembered once').length },
  ];
  for (const { op, params, count } of cases) {
    // Value: protects=a caller that lost the answer of a forwarded save retries it without writing twice; fails_when=the error names no request id, or the retry with it writes a second row; why_new=a forwarded save had no request id until the owner minted one, so a retry was a new write; seam=gated runOperation on a real owner socket; no_claim=a retry under a new request id (a new write by design)
    test(`${op}: the error names its request id, and a retry with it while the first still runs gives exactly one row`, async () => {
      gated.close();
      const error = await abandoned(op, { ...params });
      expect(error).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
      const requestId = requestIdOf(error);
      expect(requestId).toBeDefined();
      expect(error.message).toContain(requestId!);
      expect(error.suggestion).toContain(`request_id ${requestId}`);
      expect(error.fix?.argv).toEqual(['gbrain', 'write-request', '--', requestId!]);
      const retrier = await clientOf(served.socketPath);
      try {
        const retry = operations[op]!(localCtx(retrier.engine), { ...params, request_id: requestId });
        await Bun.sleep(100);
        gated.state.open();
        await retry;
        expect(await count()).toBe(1);
        // Once the first has ended, a further retry with the same id still writes nothing new.
        await operations[op]!(localCtx(retrier.engine), { ...params, request_id: requestId });
        expect(await count()).toBe(1);
      } finally { retrier.close(); }
      expect(served.stats()).toMatchObject({ active: 0, queued: 0 });
    }, 60_000);
  }
});

describe('an owner that does not say it runs an operation', () => {
  let dir: string;
  let owner: PGLiteEngine;
  const servers: Served[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-owner-forwarded-old-'));
    owner = new PGLiteEngine();
    await owner.connect({ database_path: join(dir, 'owner.pglite') });
    await owner.initSchema();
    operations = Object.fromEntries(Object.entries((await import('../src/core/operations.ts')).operationsByName).map(([name, op]) => [name, op.handler as unknown as Handler]));
    await operations.put_page!(localCtx(owner), { slug: 'old/page', content: page('Old'), request_id: crypto.randomUUID() });
  }, 120_000);

  afterAll(async () => {
    for (const server of servers) await server.close();
    await disposePersistenceConsumer(owner);
    await owner?.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  async function serveWith(name: string, forwardedOperations: string[] | undefined) {
    const gated = gatedOperations();
    const server = await serveOwnerEngine(owner, ownerSocketPath(join(dir, `${name}.rust`)),
      { wholeOperations: gated.wrapped, ...(forwardedOperations ? { forwardedOperations } : {}) } as never) as unknown as Served | null;
    if (!server) throw new Error('no socket');
    servers.push(server);
    return { server, gated };
  }

  // Value: protects=a newer CLI never has an older owner run a save the owner cannot check (its caller's grant) or does not know; fails_when=the owner runs the save, or the client's refusal is untyped; why_new=the owner's hello did not list the operations it runs; seam=real owner socket whose hello lists no or fewer operations; no_claim=owners older than the persistence journal (refused by capability)
  test('a hello with no operation list refuses every forwarded save, typed, and nothing runs', async () => {
    const { server, gated } = await serveWith('old', undefined);
    const client = await clientOf(server.socketPath);
    try {
      for (const [op, params] of [
        ['put_page', { slug: 'old/new', content: page('New'), request_id: crypto.randomUUID() }],
        ['takes_add', { slug: 'old/page', claim: 'a claim', kind: 'take', holder: 'alice-example' }],
      ] as const) {
        const error = await operations[op]!(localCtx(client.engine), { ...params }).then(() => null, e => e as OperationError);
        expect({ op, code: error?.code, reason: error?.reason }).toEqual({ op, code: 'engine_capability_missing', reason: 'owner_operations' });
        expect(error!.suggestion).toContain('Restart the process that owns this brain');
      }
      expect(gated.state.ran).toBe(0);
      expect(await owner.getPage('old/new')).toBeNull();
      expect(await owner.listTakes({ page_slug: 'old/page' })).toEqual([]);
    } finally { client.close(); }
  }, 60_000);

  test('a hello that lists only put_page runs put_page and refuses takes_add', async () => {
    const { server, gated } = await serveWith('partial', ['put_page']);
    const client = await clientOf(server.socketPath);
    try {
      const refused = await operations.takes_add!(localCtx(client.engine), { slug: 'old/page', claim: 'a claim', kind: 'take', holder: 'alice-example' })
        .then(() => null, e => e as OperationError);
      expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_operations' });
      expect(String(refused!.detail)).toContain('member=takes_add');
      expect(gated.state.ran).toBe(0);
      const put = await operations.put_page!(localCtx(client.engine), { slug: 'old/partial', content: page('Partial'), request_id: crypto.randomUUID() }) as Record<string, unknown>;
      expect(put.state).toBe('committed');
      expect(gated.state.ran).toBe(1);
    } finally { client.close(); }
  }, 60_000);

  // Value: protects=a client's conversation text never reaches the owner's model provider or endpoint; fails_when=extract_facts is sent to the owner; why_new=the review found the owner would run it with its own provider config; seam=real owner socket that would run it; no_claim=extract_facts in the owner's own process
  test('extract_facts is never sent to the owner', async () => {
    const { server, gated } = await serveWith('extract', [...OWNER_FORWARDED_OPERATIONS, 'extract_facts']);
    const client = await clientOf(server.socketPath);
    try {
      await operations.extract_facts!(localCtx(client.engine), { turn_text: 'alice-example likes tea.', entity: 'old/page' }).catch(() => undefined);
      expect(gated.state.ran).toBe(0);
      expect(OWNER_FORWARDED_OPERATIONS.has('extract_facts')).toBe(false);
    } finally { client.close(); }
  }, 60_000);
});
