/**
 * BrainEngine parity: the doctor sync reads of engine-sql/doctor-sync.ts, which the sync checks and the readers they
 * share used to run through `engine.executeRaw` over `op_checkpoints`, `sources`, `pages`, `facts` and
 * `persistence_requests`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same answer on every engine arm (PGLite always; Postgres with DATABASE_URL; the
 *    Rust arm through test/engine-parity/harness.ts), on a brain nothing has written to and on a brain whose managed-sync
 *    cursors, failure rows, pass rows and manifests were written through the typed checkpoint writers: the blocked
 *    managed syncs `readBlockedManagedSyncs` lists, and each managed-sync read of doctor-checkpoints.ts and this file.
 *  - Regression: the Rust engine answered the empty value for every managed-sync read (its basis was that nothing
 *    writes those rows there), so a Rust brain with a stopped managed sync reported nothing blocked where PGLite and
 *    Postgres listed it, and the orphan and cursor-failure reads came back empty.
 *  - Why existing coverage misses it: the doctor check tests run these reads on PGLite only and never compare arms, and
 *    the cases that did compare them seeded no row.
 *  - Seam: none. Rows go in through typed writers (writeOpCheckpointRecord, insertWriteRequest), plus the harness
 *    fixture for an identity-downgrade record. Generated values (incarnations, ids, timestamps) are compared by shape.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { readBlockedManagedSyncs } from '../../src/core/persistence/sync-blocked.ts';
import { IDENTITY_DOWNGRADE_OP } from '../../src/core/sync-identity-downgrades.ts';
import { OWED_PURGE_OP, recordOwedPurge } from '../../src/core/persistence/derived-origin-hold.ts';
import { PURGE_PARK_OP, purgeParkKey, recordPurgeFailure } from '../../src/core/persistence/purge-parks.ts';
import { CHECKPOINT_MOVED_MESSAGE } from '../../src/core/persistence/sync-slug-mode.ts';
import { createSource, parityArms, recordIdentityDowngrade } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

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
    'a stopped managed sync is listed as blocked, and every managed-sync read finds the cursor, failure, pass and manifest rows written for it',
    { methods: ['putPage', 'softDeletePage', 'readPageOrigin', 'readSourceIncarnation', 'writeOpCheckpointRecord', 'insertWriteRequest',
      'lockPersistenceCounters', 'recordOwedPurgeRows', 'deleteOriginHoldRows', 'recordPurgeFailureRecord',
      'listUnfinishedManagedSyncCursors', 'listManagedSyncPassStops', 'listManagedSyncBacklogHeaders', 'readManagedSyncPassRow',
      'listLiveManagedSyncPassRows', 'listCheckpointBlockedSources', 'listOpenIdentityDowngrades', 'listPurgeParks',
      'listManagedSyncCursorFailureRows', 'listManagedSyncOrphanRowsets', 'listDurableManagedSyncFailureKeys'],
    timeout: 90_000 },
    async (engine, backend) => {
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      const inc = String((await engine.readSourceIncarnation('default'))!.incarnation);
      const retired = '55555555-5555-4555-8555-555555555555';
      const principal = { authority: { writer: { principal: { kind: 'local_cli', id: PRINCIPAL } } } };
      const failure = (key: string, over: Record<string, unknown> = {}) => ({
        source_id: 'default', source_incarnation: inc, path: `docs/${key}.md`, code: 'write_failed', message: `${key} failed`, request_id: REQUEST,
        run_id: `run-${key}`, target: 'abc123', cursor_key: key, phase: 'write', state: 'stopped', observation_id: `obs-${key}`,
        first_seen: '2026-01-01T00:00:00.000Z', attempts: 2, ...over,
      });
      const cursor = (key: string, over: Record<string, unknown> = {}) => ({
        sourceId: 'default', incarnation: inc, runId: `run-${key}`, done: false, index: 1, total: 3, target: 'abc123', syncOptions: {}, processingOptions: {},
        pending: { requestId: REQUEST, intent: { kind: 'managed_sync_checkpoint' } }, ...principal, ...over,
      });
      const write = (op: string, key: string, record: unknown) => engine.writeOpCheckpointRecord(op, key, [record]);
      // A failure recorded before its cursor was saved no longer holds the cursor back: the run moved on.
      await write('managed-sync-failure', 'c-hidden', failure('c-hidden'));
      await pause();
      await write('managed-sync', 'c-hidden', cursor('c-hidden'));
      await pause(); // PGLite stamps whole milliseconds: keep the write order visible in the stamps
      await write('managed-sync', 'c-blocked', cursor('c-blocked'));
      await write('managed-sync', 'c-draining', cursor('c-draining', { pending: undefined }));
      await pause(); // PGLite stamps whole milliseconds: a later finished pass must be a later millisecond to supersede these
      await write('managed-sync', 'c-done', cursor('c-done', { done: true }));
      await write('managed-sync', 'c-retired', cursor('c-retired', { incarnation: retired }));
      await write('managed-sync', 'c-other', cursor('c-other', { sourceId: 'other' }));
      await write('managed-sync-manifest', 'run-c-blocked', [{ path: 'docs/a.md' }, { path: 'docs/b.md' }]);
      await pause();
      await write('managed-sync-failure', 'c-blocked', failure('c-blocked'));
      await write('managed-sync-failure', 'c-draining', failure('c-draining', { code: 'sync_incomplete' }));
      await write('managed-sync-failure', 'stop-1', failure('stop-1', { path: '<discovery>' }));
      await write('managed-sync-failure', 'stop-other', failure('stop-other', { source_id: 'other', source_incarnation: 'elsewhere' }));
      await write('managed-sync-failure', 'fail-retired', failure('fail-retired', { source_incarnation: retired }));
      await engine.lockPersistenceCounters([`principal:local_cli:${PRINCIPAL}`, 'brain']);
      await engine.insertWriteRequest({
        principalKind: 'local_cli', principalId: PRINCIPAL, requestId: REQUEST, operation: 'managed_sync_checkpoint', sourceId: 'default',
        sourceIncarnation: inc, pageId: null, slug: 'managed-sync', worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64), intent: {}, authority: {},
        intentBytes: 10, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'v-test', admitterHostId: null,
        counterKeys: [`principal:local_cli:${PRINCIPAL}`, 'brain'], clientRequestId: null, state: 'queued', deferredRefreshId: null,
      });
      const blocked = await readBlockedManagedSyncs(engine, ['default']);
      const scoped = [['default'], ['other'], []] as const;
      const reads = {
        blocked,
        cursors: (await engine.listUnfinishedManagedSyncCursors()).sort(),
        stops: byKey(await engine.listManagedSyncPassStops(), row => row.fingerprint),
        stopsScoped: await Promise.all(scoped.map(async ids => (await engine.listManagedSyncPassStops(ids)).map(row => row.fingerprint).sort())),
        headers: byKey(await engine.listManagedSyncBacklogHeaders(), row => (row as unknown as { runId: string }).runId),
        checkpointBlocked: await Promise.all([undefined, ...scoped].map(async ids => (await engine.listCheckpointBlockedSources(ids ? [...ids] : undefined)).sort())),
        cursorFailures: byKey(await engine.listManagedSyncCursorFailureRows(null), row => row.cursor_key),
        cursorFailuresScoped: await Promise.all(scoped.map(async ids => (await engine.listManagedSyncCursorFailureRows([...ids])).map(row => row.cursor_key).sort())),
        orphans: await orphans(engine, null),
        orphansScoped: await orphans(engine, ['default']),
        durable: (await engine.listDurableManagedSyncFailureKeys(['c-blocked', 'nope', 'fail-retired', 'c-done'])).sort(),
      };
      // The pass row, the identity-downgrade record and the purge park need a page, and are read after the sync rows above.
      await write('managed-sync-pass', `default:${inc}`, { incarnation: inc, source_id: 'default', obligations: { slug_mode: 'flat' }, telemetry: { pass_id: 'pass-1', outcome: 'open' } });
      await write('managed-sync-pass', `other:${retired}`, { incarnation: retired, source_id: 'other', telemetry: { pass_id: 'pass-2' } });
      const note = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Body of ${slug}.`, timeline: '', source_path: `${slug}.md` }, { sourceId: 'default' });
      for (const slug of ['notes/a', 'notes/b']) { await note(slug); await engine.softDeletePage(slug, { sourceId: 'default' }); }
      await note('notes/a2');
      await recordIdentityDowngrade(engine, backend, 'default', 'notes/a', { from: 'notes/a.md', to: 'notes/a2.md', recorded_at: '2026-01-02T00:00:00.000Z' });
      await recordIdentityDowngrade(engine, backend, 'default', 'notes/b', { from: 'notes/b.md', to: 'notes/b2.md', recorded_at: '2026-01-01T00:00:00.000Z', disposition: { kind: 'closed', at: '2026-01-03T00:00:00.000Z' } });
      const idB = Number((await engine.readPageOrigin({ sourceId: 'default', slug: 'notes/b' }))!.id);
      await recordOwedPurge(engine, idB, 'probe');
      const deleted = (await engine.readOpCheckpointDoc(OWED_PURGE_OP, String(idB)) as { deleted_us: string }).deleted_us;
      await engine.deleteOriginHoldRows(OWED_PURGE_OP, [idB]);
      await recordPurgeFailure(engine, { source_id: 'default', slug: 'notes/b', deleted_us: deleted, code: 'write_failed', reason: 'held' });
      await recordPurgeFailure(engine, { source_id: 'default', slug: 'notes/b', deleted_us: '1', code: 'write_failed', reason: 'stale' });
      const passRead = await engine.readManagedSyncPassRow('managed-sync-pass', `default:${inc}`);
      const result = {
        ...reads,
        pass: passRead && { value: passRead.value, stamped: !Number.isNaN(Date.parse(String(passRead.updated_at))), read: !Number.isNaN(Date.parse(String(passRead.read_at))) },
        passMissing: await engine.readManagedSyncPassRow('managed-sync-pass', 'default:nope'),
        livePasses: await Promise.all([undefined, ['default'], ['other'], []].map(async ids => (await engine.listLiveManagedSyncPassRows('managed-sync-pass', ids))
          .map(row => ({ source_id: row.source_id, value: row.value, stamped: !Number.isNaN(Date.parse(String(row.updated_at))) })))),
        downgrades: await Promise.all([undefined, ['default'], ['other']].map(async ids => (await engine.listOpenIdentityDowngrades(IDENTITY_DOWNGRADE_OP, ids))
          .map(row => ({ old_slug: row.record.old_slug, to: row.record.to, new_slugs: row.new_slugs })))),
        purgeParks: (await engine.listPurgeParks(PURGE_PARK_OP)).map(row => ({ keyIsLive: row.fingerprint === purgeParkKey('default', 'notes/b', deleted), reason: (row.park as { reason?: string }).reason })),
      };
      expect(norm(result.blocked.map(({ source_id, code }) => ({ source_id, code })))).toEqual([{ source_id: 'default', code: 'write_failed' }]);
      expect(result.cursors).toEqual(['c-blocked', 'c-draining', 'c-other', 'c-retired']);
      expect(result.checkpointBlocked).toEqual([['default', 'other'], ['default'], ['other'], []]);
      expect(result.durable).toEqual(['c-blocked', 'fail-retired']);
      expect(result.purgeParks).toEqual([{ keyIsLive: true, reason: 'held' }]);
      expect(result.livePasses[0]!.map(row => row.source_id)).toEqual(['default']);
      return norm(result);
    },
  );
});

const PRINCIPAL = '33333333-3333-4333-8333-333333333333';
const REQUEST = '44444444-4444-4444-8444-444444444444';
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;
const ISO = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}(:?\d{2})?)?\b/g;

/** The generated parts of a value (UUIDs, SHA-256 digests, timestamps) reduced to their shape. */
function norm<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replace(/\b[0-9a-f]{64}\b/g, '<sha256>').replace(UUID, m => (m === PRINCIPAL || m === REQUEST ? m : '<uuid>')).replace(ISO, '<ts>'));
}

/** The rows ordered by `key` (the statements leave their order to the database). */
const byKey = <T>(rows: T[], key: (row: T) => string): T[] => [...rows].sort((a, b) => key(a).localeCompare(key(b)));

/** The orphan rowsets, each in the order the classification reads them. */
const orphans = (engine: BrainEngine, ids: string[] | null) => engine.listManagedSyncOrphanRowsets(ids, CHECKPOINT_MOVED_MESSAGE);

/** A pause long enough for the next write to carry a later stamp than the last (the arms stamp with their own clocks). */
const pause = () => new Promise(resolve => setTimeout(resolve, 8));
