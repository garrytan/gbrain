/**
 * A journaled write a client of a Rust brain's owner sends whole (owner-ipc/whole-op.ts `forwardOwnerOperation`, the
 * owner's `runOperation` in owner-ops.ts) when its answer never comes back, when the owner is older than the client,
 * and when the owner's settings are not the caller's.
 *
 * 1. Protects: a forwarded save whose caller stopped waiting (cancel, closed connection) carries a request id the error
 *    names, so a retry with that id gives exactly one take, timeline entry or fact; the reads that confirm it
 *    (get_write_request, get_page, the take list), and the retry itself, wait while the earlier call still runs. Each
 *    operation's advice names a command that really answers for it (put_pages' batch status, a remember batch replay).
 *    An owner that does not list an operation in its hello refuses it at the client, typed, and runs nothing;
 *    extract_facts is never sent, and the link writes are refused at the client, named. An owner whose settings for
 *    that write are not the caller's (the target source's schema pack, whatever pack the call names, the content checks,
 *    the chunk size, the content classifier, a purge's storage, remember's embedding provider settings) refuses it,
 *    typed and naming the setting, and runs nothing; a setting the write never reads (another provider key, a DB-only
 *    setting, chat options for remember, storage for a soft delete) does not refuse it. A relative local_dir names the caller's
 *    directory; put_pages without a request id refuses as in process.
 * 2. Fails on: an `outcome_unknown` error with no request id, a retry that writes a second row, a confirming read that
 *    answers while the abandoned write can still commit, advice whose command does not answer for the write, a write
 *    run by an owner that did not say it runs it or that has other settings for it, a write refused over a setting it
 *    never reads, extract_facts or a link write reaching the owner, a relative local_dir sent as is, or a put_pages
 *    call the owner gives a request id the caller never sent.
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
import { OWNER_FORWARDED_OPERATIONS, OWNER_RUN_OPERATION } from '../src/core/rust-engine/owner-ipc/whole-op.ts';
import { forwardedSettings } from '../src/core/rust-engine/owner-ipc/forward-settings.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { registerGuardrailProvider, unregisterGuardrailProvider } from '../src/core/guardrails.ts';
import { withEnv } from './helpers/with-env.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import type { OperationError } from '../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';

type Handler = (ctx: never, params: Record<string, unknown>) => Promise<unknown>;
let operations: Record<string, Handler>;

const silentLogger = { info() {}, warn() {}, error() {} };
const localCtx = (engine: BrainEngine, config: Record<string, unknown> = {}) =>
  ({ engine, sourceId: 'default', config: { engine: engine.kind, ...config }, remote: false, dryRun: false, logger: silentLogger }) as never;
const page = (title: string) => `---\ntitle: ${title}\ntype: note\n---\nA page.\n`;

/** Polls `done` every 10 ms for up to 5 s; the caller asserts the state it waited for. */
async function until(done: () => boolean): Promise<void> { for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(10); }

/** A client engine in this process: a bare object with the owner members installed, as RustEngine.connect does. */
async function clientOf(socketPath: string): Promise<{ engine: BrainEngine; close: () => void; connection: Awaited<ReturnType<typeof connectOwner>> }> {
  const connection = await connectOwner(socketPath);
  const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
  return { engine, close: installOwnerClient(engine, connection), connection };
}

interface Served { socketPath: string; stats(): { active: number; queued: number }; close(): Promise<void> }

/** The owner's whole operations (with `config` as its own), runOperation counted, its arguments kept, and held at a gate while `held` is true. */
function gatedOperations(config: Record<string, unknown> = {}) {
  const real = ownerWholeOperations({ config: { engine: 'pglite', ...config } as never }) as Record<string, OwnerWholeOperation>;
  const state = { ran: 0, held: false, open: () => {}, gate: Promise.resolve(), args: [] as unknown[][] };
  const close = () => {
    if (state.held) return;
    state.held = true; state.gate = new Promise<void>(resolve => { state.open = () => { state.held = false; resolve(); }; }); };
  const wrapped: Record<string, OwnerWholeOperation> = { ...real, runOperation: async (engine, ...args) => {
    state.ran++;
    state.args.push(args);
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
    for (const slug of ['retry/takes', 'retry/timeline', 'retry/remember', 'retry/held', 'advice/from', 'advice/to', 'advice/take']) {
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

  // Value: protects=get_write_request and get_page, the reads a lost put_page's advice names, never say not_found while the save can still commit; fails_when=either answers before the abandoned put_page has ended (review finding F1: readWriteRequestsByRequestId and readPageSnapshot were not held); why_new=only listTakes and the like were held behind a forwarded save; seam=gated runOperation on a real owner socket; no_claim=reads by another brain process that is not a client of this owner
  test('get_write_request and get_page wait until the abandoned put_page has ended, then see it committed', async () => {
    gated.close();
    const requestId = crypto.randomUUID();
    const error = await abandoned('put_page', { slug: 'held/put', content: page('Held put'), request_id: requestId });
    expect(error).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown' });
    const reader = await clientOf(served.socketPath);
    try {
      const answeredAt: Record<string, number> = {};
      const stamp = <T>(name: string, run: Promise<T>) => run.then(value => { answeredAt[name] = Date.now(); return value; }, e => { answeredAt[name] = Date.now(); throw e; });
      const receipt = stamp('receipt', operations.get_write_request!(localCtx(reader.engine), { request_id: requestId }));
      const got = stamp('page', operations.get_page!(localCtx(reader.engine), { slug: 'held/put' }));
      await Bun.sleep(300);
      expect(answeredAt).toEqual({});
      const openedAt = Date.now();
      gated.state.open();
      expect(await receipt).toMatchObject({ request_id: requestId, state: 'committed' });
      expect(await got).toMatchObject({ slug: 'held/put' });
      expect(answeredAt.receipt).toBeGreaterThanOrEqual(openedAt);
      expect(answeredAt.page).toBeGreaterThanOrEqual(openedAt);
    } finally { reader.close(); }
  }, 60_000);

  /** Abandons `op` with the gate shut, opens the gate, waits until the owner is idle; returns the client's error. */
  async function abandonedThenEnded(op: string, params: Record<string, unknown>): Promise<OperationError> {
    gated.close();
    const error = await abandoned(op, params);
    gated.state.open();
    await until(() => served.stats().active === 0 && served.stats().queued === 0);
    expect(error).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
    return error;
  }

  /** Runs a fix's MCP call as a local caller on a fresh client. */
  async function runFix(fix: { mcp?: { tool: string; arguments: Record<string, unknown> } } | undefined): Promise<unknown> {
    expect(fix?.mcp).toBeDefined();
    const client = await clientOf(served.socketPath);
    try { return await operations[fix!.mcp!.tool]!(localCtx(client.engine), fix!.mcp!.arguments); } finally { client.close(); }
  }

  // Value: protects=the read a lost write's advice names answers for that write; fails_when=the advice names a read that cannot see it (review findings F2, G4: a put_pages batch, a remember batch and an unmanaged link write have no one write request); why_new=every forwarded write got the get_write_request advice; seam=gated runOperation on a real owner socket, each advice's own command run afterwards; no_claim=advice for a write whose answer did come back
  test('takes_add: the advice reads its write request, which answers committed', async () => {
    const requestId = crypto.randomUUID();
    const error = await abandonedThenEnded('takes_add', { slug: 'advice/take', claim: 'an advised claim', kind: 'take', holder: 'alice-example', request_id: requestId });
    expect(error.fix?.argv).toEqual(['gbrain', 'write-request', '--', requestId]);
    expect(await runFix(error.fix as never)).toMatchObject({ request_id: requestId, state: 'committed' });
  }, 60_000);

  test('put_pages: the advice asks put_pages with only the request id, which reports the batch', async () => {
    const requestId = crypto.randomUUID();
    const pages = [{ slug: 'advice/batch-a', content: page('Batch A') }, { slug: 'advice/batch-b', content: page('Batch B') }];
    const error = await abandonedThenEnded('put_pages', { pages, request_id: requestId });
    expect(error.fix?.argv).toEqual(['gbrain', 'call', 'put_pages', JSON.stringify({ request_id: requestId })]);
    expect(error.fix?.mcp).toEqual({ tool: 'put_pages', arguments: { request_id: requestId } });
    expect(error.suggestion).toContain(`request_id ${requestId}`);
    const status = JSON.stringify(await runFix(error.fix as never));
    expect(status).toContain(requestId);
    expect(status).toContain('advice/batch-a');
    expect(status).toContain('advice/batch-b');
    expect(await owner.getPage('advice/batch-a')).not.toBeNull();
  }, 60_000);

  test('remember with items: the advice replays the same batch, which saves each item once', async () => {
    const requestId = crypto.randomUUID();
    const params = { items: [{ fact: 'batch fact one', entity: 'advice/to' }, { fact: 'batch fact two', entity: 'advice/to' }],
      content_origin: 'user_said', provenance: 'test', request_id: requestId };
    const error = await abandonedThenEnded('remember', params);
    expect(error.fix).toBeUndefined();
    expect(error.suggestion).toContain('same items');
    expect(error.suggestion).toContain(`request_id ${requestId}`);
    const client = await clientOf(served.socketPath);
    try { await operations.remember!(localCtx(client.engine), { ...params }); } finally { client.close(); }
    const facts = (await owner.listFactsByEntity('default', 'advice/to')).map(f => f.fact).filter(f => f.startsWith('batch fact')).sort();
    expect(facts).toEqual(['batch fact one', 'batch fact two']);
  }, 60_000);

  // Value: protects=a relative local_dir names the caller's directory, as in process; fails_when=it reaches the owner as is and the owner resolves it in its own working directory; why_new=a forwarded write sent its params unchanged; seam=gated runOperation keeps the params it received; no_claim=the take's own local_dir check
  test('a relative local_dir reaches the owner resolved against the caller\'s directory', async () => {
    const before = gated.state.args.length;
    const client = await clientOf(served.socketPath);
    try {
      await operations.takes_add!(localCtx(client.engine), { slug: 'advice/take', claim: 'a local_dir claim', kind: 'take', holder: 'alice-example', local_dir: 'a/relative/dir' })
        .catch(() => undefined);
    } finally { client.close(); }
    const sent = gated.state.args[before]?.[1] as Record<string, unknown> | undefined;
    expect(sent?.local_dir).toBe(join(process.cwd(), 'a/relative/dir'));
  }, 60_000);

  // Value: protects=put_pages without a request id refuses on a client as it does in process; fails_when=the client gives it a request id and the owner writes the batch; why_new=forwarded writes got a minted request id; seam=real owner socket; no_claim=put_pages with a request id
  test('put_pages without a request id refuses invalid, as in process, and writes nothing', async () => {
    const client = await clientOf(served.socketPath);
    try {
      const error = await operations.put_pages!(localCtx(client.engine), { pages: [{ slug: 'advice/no-id', content: page('No id') }] }).then(() => null, e => e as OperationError);
      const inProcess = await operations.put_pages!(localCtx(owner), { pages: [{ slug: 'advice/no-id', content: page('No id') }] }).then(() => null, e => e as OperationError);
      expect(error?.code).toBe(inProcess?.code);
      expect(error?.message).toBe(inProcess?.message);
      expect(await owner.getPage('advice/no-id')).toBeNull();
    } finally { client.close(); }
  }, 60_000);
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

  // Value: protects=extract_facts from a second process is never run by the owner, whose own chat model and endpoint would receive the text; fails_when=the client sends it to the owner (the owner ran it); why_new=extract_facts was forwarded with a settings check that could not cover its chat provider (review round p5); seam=real owner socket that would run it; no_claim=the extraction's model output
  test('extract_facts is not sent to the owner, even one whose hello lists it: the owner runs nothing', async () => {
    const { server, gated } = await serveWith('extract', [...OWNER_FORWARDED_OPERATIONS, 'extract_facts']);
    const client = await clientOf(server.socketPath);
    try {
      expect(OWNER_FORWARDED_OPERATIONS.has('extract_facts')).toBe(false);
      // The bare client engine here has no transaction check, so the call runs (or fails) in process; the real Rust
      // client refuses it with the base text (test/rust-owner-client-writes.serial.test.ts).
      await operations.extract_facts!(localCtx(client.engine), { turn_text: 'alice-example likes tea.', entity: 'old/page' }).catch(() => undefined);
      expect(gated.state.ran).toBe(0);
    } finally { client.close(); }
  }, 60_000);

  // Value: protects=a link write from a second process is never sent to the owner, where a lost answer on a brain without managed persistence could not be read back or replayed; fails_when=the client sends add_link or remove_link to the owner (the owner ran it), or the refusal does not name the operation; why_new=link writes were forwarded with advice that could promise no replay (review round p6, ruling D); seam=real owner socket whose hello lists both; no_claim=a gbrain serve's persistence socket (the serial test runs links there)
  test('add_link and remove_link are refused at the client, named, even by an owner whose hello lists them: the owner runs nothing', async () => {
    const { server, gated } = await serveWith('links', [...OWNER_FORWARDED_OPERATIONS, 'add_link', 'remove_link']);
    const client = await clientOf(server.socketPath);
    try {
      for (const op of ['add_link', 'remove_link']) {
        const error = await operations[op]!(localCtx(client.engine), { from: 'old/page', to: 'old/new', link_type: 'mentions', request_id: crypto.randomUUID() })
          .then(() => null, e => e as OperationError);
        expect({ op, code: error?.code, reason: error?.reason, named: String(error?.message).startsWith(`${op} cannot run from a second process`),
          detail: String(error?.detail ?? '').includes(`member=${op}`) && String(error?.detail ?? '').includes('written=nothing') })
          .toEqual({ op, code: 'engine_capability_missing', reason: 'owner_link_writes', named: true, detail: true });
      }
      expect(gated.state.ran).toBe(0);
    } finally { client.close(); }
  }, 60_000);
});

describe('an owner whose settings are not the caller\'s', () => {
  let dir: string;
  let owner: PGLiteEngine;
  let served: Served;
  let gated: ReturnType<typeof gatedOperations>;
  let embedCalls = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-owner-forwarded-settings-'));
    owner = new PGLiteEngine();
    await owner.connect({ database_path: join(dir, 'owner.pglite') });
    await owner.initSchema();
    operations = Object.fromEntries(Object.entries((await import('../src/core/operations.ts')).operationsByName).map(([name, op]) => [name, op.handler as unknown as Handler]));
    for (const slug of ['settings/purged', 'settings/fact']) {
      await operations.put_page!(localCtx(owner), { slug, content: page(slug), request_id: crypto.randomUUID() });
    }
    gated = gatedOperations({ storage: { backend: 's3', bucket: 'owner-bucket', region: 'us-east-1' } });
    const server = await serveOwnerEngine(owner, ownerSocketPath(join(dir, 'brain.rust')),
      { wholeOperations: gated.wrapped, forwardedOperations: [...OWNER_FORWARDED_OPERATIONS] } as never);
    if (!server) throw new Error('no socket');
    served = server as unknown as Served;
    __setEmbedTransportForTests((async () => { embedCalls++; throw new Error('no provider call is expected'); }) as never);
  }, 120_000);

  afterAll(async () => {
    gated?.state.open();
    __setEmbedTransportForTests(null);
    resetGateway();
    await served?.close();
    await disposePersistenceConsumer(owner);
    await owner?.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  const s3 = (bucket: string) => ({ storage: { backend: 's3', bucket, region: 'us-east-1' } });

  // Value: protects=a purge from a process whose storage is another bucket deletes nothing anywhere; fails_when=the owner purges with its own bucket (review finding G2); why_new=the owner ran forwarded writes with its own storage config; seam=real owner socket, owner and caller storage configs that differ; no_claim=the S3 delete itself (it never starts)
  test('a purge whose caller names another bucket refuses, names storage.bucket, and deletes nothing', async () => {
    const client = await clientOf(served.socketPath);
    try {
      const refused = await operations.delete_page!(localCtx(client.engine, s3('caller-bucket')), { slug: 'settings/purged', purge: true, force: true, request_id: crypto.randomUUID() })
        .then(() => null, e => e as OperationError);
      expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(refused!.detail)).toContain('setting=storage.bucket');
      expect(String(refused!.detail)).toContain('written=nothing');
      expect(refused!.message).toContain('storage.bucket');
      expect(await owner.getPage('settings/purged')).not.toBeNull();
    } finally { client.close(); }
  }, 60_000);

  // Value: protects=a soft delete, which removes no stored file, runs from a process whose storage differs; fails_when=it refuses owner_settings over storage it never reads (review round p6, ruling E); why_new=storage was compared for every delete_page; seam=real owner socket, owner and caller storage configs that differ; no_claim=a purge (the test above)
  test('a soft delete whose caller names another bucket runs: storage is compared only for a purge', async () => {
    await operations.put_page!(localCtx(owner), { slug: 'settings/soft', content: page('Soft'), request_id: crypto.randomUUID() });
    const client = await clientOf(served.socketPath);
    try {
      const deleted = await operations.delete_page!(localCtx(client.engine, s3('caller-bucket')), { slug: 'settings/soft', force: true, request_id: crypto.randomUUID() })
        .then(() => null, e => e as OperationError);
      expect(deleted).toBeNull();
      expect(await owner.getPage('settings/soft')).toBeNull();
    } finally { client.close(); }
  }, 60_000);

  // Value: protects=a remember from a process with embeddings off is not embedded by an owner with them on; fails_when=the owner runs it with its own embedding settings (review finding G3); why_new=the owner ran forwarded writes with its own provider config; seam=real owner socket, a counting embed transport; no_claim=which provider either process would call
  test('remember with embeddings off in the caller and on in the owner refuses, with no provider call', async () => {
    const client = await clientOf(served.socketPath);
    try {
      const refused = await operations.remember!(localCtx(client.engine, { ...s3('owner-bucket'), embedding_disabled: true }),
        { fact: 'a fact never embedded', entity: 'settings/fact', content_origin: 'user_said', provenance: 'test' }).then(() => null, e => e as OperationError);
      expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(refused!.detail)).toMatch(/setting=\S*embedding\.sends/);
      expect(embedCalls).toBe(0);
      expect((await owner.listFactsByEntity('default', 'settings/fact')).map(f => f.fact)).not.toContain('a fact never embedded');
    } finally { client.close(); }
  }, 60_000);

  // Value: protects=the owner refuses a write whose schema pack differs from its own, and one from a caller that sent no settings; fails_when=it runs either; why_new=no settings were compared; seam=the owner's runOperation called over the real socket with the settings a client computes, one changed; no_claim=how a schema pack is chosen
  test('a schema pack that differs, or no settings at all, refuses and runs nothing', async () => {
    const client = await clientOf(served.socketPath);
    try {
      const registration = await registerLocalWriter(owner, 'cli');
      const take = (requestId: string) => ({ slug: 'settings/fact', claim: 'a pack claim', kind: 'take', holder: 'alice-example', request_id: requestId });
      const settings = await forwardedSettings(client.engine, { engine: 'rust' } as never,
        { name: 'takes_add', params: take('probe'), cwd: process.cwd(), sourceId: 'default' });
      const send = (context: Record<string, unknown>) => client.connection.request('fn', OWNER_RUN_OPERATION,
        ['takes_add', take(crypto.randomUUID()), context, registration])
        .then(() => null, e => e as OperationError);
      const otherPack = await send({ sourceId: 'default', cwd: process.cwd(), settings: { ...settings, schema_pack: 'another-pack' } });
      expect(otherPack).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(otherPack!.detail)).toContain('setting=schema_pack');
      const none = await send({ sourceId: 'default', cwd: process.cwd() });
      expect(String(none!.detail)).toContain('setting=settings');
      expect(await owner.listTakes({ page_slug: 'settings/fact' })).toEqual([]);
      // The same settings, unchanged, run.
      const same = await send({ sourceId: 'default', cwd: process.cwd(), settings });
      expect(same).toBeNull();
      expect((await owner.listTakes({ page_slug: 'settings/fact' })).map(t => t.claim)).toEqual(['a pack claim']);
    } finally { client.close(); }
  }, 60_000);

  /**
   * Starts `op` on a new client with the gate closed, runs `during` once the owner holds the call (the caller has sent its
   * settings; the owner has not computed its own), then `after`, and opens the gate. Returns the call's error, or null.
   */
  async function heldCall(op: string, params: Record<string, unknown>, during: (started: () => Promise<void>) => Promise<void>, after: () => Promise<void> | void):
    Promise<OperationError | null> {
    // The caller's storage is the owner's, so only the setting the test changes can differ.
    const client = await clientOf(served.socketPath);
    let call: Promise<OperationError | null> | undefined;
    try {
      gated.close();
      const ranBefore = gated.state.ran;
      await during(async () => {
        call = operations[op]!(localCtx(client.engine, s3('owner-bucket')), params).then(() => null, e => e as OperationError);
        await until(() => gated.state.ran > ranBefore);
        expect(gated.state.ran).toBe(ranBefore + 1);
      });
      await after();
      gated.state.open();
      return await call!;
    } finally { gated.state.open(); client.close(); }
  }

  // Value: protects=a put_page into another source is checked against THAT source's schema pack in the owner; fails_when=the owner compares the caller's default source's pack and runs a write whose target pack differs (review finding B, p5); why_new=the pack was computed for ctx.sourceId, not params.source_id; seam=real owner socket, the target source's pack changed while the owner holds the call; no_claim=what either pack does to the page
  test('a put_page into source side whose pack differs in the owner refuses, naming schema_pack, and writes nothing', async () => {
    await owner.executeRaw(`INSERT INTO sources (id, name) VALUES ('side', 'side') ON CONFLICT DO NOTHING`);
    await owner.setConfig('schema_pack.source.side', 'gbrain-creator');
    try {
      const refused = await heldCall('put_page', { slug: 'settings/side', source_id: 'side', content: page('Side'), request_id: crypto.randomUUID() },
        start => start(), () => owner.setConfig('schema_pack.source.side', 'gbrain-investor'));
      expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(refused!.detail)).toContain('setting=schema_pack');
      expect(await owner.getPage('settings/side', { sourceId: 'side' })).toBeNull();
    } finally { await owner.unsetConfig('schema_pack.source.side'); }
  }, 60_000);

  // Value: protects=the pack compared is the one page preparation applies, which reads no per-call pack; fails_when=a schema_pack parameter makes both sides hash the same named pack and the owner writes with its own, other pack (review round p6, ruling A); why_new=the comparison loaded the pack with the write's schema_pack parameter; seam=real owner socket, the target source's pack changed while the owner holds the call; no_claim=what either pack does to the page
  test('a put_page naming schema_pack gbrain-base into a source whose pack differs in the owner refuses, naming schema_pack', async () => {
    await owner.executeRaw(`INSERT INTO sources (id, name) VALUES ('side', 'side') ON CONFLICT DO NOTHING`);
    await owner.setConfig('schema_pack.source.side', 'gbrain-creator');
    try {
      const refused = await heldCall('put_page', { slug: 'settings/per-call', source_id: 'side', schema_pack: 'gbrain-base', content: page('Per call'), request_id: crypto.randomUUID() },
        start => start(), () => owner.setConfig('schema_pack.source.side', 'gbrain-investor'));
      expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(refused!.detail)).toContain('setting=schema_pack');
      expect(await owner.getPage('settings/per-call', { sourceId: 'side' })).toBeNull();
    } finally { await owner.unsetConfig('schema_pack.source.side'); }
  }, 60_000);

  // Value: protects=a put_page whose content checks differ between caller and owner (GBRAIN_NO_SANITY, content_sanity, the write gate) refuses; fails_when=the owner screens the page with checks the caller did not have (review finding GPT 6, p5); why_new=content checks were not compared; seam=real owner socket, the caller's environment differs while it computes its settings; no_claim=what the checks reject
  test('a put_page whose caller had the content checks off refuses, naming content_checks, and writes nothing', async () => {
    const refused = await heldCall('put_page', { slug: 'settings/unchecked', content: page('Unchecked'), request_id: crypto.randomUUID() },
      start => withEnv({ GBRAIN_NO_SANITY: '1' }, start), () => {});
    expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
    expect(String(refused!.detail)).toContain('setting=content_checks');
    expect(await owner.getPage('settings/unchecked')).toBeNull();
  }, 60_000);

  // Value: protects=a put_page from a process with another chunk size refuses; fails_when=the owner chunks the page with its own GBRAIN_MAX_CHUNK_TOKENS (review round p6, ruling C); why_new=the chunk size was not compared; seam=real owner socket, the caller's environment differs while it computes its settings; no_claim=the effective cap (model and learned caps)
  test('a put_page whose caller set GBRAIN_MAX_CHUNK_TOKENS refuses, naming it, and writes nothing', async () => {
    const refused = await heldCall('put_page', { slug: 'settings/chunked', content: page('Chunked'), request_id: crypto.randomUUID() },
      start => withEnv({ GBRAIN_MAX_CHUNK_TOKENS: '256' }, start), () => {});
    expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
    expect(String(refused!.detail)).toContain('setting=env.GBRAIN_MAX_CHUNK_TOKENS');
    expect(await owner.getPage('settings/chunked')).toBeNull();
  }, 60_000);

  // Value: protects=a put_page refuses when the owner runs a content classifier the caller does not; fails_when=the owner sends the page to a classifier the caller never registered (review round p6, ruling C); why_new=the GBRAIN_GUARDRAILS_MODULE classifier was not compared; seam=real owner socket, a provider registered while the owner holds the call; no_claim=what the classifier does
  test('a put_page whose owner registered a content classifier the caller did not refuses, naming content_classifier, and writes nothing', async () => {
    let classified = 0;
    try {
      const refused = await heldCall('put_page', { slug: 'settings/classified', content: page('Classified'), request_id: crypto.randomUUID() },
        start => start(), () => registerGuardrailProvider({ id: 'test-owner-classifier', classify: () => { classified++; } }));
      expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(refused!.detail)).toContain('setting=content_classifier');
      expect(classified).toBe(0);
      expect(await owner.getPage('settings/classified')).toBeNull();
    } finally { unregisterGuardrailProvider('test-owner-classifier'); }
  }, 60_000);

  // Value: protects=add_tag from a caller whose config lacks a setting the owner reads from the brain's DB runs; fails_when=the owner refuses it over embedding_multimodal, a setting no tag write reads (review finding GPT 7, p5); why_new=multimodal settings were compared for every write, from configs merged differently; seam=real owner socket, a DB-only setting in the owner's merged config; no_claim=multimodal embedding
  test('add_tag runs when the brain holds a DB-only setting the caller\'s config does not', async () => {
    await owner.setConfig('embedding_multimodal', 'true');
    const client = await clientOf(served.socketPath);
    try {
      const tagged = await operations.add_tag!(localCtx(client.engine, s3('owner-bucket')), { slug: 'settings/fact', tag: 'db-only', request_id: crypto.randomUUID() })
        .then(() => null, e => e as OperationError);
      expect(tagged).toBeNull();
      expect(await owner.getTags('settings/fact')).toContain('db-only');
    } finally { client.close(); await owner.unsetConfig('embedding_multimodal'); }
  }, 60_000);

  // Value: protects=remember runs when only the provider chat options differ, which its embedding never reads; fails_when=it refuses owner_settings over ai.provider_chat_options (review round p6, ruling B); why_new=provider_chat_options was compared for remember; seam=real owner socket, the gateway's chat options changed while the owner holds the call, an embed transport that answers; no_claim=chat calls, which do read the options
  test('remember whose provider chat options differ in the owner, with the same embedding settings, runs and saves the fact', async () => {
    const gateway = (options: Record<string, unknown>) => configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536,
      env: { OPENAI_API_KEY: 'test' }, provider_chat_options: { openai: options } } as never);
    gateway({ a: 1 });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => { embedCalls++; return { embeddings: values.map(() => new Array(1536).fill(0.01)) }; }) as never);
    try {
      const ran = await heldCall('remember', { fact: 'a fact with other chat options', entity: 'settings/fact', content_origin: 'user_said', provenance: 'test', request_id: crypto.randomUUID() },
        start => start(), () => gateway({ a: 2 }));
      expect(ran).toBeNull();
      expect((await owner.listFactsByEntity('default', 'settings/fact')).map(f => f.fact)).toContain('a fact with other chat options');
    } finally {
      __setEmbedTransportForTests((async () => { embedCalls++; throw new Error('no provider call is expected'); }) as never);
      resetGateway();
    }
  }, 60_000);
});
