/**
 * Engine parity: the managed connector sync's start-up statements on a Rust brain (row 70, slice S1).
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
 *    state upsert, which writes without a lease or under the held lease and writes nothing under a lost one.
 *  - Regression: these reads and writes went through `executeRaw`, which the Rust engine refuses, so no managed connector
 *    sync could start on a Rust brain (row 70 of MANAGED_RUST_LOSSES).
 *  - Why existing coverage misses it: the connector suites run PGLite and Postgres only, and the managed sync parity cases
 *    (managed-sync-on-rust.test.ts) run a Git sync, which sends none of these statements.
 *  - Seam: real engines; the per-call view is the connector's own (connector-sync.ts `connectorCallView`); no fault hooks.
 */
import { describe, expect } from 'bun:test';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { liftManagedHold } from './rust-managed.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { tryAcquireDbLock } from '../../src/core/db-lock.ts';
import { SYNC_STATEMENTS, syncRows, type SyncStatementName } from '../../src/core/engine-sql/managed-sync-store.ts';
import { emptyConnectorState, readManagedConnectorState, writeManagedConnectorState } from '../../src/core/persistence/connector-state.ts';
import { connectorCallView } from '../../src/core/persistence/connector-sync.ts';
import { sourceCanonicalGit } from '../../src/core/persistence/git-door.ts';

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
