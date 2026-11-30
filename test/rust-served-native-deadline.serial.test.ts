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
 *    call frame and fn frame, a statement of a served transaction, and a store method (`brain.*`) of a served
 *    transaction; a served-transaction statement that waits for a page key a younger transaction holds is answered
 *    `timeout` reason `key_wait` by its deadline (plus a stated margin), its callback does not run again, and nothing
 *    of it commits. In single-user mode no store handle takes a deadline (owner socket and in process).
 * 2. Fails on: an owner that sets only its reply timer from `deadline_at` (the store handle never takes the deadline);
 *    served `brain.*` methods that use the transaction's store with no deadline; a page-key wait (the store's single-flight
 *    table) that reads only the transaction's deadline, so the served statement waits until the holder lets go.
 * 3. Existing coverage: rust-engine-multiuser-transactions.serial.test.ts checks the in-process statement deadline;
 *    rust-served-wire.test.ts and rust-served-review.test.ts check the owner's reply timer against fakes.
 * 4. Seam: none below the engine: a real owner, its owner socket, a real listener and real served clients. The store
 *    handle's `withDeadline` is wrapped to record the deadlines it is given, and calls the real one.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import type { RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { ownerSocketPath } from '../src/core/rust-engine/owner-ipc/protocol.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedBrainFor } from '../src/core/rust-engine/served/store-returning.ts';
import { withStatementDeadline } from '../src/core/statement-deadline.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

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

/** Records every deadline a store handle is given (the real `withDeadline` still runs). */
function recordDeadlines(addon: RustAddon): { seen: number[]; restore: () => void } {
  const proto = (addon.Brain as unknown as { prototype: { withDeadline(at: number): unknown } }).prototype;
  const original = proto.withDeadline;
  const seen: number[] = [];
  proto.withDeadline = function (this: unknown, at: number) { seen.push(at); return original.call(this, at); };
  return { seen, restore: () => { proto.withDeadline = original; } };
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

let recorder: { seen: number[]; restore: () => void } | null = null;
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
  });

  test('(2) an owner-socket fn frame (a whole operation): the store handle takes the frame deadline', async () => {
    const { connection, close } = await ownerClient(dir);
    closers.push(close);
    recorder = recordDeadlines(await loadRustArmAddon());
    const deadlineAt = Date.now() + 20_000;
    await statement(deadlineAt, () => connection.request('fn', 'importFromContent', ['notes/fn-frame', wholePage('Fn frame'), {}]));
    expect(recorder.seen).toContain(deadlineAt);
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

  /** How long after its deadline_at the waiting statement may still be answered (the store's 2 ms polls, the wire and the rollback). */
  const ANSWER_MARGIN_MS = 1_000;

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
    await olderOpen.wait;
    const younger = owner.transaction(async (tx) => {
      await tx.lockPageKeys([key]);
      await tx.putPage('notes/held', page('Younger held'));
      youngerHolds.open();
      await release.wait;
    });
    let err: { code?: unknown; reason?: unknown; message?: string } | null;
    try {
      err = await Promise.race([older, new Promise<{ code: string; reason: string }>((resolve) => setTimeout(() => resolve({ code: 'test_hung', reason: 'none' }), 10_000))]);
    } finally { release.open(); }
    await younger;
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
