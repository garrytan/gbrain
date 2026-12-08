/**
 * BrainEngine parity — the managed writer guard: on a managed brain a write to a page, a source or another guarded
 * row is refused unless the transaction declares the writer's scope, as the persistence coordinator does.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: once the brain is managed, a write with no source scope (`gbrain.write_sources`) is refused
 *    `writer_coordinator_required` (the trigger's text, table, constraint and DETAIL) and writes nothing; the
 *    coordinator's own write, which names the source, passes; a scope of another source, a git-canonical source without
 *    the git protocol and a source insert without the topology flag are refused as the trigger refuses them. A fenced
 *    transaction under a live lease writes; after the lease is gone the fence reads nothing and the write is refused.
 *    Each transaction and savepoint checks again: a scope ends with its transaction, and a savepoint rollback drops it.
 *  - Regression: a Rust brain had no writer guard, so on a managed Rust brain any writer (a stale CLI, a second
 *    process, a member that forgot its scope) wrote canonical rows behind the coordinator's back.
 *  - Why existing coverage misses it: test/persistence-*.test.ts and test/doctor-managed-guard.test.ts run the trigger
 *    on PGLite and Postgres only; the Rust store had nothing to compare.
 *    A source scope that is not JSON is kept as set (`set_config` keeps any text) and a guarded write refuses: Postgres
 *    and PGLite raise `22P02` at the trigger's `::jsonb` cast, Rust reads it as no source and refuses
 *    `writer_coordinator_required` (`allowed: []`). Every gbrain caller sets JSON, so no command reaches the difference;
 *    test/rust-expected-divergence/managed_write_scope.tsv names it.
 *  - Seam: the engine members a writer calls (putPage, transaction, applyTransactionSettings, writerReleaseStore,
 *    topologyStore) and the lease helpers in db-lock.ts; the refusal is read through persistence/publication-failure.ts
 *    `databaseRefusal`, as a publication reads it.
 */
import { describe, expect } from 'bun:test';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { databaseRefusal } from '../../src/core/persistence/publication-failure.ts';
import { fenceLockRow, LockStolenError, tryAcquireDbLock } from '../../src/core/db-lock.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} works at acme-example.`, timeline: '' });

/**
 * Turns managed persistence on, as writer activation does (persistence/activation.ts). The SQL arms' reset empties the
 * git-canonical counter a fresh brain has (git-canonical-schema.ts), and the guard reads a missing one as unreadable
 * state, so the fixture puts it back with the count the source triggers keep.
 */
async function manage(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  if (backend !== 'rust') {
    await engine.executeRaw(`INSERT INTO git_canonical_brain(singleton, strict_sources)
      VALUES (1, (SELECT count(*) FROM sources WHERE config->>'canonical' = 'git')) ON CONFLICT (singleton) DO NOTHING`);
  }
  await engine.transaction(async (tx) => { await (await tx.writerReleaseStore()).setBrainEnabled(true); });
}

/** Runs `write` in a transaction that sets `settings` first, as the coordinator's write context does. */
function scoped<T>(engine: BrainEngine, settings: Record<string, string>, write: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return engine.transaction(async (tx) => {
    const names = Object.keys(settings);
    if (names.length) await tx.applyTransactionSettings(names, names.map((name) => settings[name]!));
    return write(tx);
  });
}

/** The refusal as the engine raised it and as a publication reads it. */
async function refusal(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    const e = error as Record<string, unknown>;
    if (e.code === 'engine_capability_missing') throw error;
    return { code: e.code, message: e.message, table: e.table_name ?? e.table, constraint: e.constraint_name ?? e.constraint,
      detail: typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail, publication: databaseRefusal(error)?.code ?? null };
  }
  return 'written';
}

const ALLOWLIST = (detail: Record<string, unknown>) => ({
  code: 'P0001', message: 'writer_coordinator_required: canonical writer must use the persistence coordinator', table: 'pages',
  constraint: 'managed_writer_guard:allowlist', detail,
  publication: 'writer_coordinator_required',
});

const titleOf = async (engine: BrainEngine, slug: string, sourceId = 'default') => (await engine.getPage(slug, { sourceId }))?.title ?? null;

describe('the managed writer guard', () => {
  parityTest('a writer with no scope is refused and writes nothing; the coordinator naming the source writes', {
    methods: ['writerReleaseStore', 'transaction', 'applyTransactionSettings', 'putPage', 'getPage'],
  }, async (engine, backend) => {
    // Before activation nothing is guarded.
    const classic = await refusal(() => engine.putPage('notes/classic', page('Classic')));
    await manage(engine, backend);
    const unscoped = await refusal(() => engine.putPage('notes/unscoped', page('Unscoped')));
    const inTransaction = await refusal(() => scoped(engine, {}, (tx) => tx.putPage('notes/unscoped', page('Unscoped'))));
    const other = await refusal(() => scoped(engine, { 'gbrain.write_sources': '["work"]' }, (tx) => tx.putPage('notes/unscoped', page('Unscoped'))));
    const coordinator = await refusal(() => scoped(engine, { 'gbrain.write_sources': '["default"]' }, (tx) => tx.putPage('notes/coordinated', page('Coordinated'))));
    const updateUnscoped = await refusal(() => engine.putPage('notes/coordinated', page('Changed')));
    const answers = { classic, unscoped, inTransaction, other, coordinator, updateUnscoped,
      titles: [await titleOf(engine, 'notes/classic'), await titleOf(engine, 'notes/unscoped'), await titleOf(engine, 'notes/coordinated')] };
    const different = { op: 'INSERT', allowed: [], old_source: null, relationship: 'different_source', target_source: 'default' };
    expect(answers).toEqual({
      classic: 'written',
      unscoped: ALLOWLIST(different),
      inTransaction: ALLOWLIST(different),
      other: ALLOWLIST({ ...different, allowed: ['work'] }),
      coordinator: 'written',
      // putPage is INSERT ... ON CONFLICT DO UPDATE: the INSERT trigger refuses first.
      updateUnscoped: ALLOWLIST(different),
      titles: ['Classic', null, 'Coordinated'],
    });
    return answers;
  });

  parityTest('a git-canonical source needs the git protocol; a source insert needs the topology flag', {
    methods: ['writerReleaseStore', 'transaction', 'applyTransactionSettings', 'putPage', 'topologyStore', 'getPage'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'gitsrc', { canonical: 'git' });
    await manage(engine, backend);
    const scope = { 'gbrain.write_sources': '["gitsrc"]' };
    const noProtocol = await refusal(() => scoped(engine, scope, (tx) => tx.putPage('notes/git', page('Git'), { sourceId: 'gitsrc' })));
    const withProtocol = await refusal(() => scoped(engine, { ...scope, 'gbrain.git_protocol': '1' }, (tx) => tx.putPage('notes/git', page('Git'), { sourceId: 'gitsrc' })));
    // A source insert as writer administration makes it (persistence/source-lifecycle.ts), with and without the flag.
    const insert = (flag: boolean) => scoped(engine, {}, async (tx) => {
      const store = await tx.topologyStore();
      if (flag) await store.markTopologyChange();
      await store.insertSource('work', 'work', null, {}, 'a0000000-0000-4000-8000-0000000000a1');
    });
    const noFlag = await refusal(() => insert(false));
    const withFlag = await refusal(() => insert(true));
    const answers = { noProtocol, withProtocol, noFlag, withFlag, title: await titleOf(engine, 'notes/git', 'gitsrc') };
    expect(answers).toEqual({
      noProtocol: { code: 'P0001', message: 'git_protocol_required: this source is git-canonical and the writer does not declare the git protocol',
        table: 'pages', constraint: 'git_canonical_fence:mutation', detail: { op: 'INSERT', old_source: null, target_source: 'gitsrc' },
        publication: 'git_protocol_required' },
      withProtocol: 'written',
      noFlag: { code: 'P0001', message: 'writer_coordinator_required: source topology must be drained and changed through writer administration',
        table: 'sources', constraint: 'managed_writer_guard:topology',
        detail: { op: 'INSERT', relationship: 'topology_outside_administration', target_source: 'work', old_source: null },
        publication: 'writer_coordinator_required' },
      withFlag: 'written',
      title: 'Git',
    });
    return answers;
  });

  parityTest('a fenced write under a live lease passes; once the lease is gone the fence reads nothing and nothing is written', {
    methods: ['writerReleaseStore', 'transaction', 'applyTransactionSettings', 'putPage', 'getPage'],
  }, async (engine, backend) => {
    await manage(engine, backend);
    const lockId = 'gbrain-sync:default';
    const handle = await tryAcquireDbLock(engine, lockId, 2);
    if (!handle) throw new Error('the parity lease was not acquired');
    const fenced = (slug: string) => scoped(engine, { 'gbrain.write_sources': '["default"]' }, async (tx) => {
      const rows = await fenceLockRow(tx, lockId, handle.acquisitionToken);
      // assertDrainLease (persistence/sync-lease.ts): a fence that reads nothing refuses before any write.
      if (!rows.length) throw new LockStolenError(lockId, 'the parity lease is no longer held');
      await tx.putPage(slug, page('Fenced'));
      return rows.length;
    });
    const live = await fenced('notes/fenced-live');
    await handle.release();
    let stale: string | number;
    try { stale = await fenced('notes/fenced-stale'); } catch (error) { stale = (error as Error).name; }
    const answers = { live, stale, titles: [await titleOf(engine, 'notes/fenced-live'), await titleOf(engine, 'notes/fenced-stale')] };
    expect(answers).toEqual({ live: 1, stale: 'LockStolenError', titles: ['Fenced', null] });
    return answers;
  });

  parityTest('each transaction checks again: a scope ends with its transaction and a savepoint rollback drops it', {
    methods: ['writerReleaseStore', 'transaction', 'applyTransactionSettings', 'readTransactionSettings', 'putPage', 'getPage'],
  }, async (engine, backend) => {
    await manage(engine, backend);
    const first = await refusal(() => scoped(engine, { 'gbrain.write_sources': '["default"]' }, (tx) => tx.putPage('notes/first', page('First'))));
    const second = await refusal(() => scoped(engine, {}, (tx) => tx.putPage('notes/second', page('Second'))));
    const savepoint = await refusal(() => engine.transaction(async (tx) => {
      await tx.transaction(async (sp) => {
        await sp.applyTransactionSettings(['gbrain.write_sources'], ['["default"]']);
        throw new Error('rolled back');
      }).catch(() => undefined);
      const [after] = await tx.readTransactionSettings(['gbrain.write_sources']);
      if (after) throw new Error(`the savepoint's scope outlived its rollback: ${after}`);
      await tx.putPage('notes/savepoint', page('Savepoint'));
    }));
    const answers = { first, second, savepoint,
      titles: [await titleOf(engine, 'notes/first'), await titleOf(engine, 'notes/second'), await titleOf(engine, 'notes/savepoint')] };
    const different = { op: 'INSERT', allowed: [], old_source: null, relationship: 'different_source', target_source: 'default' };
    expect(answers).toEqual({ first: 'written', second: ALLOWLIST(different), savepoint: ALLOWLIST(different), titles: ['First', null, null] });
    return answers;
  });

  parityTest('a source scope that is not JSON is kept as set and a guarded write refuses', {
    methods: ['writerReleaseStore', 'transaction', 'applyTransactionSettings', 'readTransactionSettings', 'putPage', 'getPage'],
  }, async (engine, backend) => {
    await manage(engine, backend);
    let kept = null as string | null;
    let error: Record<string, unknown> | null = null;
    try {
      await scoped(engine, { 'gbrain.write_sources': 'default,notes' }, async (tx) => {
        [kept] = await tx.readTransactionSettings(['gbrain.write_sources']);
        await tx.putPage('notes/plain-scope', page('Plain scope'));
      });
    } catch (e) {
      error = e as Record<string, unknown>;
      if (error.code === 'engine_capability_missing') throw e;
    }
    const refused = error && { code: error.code, message: error.message, constraint: error.constraint_name ?? error.constraint ?? null,
      publication: databaseRefusal(error)?.code ?? null };
    const answers = { kept, refused, title: await titleOf(engine, 'notes/plain-scope') };
    // Postgres and PGLite: the trigger's cast. Rust: the allowlist refusal with no source allowed
    // (test/rust-expected-divergence/managed_write_scope.tsv).
    expect(answers).toEqual({
      kept: 'default,notes',
      refused: backend === 'rust'
        ? { code: 'P0001', message: 'writer_coordinator_required: canonical writer must use the persistence coordinator',
          constraint: 'managed_writer_guard:allowlist', publication: 'writer_coordinator_required' }
        : { code: '22P02', message: 'invalid input syntax for type json', constraint: null, publication: null },
      title: null,
    });
    return answers;
  });
});
