/**
 * The caller's wire deadline reaches the native store on a multi-user owner (F-L1-deadline;
 * rust-engine/native-call-deadline.ts).
 *
 * A client sends its deadline as the frame's `deadline_at`. The owner used it only for its own reply timer: the store call
 * it started kept running with no deadline, so a write that waited for a key another writer held could still commit
 * after the caller had its timeout, and in a served transaction the waiting statement ended only when the holder let go.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (the single-user control unsets it); the test asserts the
 * owner's store reports `multiuser`.
 *
 * 1. Protects: in multi-user mode the owner runs a call's store work under the frame's `deadline_at`: an owner-socket
 *    call frame and fn frame (and the optimistic transaction an fn frame opens), a statement of a served transaction,
 *    and a store method (`brain.*`) of a served transaction, each call its own deadline and none inherited by a later
 *    call; a native `timeout` on the served `brain.*` route keeps its reason; a served-transaction statement that waits for a page key a younger transaction holds is answered
 *    `timeout` reason `key_wait` by its deadline (plus a stated margin), its callback does not run again, and nothing
 *    of it commits. A store write outside a transaction (a served client's servedBrainCall,
 *    an owner's shared-skill publication call under its dispatch deadline) that waits for a key a transaction's rerun
 *    holds ends by the caller's deadline and commits nothing, and the owner's activation outside a transaction runs on a
 *    store handle with that deadline. An owner-socket call whose native write waits for a held page key past
 *    `deadline_at` gets the store's own answer, `timeout` reason `key_wait`, not the owner timer's `outcome_unknown`,
 *    and nothing of it is saved. After `outcome_unknown` (a commit the store took whose answer comes past the owner's
 *    grace) the next read shows the write fully saved or fully absent, never half. A transaction keeps its configured budget when the client's deadline is later; a deadline past
 *    setTimeout's limit is kept and does not end a transaction at once; the binding gets no deadline past its horizon. In single-user mode no store
 *    handle takes a deadline (owner socket and in process).
 * 2. Fails on: an owner that sets only its reply timer from `deadline_at` (the store handle never takes the deadline);
 *    an optimistic transaction an fn frame opens that begins with no deadline (its retry-key wait would not end at the
 *    caller's); served `brain.*` methods that use the transaction's store with no deadline, or that send a native
 *    timeout on without its reason; a page-key wait (the store's single-flight
 *    table) that reads only the transaction's deadline, so the served statement waits until the holder lets go; a client
 *    deadline that replaces a shorter configured budget; a servedBrainCall or rust-publication call outside a transaction
 *    that calls the raw store handle (its write waits with no bound and commits once the holder lets go); an owner reply timer that answers `outcome_unknown` at `deadline_at` while the store's
 *    own key_wait answer is on its way; a transaction timer on raw setTimeout (a delay over 2^31 - 1 ms
 *    fires at once); an out-of-range deadline handed to the binding, which cannot convert every finite number.
 * 3. Existing coverage: rust-engine-multiuser-transactions.serial.test.ts checks the in-process statement deadline;
 *    rust-served-wire.test.ts and rust-served-review.test.ts check the owner's reply timer against fakes.
 * 4. Seam: none below the engine: a real owner, its owner socket, a real listener and real served clients. The store
 *    handle's `withDeadline` and `beginTransaction` are wrapped to record the deadlines they are given, and call the real
 *    ones. Test (8) alone stands in a native `timeout` (the store's own error shape) for one store-method call, since no
 *    served `brain.*` write can be made to wait for a key on demand. Tests (11) and (12) make a pack write wait on the
 *    publication flag key a transaction's rerun holds (the store locks a lost conflict's keys for the rerun). Test (13)
 *    checks activation's wiring only: activation reads the flag key by a scan, not a keyed read, so it cannot be made to
 *    wait on a held key on demand. Test (14) makes a page write wait on the page key a transaction's rerun holds, and
 *    hands the engine's answer to the owner 100 ms late: the store's key wait and the owner's timer end at the same
 *    deadline_at, and the lag makes that race come out one way. Test (15) delays the answer of the store's commit, after
 *    the real commit, past the owner's grace.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import type { RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { CLIENT_DEADLINE_GRACE_MS, connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { ownerSocketPath } from '../src/core/rust-engine/owner-ipc/protocol.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { NATIVE_DEADLINE_HORIZON_MS, nativeCallDeadline, nativeDeadlineAt, withNativeCallDeadline } from '../src/core/rust-engine/native-call-deadline.ts';
import { servedBrainFor } from '../src/core/rust-engine/served/store-returning.ts';
import { transactionDeadlineAt } from '../src/core/rust-engine/optimistic-transaction.ts';
import { MAX_TIMER_DELAY_MS } from '../src/core/rust-engine/owner-ipc/timer.ts';
import { withStatementDeadline } from '../src/core/statement-deadline.ts';
import { withReadDeadline } from '../src/core/read-deadline.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { OWNER_NATIVE_ANSWER_GRACE_MS } from '../src/core/rust-engine/owner-ipc/server.ts';
import { createSource } from './engine-parity/harness.ts';
import { rustActivate, rustPack, rustPublicationFlag, rustWritePack } from '../src/core/shared-skills/rust-publication.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
function restoreEnv(): void {
  if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
}

const TOKEN = 'served-native-deadline-owner-token';
const page = (title: string) => ({ type: 'note', title, compiled_truth: `${title} body.`, timeline: '' }) as never;
const wholePage = (title: string) => `---\ntitle: ${title}\ntype: note\n---\nSent whole to the owner.\n`;
const statement = <T>(deadlineAt: number, run: () => Promise<T>) => withStatementDeadline({ startedAt: Date.now(), deadlineAt, expired: false }, run);

/** A promise and the function that settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

/** Far past any deadline the owner sends to the binding (its horizon is ten years). */
const NATIVE_LIMIT_MS = 20 * 366 * 86_400_000;

type Recorder = { seen: number[]; begins: Array<number | undefined>; restore: () => void };

/** Records every deadline a store handle and a transaction begin are given (the real methods still run). */
function recordDeadlines(addon: RustAddon): Recorder {
  const proto = (addon.Brain as unknown as { prototype: {
    withDeadline(at: number): unknown;
    beginTransaction(root: unknown, readOnly: boolean, opts?: { deadlineAtMs?: number }): unknown;
  } }).prototype;
  const original = proto.withDeadline;
  const originalBegin = proto.beginTransaction;
  const seen: number[] = [];
  const begins: Array<number | undefined> = [];
  // A value the binding cannot convert (past NATIVE_LIMIT_MS ahead) is recorded but not sent on, so a red shows as a failed
  // assertion, not a native panic.
  proto.withDeadline = function (this: unknown, at: number) { seen.push(at); return at - Date.now() > NATIVE_LIMIT_MS ? this : original.call(this, at); };
  proto.beginTransaction = function (this: unknown, root: unknown, readOnly: boolean, opts?: { deadlineAtMs?: number }) {
    begins.push(opts?.deadlineAtMs);
    return originalBegin.call(this, root, readOnly, opts);
  };
  return { seen, begins, restore: () => { proto.withDeadline = original; proto.beginTransaction = originalBegin; } };
}

async function openOwner(dir: string, multiuser: boolean): Promise<RustEngine> {
  if (multiuser) process.env.GBRAIN_RUST_MULTIUSER = '1'; else delete process.env.GBRAIN_RUST_MULTIUSER;
  const owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
    verify: {
      verify: async (_engine, token) => { if (token !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null }; },
      ownerIds: async () => new Set(['owner']),
    },
  } });
  await owner.connect({ engine: 'rust', database_path: dir } as never);
  return owner;
}

/** A protocol v2 client on the owner socket (the path a local process takes). */
async function ownerClient(dir: string): Promise<{ engine: BrainEngine; connection: Awaited<ReturnType<typeof connectOwner>>; close: () => void }> {
  const connection = await connectOwner(ownerSocketPath(dir));
  const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
  return { engine, connection, close: installOwnerClient(engine, connection) };
}

let recorder: Recorder | null = null;
afterEach(() => { recorder?.restore(); recorder = null; });

describeAddon('a multi-user owner runs the store work under the caller\'s deadline_at', () => {
  let dir = '';
  let owner: RustEngine;
  let listener: ServedListener;
  const closers: Array<() => Promise<unknown> | unknown> = [];

  async function servedClient(): Promise<RustEngine> {
    const client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
    closers.push(() => client.disconnect());
    return client;
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-served-native-deadline-'));
    owner = await openOwner(dir, true);
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
  }, 120_000);

  afterAll(async () => {
    for (const close of closers.splice(0)) await Promise.resolve(close()).catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    restoreEnv();
  });

  test('(1) an owner-socket call frame: the store handle takes the frame deadline', async () => {
    expect(owner.multiuser).toBe(true);
    const { engine, close } = await ownerClient(dir);
    closers.push(close);
    recorder = recordDeadlines(await loadRustArmAddon());
    const deadlineAt = Date.now() + 20_000;
    await statement(deadlineAt, () => engine.putPage('notes/call-frame', page('Call frame')));
    expect(recorder.seen).toContain(deadlineAt);
    expect((await owner.getPage('notes/call-frame'))?.title).toBe('Call frame');
    // Two calls at once, each with its own deadline: each store handle takes its own call's.
    const first = Date.now() + 21_000;
    const second = Date.now() + 22_000;
    recorder.seen.length = 0;
    await Promise.all([
      statement(first, () => engine.putPage('notes/call-first', page('Call first'))),
      statement(second, () => engine.putPage('notes/call-second', page('Call second'))),
    ]);
    expect([...new Set(recorder.seen)].sort()).toEqual([first, second]);
    // A later call with no deadline of its own inherits none of them.
    recorder.seen.length = 0;
    await engine.putPage('notes/call-undated', page('Call undated'));
    expect(recorder.seen.filter((at) => at === deadlineAt || at === first || at === second)).toEqual([]);
  });

  test('(2) an owner-socket fn frame (a whole operation): the store handle takes the frame deadline', async () => {
    const { connection, close } = await ownerClient(dir);
    closers.push(close);
    recorder = recordDeadlines(await loadRustArmAddon());
    const deadlineAt = Date.now() + 20_000;
    await statement(deadlineAt, () => connection.request('fn', 'importFromContent', ['notes/fn-frame', wholePage('Fn frame'), {}]));
    expect(recorder.seen).toContain(deadlineAt);
    // The optimistic transaction the operation opens begins with that deadline too, so its retry-key wait ends at it.
    expect(recorder.begins.length).toBeGreaterThan(0);
    expect(recorder.begins.every((at) => at !== undefined && at <= deadlineAt)).toBe(true);
    expect((await owner.getPage('notes/fn-frame'))?.title).toBe('Fn frame');
  });

  test('(3) a statement of a served transaction: the store handle takes the frame deadline', async () => {
    const client = await servedClient();
    recorder = recordDeadlines(await loadRustArmAddon());
    const deadlineAt = Date.now() + 20_000;
    await client.transaction(async (tx) => { await statement(deadlineAt, () => tx.putPage('notes/served-statement', page('Served statement'))); });
    expect(recorder.seen).toContain(deadlineAt);
    expect((await owner.getPage('notes/served-statement'))?.title).toBe('Served statement');
  });

  test('(4) a store method (brain.*) of a served transaction: the store handle takes the frame deadline', async () => {
    const client = await servedClient();
    recorder = recordDeadlines(await loadRustArmAddon());
    const deadlineAt = Date.now() + 20_000;
    await client.transaction(async (tx) => {
      const brain = servedBrainFor(tx) as { readSharedSkillSource(sourceId: string): Promise<unknown> } | undefined;
      expect(brain).toBeDefined();
      await statement(deadlineAt, () => brain!.readSharedSkillSource('default'));
    });
    expect(recorder.seen).toContain(deadlineAt);
  });

  test('(8) a native timeout on a store method (brain.*) of a served transaction reaches the client with its reason', async () => {
    const client = await servedClient();
    const proto = ((await loadRustArmAddon()).Brain as unknown as { prototype: Record<string, unknown> }).prototype;
    const original = proto.readSharedSkillSource;
    // The store's own error shape for a key wait that reached the call deadline (gbrain_store::error::TIMEOUT).
    proto.readSharedSkillSource = async () => { throw Object.assign(new Error('key_wait: waited for key 00ff past the call deadline'), { code: 'timeout' }); };
    let err = null as { code?: unknown; reason?: unknown } | null;
    try {
      await client.transaction(async (tx) => {
        const brain = servedBrainFor(tx) as { readSharedSkillSource(sourceId: string): Promise<unknown> };
        try { await statement(Date.now() + 20_000, () => brain.readSharedSkillSource('default')); } catch (e) { err = e as never; }
      });
    } finally { proto.readSharedSkillSource = original; }
    expect({ code: err?.code, reason: err?.reason }).toEqual({ code: 'timeout', reason: 'key_wait' });
  });

  test('(9) a multi-user transaction whose deadline is more than setTimeout\'s limit away does not end at once', async () => {
    // setTimeout turns a delay over 2^31 - 1 ms into 1 ms: the transaction's own timer must not.
    const far = Date.now() + MAX_TIMER_DELAY_MS + 60_000;
    await statement(far, () => owner.transaction(async (tx) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await tx.putPage('notes/far-deadline', page('Far deadline'));
    }));
    expect((await owner.getPage('notes/far-deadline'))?.title).toBe('Far deadline');
  });

  test('(10) an owner-socket call with a far deadline_at and an out-of-range read_deadline_at: the store handle takes a deadline the binding can hold', async () => {
    const { engine, close } = await ownerClient(dir);
    closers.push(close);
    recorder = recordDeadlines(await loadRustArmAddon());
    const far = Date.now() + MAX_TIMER_DELAY_MS + 60_000;
    await withReadDeadline(1e300, () => statement(far, () => engine.putPage('notes/far-read', page('Far read'))));
    expect(recorder.seen.length).toBeGreaterThan(0);
    // The representable 25-day deadline is kept, not dropped in favour of the read deadline.
    expect(recorder.seen.every((at) => at <= far)).toBe(true);
    expect((await owner.getPage('notes/far-read'))?.title).toBe('Far read');
  });

  /** How long after its deadline_at the waiting statement may still be answered (the store's 2 ms polls, the wire and the rollback). */
  const ANSWER_MARGIN_MS = 1_000;

  /**
   * Makes an owner transaction hold the store's key lock on the shared-publication flag: its first attempt reads the
   * flag, an activation commits the flag meanwhile, so the attempt loses on that key and the rerun begins holding it.
   * The rerun waits for `release` before it ends. A store write that reads the flag meanwhile loses on the held key and
   * queues for it.
   */
  async function holdPublicationFlag(tag: string): Promise<{ release: () => void; done: Promise<unknown> }> {
    const firstRead = gate();
    const activated = gate();
    const holds = gate();
    const release = gate();
    let attempts = 0;
    const done = owner.transaction(async (tx) => {
      attempts++;
      await rustPublicationFlag(tx);
      if (attempts === 1) { firstRead.open(); await activated.wait; } else { holds.open(); await release.wait; }
      await tx.putPage(`notes/holder-${tag}-${attempts}`, page('Holder'));
    }).then(() => attempts, (e: unknown) => e);
    await Promise.race([firstRead.wait, done.then((r) => { throw new Error(`the holder ended before it read the flag: ${String(r)}`); })]);
    await rustActivate(owner, false);
    activated.open();
    await Promise.race([holds.wait, done.then((r) => { throw new Error(`the holder ended before its rerun held the flag key: ${String(r)}`); })]);
    return { release: () => { release.open(); activated.open(); }, done };
  }

  /** A pack write for `sourceId` (a source with a local path, so activation has a root). */
  async function packFor(sourceId: string) {
    const incarnation = (await owner.readSourceMembership(sourceId))!.incarnation;
    return { sourceId, incarnation, packId: 'pack', revision: 'e0000000-0000-4000-8000-00000000000b', manifest: { name: 'pack' }, manifestHash: 'h' };
  }

  /** How long the holder keeps the key after the write's deadline_at (the write must have answered by then). */
  const HOLD_PAST_DEADLINE_MS = 1_500;

  test('(11) a served store write outside a transaction (servedBrainCall) that waits on a held key ends at its deadline_at; nothing commits', async () => {
    await createSource(owner, 'rust', 'skills-b', {}, dir);
    const pack = await packFor('skills-b');
    const client = await servedClient();
    const holder = await holdPublicationFlag('b');
    const brain = servedBrainFor(client) as { writeSharedSkillPack(w: unknown): Promise<unknown> };
    const deadlineAt = Date.now() + 500;
    let err = null as { code?: unknown; reason?: unknown } | null;
    const write = statement(deadlineAt, () => brain.writeSharedSkillPack(pack)).catch((e: unknown) => { err = e as never; });
    await new Promise((resolve) => setTimeout(resolve, deadlineAt + HOLD_PAST_DEADLINE_MS - Date.now()));
    holder.release();
    await holder.done;
    await write;
    // Give a write still queued for the key the time to commit once the holder let go.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    // The client's own timer and the owner's key_wait answer both fall at deadline_at, so either may reach the caller.
    expect({ answered: err?.code === 'timeout' || err?.code === 'owner_unavailable', packAfterDeadline: (await rustPack(owner, pack.sourceId, pack.incarnation)) ?? null })
      .toEqual({ answered: true, packAfterDeadline: null });
  }, 30_000);

  test('(12) an owner store write outside a transaction (rust-publication call) that waits on a held key ends at the caller\'s deadline; nothing commits', async () => {
    await createSource(owner, 'rust', 'skills-c', {}, dir);
    const pack = await packFor('skills-c');
    const holder = await holdPublicationFlag('c');
    const deadlineAt = Date.now() + 500;
    let answeredAt = 0;
    let err = null as { code?: unknown; reason?: unknown } | null;
    const write = withNativeCallDeadline(deadlineAt, () => statement(deadlineAt, () => rustWritePack(owner, pack)))
      .catch((e: unknown) => { err = e as never; }).finally(() => { answeredAt = Date.now(); });
    await new Promise((resolve) => setTimeout(resolve, deadlineAt + HOLD_PAST_DEADLINE_MS - Date.now()));
    const answeredBeforeRelease = answeredAt !== 0;
    holder.release();
    await holder.done;
    await write;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect({ code: err?.code, reason: err?.reason, answeredBeforeRelease, packAfterDeadline: (await rustPack(owner, pack.sourceId, pack.incarnation)) ?? null })
      .toEqual({ code: 'timeout', reason: 'key_wait', answeredBeforeRelease: true, packAfterDeadline: null });
    expect(answeredAt - deadlineAt).toBeLessThanOrEqual(ANSWER_MARGIN_MS);
  }, 30_000);

  test('(13) the activation an owner runs outside a transaction (skill-activation rustActivate) runs on a store handle with the caller\'s deadline', async () => {
    recorder = recordDeadlines(await loadRustArmAddon());
    const deadlineAt = Date.now() + 20_000;
    await withNativeCallDeadline(deadlineAt, () => rustActivate(owner, true));
    expect(recorder.seen).toContain(deadlineAt);
  });


  /**
   * Makes an owner transaction hold the store's key lock on the page `slug`: its first attempt reads the page, a write
   * of the page commits meanwhile, so the attempt loses on that key and the rerun begins holding it (the store locks a
   * lost conflict's keys for the rerun). The rerun waits for `release`, then writes the page. A call that reads the page
   * meanwhile loses on the held key and queues for it.
   */
  async function holdPageKey(slug: string): Promise<{ release: () => void; done: Promise<unknown> }> {
    await owner.putPage(slug, page('Before'));
    const firstRead = gate();
    const bumped = gate();
    const holds = gate();
    const release = gate();
    let attempts = 0;
    const done = owner.transaction(async (tx) => {
      attempts++;
      await tx.getPage(slug);
      if (attempts === 1) { firstRead.open(); await bumped.wait; } else { holds.open(); await release.wait; }
      await tx.putPage(slug, page('Holder kept'));
    }).then(() => null, (e: unknown) => e);
    const ended = (what: string) => done.then((r) => { throw new Error(`the holder ended before ${what}: ${String(r)}`); });
    await Promise.race([firstRead.wait, ended('it read the page')]);
    await owner.putPage(slug, page('Bumped'));
    bumped.open();
    await Promise.race([holds.wait, ended('its rerun held the page key')]);
    return { release: () => { release.open(); bumped.open(); }, done };
  }

  test('(14) an owner-socket call whose native write waits on a held page key past deadline_at gets the native timeout key_wait, not the owner timer\'s outcome_unknown; nothing is saved', async () => {
    const { engine, close } = await ownerClient(dir);
    closers.push(close);
    const slug = 'notes/grace-held';
    const holder = await holdPageKey(slug);
    // What the native call itself answered (the owner dispatches `putPage` to this engine method). Its answer is handed
    // on NATIVE_LAG_MS late: the store's key wait ends at the same deadline_at as the owner's timer, so which one comes
    // first is a race; the lag stands in for the store's polls and the rollback, and makes the race come out one way.
    const NATIVE_LAG_MS = 100;
    const original = owner.putPage;
    let native = null as { code?: unknown; reason?: unknown } | 'ok' | null;
    owner.putPage = function (this: RustEngine, ...args: unknown[]) {
      return (original as (...a: unknown[]) => Promise<unknown>).apply(this, args)
        .then((v) => { native = 'ok'; return v; }, async (e: unknown) => { native = e as never; await new Promise((resolve) => setTimeout(resolve, NATIVE_LAG_MS)); throw e; });
    } as typeof owner.putPage;
    const deadlineAt = Date.now() + 500;
    let err = null as { code?: unknown; reason?: unknown } | null;
    let answeredAt = 0;
    try {
      await statement(deadlineAt, () => engine.putPage(slug, page('Client wrote'))).catch((e: unknown) => { err = e as never; });
      answeredAt = Date.now();
      // The native answer reaches the owner by the deadline plus the store's polls (the holder still holds the key).
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadlineAt + ANSWER_MARGIN_MS - Date.now())));
    } finally {
      owner.putPage = original;
      holder.release();
    }
    expect(await holder.done).toBeNull();
    const nativeAnswer = native === 'ok' || native === null ? native : { code: native.code, reason: native.reason };
    expect({ code: err?.code, reason: err?.reason, nativeAnswer, saved: (await owner.getPage(slug))?.title })
      .toEqual({ code: 'timeout', reason: 'key_wait', nativeAnswer: { code: 'timeout', reason: 'key_wait' }, saved: 'Holder kept' });
    expect(answeredAt - deadlineAt).toBeLessThanOrEqual(ANSWER_MARGIN_MS);
  }, 30_000);

  test('(15) a commit the store already took that settles past the grace ends outcome_unknown; the next read shows the write fully saved or fully absent, never half', async () => {
    const { engine, connection, close } = await ownerClient(dir);
    closers.push(close);
    const slug = 'notes/grace-taken';
    const proto = ((await loadRustArmAddon()).Brain as unknown as { prototype: { commitTransaction(): Promise<unknown> } }).prototype;
    const original = proto.commitTransaction;
    let committedAt = 0;
    // The store takes the commit, then its answer comes back past the owner's grace (the gap this pins).
    proto.commitTransaction = async function (this: unknown) {
      const position = await original.call(this);
      committedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadlineAt + OWNER_NATIVE_ANSWER_GRACE_MS + 500 - Date.now())));
      return position;
    };
    // Far enough for the import to reach its commit before the deadline.
    const deadlineAt = Date.now() + 3_000;
    let err = null as { code?: unknown; reason?: unknown } | null;
    let answeredAt = 0;
    let committedAtAnswer = false;
    try {
      await statement(deadlineAt, () => connection.request('fn', 'importFromContent',
        [slug, '---\ntitle: Grace taken\ntype: note\ntags: [grace-tag]\n---\nCommitted before the deadline, answered after the grace.\n', {}]))
        .catch((e: unknown) => { answeredAt = Date.now(); committedAtAnswer = committedAt > 0; err = e as never; });
    } finally { proto.commitTransaction = original; }
    // The owner holds a read that would confirm the write until the write has settled, so this read is final.
    const parts = [(await engine.getPage(slug)) !== null, (await engine.getChunks(slug)).length > 0, (await engine.getTags(slug)).includes('grace-tag')];
    expect({ code: err?.code, reason: err?.reason, committedAtAnswer, committedBeforeDeadline: committedAt > 0 && committedAt < deadlineAt })
      .toEqual({ code: 'owner_unavailable', reason: 'outcome_unknown', committedAtAnswer: true, committedBeforeDeadline: true });
    // The owner's grace timer answered (not at deadline_at, and not the client's own give-up CLIENT_DEADLINE_GRACE_MS later).
    expect(answeredAt - deadlineAt).toBeGreaterThanOrEqual(OWNER_NATIVE_ANSWER_GRACE_MS - 50);
    expect(answeredAt - deadlineAt).toBeLessThan(CLIENT_DEADLINE_GRACE_MS - 300);
    expect(parts.every((part) => part === parts[0])).toBe(true);
    expect(parts).toEqual([true, true, true]);
  }, 30_000);

  test('(6) a served-transaction statement waiting on a key a younger transaction holds ends timeout key_wait at its deadline; no rerun, nothing kept', async () => {
    const client = await servedClient();
    const key = { sourceId: 'default', slug: 'notes/held' };
    const olderOpen = gate();
    const youngerHolds = gate();
    const release = gate();
    let runs = 0;
    let deadlineAt = 0;
    let answeredAt = 0;
    const older = client.transaction(async (tx) => {
      runs++;
      await tx.putPage('notes/older-wrote', page('Older wrote'));
      olderOpen.open();
      await youngerHolds.wait;
      deadlineAt = Date.now() + 500;
      try {
        await statement(deadlineAt, () => tx.lockPageKeys([key]));
      } finally { answeredAt = Date.now(); }
    }).then(() => null, (e: unknown) => e as { code?: unknown; reason?: unknown; message?: string });
    let younger: Promise<void> = Promise.resolve();
    let err: { code?: unknown; reason?: unknown; message?: string } | null;
    let settled: PromiseSettledResult<unknown>[] | 'cleanup_hung' = 'cleanup_hung';
    try {
      // Each step waits for its gate or for the transaction that should open it to end first (a setup failure).
      await Promise.race([olderOpen.wait, older.then((r) => { throw new Error(`the older transaction ended before it wrote: ${r?.message ?? 'no error'}`); })]);
      younger = owner.transaction(async (tx) => {
        await tx.lockPageKeys([key]);
        await tx.putPage('notes/held', page('Younger held'));
        youngerHolds.open();
        await release.wait;
      });
      await Promise.race([youngerHolds.wait, younger.then(() => { throw new Error('the younger transaction ended before it held the key'); })]);
      err = await Promise.race([older, new Promise<{ code: string; reason: string }>((resolve) => setTimeout(() => resolve({ code: 'test_hung', reason: 'none' }), 10_000))]);
    } finally {
      // Let both transactions end whatever happened, and wait for them (bounded) so none outlives the test.
      release.open(); youngerHolds.open(); olderOpen.open();
      settled = await Promise.race([Promise.allSettled([older, younger]), new Promise<'cleanup_hung'>((resolve) => setTimeout(() => resolve('cleanup_hung'), 10_000))]);
    }
    // Both transactions ended within the bound, and the younger one committed (its error, if any, is shown).
    expect(settled === 'cleanup_hung' ? 'cleanup_hung' : settled[1]).toEqual({ status: 'fulfilled', value: undefined });
    expect({ code: err?.code, reason: err?.reason, runs }).toEqual({ code: 'timeout', reason: 'key_wait', runs: 1 });
    // Answered by its deadline plus the margin, not when the holder let go (the guard above: 10 s).
    expect(answeredAt - deadlineAt).toBeGreaterThanOrEqual(-50);
    expect(answeredAt - deadlineAt).toBeLessThanOrEqual(ANSWER_MARGIN_MS);
    expect(await owner.getPage('notes/older-wrote')).toBeNull();
    expect((await owner.getPage('notes/held'))?.title).toBe('Younger held');
  }, 30_000);
});

describeAddon('a single-user owner installs no store deadline', () => {
  let dir = '';
  let owner: RustEngine;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-native-deadline-single-'));
    owner = await openOwner(dir, false);
  }, 120_000);

  afterAll(async () => {
    await owner?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    restoreEnv();
  });

  test('(5) an owner-socket call frame with deadline_at: the store handle takes no deadline', async () => {
    expect(owner.multiuser).toBe(false);
    const { engine, close } = await ownerClient(dir);
    try {
      recorder = recordDeadlines(await loadRustArmAddon());
      await statement(Date.now() + 20_000, () => engine.putPage('notes/single-user', page('Single user')));
      expect(recorder.seen).toEqual([]);
      expect((await owner.getPage('notes/single-user'))?.title).toBe('Single user');
    } finally { close(); }
  });

  test('(7) an in-process transaction statement under a statement deadline: the store handle takes no deadline', async () => {
    recorder = recordDeadlines(await loadRustArmAddon());
    await owner.transaction(async (tx) => {
      await statement(Date.now() + 20_000, () => tx.lockPageKeys([{ sourceId: 'default', slug: 'notes/single-locked' }]));
      await statement(Date.now() + 20_000, () => tx.putPage('notes/single-locked', page('Single locked')));
    });
    expect(recorder.seen).toEqual([]);
    expect((await owner.getPage('notes/single-locked'))?.title).toBe('Single locked');
  });
});

describe('native-call-deadline: one call\'s wire deadline', () => {
  test('nesting keeps the earlier deadline; none or a non-finite one sets nothing; it ends with the call', async () => {
    expect(nativeCallDeadline()).toBeUndefined();
    expect(await withNativeCallDeadline(2_000, () => withNativeCallDeadline(1_000, async () => nativeCallDeadline()))).toBe(1_000);
    expect(await withNativeCallDeadline(1_000, () => withNativeCallDeadline(2_000, async () => nativeCallDeadline()))).toBe(1_000);
    expect(withNativeCallDeadline(undefined, () => nativeCallDeadline())).toBeUndefined();
    expect(withNativeCallDeadline(Number.NaN, () => nativeCallDeadline())).toBeUndefined();
    expect(await withNativeCallDeadline(1_000, async () => { await new Promise((r) => setTimeout(r, 1)); return nativeCallDeadline(); })).toBe(1_000);
    expect(nativeCallDeadline()).toBeUndefined();
  });

  test('a wire deadline past setTimeout\'s limit is kept; the deadline the binding gets is capped at its horizon', () => {
    const far = Date.now() + MAX_TIMER_DELAY_MS + 60_000;
    expect(withNativeCallDeadline(far, () => nativeCallDeadline())).toBe(far);
    expect(nativeDeadlineAt(far)).toBe(far);
    expect(nativeDeadlineAt(undefined)).toBeUndefined();
    const capped = nativeDeadlineAt(1e300)!;
    expect(capped).toBeLessThanOrEqual(Date.now() + NATIVE_DEADLINE_HORIZON_MS);
    expect(capped).toBeGreaterThan(Date.now() + NATIVE_DEADLINE_HORIZON_MS - 1_000);
  });

  test('a transaction keeps its configured budget when the client\'s deadline is later, and takes the client\'s when it is earlier', () => {
    const before = process.env.GBRAIN_RUST_TXN_DEADLINE_MS;
    process.env.GBRAIN_RUST_TXN_DEADLINE_MS = '1000';
    try {
      const start = Date.now();
      const later = withNativeCallDeadline(start + 60_000, () => transactionDeadlineAt());
      expect(later).toBeDefined();
      expect(later!).toBeLessThanOrEqual(Date.now() + 1_000);
      expect(later!).toBeGreaterThanOrEqual(start + 1_000);
      const earlier = start + 200;
      expect(withNativeCallDeadline(earlier, () => transactionDeadlineAt())).toBe(earlier);
    } finally {
      if (before === undefined) delete process.env.GBRAIN_RUST_TXN_DEADLINE_MS; else process.env.GBRAIN_RUST_TXN_DEADLINE_MS = before;
    }
  });
});
