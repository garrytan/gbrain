/**
 * Master blocker M11 (review G2 of slice g4): a guarded remote read on an ordinary served frame reads its access check
 * and its answer from one snapshot of the Rust store.
 *
 * Before: the guard (served/remote-member-policy.ts) read the caller's access, then the member opened a fresh snapshot,
 * so a commit that hid a page in between was still read once ("A guarded remote read checks access and then reads a
 * newer snapshot, so a page hidden in between can still be read once.").
 *
 * 1. Protects (ordinary call frame, multi-user mode on by the brain's own config row; no environment change):
 *    - a commit that changes a page's title and hides it from the caller, made after the guard read and before the member
 *      read, is not in the answer: the member reads the snapshot the guard read;
 *    - that commit lands while the read is open, so the read holds no store writer;
 *    - the guard and the member run once on a transaction handle (no rerun), which refuses a write
 *      (SQLSTATE `25006`, read_only_sql_transaction), and the read leaves no row and no change of the brain's commit position;
 *    - the other guarded reads (a page-id read, a source-scoped page read) run on a transaction handle too;
 *    - the usage stamp (a side write, OWNER_IPC_REMOTE_SIDE_WRITES) still runs on the engine, outside the read-only snapshot;
 *    - a member that fails with `write_conflict` inside the snapshot read runs once, and the caller gets that failure;
 *    - a read of a key that another transaction holds on its run again (retry keys) answers `write_conflict` at once, runs
 *      once and does not wait in that key's line (a loss: before M11 such a read did not look at key locks).
 *    - a cancel that lands after the snapshot read answered ends the call cancelled (`withRollbackOnly`), not answered.
 * 2. Fails on: a guard and a member that read different snapshots; a read that writes, reruns or holds the writer; a
 *    guarded read on an ordinary frame that runs on the engine itself; a side write moved into the read-only snapshot; a
 *    snapshot read that runs again after a conflict (it then waits for the held key).
 *    A commit in place of the rollback is not seen: a read-only transaction has nothing to commit.
 * 3. Multi-user mode off (Ember's ruling EMBER-L3-M11-A:2355-PST, item 4): no non-owner remote caller reaches a guarded
 *    read. The served wire does not start (serve-listen.ts startRustListen), the owner starts with no served options
 *    (servedServerOptionsFor), a principal session refuses (principal-session.ts openPrincipalSession), and a socket
 *    client marks no frame remote (remote-check.ts remoteFrameMark), so the owner runs it as its own call.
 * Seam: none below the engine (a real owner, a real v3 listener, a real served client). The page is hidden from inside
 * the member's own call, on the owner engine, outside the call's async context, so the commit is a separate writer.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { servedServerOptionsFor, startRustListen } from '../src/core/rust-engine/served/serve-listen.ts';
import { storePositionReader } from '../src/core/rust-engine/served/positions.ts';
import { __aliasPolicyEngineCountForTests } from '../src/core/search/private-visibility.ts';
import { registerManagedOperation } from '../src/core/persistence/managed-operations.ts';
import { withRollbackOnly } from '../src/core/rust-engine/optimistic-transaction.ts';
import { openPrincipalSession } from '../src/core/rust-engine/principal-session.ts';
import { ownerHelloCapabilities, remoteFrameMark } from '../src/core/rust-engine/owner-ipc/remote-check.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { createRustMember, loadRustArmAddon, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const TOKEN = 'm11-owner-token';
const ALICE = 'alice-example';
const CAROL = 'carol-example';
const DANA = 'dana-member';
const PAGE = (title: string, readers: string[]) => ({ type: 'note', title, compiled_truth: `${title}.`, timeline: '', frontmatter: { readable_by: readers } }) as never;
/** Runs `fn` in the test's own async context: no served call, no transaction, no remote caller. */
const outside = AsyncLocalStorage.snapshot();

type Conn = { request(kind: 'call', member: string, args: unknown[]): Promise<unknown> };
type Outcome = { code: string; reason?: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: e.code ?? String(e.message), reason: e.reason, value: null }));
type Hooked = Record<string, (...args: unknown[]) => Promise<unknown>>;
/** What one run of a hooked member saw: whether it ran on a transaction handle, and what a write there answered. */
type Seen = { onTransaction: boolean; write?: string };

describeAddon('M11: a guarded remote read on an ordinary frame reads one snapshot', () => {
  let dir = '';
  let owner: RustEngine;
  let listener: ServedListener;
  let client: RustEngine;
  let alice: MemberClaim;
  const identity: Record<string, string[]> = {};
  const asCaller = <T,>(fn: () => Promise<T>, claim: MemberClaim) =>
    withRemoteCaller(true, () => withCallerAccess({ identity: identity[claim.clientId] ?? [], audience: null, audienceIdentities: [] } as never, () => withMemberClaim(claim, fn)));
  const frame = (member: string, args: unknown[]) => asCaller(() => settle((servedConnectionOf(client) as unknown as Conn).request('call', member, args)), alice);
  const pageId = async (slug: string) => Number((await owner.getPage(slug))!.id);
  /** Replaces `member` on the owner for one call: `before` runs first, on the handle the member runs on. */
  const hook = (member: string, before: (self: Record<string, unknown>) => Promise<void>) => {
    const engine = owner as unknown as Hooked;
    const original = engine[member]!;
    const seen: Seen[] = [];
    engine[member] = async function (this: Record<string, unknown>, ...args: unknown[]) {
      seen.push({ onTransaction: this._txScope != null });
      await before(this);
      return original.apply(this, args);
    };
    return { seen, restore: () => { delete engine[member]; } };
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-m11-'));
    const seed = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir });
    await seed.connect({ engine: 'rust', database_path: dir } as never);
    await seed.setConfig(RUST_MULTIUSER_CONFIG_KEY, 'true');
    await seed.disconnect();
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    expect(owner.multiuser).toBe(true);
    expect(owner.kind).toBe('rust');
    await createRustMember(owner, { id: ALICE, email: 'alice@example.test' });
    for (const id of [CAROL, DANA]) await createRustMember(owner, { id, email: `${id}@example.test` });
    await owner.setConfig('access.owner_member', DANA);
    const insertToken = (owner as unknown as { insertAccessToken(row: unknown): Promise<{ id: string }> }).insertAccessToken.bind(owner);
    const token = (await insertToken({ name: 'm11-token-alice', token_hash: 'm11-hash-alice', scopes: ['read'], permissions: {}, member_id: ALICE })).id;
    identity[token] = [`member:${ALICE}`];
    alice = { clientId: token, sourceId: 'default', allowedSources: ['default'] };
    await owner.putPage('notes/m11-open', PAGE('M11 open title', [`member:${ALICE}`]), { sourceId: 'default' });
    await owner.putPage('notes/m11-dates', PAGE('M11 dates', [`member:${ALICE}`]), { sourceId: 'default' });
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('a page hidden between the guard read and the member read is not read: the member reads the guard\'s snapshot', async () => {
    const id = await pageId('notes/m11-open');
    expect(await frame('readPageTitlesById', [[id]])).toEqual({ code: 'ok', reason: undefined, value: [{ id, title: 'M11 open title' }] });
    // One commit, made after the guard has admitted the page and before the member reads: a new title, readable by carol alone.
    const { seen, restore } = hook('readPageTitlesById', async () => {
      await outside(() => owner.putPage('notes/m11-open', PAGE('M11 hidden title', [`member:${CAROL}`]), { sourceId: 'default' }));
    });
    let out: Outcome;
    try { out = await frame('readPageTitlesById', [[id]]); } finally { restore(); }
    // The commit landed while the read was open (no writer held): in process the page has its new title now.
    expect(await owner.readPageTitlesById([id])).toEqual([{ id, title: 'M11 hidden title' }]);
    // The answer is the one the access check was made on, never the title the caller may not read.
    expect({ seen, out }).toEqual({ seen: [{ onTransaction: true }], out: { code: 'ok', reason: undefined, value: [{ id, title: 'M11 open title' }] } });
    // The next read sees the page hidden and is refused.
    expect(await frame('readPageTitlesById', [[id]])).toMatchObject({ code: 'permission_denied', reason: 'read_out_of_scope' });
  });

  test('the snapshot read refuses a write, runs once, and leaves no row and no change of the commit position', async () => {
    await owner.putPage('notes/m11-open', PAGE('M11 open title', [`member:${ALICE}`]), { sourceId: 'default' });
    const id = await pageId('notes/m11-open');
    const position = storePositionReader(owner);
    const before = await position();
    expect(before).not.toBeNull();
    const { seen, restore } = hook('readPageTitlesById', async (self) => {
      // A write on the handle the member runs on: the snapshot read refuses it, and nothing of it is kept.
      const wrote = await settle((self.setConfig as (k: string, v: string) => Promise<unknown>).call(self, 'm11.probe', 'written'));
      seen[seen.length - 1]!.write = wrote.code;
    });
    let out: Outcome;
    try { out = await frame('readPageTitlesById', [[id]]); } finally { restore(); }
    expect({ seen, out: out.value }).toEqual({ seen: [{ onTransaction: true, write: '25006' }], out: [{ id, title: 'M11 open title' }] });
    expect(await owner.getConfig('m11.probe')).toBeNull();
    expect(await position()).toEqual(before);
  });

  test('the other guarded reads on an ordinary frame run on a transaction handle too', async () => {
    const dates = await pageId('notes/m11-dates');
    const calls: Array<[string, unknown[]]> = [
      ['readPageDateFieldsByIds', [[dates]]],
      ['getPage', ['notes/m11-dates', { sourceId: 'default' }]],
    ];
    const ran: Record<string, unknown> = {};
    for (const [member, args] of calls) {
      const { seen, restore } = hook(member, async () => undefined);
      let out: Outcome;
      try { out = await frame(member, args); } finally { restore(); }
      ran[member] = { code: out.code, seen };
    }
    expect(ran).toEqual({
      readPageDateFieldsByIds: { code: 'ok', seen: [{ onTransaction: true }] },
      getPage: { code: 'ok', seen: [{ onTransaction: true }] },
    });
  });

  test('the usage stamp, a side write, keeps its own write: it runs on the engine, not in the snapshot read', async () => {
    const id = await pageId('notes/m11-dates');
    const { seen, restore } = hook('bumpPageRetrievals', async () => undefined);
    let out: Outcome;
    try { out = await frame('bumpPageRetrievals', [[id]]); } finally { restore(); }
    expect({ code: out.code, seen }).toEqual({ code: 'ok', seen: [{ onTransaction: false }] });
  });

  test('a read that meets a key another transaction holds on its run again answers write_conflict at once and runs once', async () => {
    const slug = 'notes/m11-held';
    await owner.putPage(slug, PAGE('M11 held', [`member:${ALICE}`]), { sourceId: 'default' });
    const gate = () => { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { open, wait }; };
    const read = gate(); const go = gate(); const rerun = gate(); const finish = gate();
    let runs = 0;
    // B reads the page, loses its commit on it to a write outside, and runs again holding the key it lost on.
    const b = outside(() => owner.transaction(async (tx) => {
      runs++;
      await tx.getPage(slug, { sourceId: 'default' });
      if (runs === 1) { read.open(); await go.wait; } else { rerun.open(); await finish.wait; }
      await tx.putPage(slug, PAGE('M11 held by B', [`member:${ALICE}`]), { sourceId: 'default' });
    }));
    let out: Outcome | 'waited' = 'waited';
    let seen: Seen[] = [];
    try {
      await read.wait;
      await outside(() => owner.putPage(slug, PAGE('M11 held outside', [`member:${ALICE}`]), { sourceId: 'default' }));
      go.open();
      await rerun.wait;
      const hooked = hook('getPage', async () => undefined);
      seen = hooked.seen;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        out = await Promise.race([
          frame('getPage', [slug, { sourceId: 'default' }]),
          new Promise<'waited'>((resolve) => { timer = setTimeout(() => resolve('waited'), 3000); }),
        ]);
      } finally { clearTimeout(timer); hooked.restore(); }
    } finally { go.open(); finish.open(); await b; }
    expect(runs).toBe(2);
    // The read does not wait in B's line and is not run again: the conflict is its answer, and the caller may retry.
    expect({ seen, out }).toMatchObject({ seen: [{ onTransaction: true }], out: { code: 'write_conflict' } });
    expect((await frame('getPage', [slug, { sourceId: 'default' }]) as Outcome & { value: { title: string } }).value.title).toBe('M11 held by B');
  });

  test('repeated snapshot reads do not retain their transaction handles in the privacy registry', async () => {
    await frame('getPage', ['notes/m11-dates', { sourceId: 'default' }]);
    const before = __aliasPolicyEngineCountForTests();
    for (let i = 0; i < 12; i++) {
      expect((await frame('getPage', ['notes/m11-dates', { sourceId: 'default' }])).code).toBe('ok');
    }
    expect(__aliasPolicyEngineCountForTests()).toBe(before);
  });

  test('an internal snapshot read ignores an unrelated lost managed lease but a write transaction still refuses', async () => {
    const unregister = registerManagedOperation(owner, {
      hostFence: null, tokens: [], lost: true, lostReason: 'expired', released: false,
    });
    try {
      expect((await frame('getPage', ['notes/m11-dates', { sourceId: 'default' }])).code).toBe('ok');
      const code = await owner.transaction(async () => 'wrong').then(() => 'ok', (e: { code?: string }) => e.code);
      expect(code).toBe('lease_lost');
    } finally { unregister(); }
  });

  test('a cancel that lands after the snapshot read answered ends it cancelled, with no answer and nothing written', async () => {
    const controller = new AbortController();
    let runs = 0;
    const err = await outside(() => owner.transaction(async (tx) => {
      runs++;
      await tx.setConfig('m11.cancelled', 'x').catch(() => undefined);
      const page = await tx.getPage('notes/m11-dates', { sourceId: 'default' });
      controller.abort();
      return page;
    }, withRollbackOnly({ signal: controller.signal }))).then(() => null, (e: { name?: string }) => e);
    expect({ runs, name: err?.name, written: await owner.getConfig('m11.cancelled') }).toEqual({ runs: 1, name: 'AbortError', written: null });
  });

  test('a member that fails with a write conflict in the snapshot read runs once, and the caller gets its failure', async () => {
    const id = await pageId('notes/m11-dates');
    const { seen, restore } = hook('readPageDateFieldsByIds', async () => {
      throw Object.assign(new Error('write conflict on key 00'), { code: 'write_conflict' });
    });
    let out: Outcome;
    try { out = await frame('readPageDateFieldsByIds', [[id]]); } finally { restore(); }
    expect({ code: out.code, seen }).toEqual({ code: 'write_conflict', seen: [{ onTransaction: true }] });
  });
});

if (HAVE_ADDON && process.env.GBRAIN_TEST_M11_MODE_OFF !== '1') {
  test('M11: prove the mode-off routes in a process with the environment switch off', async () => {
    const child = Bun.spawn([process.execPath, 'test', import.meta.path, '-t', 'M11: with multi-user mode off'], {
      env: { ...process.env, GBRAIN_RUST_MULTIUSER: '0', GBRAIN_TEST_M11_MODE_OFF: '1' },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ code, output: code === 0 ? '' : stdout + stderr }).toEqual({ code: 0, output: '' });
    expect(stderr).toContain('1 pass');
  }, 120_000);
}

const describeModeOff = HAVE_ADDON && process.env.GBRAIN_TEST_M11_MODE_OFF === '1' ? describe : describe.skip;
describeModeOff('M11: with multi-user mode off no non-owner remote caller reaches a guarded read', () => {
  let dir = '';
  let owner: RustEngine;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-m11-off-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);
  afterAll(async () => {
    await owner?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('the served wire does not start, a principal session refuses, and a socket client marks no frame remote', async () => {
    expect(owner.multiuser).toBe(false);
    const store = (owner as unknown as { openStoreIfOpen(m: string): object | null }).openStoreIfOpen('m11');
    expect(store).not.toBeNull();
    const listen = await startRustListen(owner, ['--rust-listen', '127.0.0.1:0'], () => undefined)
      .then(() => ({ code: 'ok', reason: undefined, message: '' }), (e: { code?: string; reason?: string; message?: string }) => ({ code: e.code, reason: e.reason, message: String(e.message) }));
    const refusal = await openPrincipalSession(store as never, 'm11-any-bearer').then(() => null, (e: { code?: string; detail?: string }) => e);
    const session = { code: refusal?.code ?? 'ok' };
    expect({
      listen: [listen.code, listen.reason, listen.message.includes('needs multi-user Rust, which is off')],
      servedOptions: servedServerOptionsFor(owner, store),
      session: session.code,
      sessionDetail: refusal?.detail,
      mark: remoteFrameMark(true, ownerHelloCapabilities(owner, [])),
    }).toEqual({ listen: ['engine_capability_missing', 'served', true], servedOptions: undefined, session: 'permission_denied', sessionDetail: 'reason=multiuser_off', mark: {} });
  });
});
