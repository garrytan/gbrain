/**
 * BrainEngine parity: the doctor sync reads of engine-sql/doctor-sync.ts, which the sync checks and the readers they
 * share used to run through `engine.executeRaw` over `op_checkpoints`, `sources`, `pages`, `facts` and
 * `persistence_requests`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same answer on every engine arm (PGLite always; Postgres with DATABASE_URL; the
 *    Rust arm through test/engine-parity/harness.ts). A brain nothing has written to answers the empty
 *    value on every arm; the managed-sync cursors, failure rows and pass rows, and the requests that they name, are
 *    seeded through the engine's own writers and read the same on every arm.
 *  - Regression: an engine whose read drifts (or does not serve it) gives a different doctor status or message per
 *    backend: a Rust brain warned that its sync state "could not be read" where PGLite reported nothing to say.
 *  - Why existing coverage misses it: the doctor check tests run these reads on PGLite only and never compare arms.
 *  - Seam: none. Typed methods only (no executeRaw).
 */
import { describe, expect } from 'bun:test';
import { archiveSource, createSource, parityArms, type ParityBackend } from './harness.ts';
import { admit, rid, settle, WRITER } from './managed-sync-fixtures.ts';
import { CHECKPOINT_MOVED_MESSAGE } from '../../src/core/persistence/sync-slug-mode.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** Fixture-only explicit clock on SQL engines; Rust keeps its store write order. */
async function writeCheckpointAt(engine: import('../../src/core/engine.ts').BrainEngine, backend: ParityBackend,
  op: string, fingerprint: string, keys: unknown[], iso: string): Promise<void> {
  if (backend === 'rust') return engine.writeOpCheckpointRecord(op, fingerprint, keys);
  await engine.executeRaw('INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at) VALUES ($1, $2, $3::text::jsonb, $4::timestamptz)',
    [op, fingerprint, JSON.stringify(keys), iso]);
}

describe('doctor sync reads', () => {
  parityTest(
    'the managed-sync cursor, orphan and durable-failure reads find no row on a brain nothing has written to',
    { methods: ['listManagedSyncCursorFailureRows', 'listManagedSyncOrphanRowsets', 'listDurableManagedSyncFailureKeys'] },
    async (engine) => {
      const empty = {
        cursors: await engine.listManagedSyncCursorFailureRows(null),
        cursorsScoped: await engine.listManagedSyncCursorFailureRows(['default']),
        orphans: await engine.listManagedSyncOrphanRowsets(null, 'moved'),
        orphansScoped: await engine.listManagedSyncOrphanRowsets(['default'], 'moved'),
        durable: await engine.listDurableManagedSyncFailureKeys(['default:1', 'default:2']),
      };
      const none = { cursors: [], failures: [], passes: [], retiredCursors: [], retiredFailures: [] };
      expect(empty).toEqual({ cursors: [], cursorsScoped: [], orphans: none, orphansScoped: none, durable: [] });
      return empty;
    },
  );

  parityTest(
    'over cursors, failure rows, a pass row and their requests, the cursor, orphan and durable-failure reads answer the same rows: receipts, classification flags, retired rows and archived sources',
    { methods: ['listManagedSyncCursorFailureRows', 'listManagedSyncOrphanRowsets', 'listDurableManagedSyncFailureKeys', 'readSourceMembership', 'insertWriteRequest', 'completeWriteRow'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'repo', { slug_root_mode: 'flat' }, '/srv/brain/repo');
      await createSource(engine, backend, 'wiki', {}, '/srv/brain/wiki');
      await createSource(engine, backend, 'gone', {}, '/srv/brain/gone');
      const inc = String((await engine.readSourceState('repo'))!.incarnation);
      const wikiInc = String((await engine.readSourceState('wiki'))!.incarnation);
      const goneInc = String((await engine.readSourceState('gone'))!.incarnation);
      const checkpoint = { kind: 'managed_sync_checkpoint' };
      // The requests the cursors wait on: a checkpoint that lost the last_commit race, one the slug-root mode refused, an open import, a pass checkpoint.
      const moved = await admit(engine, 1, 'repo', checkpoint);
      await settle(engine, moved, 'failed', { code: 'revision_conflict', message: CHECKPOINT_MOVED_MESSAGE });
      const slug = await admit(engine, 2, 'repo', checkpoint);
      await settle(engine, slug, 'conflict', { code: 'slug_root_mode_mismatch', message: 'The slug root changed.', detail: { origin: 'parity' } });
      await admit(engine, 3, 'repo', { kind: 'managed_sync_import', cursorKey: 'c-open' });
      const passCheckpoint = await admit(engine, 4, 'repo', { kind: 'managed_sync_checkpoint', passId: 'pass-1' });
      await settle(engine, passCheckpoint, 'failed', { code: 'slug_root_mode_mismatch', message: 'The slug root changed.' });
      await admit(engine, 5, 'wiki', { kind: 'managed_sync_import' });
      await admit(engine, 6, 'gone', { kind: 'managed_sync_import' });

      const writer = { writer: { principal: { kind: 'local_cli', id: WRITER } } };
      const cursor = (runId: string, requestId: string, over: Record<string, unknown> = {}) => ({
        sourceId: 'repo', incarnation: inc, runId, index: 3, total: 3, from: 'aaa', target: 'bbb', slugMode: 'flat', syncOptions: { mode: 'git' }, processingOptions: null,
        pending: { requestId, intent: { kind: 'managed_sync_checkpoint', slice: { done: false } } }, authority: writer, ...over });
      const failure = (key: string, over: Record<string, unknown> = {}) =>
        ({ source_id: 'repo', source_incarnation: inc, run_id: `run-${key}`, request_id: rid(1), path: 'a.md', code: 'import_failed', cursor_key: key, ...over });
      // Written in time order: the Rust store times each write with its own clock (writeCheckpointAt).
      const seeds: Array<[string, string, unknown]> = [
        ['managed-sync', 'c-superseded', cursor('run-s', rid(1))],
        ['managed-sync', 'c-done', cursor('run-d', rid(1), { done: true })],
        ['managed-sync', 'c-moved', cursor('run-m', rid(1))],
        ['managed-sync', 'c-slug', cursor('run-g', rid(2), { slugMode: 'tree' })],
        ['managed-sync', 'c-open', cursor('run-o', rid(3), { index: 1 })],
        ['managed-sync', 'c-retired', cursor('run-r', rid(3), { incarnation: 'old-inc' })],
        ['managed-sync', 'c-other', cursor('run-w', rid(5), { sourceId: 'wiki', incarnation: wikiInc })],
        ['managed-sync', 'c-gone', cursor('run-x', rid(6), { sourceId: 'gone', incarnation: goneInc })],
        ['managed-sync-manifest', 'run-m', [0, 1, 2, 3].map(i => ({ path: `p${i}.md` }))],
        ['managed-sync-failure', 'c-moved', failure('c-moved')],
        ['managed-sync-failure', 'f-orphan', failure('f-orphan')],
        ['managed-sync-failure', 'f-retired', failure('f-retired', { source_incarnation: 'old-inc' })],
        ['managed-sync-failure', 'c-retired', failure('c-retired', { source_incarnation: 'old-inc' })],
        ['managed-sync-failure', `repo:${inc}`, failure(`repo:${inc}`)],
        ['managed-sync-failure', 'f-gone', failure('f-gone', { source_id: 'gone', source_incarnation: goneInc })],
        ['managed-sync-pass', `repo:${inc}`, { obligations: { slug_mode: 'tree' }, telemetry: { pass_id: 'pass-1', outcome: 'open' } }],
      ];
      for (const [i, [op, key, value]] of seeds.entries()) {
        const keys = Array.isArray(value) ? value : [value];
        await writeCheckpointAt(engine, backend, op, key, keys, `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`);
      }
      await archiveSource(engine, backend, 'gone');

      // The incarnations and write times differ per arm, and the SQL arms record the time of what is written: compare them by role.
      const named = (value: unknown): unknown => JSON.parse(JSON.stringify(value), (_k, v) => typeof v !== 'string' ? v
        : /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) ? '<time>' : v.split(inc).join('<repo>').split(wikiInc).join('<wiki>').split(goneInc).join('<gone>'));
      const byKey = <T extends { cursor_key: string }>(rows: T[]) => [...rows].sort((a, b) => a.cursor_key.localeCompare(b.cursor_key));
      const sets = (rows: Awaited<ReturnType<typeof engine.listManagedSyncOrphanRowsets>>) => ({
        cursors: rows.cursors, failures: rows.failures, passes: rows.passes, retiredCursors: rows.retiredCursors, retiredFailures: rows.retiredFailures,
      });
      const result = named({
        cursors: byKey(await engine.listManagedSyncCursorFailureRows(null)),
        cursorsScoped: byKey(await engine.listManagedSyncCursorFailureRows(['wiki'])),
        orphans: sets(await engine.listManagedSyncOrphanRowsets(null, CHECKPOINT_MOVED_MESSAGE)),
        orphansScoped: sets(await engine.listManagedSyncOrphanRowsets(['wiki'], CHECKPOINT_MOVED_MESSAGE)),
        orphansOtherMessage: (await engine.listManagedSyncOrphanRowsets(['repo'], 'another message')).cursors.map(row => [row.cursor_key, row.checkpoint_moved, row.slug_mode_refused]),
        durable: (await engine.listDurableManagedSyncFailureKeys(['c-moved', 'f-orphan', 'f-gone', 'c-open', 'missing', 'c-moved'])).sort(),
      }) as Record<string, any>;
      const keysOf = (rows: Array<{ cursor_key: string }>) => rows.map(row => row.cursor_key);
      expect(keysOf(result.cursors)).toEqual(['c-gone', 'c-moved', 'c-open', 'c-other', 'c-slug', 'c-superseded']);
      expect(result.cursors.find((row: { cursor_key: string }) => row.cursor_key === 'c-slug').receipt).toEqual(
        { state: 'conflict', request_id: rid(2), error_code: 'slug_root_mode_mismatch', error_message: 'The slug root changed.', error_detail: { origin: 'parity' } });
      expect(result.cursors.find((row: { cursor_key: string }) => row.cursor_key === 'c-moved').failure).toMatchObject({ code: 'import_failed', cursor_key: 'c-moved' });
      expect(result.cursors.find((row: { cursor_key: string }) => row.cursor_key === 'c-moved').path).toBe('p3.md');
      // By source, then time: the live cursors of repo in the order they were written, then wiki's (the archived source's is left out).
      expect(keysOf(result.orphans.cursors)).toEqual(['c-superseded', 'c-moved', 'c-slug', 'c-open', 'c-other']);
      const flags = (rows: Array<Record<string, unknown>>) => Object.fromEntries(rows.map(row => [row.cursor_key, [row.checkpoint_moved, row.slug_mode_refused, row.superseded, row.pending_state]]));
      expect(flags(result.orphans.cursors)).toEqual({
        'c-moved': [true, false, false, 'failed'], 'c-open': [false, false, false, 'queued'], 'c-slug': [false, true, false, 'conflict'], 'c-superseded': [true, false, true, 'failed'],
        'c-other': [false, false, false, 'queued'],
      });
      expect(keysOf(result.orphans.failures)).toEqual(['f-orphan']);
      expect(keysOf(result.orphans.retiredFailures)).toEqual(['f-retired']);
      expect(keysOf(result.orphans.retiredCursors)).toEqual(['c-retired']);
      expect(result.orphans.passes.map((row: { cursor_key: string; state: string; request_id: string }) => [row.cursor_key, row.state, row.request_id])).toEqual([['repo:<repo>', 'failed', rid(4)]]);
      expect(result.durable).toEqual(['c-moved', 'f-gone', 'f-orphan']);
      return result;
    },
  );
});
