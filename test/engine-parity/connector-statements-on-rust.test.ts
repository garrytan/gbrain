/**
 * Engine parity: the managed connector sync's start-up and sweep statements on a Rust brain (row 70, slices S1 to S4).
 *
 * Every case lifts the `managed_persistence` hold on its own Rust test engine (rust-managed.ts `liftManagedHold`), then runs
 * the named statements a connector sync sends while it starts and loads (src/core/engine-sql/managed-connector-statements.ts)
 * through the callers that send them: connector-state.ts (the state row and its lease-guarded upsert), git-door.ts
 * `sourceCanonicalGit`, and `syncRows` for the reads of connector-sync.ts `beginConnectorSync` / `load`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each statement answers the same rows on PGLite, Postgres and the Rust store (single-host and multi-user): the
 *    source row, the lease of a live cycle lock (none for another token, another fence or a released lock), the page-purge
 *    probe, the managed-connector checkpoints and retry pointers of the run's keys, a pending request within its source
 *    incarnation, the strict-source probe (also inside a transaction, after a config change in that transaction), and the
 *    state upsert, which writes without a lease or under the held lease and writes nothing under a lost one. The sweep's
 *    reads answer the same on a claimed checkout: the retry blocker (the oldest open or retained request of the source or
 *    its worktree), the retained publication (never the run's own running rows), the receipts by row id, the withdrawal
 *    mirror probe (an unsettled mirror that names the page or no page) and the held receipts that ended without committing
 *    and hold no recovery; a consumed retry approval overwrites its pointer. The publication's checkpoint save reads the same:
 *    the committed page receipts of the source incarnation (never a queued one, another source's or an older incarnation's)
 *    and the managed-connector cursor held for the save (inside the transaction it sees the transaction's own save; a
 *    rolled-back save leaves the old cursor). The item holds' statements answer the same: the host that owns the source's
 *    worktree, a held item's failed receipt (the retry pointer is written once, for a failed receipt with a checkpoint key
 *    only), and the hold retry request (keys as sent, then the sorted distinct union; cleared keys go, an empty request goes).
 *  - Regression: these reads and writes went through `executeRaw`, which the Rust engine refuses, so no managed connector
 *    sync could start on a Rust brain (row 70 of MANAGED_RUST_LOSSES).
 *  - Why existing coverage misses it: the connector suites run PGLite and Postgres only, and the managed sync parity cases
 *    (managed-sync-on-rust.test.ts) run a Git sync, which sends none of these statements.
 *  - Seam: real engines; the per-call view is the connector's own (connector-sync.ts `connectorCallView`); no fault hooks.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect } from 'bun:test';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { liftManagedHold } from './rust-managed.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { tryAcquireDbLock } from '../../src/core/db-lock.ts';
import { SYNC_STATEMENTS, syncRows, type SyncStatementName } from '../../src/core/engine-sql/managed-sync-store.ts';
import { emptyConnectorState, readManagedConnectorState, writeManagedConnectorState } from '../../src/core/persistence/connector-state.ts';
import { connectorCallView } from '../../src/core/persistence/connector-sync.ts';
import { clearHoldRetryKeys, readHoldRetryKeys, requestHoldRetry, writeHeldRetryPointer, HOLD_RETRY_OP } from '../../src/core/connectors/item-holds-store.ts';
import { connectorStateKey } from '../../src/core/persistence/connector-state.ts';
import { sourceCanonicalGit } from '../../src/core/persistence/git-door.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { hostIdFor } from '../../src/core/persistence/identity.ts';
import { fenceOpts } from '../../src/core/persistence/host-fence.ts';
import { ensureProcessRegistration } from '../../src/core/persistence/managed-registration.ts';
import { completeWrite } from '../../src/core/persistence/journal.ts';
import type { PagesRecoveryRecord } from '../../src/core/persistence/model.ts';

const { parityTest } = parityArms(testBackends());

const LOCK = 'gbrain-sync:work';
const REQUEST = 'e0000000-0000-4000-8000-0000000000e1';
const OTHER_INCARNATION = '00000000-0000-4000-8000-000000000000';

async function managed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  if (backend === 'rust') liftManagedHold(engine);
  await createSource(engine, backend, 'work', { connector: 'github' }, '/tmp/connector-checkout');
}

/** A named statement sent on the engine itself, as every caller's `syncRows` sends it on a Rust brain. */
const named = <R = Record<string, unknown>>(engine: BrainEngine, name: SyncStatementName, params: unknown[]) => engine.runSyncStatement<R>(name, params);

async function incarnationOf(engine: BrainEngine, sourceId: string): Promise<string> {
  const [row] = await named<{ incarnation: string }>(engine, 'connector_source_row', [sourceId]);
  return row!.incarnation;
}

describe('the managed connector statements on a Rust brain', () => {
  parityTest('the source row, the strict-source probe and the page-purge probe answer the same rows', {
    methods: ['runSyncStatement', 'upsertPagePurges'],
  }, async (engine, backend) => {
    await managed(engine, backend);
    await createSource(engine, backend, 'strict', { canonical: 'git' });
    const [row] = await named<Record<string, unknown>>(engine, 'connector_source_row', ['work']);
    const before = await named(engine, 'source_has_page_purges', ['work']);
    await engine.upsertPagePurges({ sourceId: 'work', contentHashes: ['h1', 'h2'], slug: 'notes/gone', requestId: null });
    const out: Record<string, unknown> = {
      row: { ...row, incarnation: typeof row?.incarnation === 'string' && row.incarnation.length === 36 },
      missing: await named(engine, 'connector_source_row', ['nope']),
      strict: [await sourceCanonicalGit(engine, 'strict'), await sourceCanonicalGit(engine, 'strict', true)],
      loose: [await sourceCanonicalGit(engine, 'work'), await sourceCanonicalGit(engine, 'work', true)],
      gone: await sourceCanonicalGit(engine, 'nope'),
      purges: { before, after: await named(engine, 'source_has_page_purges', ['work']), other: await named(engine, 'source_has_page_purges', ['strict']) },
    };
    expect(out).toEqual({
      row: { incarnation: true, archived: false, local_path: '/tmp/connector-checkout', config: { connector: 'github' } },
      missing: [], strict: [true, true], loose: [false, false], gone: false,
      purges: { before: [], after: [{ '?column?': 1 }], other: [] },
    });
    return out;
  });

  parityTest('the strict-source probe inside a transaction reads the config change made in that transaction', {
    methods: ['updateSourceConfig', 'transaction'],
  }, async (engine, backend) => {
    await managed(engine, backend);
    const before = await sourceCanonicalGit(engine, 'work');
    const inside = await engine.transaction(async (tx) => {
      await tx.updateSourceConfig('work', { canonical: 'git' });
      return [await sourceCanonicalGit(tx, 'work'), await sourceCanonicalGit(tx, 'work', true)];
    });
    const out = { before, inside, after: await sourceCanonicalGit(engine, 'work') };
    expect(out).toEqual({ before: false, inside: [true, true], after: true });
    return out;
  });

  parityTest('the connector checkpoints and retry pointers answer the run keys of this principal', {
    methods: ['runSyncStatement'],
  }, async (engine, backend) => {
    await managed(engine, backend);
    const put = (op: string, key: string, value: unknown) => named(engine, 'checkpoint_put_first', [op, key, JSON.stringify(value)]);
    await put('managed-connector', 'k1', { cursor: 1 });
    await put('managed-connector', 'k2', { cursor: 2 });
    await put('managed-connector', 'k3', { cursor: 3 });
    await put('other-op', 'k1', { cursor: 9 });
    const pointer = (key: string, id: string, kind: string) => ({ checkpointKey: key, principalId: id, principalKind: kind });
    await put('managed-connector-retry', 'r1', pointer('k1', 'writer', 'local_cli'));
    await put('managed-connector-retry', 'r2', pointer('k1', 'someone-else', 'local_cli'));
    await put('managed-connector-retry', 'r3', pointer('k1', 'writer', 'oauth'));
    await put('managed-connector-retry', 'r4', pointer('k9', 'writer', 'local_cli'));
    const checkpoints = (await named<{ fingerprint: string; completed_keys: unknown; at: unknown }>(engine, 'connector_checkpoints', [['k1', 'k2', 'missing']]))
      .map(r => ({ fingerprint: r.fingerprint, completed_keys: r.completed_keys, at: typeof r.at === 'number' && r.at > 1_600_000_000 }))
      .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
    const out = {
      checkpoints,
      none: await named(engine, 'connector_checkpoints', [[]]),
      pointers: await named(engine, 'connector_retry_pointers', [['k1', 'k2'], 'writer', 'local_cli']),
      otherKeys: await named(engine, 'connector_retry_pointers', [['k2'], 'writer', 'local_cli']),
    };
    expect(out).toEqual({
      checkpoints: [
        { fingerprint: 'k1', completed_keys: [{ cursor: 1 }], at: true },
        { fingerprint: 'k2', completed_keys: [{ cursor: 2 }], at: true },
      ],
      none: [],
      pointers: [{ completed_keys: [pointer('k1', 'writer', 'local_cli')] }],
      otherKeys: [],
    });
    return out;
  });

  parityTest('a pending request reads back within its source incarnation only', {
    methods: ['runSyncStatement', 'insertWriteRequest', 'lockPersistenceCounters'],
  }, async (engine, backend) => {
    await managed(engine, backend);
    const incarnation = await incarnationOf(engine, 'work');
    const keys = ['principal:local_cli:writer', 'brain'];
    await engine.lockPersistenceCounters(keys);
    const inserted = await engine.insertWriteRequest({
      principalKind: 'local_cli', principalId: 'writer', requestId: REQUEST, operation: 'connector_v2_import', sourceId: 'work',
      sourceIncarnation: incarnation, pageId: null, slug: 'notes/a', worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64),
      intent: { kind: 'connector_v2_import', slug: 'notes/a' }, authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096,
      targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: keys, clientRequestId: null,
      state: 'queued', deferredRefreshId: null,
    });
    const found = await named<{ id: unknown; request_id: string; source_id: string; state: string; slug: string }>(engine, 'request_by_request_source', [REQUEST, 'work', incarnation]);
    const out = {
      found: found.map(r => ({ sameId: String(r.id) === String(inserted.id), request_id: r.request_id, source_id: r.source_id, state: r.state, slug: r.slug })),
      otherSource: await named(engine, 'request_by_request_source', [REQUEST, 'other', incarnation]),
      otherIncarnation: await named(engine, 'request_by_request_source', [REQUEST, 'work', OTHER_INCARNATION]),
    };
    expect(out).toEqual({
      found: [{ sameId: true, request_id: REQUEST, source_id: 'work', state: 'queued', slug: 'notes/a' }],
      otherSource: [], otherIncarnation: [],
    });
    return out;
  });

  parityTest('the connector state writes without a lease or under the held lease, and writes nothing under a lost one', {
    methods: ['runSyncStatement', 'acquireCycleLock', 'releaseCycleLock'],
  }, async (engine, backend) => {
    await managed(engine, backend);
    const incarnation = await incarnationOf(engine, 'work');
    const state = (resumed_from: string) => ({ ...emptyConnectorState(), resumed_from });
    const read = async () => (await readManagedConnectorState(engine, 'work', incarnation)).resumed_from;
    const empty = await read();
    const unleased = await writeManagedConnectorState(engine, 'work', incarnation, state('unleased'));
    const first = (await tryAcquireDbLock(engine, LOCK, 1))!;
    const lease = { id: first.id, token: first.acquisitionToken, acquiredAt: first.acquiredAt };
    const leaseRows = async (l: typeof lease) => (await named(engine, 'connector_lease', [l.id, l.token, l.acquiredAt])).length;
    const held = { lease: await leaseRows(lease), wrongFence: await leaseRows({ ...lease, acquiredAt: '1.000000' }),
      wrote: await writeManagedConnectorState(engine, 'work', incarnation, state('held'), lease), state: await read() };
    const wrongFence = { wrote: await writeManagedConnectorState(engine, 'work', incarnation, state('wrong-fence'), { ...lease, acquiredAt: '1.000000' }), state: await read() };
    await first.release();
    const second = (await tryAcquireDbLock(engine, LOCK, 1))!;
    try {
      const lost = { lease: await leaseRows(lease), wrote: await writeManagedConnectorState(engine, 'work', incarnation, state('lost'), lease), state: await read() };
      const next = { id: second.id, token: second.acquisitionToken, acquiredAt: second.acquiredAt };
      const out = { empty, unleased, held, wrongFence, lost,
        next: { lease: await leaseRows(next), wrote: await writeManagedConnectorState(engine, 'work', incarnation, state('next'), next), state: await read() } };
      expect(out).toEqual({
        empty: null, unleased: true,
        held: { lease: 1, wrongFence: 0, wrote: true, state: 'held' },
        wrongFence: { wrote: false, state: 'held' },
        lost: { lease: 0, wrote: false, state: 'held' },
        next: { lease: 1, wrote: true, state: 'next' },
      });
      return out;
    } finally { await second.release(); }
  });

  parityTest('one connector call sends the source row once however often it reads it', {
    methods: ['runSyncStatement'],
  }, async (engine, backend) => {
    await managed(engine, backend);
    const text = SYNC_STATEMENTS.connector_source_row.sql;
    let sent = 0;
    const counted = new Proxy(engine, { get(target, key) {
      if (key === 'executeRaw') return (sql: string, params?: unknown[], opts?: unknown) => {
        if (sql === text) sent++;
        return (target.executeRaw as (...a: unknown[]) => unknown)(sql, params, opts);
      };
      if (key === 'runSyncStatement') return (name: string, params?: readonly unknown[], opts?: unknown) => {
        if (name === 'connector_source_row') sent++;
        return (target.runSyncStatement as (...a: unknown[]) => unknown)(name, params, opts);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } }) as BrainEngine;
    const view = connectorCallView(counted);
    const reads = await Promise.all([1, 2, 3].map(() => syncRows<{ archived: boolean }>(view, 'connector_source_row', ['work'])));
    // Each caller gets its own copy: a change to one answer does not reach the next.
    reads[0]![0]!.archived = true;
    const again = await syncRows<{ archived: boolean }>(view, 'connector_source_row', ['work']);
    const out = { sent, archived: [...reads.slice(1), again].map(r => r[0]!.archived),
      direct: (await named<{ archived: boolean }>(engine, 'connector_source_row', ['work']))[0]!.archived };
    expect(out).toEqual({ sent: 1, archived: [false, false, false], direct: false });
    return out;
  });
});

const GIT_ID = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];
const KEYS = ['principal:local_cli:parity-writer', 'brain'];
const TOKEN = 'c0000000-0000-4000-8000-0000000000c1';
const NO_WORKTREE = 'f0000000-0000-4000-8000-0000000000f1';
const RECORD: PagesRecoveryRecord = { version: 3, target: 'pages', root: '/parity', ownerEpoch: '1', attempt: TOKEN, files: [] };

/** Lifts the hold on the Rust arm's engine, then runs `run` under a scratch GBRAIN_HOME with a claimed, activated checkout `work`. */
async function withManagedBrain<T>(engine: BrainEngine, backend: ParityBackend, run: (worktreeId: string) => Promise<T>): Promise<T> {
  if (backend === 'rust') liftManagedHold(engine);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-connector-sweep-')));
  try {
    return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      // On a multi-user Rust brain a claim carries the process's own host fence (a no-op on every other brain).
      await ensureProcessRegistration(engine, 'parity');
      const root = join(home, 'checkout');
      mkdirSync(join(root, 'notes'), { recursive: true });
      execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
      writeFileSync(join(root, 'notes', 'alice-example.md'), '---\ntitle: Alice Example\n---\nWorks at acme-example.\n');
      execFileSync('git', ['-C', root, 'add', '.']);
      execFileSync('git', ['-C', root, ...GIT_ID, 'commit', '-qm', 'notes']);
      await createSource(engine, backend, 'work', { connector: 'github' }, root);
      await createSource(engine, backend, 'other', {});
      const reviewed = async (operation: string) => ({ admin_intent: operation, expected_state: await writerAdminState(engine) });
      await runPersistenceAdministration(engine, 'writer_claim', { source_id: 'work', path: root, ...await reviewed('writer_claim') });
      await runPersistenceAdministration(engine, 'writer_activate', { confirm_quiesced: true, ...await reviewed('writer_activate') });
      // Every owner pass waits at its claim, so the rows stay as each case staged them.
      installFaultHook(async point => { if (point === 'consumer:claiming') await new Promise(() => {}); });
      try { return await run((await engine.getWorktreeBinding('work', hostIdFor(engine)))!.worktree_id); }
      finally { installFaultHook(undefined); await disposePersistenceConsumer(engine); }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Admits one queued request through the journal member admission uses; returns its row id and request id. */
async function admit(engine: BrainEngine, worktreeId: string | null, slug: string, sourceId = 'work', intent: Record<string, unknown> = {}): Promise<{ id: string; requestId: string }> {
  const source = await engine.readSourceMembership(sourceId);
  const requestId = randomUUID();
  await engine.lockPersistenceCounters(KEYS);
  const { id } = await engine.insertWriteRequest({ principalKind: 'local_cli', principalId: 'parity-writer', requestId, operation: 'connector_v2_import',
    sourceId, sourceIncarnation: source!.incarnation, pageId: null, slug, worktreeId, topologyGeneration: null, digest: 'd'.repeat(64),
    intent: { kind: 'connector_v2_import', slug, ...intent }, authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page',
    protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS, clientRequestId: null, state: 'queued', deferredRefreshId: null });
  return { id, requestId };
}

describe('the managed connector sweep statements on a Rust brain', () => {
  parityTest('the retry blocker, retained publication, receipts by id and releasable held receipts answer the staged requests', {
    methods: ['runSyncStatement', 'insertWriteRequest', 'stampWriteClaim', 'publicationJournalStore', 'lockWriteRequest', 'completeWriteRow'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedBrain(engine, backend, async worktree => {
    const labels = new Map<string, string>();
    const label = (rows: Array<Record<string, unknown>>) => rows.map(r => labels.get(String(r.id)) ?? 'unknown');
    const blocker = () => named(engine, 'connector_retry_blocker', ['work', worktree]);
    const before = { blocker: await blocker(), retained: await named(engine, 'retained_publication', [worktree, []]) };
    const a = await admit(engine, worktree, 'notes/a');
    const b = await admit(engine, worktree, 'notes/b');
    const c = await admit(engine, null, 'notes/c', 'other');
    labels.set(a.id, 'a').set(b.id, 'b').set(c.id, 'c');
    const queued = { blocker: label(await blocker()), otherSource: label(await named(engine, 'connector_retry_blocker', ['other', null])),
      nowhere: await named(engine, 'connector_retry_blocker', ['missing', NO_WORKTREE]) };
    const byIds = (await named<{ id: string; state: string; slug: string }>(engine, 'requests_by_ids', [[b.id, a.id, randomUUID()]]))
      .map(r => ({ request: labels.get(String(r.id)), state: r.state, slug: r.slug })).sort((x, y) => x.request!.localeCompare(y.request!));
    // a runs and records a recovery; b runs and fails without one.
    // On a multi-user brain the claim and the recovery carry this process's host fence (nothing on every other brain).
    await engine.stampWriteClaim(a.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }), fenceOpts(engine));
    await engine.stampWriteClaim(b.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }), fenceOpts(engine));
    await engine.transaction(async (tx) => {
      const journal = await tx.publicationJournalStore();
      await journal.recordRecovery({ id: a.id, executionToken: TOKEN, recovery: RECORD, bytes: 40, keys: KEYS, ...fenceOpts(engine) }, true);
      await completeWrite(tx, (await tx.lockWriteRequest(b.id))!, 'failed', {}, { code: 'storage_error', message: 'parity' });
    });
    const retained = {
      own: await named(engine, 'retained_publication', [worktree, [a.id]]),
      notOwn: label(await named(engine, 'retained_publication', [worktree, [b.id]])),
      none: label(await named(engine, 'retained_publication', [worktree, []])),
      elsewhere: await named(engine, 'retained_publication', [NO_WORKTREE, []]),
    };
    // The arms admit under fresh request ids, so the answer is compared by label.
    const requestLabel = (rows: Array<{ request_id: string }>) => rows.map(r => r.request_id === b.requestId ? 'b' : r.request_id);
    const releasable = {
      work: requestLabel(await named(engine, 'releasable_held_requests', [[a.requestId, b.requestId.toUpperCase(), c.requestId, randomUUID()], 'work'])),
      other: await named(engine, 'releasable_held_requests', [[b.requestId], 'other']),
      none: await named(engine, 'releasable_held_requests', [[], 'work']),
    };
    const out = { before, queued, byIds, retained, releasable };
    expect(out).toEqual({
      before: { blocker: [], retained: [] },
      queued: { blocker: ['a'], otherSource: ['c'], nowhere: [] },
      byIds: [{ request: 'a', state: 'queued', slug: 'notes/a' }, { request: 'b', state: 'queued', slug: 'notes/b' }],
      retained: { own: [], notOwn: ['a'], none: ['a'], elsewhere: [] },
      releasable: { work: ['b'], other: [], none: [] },
    });
    return out;
  }));

  parityTest('the withdrawal mirror probe answers an unsettled mirror on the worktree that may rewrite the page', {
    methods: ['runSyncStatement', 'insertWriteRequest', 'insertWithdrawalEffects', 'insertRemirrorEffects'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedBrain(engine, backend, async worktree => {
    const probe = (wt: string, slug: string) => named(engine, 'withdrawal_mirror_pending', [wt, slug]);
    const before = await probe(worktree, 'notes/a');
    const withdrawn = await admit(engine, worktree, 'notes/a');
    await engine.transaction(async (tx) => tx.insertWithdrawalEffects({ requestId: withdrawn.id, sourceId: 'work',
      targets: [{ slug: 'notes/a', page_id: 1, revision: 'a0000000-0000-4000-8000-0000000000b0' }] }));
    const targeted = { page: await probe(worktree, 'notes/a'), otherPage: await probe(worktree, 'notes/b'), elsewhere: await probe(NO_WORKTREE, 'notes/a') };
    // A mirror that names no targets may rewrite any page.
    const remirror = await admit(engine, worktree, 'notes/z');
    await engine.transaction(async (tx) => tx.insertRemirrorEffects(remirror.id, 'work', { version: 1 }));
    const out = { before, targeted, untargeted: await probe(worktree, 'notes/b') };
    expect(out).toEqual({
      before: [],
      targeted: { page: [{ '?column?': 1 }], otherPage: [], elsewhere: [] },
      untargeted: [{ '?column?': 1 }],
    });
    return out;
  }));

  parityTest('a consumed retry approval overwrites its pointer, and the selected read sees only the new one', {
    methods: ['runSyncStatement'],
  }, async (engine, backend) => {
    await managed(engine, backend);
    const pointer = (pending: boolean | undefined) => [{ checkpointKey: 'k1', principalId: 'writer', principalKind: 'local_cli', ...(pending === undefined ? {} : { pending }) }];
    await named(engine, 'slice_put', ['managed-connector-retry', REQUEST, JSON.stringify(pointer(true))]);
    const pending = await named(engine, 'checkpoint_keys', ['managed-connector-retry', REQUEST]);
    await named(engine, 'slice_put', ['managed-connector-retry', REQUEST, JSON.stringify(pointer(undefined))]);
    const out = { pending, consumed: await named(engine, 'checkpoint_keys', ['managed-connector-retry', REQUEST]),
      otherOp: await named(engine, 'checkpoint_keys', ['managed-connector', REQUEST]) };
    expect(out).toEqual({ pending: [{ completed_keys: pointer(true) }], consumed: [{ completed_keys: pointer(undefined) }], otherOp: [] });
    return out;
  });
});

describe('the connector publication checkpoint statements on a Rust brain', () => {
  parityTest('the committed receipts are the committed requests of the source incarnation', {
    methods: ['runSyncStatement', 'insertWriteRequest', 'stampWriteClaim', 'lockWriteRequest', 'completeWriteRow'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedBrain(engine, backend, async worktree => {
    const incarnation = await incarnationOf(engine, 'work');
    const a = await admit(engine, worktree, 'notes/a');
    const b = await admit(engine, worktree, 'notes/b');
    const c = await admit(engine, null, 'notes/c', 'other');
    const labels = new Map([[a.id, 'a'], [b.id, 'b'], [c.id, 'c']]);
    const receipts = (ids: string[], sourceId: string, inc: string) =>
      named<{ id: string }>(engine, 'committed_receipts', [ids, sourceId, inc]).then(rows => rows.map(r => labels.get(String(r.id)) ?? 'unknown'));
    const all = [a.id.toUpperCase(), b.id, c.id, randomUUID()];
    const queued = await receipts(all, 'work', incarnation);
    // On a multi-user brain the claim carries this process's host fence (nothing on every other brain).
    await engine.stampWriteClaim(a.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }), fenceOpts(engine));
    await engine.transaction(async (tx) => { await completeWrite(tx, (await tx.lockWriteRequest(a.id))!, 'committed', { status: 'parity' }); });
    const out = {
      queued,
      committed: await receipts(all, 'work', incarnation),
      otherSource: await receipts(all, 'other', incarnation),
      olderIncarnation: await receipts(all, 'work', OTHER_INCARNATION),
      none: await receipts([], 'work', incarnation),
    };
    expect(out).toEqual({ queued: [], committed: ['a'], otherSource: [], olderIncarnation: [], none: [] });
    return out;
  }));

  parityTest('the held managed-connector cursor sees its own transaction\'s save, and a rolled-back save keeps the old one', {
    methods: ['runSyncStatement'],
  }, async (engine, backend) => {
    await managed(engine, backend);
    const locked = (on: BrainEngine) => syncRows(on, 'connector_checkpoint_locked', ['k1']);
    const inside = await engine.transaction(async (tx) => {
      const before = await locked(tx);
      await syncRows(tx, 'slice_put', ['managed-connector', 'k1', JSON.stringify(['a'])]);
      await syncRows(tx, 'slice_put', ['managed-connector-retry', 'k2', JSON.stringify(['r'])]);
      return { before, saved: await locked(tx), retryRow: await syncRows(tx, 'connector_checkpoint_locked', ['k2']) };
    });
    const rolledBack = await engine.transaction(async (tx) => {
      await locked(tx);
      await syncRows(tx, 'slice_put', ['managed-connector', 'k1', JSON.stringify(['a', 'b'])]);
      throw new Error('parity rollback');
    }).then(() => 'committed', (e: Error) => e.message);
    const out = { inside, rolledBack, after: await locked(engine), selected: await named(engine, 'checkpoint_keys', ['managed-connector', 'k1']) };
    expect(out).toEqual({
      inside: { before: [], saved: [{ completed_keys: ['a'] }], retryRow: [] },
      rolledBack: 'parity rollback',
      after: [{ completed_keys: ['a'] }],
      selected: [{ completed_keys: ['a'] }],
    });
    return out;
  });
});

describe('the connector item holds statements on a Rust brain', () => {
  parityTest('the owner host and a held item\'s retry pointer answer the claimed checkout', {
    methods: ['runSyncStatement', 'insertWriteRequest', 'stampWriteClaim', 'lockWriteRequest', 'completeWriteRow'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedBrain(engine, backend, async worktree => {
    const host = hostIdFor(engine);
    const owner = async (sourceId: string) => (await named<{ owner: string | null }>(engine, 'source_owner_host', [sourceId]))
      .map(r => r.owner === host ? 'this host' : r.owner);
    const a = await admit(engine, worktree, 'notes/a', 'work', { checkpointKey: 'ck-a' });
    const plain = await admit(engine, worktree, 'notes/b');
    const queued = await writeHeldRetryPointer(engine, 'work', a.requestId);
    // On a multi-user brain the claim carries this process's host fence (nothing on every other brain).
    for (const r of [a, plain]) await engine.stampWriteClaim(r.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }), fenceOpts(engine));
    await engine.transaction(async (tx) => {
      for (const r of [a, plain]) await completeWrite(tx, (await tx.lockWriteRequest(r.id))!, 'failed', {}, { code: 'storage_error', message: 'parity' });
    });
    const pointer = async () => (await named<{ completed_keys: Array<Record<string, unknown>> }>(engine, 'checkpoint_keys', ['managed-connector-retry', a.requestId]))
      .map(r => r.completed_keys.map((k): Record<string, unknown> => ({ ...k, baseRequestId: k.baseRequestId === a.requestId ? 'a' : k.baseRequestId,
        retryOf: k.retryOf === a.requestId ? 'a' : k.retryOf, requestId: typeof k.requestId })));
    const written = await writeHeldRetryPointer(engine, 'work', a.requestId);
    const first = await pointer();
    const again = await writeHeldRetryPointer(engine, 'work', a.requestId.toUpperCase());
    const out = {
      owner: { work: await owner('work'), other: await owner('other') },
      queued, written, first, again, unchanged: JSON.stringify(await pointer()) === JSON.stringify(first),
      noCheckpointKey: await writeHeldRetryPointer(engine, 'work', plain.requestId),
      otherSource: await writeHeldRetryPointer(engine, 'other', a.requestId),
    };
    expect(out).toEqual({
      owner: { work: ['this host'], other: [] },
      queued: false, written: true,
      first: [[{ checkpointKey: 'ck-a', principalId: 'parity-writer', principalKind: 'local_cli', baseRequestId: 'a', retryOf: 'a', attempt: 1,
        requestId: 'string', pending: true }]],
      again: true, unchanged: true, noCheckpointKey: false, otherSource: false,
    });
    return out;
  }));

  parityTest('the hold retry request keeps the keys as sent, then their sorted union, and a cleared request goes', {
    methods: ['runSyncStatement'],
  }, async (engine, backend) => {
    await managed(engine, backend);
    const incarnation = await incarnationOf(engine, 'work');
    const keys = () => readHoldRetryKeys(engine, 'work', incarnation);
    const row = () => named(engine, 'checkpoint_keys', [HOLD_RETRY_OP, connectorStateKey('work', incarnation)]);
    await requestHoldRetry(engine, 'work', incarnation, ['k2', 'k1']);
    const asSent = await keys();
    const [stored] = await row() as Array<{ completed_keys: Array<Record<string, unknown>> }>;
    const head = stored!.completed_keys[0]!;
    await requestHoldRetry(engine, 'work', incarnation, ['k3', 'k1']);
    const merged = await keys();
    await clearHoldRetryKeys(engine, 'work', incarnation, ['k2', 'k9']);
    const cleared = await keys();
    await clearHoldRetryKeys(engine, 'work', incarnation, ['k1', 'k3']);
    const out = { asSent, head: { version: head.version, source_id: head.source_id, requestedAt: typeof head.requested_at }, merged, cleared,
      gone: await row(), after: await keys() };
    expect(out).toEqual({ asSent: ['k2', 'k1'], head: { version: 1, source_id: 'work', requestedAt: 'string' }, merged: ['k1', 'k2', 'k3'],
      cleared: ['k1', 'k3'], gone: [], after: [] });
    return out;
  });
});

describe('the connector retry approval statements on a Rust brain', () => {
  parityTest('the shared hold on the bound worktree answers an existing worktree only, inside the approval transaction', {
    methods: ['runSyncStatement', 'transaction'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedBrain(engine, backend, async worktree => {
    const held = (id: string) => engine.transaction(tx => tx.runSyncStatement<{ id: string }>('worktree_shared', [id]))
      .then(rows => rows.map(r => r.id === worktree ? 'the worktree' : r.id));
    const out = { bound: await held(worktree), upper: await held(worktree.toUpperCase()), unknown: await held(NO_WORKTREE) };
    expect(out).toEqual({ bound: ['the worktree'], upper: ['the worktree'], unknown: [] });
    return out;
  }));
});
