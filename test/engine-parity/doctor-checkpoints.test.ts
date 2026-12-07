/**
 * BrainEngine parity: the doctor checkpoint reads of engine-sql/doctor-checkpoints.ts, which doctor checks and the
 * readers they share used to run through `engine.executeRaw` over `op_checkpoints` and `ingest_log`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same answer on every engine arm (PGLite always; Postgres with DATABASE_URL; the
 *    Rust arm through test/engine-parity/harness.ts), on a brain nothing wrote to and on one holding rows: the purge
 *    parks, the managed-sync cursors, failures and pass rows, the identity-downgrade records, the held managed atoms
 *    and the credential re-chunk holds each list what the engine's own writers recorded, with Postgres's filters.
 *  - Regression: the Rust members answered the empty value without reading the store, so a Rust brain's doctor saw no
 *    parked purge, no blocked sync, no held atom and no re-chunk hold while the same brain on PGLite or Postgres did.
 *  - Why existing coverage misses it: the doctor check tests run these reads on PGLite only and never compare arms, and
 *    the first case below reads a brain nothing has written to.
 *  - Seam: typed writers only: putPage, softDeletePage, recordPurgeFailure, recordManagedSyncFailure and
 *    runSyncStatement('checkpoint_put_first') for the sync rows, recordIdentityDowngrades for the identity downgrades, and
 *    writeOpCheckpointRecord for the managed-atoms and credential-reseal-hold rows, which have no other writer on a
 *    Rust brain (their writers run through executeRaw). Stamps and generated ids differ by arm and are labelled.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { OWED_PURGE_OP, recordOwedPurge } from '../../src/core/persistence/derived-origin-hold.ts';
import { PURGE_PARK_OP, purgeParkKey, recordPurgeFailure } from '../../src/core/persistence/purge-parks.ts';
import { recordManagedSyncFailure } from '../../src/core/persistence/sync-failures.ts';
import { MANAGED_SYNC_PASS_OP } from '../../src/core/engine-sql/sync-hold-store.ts';
import { STORAGE_ROLE } from '../../src/core/storage-manifest/door.ts';
import { SYNC_ADMISSION_KEY, SYNC_ADMISSION_SETTING_PARAMS } from '../../src/core/persistence/sync-admission.ts';
import { CREDENTIAL_RESEAL_PRODUCER } from '../../src/core/page-state/credential-reseal.ts';
import { recordIdentityDowngrades } from '../../src/core/sync-identity-downgrades.ts';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const LAST_KNOWN_OP = 'doctor-last-known';

async function absorb(engine: BrainEngine, source_id: string, summary: string, source_type = 'facts:absorb'): Promise<void> {
  await engine.logIngest({ source_id, source_type, source_ref: 'ref', pages_updated: [], summary });
}

describe('doctor checkpoint reads', () => {
  parityTest(
    'the op_checkpoints reads find no row on a brain nothing has written to',
    { methods: ['listFenceCandidateRecords', 'listDerivedOriginParks', 'listPurgeParks', 'readSoakCounterRows',
      'listUnfinishedManagedSyncCursors', 'listManagedSyncPassStops', 'listManagedSyncBacklogHeaders', 'readManagedSyncPassRow',
      'listLiveManagedSyncPassRows', 'listCheckpointBlockedSources', 'listOpenIdentityDowngrades', 'listHeldManagedAtomRows',
      'readDoctorLastKnown', 'listCredentialResealHoldRows'] },
    async (engine) => {
      const empty = {
        fence: await engine.listFenceCandidateRecords('fence-candidate'),
        fenceScoped: await engine.listFenceCandidateRecords('fence-candidate', ['default']),
        derived: await engine.listDerivedOriginParks('derived-origin-park'),
        purge: await engine.listPurgeParks('purge-deleted-park'),
        soak: await engine.readSoakCounterRows('sync-soak-counters', ['2026-11-19', '2026-11-18']),
        cursors: await engine.listUnfinishedManagedSyncCursors(),
        stops: await engine.listManagedSyncPassStops(),
        stopsScoped: await engine.listManagedSyncPassStops(['default']),
        headers: await engine.listManagedSyncBacklogHeaders(),
        passRow: await engine.readManagedSyncPassRow('managed-sync-pass', 'default:1'),
        livePasses: await engine.listLiveManagedSyncPassRows('managed-sync-pass'),
        blocked: await engine.listCheckpointBlockedSources(['default']),
        downgrades: await engine.listOpenIdentityDowngrades('sync-identity-downgrade'),
        held: await engine.listHeldManagedAtomRows(undefined, 'storage'),
        lastKnown: await engine.readDoctorLastKnown(LAST_KNOWN_OP),
        resealHolds: await engine.listCredentialResealHoldRows(CREDENTIAL_RESEAL_PRODUCER),
        resealHoldsScoped: await engine.listCredentialResealHoldRows(CREDENTIAL_RESEAL_PRODUCER, ['default']),
      };
      expect(empty).toEqual({
        fence: [], fenceScoped: [], derived: [], purge: [], soak: [], cursors: [], stops: [], stopsScoped: [], headers: [],
        passRow: null, livePasses: [], blocked: [], downgrades: [], held: [], lastKnown: [], resealHolds: [], resealHoldsScoped: [],
      });
      return empty;
    },
  );

  parityTest(
    'doctor last-known rows read back what was written, and a later write replaces the entry',
    { methods: ['writeDoctorLastKnown', 'readDoctorLastKnown'] },
    async (engine) => {
      await engine.writeDoctorLastKnown(LAST_KNOWN_OP, []);
      const none = await engine.readDoctorLastKnown(LAST_KNOWN_OP);
      await engine.writeDoctorLastKnown(LAST_KNOWN_OP, [
        { entry: 'connectors', value: { checks: [{ name: 'connectors', status: 'ok', message: 'fine' }], measured_at: '2026-11-19T10:00:00.000Z', elapsed_ms: 12, emits: ['connectors'] } },
        { entry: 'queue', value: { measured_at: '2026-11-19T10:00:01.000Z', elapsed_ms: 3, checks: [] } },
      ]);
      await engine.writeDoctorLastKnown('another-op', [{ entry: 'queue', value: { checks: [], measured_at: 'other', elapsed_ms: 0 } }]);
      const sorted = async () => (await engine.readDoctorLastKnown(LAST_KNOWN_OP)).sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
      const first = await sorted();
      await engine.writeDoctorLastKnown(LAST_KNOWN_OP, [{ entry: 'queue', value: { measured_at: '2026-11-19T11:00:00.000Z', elapsed_ms: 5, checks: [] } }]);
      const replaced = await sorted();
      expect(none).toEqual([]);
      expect(first.map((row) => row.fingerprint)).toEqual(['connectors', 'queue']);
      expect(replaced.map((row) => (row.entry as { measured_at: string }).measured_at)).toEqual(['2026-11-19T10:00:00.000Z', '2026-11-19T11:00:00.000Z']);
      // The key order of a stored value is the jsonb order (length, then bytes) on every engine.
      return { none, first: JSON.stringify(first), replaced: JSON.stringify(replaced) };
    },
  );

  parityTest(
    'the latest connector receipt is the newest connector row, and null with none',
    { methods: ['logIngest', 'readLatestConnectorReceipt'] },
    async (engine) => {
      const none = await engine.readLatestConnectorReceipt();
      await absorb(engine, 'default', 'synced 3', 'connector');
      await absorb(engine, 'default', 'synced 4 DRIFT: 2 skipped', 'connector');
      await absorb(engine, 'default', 'imported 9', 'markdown');
      const latest = await engine.readLatestConnectorReceipt();
      expect({ none, latest }).toEqual({ none: null, latest: 'synced 4 DRIFT: 2 skipped' });
      return { none, latest };
    },
  );

  parityTest(
    'facts-absorb failure groups count the last 24 hours by source and reason',
    { methods: ['logIngest', 'listFactsAbsorbFailureGroups'] },
    async (engine) => {
      const none = await engine.listFactsAbsorbFailureGroups();
      await absorb(engine, 'work', 'timeout: a');
      await absorb(engine, 'default', 'timeout: b');
      await absorb(engine, 'default', 'timeout: c');
      await absorb(engine, 'default', 'parse_error');
      await absorb(engine, 'default', 'timeout: not an absorb row', 'markdown');
      const groups = await engine.listFactsAbsorbFailureGroups();
      const now = Date.now();
      for (const group of groups) {
        const age = now - new Date(group.newest).getTime();
        expect(age).toBeGreaterThanOrEqual(-60_000);
        expect(age).toBeLessThan(60_000);
      }
      const counts = groups.map((group) => ({ source_id: group.source_id, reason: group.reason, n: Number(group.n) }));
      expect({ none, counts }).toEqual({ none: [], counts: [
        { source_id: 'default', reason: 'timeout', n: 2 },
        { source_id: 'default', reason: 'parse_error', n: 1 },
        { source_id: 'work', reason: 'timeout', n: 1 },
      ] });
      return { none, counts };
    },
  );

  parityTest(
    'the sync-admission setting row carries the config value and no dating row until one is written',
    { methods: ['setConfig', 'readSyncAdmissionSettingRow'] },
    async (engine) => {
      const unset = await engine.readSyncAdmissionSettingRow(...(SYNC_ADMISSION_SETTING_PARAMS as [string, string, string]));
      await engine.setConfig(SYNC_ADMISSION_KEY, 'open');
      const stored = await engine.readSyncAdmissionSettingRow(...(SYNC_ADMISSION_SETTING_PARAMS as [string, string, string]));
      expect({ unset, stored }).toEqual({
        unset: { stored: null, row_value: null, set_at: null },
        stored: { stored: 'open', row_value: null, set_at: null },
      });
      return { unset, stored };
    },
  );

  // ---- Non-empty brains: each read lists what the engine's own writers recorded. ----

  const note = (slug: string) => ({ type: 'note' as const, title: slug, compiled_truth: `Body of ${slug}.`, timeline: '' });
  /** A stamp as the arm returns it (a Date, or the text of one): present and a real time. */
  const stamp = (value: unknown): string => {
    const at = value instanceof Date ? value.getTime() : Date.parse(String(value));
    return Number.isNaN(at) ? `not a stamp: ${String(value)}` : '<stamp>';
  };
  const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  const incarnationOf = async (engine: BrainEngine, id: string) => String((await engine.readSourceState(id))!.incarnation);
  const nap = () => Bun.sleep(8);

  /** A tombstone's `deleted_us`, read off the owed-purge record the engine writes for it (then removed again). */
  async function deletedUs(engine: BrainEngine, id: number): Promise<string> {
    await recordOwedPurge(engine, id, 'probe');
    const doc = await engine.readOpCheckpointDoc(OWED_PURGE_OP, String(id)) as { deleted_us: string };
    await engine.deleteOriginHoldRows(OWED_PURGE_OP, [id]);
    return doc.deleted_us;
  }

  parityTest(
    'purge parks list the failure records whose tombstone still exists as recorded',
    { methods: ['putPage', 'softDeletePage', 'restorePage', 'readLivePageIdBySlug', 'recordPurgeFailureRecord', 'listPurgeParks'] },
    async (engine) => {
      const ids = new Map<string, number>();
      for (const slug of ['p/live', 'p/gone', 'p/moved', 'p/back']) {
        await engine.putPage(slug, note(slug), { sourceId: 'default' });
        ids.set(slug, (await engine.readLivePageIdBySlug(slug, 'default'))!);
      }
      for (const slug of ['p/gone', 'p/moved', 'p/back']) await engine.softDeletePage(slug, { sourceId: 'default' });
      const fail = (slug: string, deleted_us: string, reason: string) => recordPurgeFailure(engine, { source_id: 'default', slug, deleted_us, code: 'write_failed', reason });
      const goneUs = await deletedUs(engine, ids.get('p/gone')!);
      await fail('p/gone', goneUs, 'first');
      await fail('p/gone', goneUs, 'second');
      await fail('p/moved', '1', 'the tombstone moved');
      await fail('p/live', '1', 'the page is live');
      await fail('p/ghost', '1', 'no such page');
      await fail('p/back', await deletedUs(engine, ids.get('p/back')!), 'restored below');
      await engine.restorePage('p/back', { sourceId: 'default' });
      const parks = (await engine.listPurgeParks(PURGE_PARK_OP)).sort((a, b) => bytes(a.fingerprint, b.fingerprint));
      const listed = parks.map((row) => ({
        slug: row.park.slug, failures: row.park.failures, reason: row.park.reason, code: row.park.code, version: typeof row.park.version,
        key: row.fingerprint === purgeParkKey('default', row.park.slug, row.park.deleted_us),
        us: row.park.deleted_us === goneUs,
      }));
      expect(listed).toEqual([{ slug: 'p/gone', failures: 2, reason: 'second', code: 'write_failed', version: 'string', key: true, us: true }]);
      return listed;
    },
  );

  const header = (sourceId: string, incarnation: string | undefined, runId: string, extra: Record<string, unknown> = {}) =>
    ({ runId, index: 1, total: 4, sourceId, ...(incarnation === undefined ? {} : { incarnation }), target: null, from: null, done: false, ...extra });
  const putRow = (engine: BrainEngine, op: string, fingerprint: string, record: unknown) =>
    engine.runSyncStatement('checkpoint_put_first', [op, fingerprint, JSON.stringify(record)]);
  const failure = (engine: BrainEngine, cursor_key: string, source_id: string, source_incarnation: string) => recordManagedSyncFailure(engine, {
    source_id, source_incarnation, path: `notes/${cursor_key}.md`, code: 'storage_error', message: 'The write did not commit.', request_id: null,
    run_id: `run-${cursor_key}`, target: null, cursor_key, phase: 'freeze', state: 'failed', observation_id: `obs-${cursor_key}`,
  });

  parityTest(
    'managed-sync cursors, failure stops, backlog headers and checkpoint-blocked sources read the rows the sync writers recorded',
    { methods: ['runSyncStatement', 'readSourceState', 'listUnfinishedManagedSyncCursors', 'listManagedSyncPassStops', 'listManagedSyncBacklogHeaders', 'listCheckpointBlockedSources'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      await createSource(engine, backend, 'gone', {}, '/srv/brain/gone');
      await archiveSource(engine, backend, 'gone');
      const inc = { default: await incarnationOf(engine, 'default'), other: await incarnationOf(engine, 'other'), gone: await incarnationOf(engine, 'gone') };
      const checkpoint = { pending: { requestId: 'req-1', intent: { kind: 'managed_sync_checkpoint' } } };
      // A failure older than its cursor sits before it, so the cursor is not listed; one at or after it is.
      await failure(engine, 'c-before', 'default', inc.default);
      await nap();
      await putRow(engine, 'managed-sync', 'c-open', header('default', inc.default, 'c-open'));
      await putRow(engine, 'managed-sync', 'c-before', header('default', inc.default, 'c-before'));
      await putRow(engine, 'managed-sync', 'c-after', header('default', inc.default, 'c-after'));
      await nap();
      await failure(engine, 'c-after', 'default', inc.default);
      await putRow(engine, 'managed-sync', 'c-done', header('default', inc.default, 'c-done', { done: true }));
      await putRow(engine, 'managed-sync', 'c-ghost', header('ghost', inc.default, 'c-ghost'));
      await putRow(engine, 'managed-sync', 'c-stale', header('default', 'stale', 'c-stale'));
      await putRow(engine, 'managed-sync', 'c-noinc', header('other', undefined, 'c-noinc'));
      await putRow(engine, 'managed-sync', 'c-arch', header('gone', inc.gone, 'c-arch', checkpoint));
      await putRow(engine, 'managed-sync', 'c-block', header('other', inc.other, 'c-block', checkpoint));
      await putRow(engine, 'managed-sync', 'c-block-done', header('default', inc.default, 'c-block-done', { ...checkpoint, done: true }));
      await putRow(engine, 'managed-sync', 'c-plain', header('default', inc.default, 'c-plain', { pending: { requestId: 'req-2', intent: { kind: 'managed_atom_page' } } }));
      // Failure rows with no cursor: the stops a pass left.
      await failure(engine, 'f-default', 'default', inc.default);
      await failure(engine, 'f-other', 'other', inc.other);
      await failure(engine, 'f-gone', 'gone', inc.gone);
      await failure(engine, 'f-stale', 'default', 'stale');
      await failure(engine, 'f-ghost', 'ghost', inc.default);

      const label = (id: string, incarnation: string | undefined) => incarnation === undefined ? null : incarnation === inc[id as keyof typeof inc] ? '<live>' : incarnation;
      const byFingerprint = <T extends { fingerprint: string }>(rows: T[]) => [...rows].sort((a, b) => bytes(a.fingerprint, b.fingerprint));
      const stops = async (ids?: string[]) => byFingerprint(await engine.listManagedSyncPassStops(ids)).map((row) => ({ fingerprint: row.fingerprint, source: row.failure.source_id, code: row.failure.code, at: stamp(row.updated_at) }));
      const out = {
        cursors: (await engine.listUnfinishedManagedSyncCursors()).sort(bytes),
        stops: await stops(),
        stopsOther: await stops(['other']),
        stopsNone: await stops([]),
        headers: (await engine.listManagedSyncBacklogHeaders())
          .map((row) => row as typeof row & { runId?: string; incarnation?: string })
          .map((h) => ({ run: h.runId as string, source: h.sourceId, incarnation: label(h.sourceId, h.incarnation) })).sort((a, b) => bytes(a.run, b.run)),
        blocked: (await engine.listCheckpointBlockedSources()).sort(bytes),
        blockedDefault: await engine.listCheckpointBlockedSources(['default']),
        blockedOther: await engine.listCheckpointBlockedSources(['other', 'gone']),
      };
      expect(out.cursors).toEqual(['c-after', 'c-arch', 'c-block', 'c-ghost', 'c-noinc', 'c-open', 'c-plain', 'c-stale']);
      expect(out.stops.map((row) => row.fingerprint)).toEqual(['f-default', 'f-gone', 'f-other']);
      expect(out.stopsOther.map((row) => row.fingerprint)).toEqual(['f-other']);
      expect(out.stopsNone).toEqual([]);
      expect(out.headers.map((h) => h.run)).toEqual(['c-after', 'c-arch', 'c-before', 'c-block', 'c-noinc', 'c-open', 'c-plain']);
      expect(out.blocked).toEqual(['other']);
      expect(out.blockedDefault).toEqual([]);
      expect(out.blockedOther).toEqual(['other']);
      return out;
    },
  );

  parityTest(
    'managed-sync pass rows read back as the row, its write time and the clock, and list per live source incarnation',
    { methods: ['runSyncStatement', 'readSourceState', 'readManagedSyncPassRow', 'listLiveManagedSyncPassRows'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      await createSource(engine, backend, 'gone', {}, '/srv/brain/gone');
      await archiveSource(engine, backend, 'gone');
      const inc: Record<string, string> = {};
      for (const id of ['default', 'other', 'gone']) inc[id] = await incarnationOf(engine, id);
      const value = (id: string, incarnation: string) => ({ source_id: id, incarnation, obligations: { converged: null }, telemetry: { pass_id: `pass-${id}` } });
      for (const id of ['default', 'other', 'gone']) await putRow(engine, MANAGED_SYNC_PASS_OP, `${id}:${inc[id]}`, value(id, inc[id]!));
      await putRow(engine, MANAGED_SYNC_PASS_OP, 'default:stale', value('default', 'stale'));
      await putRow(engine, 'managed-sync-pass-other', `default:${inc.default}`, value('default', 'another op'));
      const shaped = (row: { value: unknown; updated_at: unknown; read_at: unknown } | null) => row && {
        pass: (row.value as { telemetry: { pass_id: string } }).telemetry.pass_id, incarnation: (row.value as { incarnation: string }).incarnation === inc[(row.value as { source_id: string }).source_id] ? '<live>' : 'other',
        updated: stamp(row.updated_at), read: stamp(row.read_at), clockAfterWrite: Date.parse(String(row.read_at instanceof Date ? row.read_at.toISOString() : row.read_at)) >= Date.parse(String(row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at)) - 1,
      };
      const live = async (ids?: string[]) => (await engine.listLiveManagedSyncPassRows(MANAGED_SYNC_PASS_OP, ids)).sort((a, b) => bytes(a.source_id, b.source_id))
        .map((row) => ({ source_id: row.source_id, ...shaped(row)! }));
      const out = {
        one: shaped(await engine.readManagedSyncPassRow(MANAGED_SYNC_PASS_OP, `default:${inc.default}`)),
        stale: shaped(await engine.readManagedSyncPassRow(MANAGED_SYNC_PASS_OP, 'default:stale')),
        none: await engine.readManagedSyncPassRow(MANAGED_SYNC_PASS_OP, 'default:nothing'),
        live: await live(),
        liveOther: await live(['other', 'missing']),
        liveNone: await live([]),
      };
      expect(out.one).toEqual({ pass: 'pass-default', incarnation: '<live>', updated: '<stamp>', read: '<stamp>', clockAfterWrite: true });
      expect(out.stale?.pass).toBe('pass-default');
      expect(out.none).toBeNull();
      expect(out.live.map((row) => row.source_id)).toEqual(['default', 'gone', 'other']);
      expect(out.liveOther.map((row) => row.source_id)).toEqual(['other']);
      expect(out.liveNone).toEqual([]);
      return out;
    },
  );

  parityTest(
    'open identity downgrades list oldest first with the live slugs at the new path, for every source or the named ones',
    { methods: ['putPage', 'softDeletePage', 'readIdentityDowngradeOldPage', 'readRenameIdentityRows', 'countIdentityDowngradeCarry', 'writeOpCheckpointRecord', 'listOpenIdentityDowngrades'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      const page = (slug: string, sourceId: string, sourcePath: string) => engine.putPage(slug, { ...note(slug), source_path: sourcePath }, { sourceId });
      const gone = async (slug: string, sourceId: string) => { await page(slug, sourceId, `${slug}.md`); await engine.softDeletePage(slug, { sourceId }); };
      // Deleted oldest first: recordIdentityDowngrades stamps each record with its old page's deleted_at.
      await gone('notes/b', 'default');
      await gone('notes/a', 'default');
      await gone('notes/h', 'other');
      await gone('notes/c', 'default');
      await page('notes/a2', 'default', 'notes/a2.md');
      await page('notes/h2', 'other', 'notes/h2.md');
      const pair = (from: string, to: string) => ({ from, to, similarity: 0.4, reason: 'no_identity_signal' as const });
      await recordIdentityDowngrades(engine, 'default', [pair('notes/b.md', 'notes/never.md'), pair('notes/a.md', 'notes/a2.md')]);
      await recordIdentityDowngrades(engine, 'other', [pair('notes/h.md', 'notes/h2.md')]);
      // A page that was never deleted has nothing to carry and no record.
      await recordIdentityDowngrades(engine, 'default', [pair('notes/a2.md', 'notes/c.md')]);
      const view = (rows: Awaited<ReturnType<BrainEngine['listOpenIdentityDowngrades']>>) => rows.map((row) => ({ old_slug: row.record.old_slug, source_id: row.record.source_id, to: row.record.to, new_slugs: row.new_slugs }));
      const out = {
        all: view(await engine.listOpenIdentityDowngrades('sync-identity-downgrade')),
        other: view(await engine.listOpenIdentityDowngrades('sync-identity-downgrade', ['other', 'missing'])),
        none: view(await engine.listOpenIdentityDowngrades('sync-identity-downgrade', [])),
      };
      expect(out.all).toEqual([
        { old_slug: 'notes/b', source_id: 'default', to: 'notes/never.md', new_slugs: null },
        { old_slug: 'notes/a', source_id: 'default', to: 'notes/a2.md', new_slugs: ['notes/a2'] },
        { old_slug: 'notes/h', source_id: 'other', to: 'notes/h2.md', new_slugs: ['notes/h2'] },
      ]);
      expect(out.other.map((row) => row.old_slug)).toEqual(['notes/h']);
      expect(out.none).toEqual([]);
      return out;
    },
  );

  parityTest(
    'held managed atoms list the oldest held row of each request, of live sources and live pages, that no later run completed',
    { methods: ['putPage', 'softDeletePage', 'getPage', 'readSourceState', 'writeOpCheckpointRecord', 'listHeldManagedAtomRows'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      await createSource(engine, backend, 'store', { role: STORAGE_ROLE }, '/srv/brain/store');
      const inc: Record<string, string> = {};
      for (const id of ['default', 'other', 'store']) inc[id] = await incarnationOf(engine, id);
      const pages = new Map<string, { id: number; hash: string }>();
      for (const [slug, sourceId] of [['a/one', 'default'], ['a/two', 'default'], ['a/gone', 'default'], ['a/changed', 'default'], ['a/other', 'other']] as const) {
        await engine.putPage(slug, note(slug), { sourceId });
        const page = (await engine.getPage(slug, { sourceId }))!;
        pages.set(slug, { id: Number(page.id), hash: page.content_hash! });
      }
      await engine.softDeletePage('a/gone', { sourceId: 'default' });
      const atom = (fingerprint: string, record: Record<string, unknown>) => engine.writeOpCheckpointRecord('managed-atoms', fingerprint, [record]);
      const held = (sourceId: string, slug: string | null, extra: Record<string, unknown>) => ({
        sourceId, incarnation: inc[sourceId], held: true, failure: 'extraction_failed', attempts: 3, kind: slug ? 'page' : 'transcript',
        ...(slug ? { pageId: String(pages.get(slug)!.id), contentHash: pages.get(slug)!.hash } : { contentHash: 'hash-t' }), ...extra,
      });
      // r1: two rows, the earlier one is listed. r2/r3: a transcript and a page. Not listed: stale hash, deleted page, finished run,
      // not held, the storage role, a previous incarnation. r0 has no request id.
      await atom('h-r1-a', held('default', 'a/one', { requestId: 'r1' }));
      await nap();
      await atom('h-r1-b', held('default', 'a/two', { requestId: 'r1' }));
      await atom('h-r2', held('default', null, { requestId: 'r2', locator: 'transcripts/t2' }));
      await atom('h-r3', held('other', 'a/other', { requestId: 'r3', attempts: 5 }));
      await atom('h-r0', held('default', null, { locator: 'transcripts/t0' }));
      await atom('h-stale', held('default', 'a/changed', { requestId: 'r4', contentHash: 'an older hash' }));
      await atom('h-deleted', held('default', 'a/gone', { requestId: 'r5' }));
      await atom('h-done', held('default', null, { requestId: 'r6', locator: 'transcripts/t6' }));
      await atom('done-t6', { sourceId: 'default', incarnation: inc.default, kind: 'transcript', locator: 'transcripts/t6', contentHash: 'hash-t' });
      await atom('h-failed-later', held('default', null, { requestId: 'r7', locator: 'transcripts/t7' }));
      await atom('failed-t7', { sourceId: 'default', incarnation: inc.default, kind: 'transcript', locator: 'transcripts/t7', contentHash: 'hash-t', failure: 'extraction_failed' });
      await atom('h-unheld', { ...held('default', null, { requestId: 'r8', locator: 'transcripts/t8' }), held: false });
      await atom('h-store', held('store', null, { requestId: 'r9', locator: 'transcripts/t9' }));
      await atom('h-oldinc', { ...held('default', null, { requestId: 'r10', locator: 'transcripts/t10' }), incarnation: 'stale' });
      const shaped = async (ids?: string[]) => (await engine.listHeldManagedAtomRows(ids, STORAGE_ROLE)).map((row) => ({ ...row, held_at: stamp(row.held_at), attempts: String(row.attempts) }))
        .sort((a, b) => (a.request_id === null ? 1 : b.request_id === null ? -1 : bytes(a.request_id, b.request_id)));
      const out = { all: await shaped(), other: await shaped(['other']), none: await shaped([]) };
      expect(out.all.map((row): (string | null)[] => [row.request_id, row.source_id, row.kind, row.locator ?? null, row.attempts, row.failure])).toEqual([
        ['r1', 'default', 'page', null, '3', 'extraction_failed'],
        ['r2', 'default', 'transcript', 'transcripts/t2', '3', 'extraction_failed'],
        ['r3', 'other', 'page', null, '5', 'extraction_failed'],
        ['r7', 'default', 'transcript', 'transcripts/t7', '3', 'extraction_failed'],
        [null, 'default', 'transcript', 'transcripts/t0', '3', 'extraction_failed'],
      ]);
      expect(out.other.map((row) => row.request_id)).toEqual(['r3']);
      expect(out.none).toEqual([]);
      return out;
    },
  );

  parityTest(
    'credential re-chunk holds list the live, unsealed pages whose revision and chunker generation the hold names, oldest page first',
    { methods: ['putPage', 'getPage', 'softDeletePage', 'writeTextProjectionSeal', 'writeOpCheckpointRecord', 'listCredentialResealHoldRows'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      const slugs: Array<[string, string]> = [['r/a', 'default'], ['r/b', 'default'], ['r/sealed', 'default'], ['r/producer', 'default'], ['r/deleted', 'default'], ['r/other', 'other'], ['r/c', 'default']];
      const pages = new Map<string, { id: number; revision: string; source: string }>();
      for (const [slug, sourceId] of slugs) {
        await engine.putPage(slug, note(slug), { sourceId });
        const page = (await engine.getPage(slug, { sourceId }))!;
        pages.set(slug, { id: Number(page.id), revision: String(page.knowledge_revision), source: sourceId });
      }
      await engine.softDeletePage('r/deleted', { sourceId: 'default' });
      const sealed = pages.get('r/sealed')!;
      await engine.writeTextProjectionSeal('r/sealed', { sourceId: 'default', revision: sealed.revision, timelineText: '' });
      const hold = (slug: string, extra: Record<string, unknown> = {}) => ({ page_id: pages.get(slug)!.id, source_id: pages.get(slug)!.source, slug, revision: pages.get(slug)!.revision,
        producer: CREDENTIAL_RESEAL_PRODUCER, code: 'chunk_failed', message: 'The page could not be re-chunked.', attempts: 2, at: '2026-01-01T00:00:00.000Z', ...extra });
      for (const slug of ['r/c', 'r/other', 'r/a']) await engine.writeOpCheckpointRecord('credential-reseal-hold', String(pages.get(slug)!.id), [hold(slug)]);
      await engine.writeOpCheckpointRecord('credential-reseal-hold', String(pages.get('r/b')!.id), [hold('r/b', { revision: 'an older revision' })]);
      await engine.writeOpCheckpointRecord('credential-reseal-hold', String(sealed.id), [hold('r/sealed')]);
      await engine.writeOpCheckpointRecord('credential-reseal-hold', String(pages.get('r/producer')!.id), [hold('r/producer', { producer: 'another chunker' })]);
      await engine.writeOpCheckpointRecord('credential-reseal-hold', String(pages.get('r/deleted')!.id), [hold('r/deleted')]);
      await engine.writeOpCheckpointRecord('credential-reseal-hold', '987654', [hold('r/a', { page_id: 987654 })]);
      const view = async (ids?: string[]) => (await engine.listCredentialResealHoldRows(CREDENTIAL_RESEAL_PRODUCER, ids)).map((row) => ({ slug: row.hold.slug, attempts: row.hold.attempts, segmented: row.segmented }));
      const out = { all: await view(), def: await view(['default']), other: await view(['other']), none: await view([]) };
      expect(out.all).toEqual([{ slug: 'r/a', attempts: 2, segmented: false }, { slug: 'r/other', attempts: 2, segmented: false }, { slug: 'r/c', attempts: 2, segmented: false }]);
      expect(out.def.map((row) => row.slug)).toEqual(['r/a', 'r/c']);
      expect(out.other.map((row) => row.slug)).toEqual(['r/other']);
      expect(out.none).toEqual([]);
      return out;
    },
  );
});
