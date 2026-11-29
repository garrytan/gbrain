/**
 * A journaled write a client of a Rust brain's owner sends whole (owner-ipc/whole-op.ts `forwardOwnerOperation`, the
 * owner's `runOperation` in owner-ops.ts) when its answer never comes back, when the owner is older than the client,
 * when the caller's grant or settings are not the owner's, and the writes a client never sends.
 *
 * 1. Protects: only put_page, add_tag, remove_tag and remember are sent to the owner; every other journaled write
 *    (takes_rebuild, delete_page and its purge, put_pages, takes_add, add_timeline_entry) runs in process and gets the
 *    base `transactions` refusal, and the link writes are refused named, also after the owner went away while another
 *    process took over. A forwarded save whose answer did not come back usable (cancel, closed connection, an answer
 *    too large or unreadable) names its request id and the read that answers for it, so a retry with that id gives
 *    exactly one tag or fact; the reads that confirm it, and the retry itself, wait while the earlier call still runs.
 *    The owner checks the caller's grant before the handler runs. An owner that does not list an operation in its hello
 *    refuses it at the client, typed. An owner whose settings for that write are not the caller's (the target source's
 *    schema pack, the content checks, the effective chunk cap, the fence cap and parse limits, the content classifier
 *    module each process loaded, remember's embedding settings and embed timeout) refuses it, typed and naming the
 *    setting; a refused retry under a request id the caller gave names the outcome unknown, never "nothing ran"; a setting the write never reads, or a raw
 *    value that does not change the effective one, does not refuse it.
 * 2. Fails on: a dropped write sent to the owner, a link write run after the owner went away, an error with no request
 *    id, a retry that writes a second row, a confirming read that answers while the abandoned write can still commit,
 *    a handler that runs for a writer whose grant excludes the write, a write run by an owner with other settings for
 *    it, or a write refused over a setting it never reads.
 * 3. Existing coverage: test/rust-owner-ipc-orphans.test.ts holds store-member reads behind a store-member write.
 *    test/rust-owner-client-writes.serial.test.ts runs the saves end to end with real processes but cannot stop a call
 *    halfway.
 * 4. Seam: a real PGLite owner served on a real owner socket with the real `ownerWholeOperations`; its `runOperation`
 *    waits on a gate the test opens, so the test can stop waiting while the owner still runs the write. The fence cap
 *    and HOME tests run the caller as a real second process.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { ownerWholeOperations } from '../src/core/rust-engine/owner-ipc/owner-ops.ts';
import { connectOwner, installOwnerClient, type OwnerConnection } from '../src/core/rust-engine/owner-ipc/client.ts';
import { serveOwnerEngine, type OwnerWholeOperation } from '../src/core/rust-engine/owner-ipc/server.ts';
import { ownerSocketPath } from '../src/core/rust-engine/owner-ipc/protocol.ts';
import { ownerIpcProtocol } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { OWNER_FORWARDED_OPERATIONS, OWNER_RUN_OPERATION } from '../src/core/rust-engine/owner-ipc/whole-op.ts';
import { forwardedSettings } from '../src/core/rust-engine/owner-ipc/forward-settings.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetGuardrailProvidersForTests, loadGuardrailProvidersFromEnv, registerGuardrailProvider, unregisterGuardrailProvider } from '../src/core/guardrails.ts';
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
const repoRoot = join(import.meta.dir, '..');

/** Polls `done` every 10 ms for up to 5 s; the caller asserts the state it waited for. */
async function until(done: () => boolean): Promise<void> { for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(10); }

/** A client engine in this process: a bare object with the owner members installed, as RustEngine.connect does. */
async function clientOf(socketPath: string): Promise<{ engine: BrainEngine; close: () => void; connection: Awaited<ReturnType<typeof connectOwner>> }> {
  const connection = await connectOwner(socketPath);
  const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
  return { engine, close: installOwnerClient(engine, connection), connection };
}

/** The base refusal a client's transaction gives (client.ts installOwnerClient, route `refuse`). */
const BASE_REFUSAL = 'transaction cannot run from a second process on this brain: transactions, reserved connections and engine callbacks do not cross the owner socket, so nothing ran.';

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

/**
 * Runs put_page (or `op`) in a real second process, a client of the owner at `socketPath`, with `env` over this
 * process's environment; returns the receipt state or the error it got. `CHILD_GATEWAY` (JSON) configures its gateway
 * and `CHILD_LOAD_GUARDRAILS` loads its GBRAIN_GUARDRAILS_MODULE, as the CLI does at startup.
 */
async function secondProcess(socketPath: string, env: Record<string, string>, params: Record<string, unknown>, op = 'put_page'):
  Promise<{ ok: boolean; state?: string; code?: string; reason?: string; detail?: string; message?: string }> {
  const script = `
    const { connectOwner, installOwnerClient } = await import(${JSON.stringify(join(repoRoot, 'src/core/rust-engine/owner-ipc/client.ts'))});
    const { operationsByName } = await import(${JSON.stringify(join(repoRoot, 'src/core/operations.ts'))});
    if (process.env.CHILD_GATEWAY) (await import(${JSON.stringify(join(repoRoot, 'src/core/ai/gateway.ts'))})).configureGateway(JSON.parse(process.env.CHILD_GATEWAY));
    if (process.env.CHILD_LOAD_GUARDRAILS) await (await import(${JSON.stringify(join(repoRoot, 'src/core/guardrails.ts'))})).loadGuardrailProvidersFromEnv(process.env, { skipCwdCheck: true });
    const connection = await connectOwner(process.env.CHILD_SOCKET);
    const engine = { kind: 'rust', capabilities: new Set() };
    const close = installOwnerClient(engine, connection);
    const ctx = { engine, sourceId: 'default', config: { engine: 'rust' }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    let out;
    try { const r = await operationsByName[process.env.CHILD_OP].handler(ctx, JSON.parse(process.env.CHILD_PARAMS)); out = { ok: true, state: r?.state }; }
    catch (e) { out = { ok: false, code: e?.code, reason: e?.reason, detail: e?.detail, message: e?.message }; }
    close(); connection.close();
    process.stdout.write('CHILD_RESULT ' + JSON.stringify(out) + '\\n');
    process.exit(0);`;
  const proc = Bun.spawn([process.execPath, '-e', `(async () => {${script}})().catch(e => { process.stderr.write('child: failed: ' + (e?.message ?? String(e)) + '\\n'); process.exit(1); });`], {
    cwd: repoRoot, stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, ...env, CHILD_SOCKET: socketPath, CHILD_OP: op, CHILD_PARAMS: JSON.stringify(params) },
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  const line = out.split('\n').find(l => l.startsWith('CHILD_RESULT '));
  if (!line) throw new Error(`the second process printed no result (exit ${proc.exitCode}): ${err.split('\n').filter(l => l.startsWith('child:')).join(' ') || err.slice(-4000)}`);
  return JSON.parse(line.slice('CHILD_RESULT '.length));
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
    for (const slug of ['retry/tag', 'retry/remember', 'retry/held', 'advice/to', 'advice/tag', 'reply/large', 'reply/undecodable']) {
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

  // Value: protects=the read a lost answer's advice names never says "not there" for a write the owner still runs; fails_when=getTags answers while the abandoned add_tag can still commit (red-team finding: an empty read, then a second write); why_new=forwarded writes ran as runOperation, which held no read back; seam=gated runOperation on a real owner socket; no_claim=how long an owner runs a write
  test('the confirming read waits until the abandoned add_tag has ended, then sees its tag', async () => {
    gated.close();
    const ranBefore = gated.state.ran;
    const error = await abandoned('add_tag', { slug: 'retry/held', tag: 'held-tag' });
    expect(gated.state.ran).toBe(ranBefore + 1);
    expect(error).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
    const reader = await clientOf(served.socketPath);
    try {
      let readAt = 0;
      const read = reader.engine.getTags('retry/held').then(rows => { readAt = Date.now(); return rows; });
      await Bun.sleep(200);
      expect(readAt).toBe(0);
      const openedAt = Date.now();
      gated.state.open();
      const tags = await read;
      expect(readAt).toBeGreaterThanOrEqual(openedAt);
      expect(tags).toContain('held-tag');
    } finally { reader.close(); }
  }, 60_000);

  const cases: Array<{ op: string; params: Record<string, unknown>; count: () => Promise<number> }> = [
    { op: 'add_tag', params: { slug: 'retry/tag', tag: 'tagged-once' },
      count: async () => (await owner.getTags('retry/tag')).filter(t => t === 'tagged-once').length },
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

  // Value: protects=get_write_request and get_page, the reads a lost put_page's advice names, never say not_found while the save can still commit; fails_when=either answers before the abandoned put_page has ended (review finding F1: readWriteRequestsByRequestId and readPageSnapshot were not held); why_new=only some reads were held behind a forwarded save; seam=gated runOperation on a real owner socket; no_claim=reads by another brain process that is not a client of this owner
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

  // Value: protects=the read a lost write's advice names answers for that write; fails_when=the advice names a read that cannot see it (review findings F2, G4: a remember batch has no one write request); why_new=every forwarded write got the get_write_request advice; seam=gated runOperation on a real owner socket, each advice's own command run afterwards; no_claim=advice for a write whose answer did come back
  test('add_tag: the advice reads its write request, which answers committed', async () => {
    const requestId = crypto.randomUUID();
    const error = await abandonedThenEnded('add_tag', { slug: 'advice/tag', tag: 'advised', request_id: requestId });
    expect(error.fix?.argv).toEqual(['gbrain', 'write-request', '--', requestId]);
    expect(await runFix(error.fix as never)).toMatchObject({ request_id: requestId, state: 'committed' });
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

  // Value: protects=a lost forwarded write's request id is a field of the error, not only text (ruling 1803 item 5, GPT finding #6); fails_when=error.requestId is unset, so a JSON caller gets no request_id; why_new=the id was only in the message and detail; seam=gated runOperation on a real owner socket, an add_tag sent with no request_id; no_claim=the id's format
  test('an abandoned add_tag with no request id carries the generated id in its request_id field', async () => {
    const error = await abandonedThenEnded('add_tag', { slug: 'advice/tag', tag: 'id-field' });
    const requestId = requestIdOf(error);
    expect(requestId).toBeDefined();
    expect(error.requestId).toBe(requestId);
    expect(error.toJSON()).toMatchObject({ request_id: requestId });
  }, 60_000);

  /** Asserts `error` names the request id of a write that was sent and ran, and the read that answers for it. */
  function expectNamesRequestId(error: OperationError | null, code: string): string {
    expect(error?.code).toBe(code);
    const requestId = requestIdOf(error!);
    expect(requestId).toBeDefined();
    expect(error!.message).toContain(`Its request id is ${requestId}.`);
    expect(error!.retryable).toBe(false);
    expect(error!.suggestion).toContain(`request_id ${requestId}`);
    expect(error!.suggestion).not.toContain('run it again');
    expect(error!.fix?.argv).toEqual(['gbrain', 'write-request', '--', requestId!]);
    return requestId!;
  }
  const rememberedCount = async (entity: string, fact: string) =>
    (await owner.listFactsByEntity('default', entity)).filter(f => f.fact === fact).length;

  // Value: protects=a forwarded write whose answer is too large for the socket is never repeated blind; fails_when=the response_too_large error says "run it again" and names no request id (GPT finding #6 of round R51, ruling 1712 item 4), so a retry writes the fact a second time; why_new=only outcome_unknown named the request id; seam=a second real owner socket on the same brain whose runOperation answer is padded past a lowered frame cap after the real write; no_claim=how large a real answer gets
  test('an answer too large for the socket names the request id and the receipt read; a retry with it writes nothing new', async () => {
    const real = ownerWholeOperations({ config: { engine: 'pglite' } as never }) as Record<string, OwnerWholeOperation>;
    const padded: Record<string, OwnerWholeOperation> = { ...real, runOperation: async (engine, ...args) => {
      const answer = await real.runOperation!(engine, ...args) as Record<string, unknown>;
      return { ...answer, result: { ...(answer.result as Record<string, unknown>), pad: 'x'.repeat(200_000) } };
    } };
    const large = await serveOwnerEngine(owner, ownerSocketPath(join(dir, 'large.rust')),
      { wholeOperations: padded, forwardedOperations: [...OWNER_FORWARDED_OPERATIONS], maxFrameBytes: 64 * 1024 } as never) as unknown as Served | null;
    if (!large) throw new Error('no socket');
    const fact = { fact: 'a fact whose answer was too large', entity: 'reply/large', content_origin: 'user_said', provenance: 'test' };
    try {
      const client = await clientOf(large.socketPath);
      let error: OperationError | null;
      try { error = await operations.remember!(localCtx(client.engine), { ...fact }).then(() => null, e => e as OperationError); } finally { client.close(); }
      const requestId = expectNamesRequestId(error, 'response_too_large');
      expect(await rememberedCount('reply/large', fact.fact)).toBe(1);
      const retrier = await clientOf(served.socketPath);
      try { await operations.remember!(localCtx(retrier.engine), { ...fact, request_id: requestId }); } finally { retrier.close(); }
      expect(await rememberedCount('reply/large', fact.fact)).toBe(1);
      expect(await runFix(error!.fix as never)).toMatchObject({ request_id: requestId, state: 'committed' });
    } finally { await large.close(); }
  }, 60_000);

  // Value: protects=a forwarded write whose answer this process cannot read is never repeated blind; fails_when=the result_undecodable error names no request id (ruling 1712 item 4), so a retry writes the fact a second time; why_new=only outcome_unknown named the request id; seam=a real owner connection whose runOperation answer, after the owner wrote, is replaced by the client's result_undecodable error; no_claim=which bytes make an answer unreadable
  test('an answer this process cannot read names the request id and the receipt read; a retry with it writes nothing new', async () => {
    const connection = await connectOwner(served.socketPath);
    const undecodable: OwnerConnection = {
      get hello() { return connection.hello; },
      get closed() { return connection.closed; },
      pending: () => connection.pending(),
      close: () => connection.close(),
      request: async (kind, member, args) => {
        const answer = await connection.request(kind, member, args);
        if (member === OWNER_RUN_OPERATION) throw ownerIpcProtocol('result_undecodable', member, 'a test answer');
        return answer;
      },
    };
    const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
    const uninstall = installOwnerClient(engine, undecodable);
    const fact = { fact: 'a fact whose answer was unreadable', entity: 'reply/undecodable', content_origin: 'user_said', provenance: 'test' };
    let error: OperationError | null;
    try { error = await operations.remember!(localCtx(engine), { ...fact }).then(() => null, e => e as OperationError); } finally { uninstall(); connection.close(); }
    const requestId = expectNamesRequestId(error, 'owner_ipc_protocol');
    expect(error!.reason).toBe('result_undecodable');
    expect(await rememberedCount('reply/undecodable', fact.fact)).toBe(1);
    const retrier = await clientOf(served.socketPath);
    try { await operations.remember!(localCtx(retrier.engine), { ...fact, request_id: requestId }); } finally { retrier.close(); }
    expect(await rememberedCount('reply/undecodable', fact.fact)).toBe(1);
  }, 60_000);
});

describe('an owner that does not say it runs an operation, and the writes a client never sends', () => {
  let dir: string;
  let owner: PGLiteEngine;
  const servers: Served[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-owner-forwarded-old-'));
    owner = new PGLiteEngine();
    await owner.connect({ database_path: join(dir, 'owner.pglite') });
    await owner.initSchema();
    operations = Object.fromEntries(Object.entries((await import('../src/core/operations.ts')).operationsByName).map(([name, op]) => [name, op.handler as unknown as Handler]));
    for (const slug of ['old/page', 'link/from', 'link/to', 'link/other']) {
      await operations.put_page!(localCtx(owner), { slug, content: page(slug), request_id: crypto.randomUUID() });
    }
    await operations.add_link!(localCtx(owner), { from: 'link/from', to: 'link/to', link_type: 'mentions' });
  }, 120_000);

  afterAll(async () => {
    for (const server of servers) await server.close().catch(() => undefined);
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
        ['add_tag', { slug: 'old/page', tag: 'never' }],
      ] as const) {
        const error = await operations[op]!(localCtx(client.engine), { ...params }).then(() => null, e => e as OperationError);
        expect({ op, code: error?.code, reason: error?.reason }).toEqual({ op, code: 'engine_capability_missing', reason: 'owner_operations' });
        expect(error!.suggestion).toContain('Restart the process that owns this brain');
      }
      expect(gated.state.ran).toBe(0);
      expect(await owner.getPage('old/new')).toBeNull();
      expect(await owner.getTags('old/page')).not.toContain('never');
    } finally { client.close(); }
  }, 60_000);

  test('a hello that lists only put_page runs put_page and refuses add_tag', async () => {
    const { server, gated } = await serveWith('partial', ['put_page']);
    const client = await clientOf(server.socketPath);
    try {
      const refused = await operations.add_tag!(localCtx(client.engine), { slug: 'old/page', tag: 'partial' }).then(() => null, e => e as OperationError);
      expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_operations' });
      expect(String(refused!.detail)).toContain('member=add_tag');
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
        const error = await operations[op]!(localCtx(client.engine), { from: 'link/from', to: 'link/to', link_type: 'mentions', request_id: crypto.randomUUID() })
          .then(() => null, e => e as OperationError);
        expect({ op, code: error?.code, reason: error?.reason, named: String(error?.message).startsWith(`${op} cannot run from a second process`),
          detail: String(error?.detail ?? '').includes(`member=${op}`) && String(error?.detail ?? '').includes('written=nothing') })
          .toEqual({ op, code: 'engine_capability_missing', reason: 'owner_link_writes', named: true, detail: true });
      }
      expect(gated.state.ran).toBe(0);
      expect((await owner.getLinks('link/from')).map(l => l.to_slug)).toEqual(['link/to']);
    } finally { client.close(); }
  }, 60_000);

  // Value: protects=every journaled write outside the four forwarded ones keeps the base refusal from a second process and changes nothing (ruling 1712 item 1); fails_when=the client sends one to the owner, which runs it (the owner ran a takes_rebuild, a delete, a purge or a put_pages batch for a second process); why_new=round R51 forwarded every journaled write, which review could not clear; seam=real owner socket whose hello lists every one of them, a client engine with the real owner routes; no_claim=the same writes through a gbrain serve's persistence socket
  test('only put_page, add_tag, remove_tag and remember are sent; every other journaled write gets the base refusal and changes nothing', async () => {
    const dropped: Array<[string, Record<string, unknown>]> = [
      ['takes_rebuild', { slug: 'old/page', request_id: crypto.randomUUID() }],
      ['delete_page', { slug: 'old/page', request_id: crypto.randomUUID() }],
      ['delete_page', { slug: 'old/page', purge: true, force: true, request_id: crypto.randomUUID() }],
      ['put_pages', { pages: [{ slug: 'old/batch', content: page('Batch') }], request_id: crypto.randomUUID() }],
      ['takes_add', { slug: 'old/page', claim: 'a dropped claim', kind: 'take', holder: 'alice-example', request_id: crypto.randomUUID() }],
      ['add_timeline_entry', { slug: 'old/page', date: '2026-01-02', summary: 'a dropped event', request_id: crypto.randomUUID() }],
    ];
    const { server, gated } = await serveWith('dropped', [...new Set([...OWNER_FORWARDED_OPERATIONS, ...dropped.map(([op]) => op), 'remove_link'])]);
    const client = await clientOf(server.socketPath);
    try {
      const seen: unknown[] = [];
      for (const [op, params] of dropped) {
        const ranBefore = gated.state.ran;
        const error = await operations[op]!(localCtx(client.engine), { ...params }).then(() => null, e => e as OperationError);
        seen.push({ op, purge: params.purge === true, sent: gated.state.ran > ranBefore, code: error?.code, reason: error?.reason, message: error?.message });
      }
      expect(seen).toEqual(dropped.map(([op, params]) =>
        ({ op, purge: params.purge === true, sent: false, code: 'engine_capability_missing', reason: 'transactions', message: BASE_REFUSAL })));
      const unlink = await operations.remove_link!(localCtx(client.engine), { from: 'link/from', to: 'link/to', link_type: 'mentions' }).then(() => null, e => e as OperationError);
      expect(unlink).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_link_writes' });
      expect(gated.state.ran).toBe(0);
      expect(await owner.getPage('old/page')).not.toBeNull();
      expect(await owner.getPage('old/batch')).toBeNull();
      expect(await owner.listTakes({ page_slug: 'old/page' })).toEqual([]);
      expect(await owner.getTimeline('old/page')).toEqual([]);
      expect((await owner.getLinks('link/from')).map(l => l.to_slug)).toEqual(['link/to']);
      expect([...OWNER_FORWARDED_OPERATIONS].sort()).toEqual(['add_tag', 'put_page', 'remember', 'remove_tag']);
    } finally { client.close(); }
  }, 60_000);

  // Value: protects=a link write is refused after the owner went away and another process took over (ruling 1712 item 3, review finding #2); fails_when=the client runs remove_link in process once its connection closed, and the new owner removes the link; why_new=a closed connection let the link write run in process, whose engine members went to the new owner; seam=two real owner sockets on one brain, the first closed, the client's election joining the second; no_claim=this process winning the election (the write then runs in process)
  test('after the owner went away and another took over, remove_link and add_link are still refused, named, and the link survives', async () => {
    const first = await serveWith('first', [...OWNER_FORWARDED_OPERATIONS]);
    const second = await serveWith('second', [...OWNER_FORWARDED_OPERATIONS]);
    const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
    const connection = await connectOwner(first.server.socketPath);
    let uninstall = () => {};
    const rejoin = async () => {
      const next = await connectOwner(second.server.socketPath);
      uninstall();
      uninstall = installOwnerClient(engine, next, { rejoin });
    };
    uninstall = installOwnerClient(engine, connection, { rejoin });
    try {
      await first.server.close();
      await until(() => connection.closed);
      expect(connection.closed).toBe(true);
      const unlink = await operations.remove_link!(localCtx(engine), { from: 'link/from', to: 'link/to', link_type: 'mentions' }).then(() => null, e => e as OperationError);
      expect(unlink).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_link_writes' });
      expect(String(unlink!.detail)).toContain('written=nothing');
      const link = await operations.add_link!(localCtx(engine), { from: 'link/from', to: 'link/other', link_type: 'mentions' }).then(() => null, e => e as OperationError);
      expect(link).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_link_writes' });
      expect((await owner.getLinks('link/from')).map(l => l.to_slug)).toEqual(['link/to']);
      expect(second.gated.state.ran).toBe(0);
    } finally { uninstall(); }
  }, 60_000);
});

describe('an owner whose grant or settings are not the caller\'s', () => {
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
    for (const slug of ['settings/fact', 'settings/granted']) {
      await operations.put_page!(localCtx(owner), { slug, content: page(slug), request_id: crypto.randomUUID() });
    }
    await owner.executeRaw(`INSERT INTO sources (id, name) VALUES ('side', 'side') ON CONFLICT DO NOTHING`);
    gated = gatedOperations();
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

  // Value: protects=the owner refuses a forwarded write the caller's grant excludes before its handler runs (ruling 1712 item 2); fails_when=the owner's handler runs for a writer granted only source side writing to default (round R51 relied on the handler's own admission, after the settings compare and inside the handler); why_new=no grant check ran before the handler; seam=real owner socket, a writer registered with a narrow grant, the owner's handler wrapped to count its calls; no_claim=what the handler's own admission refuses
  test('put_page, add_tag, remove_tag and remember from a writer granted only source side are refused before the handler, and nothing changes', async () => {
    await operations.add_tag!(localCtx(owner), { slug: 'settings/granted', tag: 'kept' });
    const home = mkdtempSync(join(tmpdir(), 'gbrain-owner-grant-'));
    const registry = (await import('../src/core/operations.ts')).operationsByName as Record<string, { handler: Handler }>;
    const ran: string[] = [];
    const originals = new Map<string, Handler>();
    for (const name of OWNER_FORWARDED_OPERATIONS) {
      const original = registry[name]!.handler;
      originals.set(name, original);
      registry[name]!.handler = (async (ctx: never, params: Record<string, unknown>) => { ran.push(name); return original(ctx, params); }) as Handler;
    }
    const writes: Array<[string, Record<string, unknown>]> = [
      ['put_page', { slug: 'settings/granted', content: page('Overwritten'), request_id: crypto.randomUUID() }],
      ['add_tag', { slug: 'settings/granted', tag: 'denied' }],
      ['remove_tag', { slug: 'settings/granted', tag: 'kept' }],
      ['remember', { fact: 'a fact the grant excludes', entity: 'settings/granted', content_origin: 'user_said', provenance: 'test' }],
    ];
    const before = (await owner.getPage('settings/granted'))?.compiled_truth;
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await registerLocalWriter(owner, 'cli', { sourceIds: ['side'], scopes: ['read', 'write'], operations: null, slugPrefixes: null });
        const client = await clientOf(served.socketPath);
        const seen: unknown[] = [];
        try {
          for (const [op, params] of writes) {
            const error = await operations[op]!(localCtx(client.engine), { ...params }).then(() => null, e => e as OperationError);
            seen.push({ op, handlerRan: ran.includes(op), code: error?.code });
          }
        } finally { client.close(); }
        expect(seen).toEqual(writes.map(([op]) => ({ op, handlerRan: false, code: 'permission_denied' })));
      });
      expect(ran).toEqual([]);
      expect((await owner.getPage('settings/granted'))?.compiled_truth).toBe(before);
      expect((await owner.getTags('settings/granted')).sort()).toEqual(['kept']);
      expect((await owner.listFactsByEntity('default', 'settings/granted')).map(f => f.fact)).not.toContain('a fact the grant excludes');
    } finally {
      for (const [name, original] of originals) registry[name]!.handler = original;
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  // Value: protects=a remember from a process with embeddings off is not embedded by an owner with them on; fails_when=the owner runs it with its own embedding settings (review finding G3); why_new=the owner ran forwarded writes with its own provider config; seam=real owner socket, a counting embed transport; no_claim=which provider either process would call
  test('remember with embeddings off in the caller and on in the owner refuses, with no provider call', async () => {
    const client = await clientOf(served.socketPath);
    try {
      const refused = await operations.remember!(localCtx(client.engine, { embedding_disabled: true }),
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
      const tag = (requestId: string) => ({ slug: 'settings/fact', tag: 'pack-tag', request_id: requestId });
      const settings = await forwardedSettings(client.engine, { engine: 'rust' } as never, { name: 'add_tag', params: tag('probe'), sourceId: 'default' });
      const send = (context: Record<string, unknown>) => client.connection.request('fn', OWNER_RUN_OPERATION,
        ['add_tag', tag(crypto.randomUUID()), context, registration])
        .then(() => null, e => e as OperationError);
      const otherPack = await send({ sourceId: 'default', settings: { ...settings, schema_pack: 'another-pack' } });
      expect(otherPack).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(otherPack!.detail)).toContain('setting=schema_pack');
      const none = await send({ sourceId: 'default' });
      expect(String(none!.detail)).toContain('setting=settings');
      expect(await owner.getTags('settings/fact')).not.toContain('pack-tag');
      // The same settings, unchanged, run.
      const same = await send({ sourceId: 'default', settings });
      expect(same).toBeNull();
      expect(await owner.getTags('settings/fact')).toContain('pack-tag');
    } finally { client.close(); }
  }, 60_000);

  /**
   * Starts `op` on a new client with the gate closed, runs `during` once the owner holds the call (the caller has sent its
   * settings; the owner has not computed its own), then `after`, and opens the gate. Returns the call's error, or null.
   */
  async function heldCall(op: string, params: Record<string, unknown>, during: (started: () => Promise<void>) => Promise<void>, after: () => Promise<void> | void):
    Promise<OperationError | null> {
    const client = await clientOf(served.socketPath);
    let call: Promise<OperationError | null> | undefined;
    try {
      gated.close();
      const ranBefore = gated.state.ran;
      await during(async () => {
        call = operations[op]!(localCtx(client.engine), params).then(() => null, e => e as OperationError);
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

  // Value: protects=a put_page from a process whose effective chunk cap differs refuses, naming the cap (ruling 1712 item 5); fails_when=the owner chunks the page with another cap, or the refusal names the raw variable; why_new=the raw GBRAIN_MAX_CHUNK_TOKENS string was compared, not the cap chunking uses; seam=real owner socket, the caller's environment differs while it computes its settings; no_claim=learned caps
  test('a put_page whose caller\'s effective chunk cap differs refuses, naming chunking.max_chunk_tokens, and writes nothing', async () => {
    const refused = await heldCall('put_page', { slug: 'settings/chunked', content: page('Chunked'), request_id: crypto.randomUUID() },
      start => withEnv({ GBRAIN_MAX_CHUNK_TOKENS: '256' }, start), () => {});
    expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
    expect(String(refused!.detail)).toContain('setting=chunking.max_chunk_tokens');
    expect(await owner.getPage('settings/chunked')).toBeNull();
  }, 60_000);

  // Value: protects=a put_page whose caller set a GBRAIN_MAX_CHUNK_TOKENS value chunking ignores runs (ruling 1712 item 5); fails_when=it refuses over the raw string although both processes chunk with the same cap; why_new=the raw variable was compared; seam=real owner socket, an invalid value in the caller's environment while it computes its settings; no_claim=what an invalid value prints
  test('a put_page whose caller set an invalid GBRAIN_MAX_CHUNK_TOKENS, which leaves the effective cap unchanged, runs', async () => {
    const ran = await heldCall('put_page', { slug: 'settings/invalid-cap', content: page('Invalid cap'), request_id: crypto.randomUUID() },
      start => withEnv({ GBRAIN_MAX_CHUNK_TOKENS: 'abc' }, start), () => {});
    expect(ran).toBeNull();
    expect(await owner.getPage('settings/invalid-cap')).not.toBeNull();
  }, 60_000);

  // Value: protects=a put_page from a second process with another fence cap refuses, naming it (ruling 1712 item 5); fails_when=the owner extracts the page's fences with its own cap; why_new=the fence cap was not compared; seam=a real second process whose GBRAIN_MAX_FENCES_PER_PAGE differs (the cap is read once at load), a control process without it; no_claim=fence extraction itself
  test('a put_page from a second process with another fence cap refuses, naming chunking.max_fences_per_page; one without it runs', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-owner-fence-'));
    try {
      const refused = await secondProcess(served.socketPath, { GBRAIN_HOME: home, GBRAIN_MAX_FENCES_PER_PAGE: '5' },
        { slug: 'settings/fenced', content: page('Fenced'), request_id: crypto.randomUUID() });
      expect(refused).toMatchObject({ ok: false, code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(refused.detail)).toContain('setting=chunking.max_fences_per_page');
      expect(await owner.getPage('settings/fenced')).toBeNull();
      const control = await secondProcess(served.socketPath, { GBRAIN_HOME: home },
        { slug: 'settings/unfenced', content: page('Unfenced'), request_id: crypto.randomUUID() });
      expect(control).toMatchObject({ ok: true, state: 'committed' });
      expect(await owner.getPage('settings/unfenced')).not.toBeNull();
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 120_000);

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

  // Value: protects=the classifier module is compared by its content, not its spelling (ruling 1712 item 6, GPT finding #3); fails_when=the same GBRAIN_GUARDRAILS_MODULE path whose file changed runs; why_new=the module was compared as the variable spelled it; seam=real owner socket, the module file rewritten while the owner holds the call, and a control with the same file; no_claim=loading the module (the CLI preflight does that)
  test('a put_page whose classifier module file differs in the owner refuses, naming content_classifier; the same file runs', async () => {
    const module = join(dir, 'classifier.mjs');
    writeFileSync(module, 'export default [];\n');
    await withEnv({ GBRAIN_GUARDRAILS_MODULE: module }, async () => {
      const refused = await heldCall('put_page', { slug: 'settings/module-changed', content: page('Module changed'), request_id: crypto.randomUUID() },
        start => start(), () => writeFileSync(module, 'export default []; // another classifier\n'));
      expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(refused!.detail)).toContain('setting=content_classifier');
      expect(await owner.getPage('settings/module-changed')).toBeNull();
      const ran = await heldCall('put_page', { slug: 'settings/module-same', content: page('Module same'), request_id: crypto.randomUUID() },
        start => start(), () => {});
      expect(ran).toBeNull();
      expect(await owner.getPage('settings/module-same')).not.toBeNull();
    });
  }, 60_000);

  // Value: protects=a ~/ classifier path names the module under each process's own HOME (ruling 1712 item 6, GPT finding #3); fails_when=a second process whose HOME holds another module runs because both spell the same ~/ path; why_new=the module was compared as the variable spelled it; seam=a real second process with its own HOME; no_claim=loading the module
  test('a put_page from a second process whose ~/ classifier path resolves under another HOME refuses, naming content_classifier', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-owner-home-'));
    const childHome = mkdtempSync(join(tmpdir(), 'gbrain-owner-home-gbrain-'));
    const name = `gbrain-owner-classifier-${crypto.randomUUID()}.mjs`;
    writeFileSync(join(home, name), 'export default [];\n');
    try {
      await withEnv({ GBRAIN_GUARDRAILS_MODULE: `~/${name}` }, async () => {
        const refused = await secondProcess(served.socketPath, { HOME: home, GBRAIN_HOME: childHome },
          { slug: 'settings/home', content: page('Home'), request_id: crypto.randomUUID() });
        expect(refused).toMatchObject({ ok: false, code: 'engine_capability_missing', reason: 'owner_settings' });
        expect(String(refused.detail)).toContain('setting=content_classifier');
      });
      expect(await owner.getPage('settings/home')).toBeNull();
    } finally { rmSync(home, { recursive: true, force: true }); rmSync(childHome, { recursive: true, force: true }); }
  }, 120_000);

  // Value: protects=a put_page whose fence parse time limits differ between caller and owner refuses, naming each (ruling 1803 item 2, GPT finding #7); fails_when=the owner parses the page's fences with limits the caller did not set; why_new=the fence parse limits were not compared; seam=real owner socket, the caller's environment differs while it computes its settings; no_claim=what a parse timeout does to a fence
  test('a put_page whose caller\'s fence parse timeout or budget differs refuses, naming the setting, and writes nothing', async () => {
    for (const [name, setting] of [['GBRAIN_FENCE_PARSE_TIMEOUT_MS', 'chunking.fence_parse_timeout_ms'], ['GBRAIN_FENCE_PARSE_BUDGET_MS', 'chunking.fence_parse_budget_ms']]) {
      const slug = `settings/${setting.replace(/\W/g, '-')}`;
      const refused = await heldCall('put_page', { slug, content: page(setting), request_id: crypto.randomUUID() },
        start => withEnv({ [name!]: '50' }, start), () => {});
      expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(refused!.detail)).toContain(`setting=${setting} `);
      expect(await owner.getPage(slug)).toBeNull();
    }
  }, 60_000);

  // Value: protects=a retry with a request id the caller gave never says "nothing ran" when the owner refuses it (ruling 1803 item 4, GPT finding #4); fails_when=a retry of a committed put_page, refused over a setting changed since, says nothing ran, so the caller writes again under a new id; why_new=the owner's settings refusal was returned as is; seam=real owner socket, a put_page committed under R, then the same call under R with the caller's content checks off; no_claim=the refusal of a call with no request id, which did not run
  test('a retry under a committed request id refused over changed settings names the outcome unknown, the request id and the receipt read', async () => {
    const requestId = crypto.randomUUID();
    const params = { slug: 'settings/retried', content: page('Retried'), request_id: requestId };
    expect(await heldCall('put_page', params, start => start(), () => {})).toBeNull();
    const refused = await heldCall('put_page', { ...params }, start => withEnv({ GBRAIN_NO_SANITY: '1' }, start), () => {});
    expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings', retryable: false, requestId });
    expect(refused!.message).not.toContain('nothing ran');
    expect(refused!.message).toContain(`An earlier call with request id ${requestId} may have committed, so its outcome is unknown.`);
    expect(String(refused!.detail)).toContain('outcome=unknown');
    expect(String(refused!.detail)).not.toContain('written=nothing');
    expect(refused!.fix?.argv).toEqual(['gbrain', 'write-request', '--', requestId]);
    // A remember batch has no receipt: the advice is to send the same items with the same request id.
    const batchId = crypto.randomUUID();
    const batch = { items: [{ fact: 'retried batch fact', entity: 'settings/fact' }], content_origin: 'user_said', provenance: 'test', request_id: batchId };
    expect(await heldCall('remember', batch, start => start(), () => {})).toBeNull();
    const batchRefused = await heldCall('remember', { ...batch }, start => withEnv({ GBRAIN_NO_SANITY: '1' }, start), () => {});
    expect(batchRefused).toMatchObject({ code: 'engine_capability_missing', reason: 'owner_settings', requestId: batchId });
    expect(batchRefused!.message).not.toContain('nothing ran');
    expect(batchRefused!.message).toContain('outcome is unknown');
    expect(batchRefused!.suggestion).toContain('same items');
    expect(batchRefused!.suggestion).toContain(`request_id ${batchId}`);
    expect(batchRefused!.fix).toBeUndefined();
    expect((await owner.listFactsByEntity('default', 'settings/fact')).filter(f => f.fact === 'retried batch fact')).toHaveLength(1);
  }, 60_000);

  // Value: protects=remember from a process whose embed timeout differs refuses, naming it (ruling 1803 item 1, GPT finding #8); fails_when=the owner embeds the fact with its own timeout, so a timeout the caller never set falls back to no vector and skips the duplicate check; why_new=the embed timeout was not compared; seam=a real second process with the owner's gateway config and another GBRAIN_AI_EMBED_TIMEOUT_MS (read once at load), a control process without it; no_claim=what a provider does on timeout
  test('remember from a second process with another embed timeout refuses, naming only embedding.timeout_ms; one without it runs', async () => {
    const config = { embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test' } };
    configureGateway(config as never);
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => { embedCalls++; return { embeddings: values.map(() => new Array(1536).fill(0.01)) }; }) as never);
    const home = mkdtempSync(join(tmpdir(), 'gbrain-owner-embed-timeout-'));
    const fact = (text: string) => ({ fact: text, entity: 'settings/fact', content_origin: 'user_said', provenance: 'test', request_id: crypto.randomUUID() });
    try {
      const callsBefore = embedCalls;
      const refused = await secondProcess(served.socketPath, { GBRAIN_HOME: home, CHILD_GATEWAY: JSON.stringify(config), GBRAIN_AI_EMBED_TIMEOUT_MS: '1234' },
        fact('a fact under another embed timeout'), 'remember');
      expect(refused).toMatchObject({ ok: false, code: 'engine_capability_missing', reason: 'owner_settings' });
      expect(String(refused.detail)).toContain('setting=embedding.timeout_ms outcome=');
      expect(embedCalls).toBe(callsBefore);
      expect((await owner.listFactsByEntity('default', 'settings/fact')).map(f => f.fact)).not.toContain('a fact under another embed timeout');
      const control = await secondProcess(served.socketPath, { GBRAIN_HOME: home, CHILD_GATEWAY: JSON.stringify(config) },
        fact('a fact under the same embed timeout'), 'remember');
      expect(control).toMatchObject({ ok: true });
      expect((await owner.listFactsByEntity('default', 'settings/fact')).map(f => f.fact)).toContain('a fact under the same embed timeout');
    } finally {
      rmSync(home, { recursive: true, force: true });
      __setEmbedTransportForTests((async () => { embedCalls++; throw new Error('no provider call is expected'); }) as never);
      resetGateway();
    }
  }, 120_000);

  // Value: protects=the classifier compared is the one the owner loaded at startup, not the file on disk now (ruling 1803 item 3, GPT finding #2); fails_when=the module file is swapped while the owner runs, a second process loads the new file, and the owner runs the page through the old classifier because both hash the new bytes; why_new=the module was fingerprinted from disk at compare time; seam=this process loads module A as the owner, the file is rewritten to B with the same provider id, a real second process loads it, and a control loads A again; no_claim=what either classifier does
  test('a put_page from a process that loaded a swapped classifier file refuses, naming content_classifier; one that loaded the owner\'s file runs', async () => {
    const module = join(dir, `loaded-classifier-${crypto.randomUUID()}.mjs`);
    const version = (label: string) => `export default [{ id: 'test-loaded-classifier', classify() { return ${JSON.stringify(label)}; } }];\n`;
    const home = mkdtempSync(join(tmpdir(), 'gbrain-owner-loaded-classifier-'));
    writeFileSync(module, version('A'));
    try {
      await withEnv({ GBRAIN_GUARDRAILS_MODULE: module }, async () => {
        await loadGuardrailProvidersFromEnv(process.env, { skipCwdCheck: true });
        writeFileSync(module, version('B'));
        const refused = await secondProcess(served.socketPath, { GBRAIN_HOME: home, CHILD_LOAD_GUARDRAILS: '1' },
          { slug: 'settings/swapped-classifier', content: page('Swapped'), request_id: crypto.randomUUID() });
        expect(refused).toMatchObject({ ok: false, code: 'engine_capability_missing', reason: 'owner_settings' });
        expect(String(refused.detail)).toContain('setting=content_classifier');
        expect(await owner.getPage('settings/swapped-classifier')).toBeNull();
        writeFileSync(module, version('A'));
        const control = await secondProcess(served.socketPath, { GBRAIN_HOME: home, CHILD_LOAD_GUARDRAILS: '1' },
          { slug: 'settings/same-classifier', content: page('Same'), request_id: crypto.randomUUID() });
        expect(control).toMatchObject({ ok: true, state: 'committed' });
        expect(await owner.getPage('settings/same-classifier')).not.toBeNull();
      });
    } finally {
      unregisterGuardrailProvider('test-loaded-classifier');
      __resetGuardrailProvidersForTests();
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  // Value: protects=add_tag from a caller whose config lacks a setting the owner reads from the brain's DB runs; fails_when=the owner refuses it over embedding_multimodal, a setting no tag write reads (review finding GPT 7, p5); why_new=multimodal settings were compared for every write, from configs merged differently; seam=real owner socket, a DB-only setting in the owner's merged config; no_claim=multimodal embedding
  test('add_tag runs when the brain holds a DB-only setting the caller\'s config does not', async () => {
    await owner.setConfig('embedding_multimodal', 'true');
    const client = await clientOf(served.socketPath);
    try {
      const tagged = await operations.add_tag!(localCtx(client.engine), { slug: 'settings/fact', tag: 'db-only', request_id: crypto.randomUUID() })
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
