/**
 * BrainEngine parity: the managed-sync and checkpoint reads of engine-sql/doctor-checkpoints.ts, filled with real rows.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: with the rows a brain actually keeps, each of nine reads gives the same non-empty answer on every engine arm
 *    (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1): listPurgeParks,
 *    listUnfinishedManagedSyncCursors, listManagedSyncPassStops, listManagedSyncBacklogHeaders, readManagedSyncPassRow,
 *    listLiveManagedSyncPassRows, listCheckpointBlockedSources, listOpenIdentityDowngrades and listHeldManagedAtomRows.
 *    Each answer is also pinned to the exact value written here, so an arm that agrees with another on a wrong answer fails.
 *    The doctor and status readers built on them (purge_parked_pages, managed_sync_blocked, the managed sync backlog,
 *    the checkpoint blockers, extract_atoms_held_failed) print the same words and JSON on every arm.
 *  - Regression: the Rust store answered all nine from a stub that always said "none", so a Rust brain with a parked purge,
 *    a blocked managed sync, an open identity downgrade or a held atom reported a clean doctor and an empty backlog.
 *    doctor-checkpoints.test.ts only proves the empty brain, where a stub and a real read look the same.
 *  - Why existing coverage misses it: the doctor checks run on PGLite only, and the parity case that names these members
 *    never writes a row for them.
 *  - Seam: typed members only (no executeRaw). Rows come from each real writer that a Rust brain can run: recordPurgeFailure,
 *    recordManagedSyncFailure, recordIdentityDowngrades and a whole managed sync (performSync) that is blocked by a file it
 *    cannot import. Two have no typed writer on a Rust brain: the managed-sync cursor header (its writer runs inside the
 *    sync's own statements) and the managed-atom hold (its writer is the atom admission transaction, raw SQL). Those rows
 *    are written through the typed `writeOpCheckpointRecord` in exactly the shape the writers store (documented at the call).
 *    Normalised: timestamps and generated ids, and the machine-speed telemetry (timings_ms, duration_ms). One exact exception, on the
 *    Rust arm only, for the clean source's managed-sync pass row: obligations.converged.request_hwm is 3 (2 on the other arms) and
 *    telemetry.levels is whole 2 / patched 0 (whole 1 / patched 1 elsewhere; `levels` counts rounds, not files). The test asserts those
 *    exact Rust values, then compares the row with the other arms' values. Cause, found on origin/rust-engine/main and not caused by this
 *    branch: on Rust the confirm proof is refused (sync-pass-confirm.ts:155 no_xids; sync-pass.ts:1063 forces round(false)), so round 2
 *    counts reads.whole instead of patched (sync-pass-run.ts:1036), and sync-pass-run.ts:1087 does not fold the end stamp, so stampAt
 *    (sync-pass-run.ts:969-976) admits a separate __managed_sync_checkpoint__ request (seq 3). The final state is identical on every arm
 *    (TODOS.md: rust-managed-sync-confirm-proof). Every other answer is compared as the engine returned it.
 *    `listCredentialResealHoldRows` stays out: no engine writes those rows on a Rust brain, so its answer is empty by design.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect } from 'bun:test';
import { archiveSource, createSource, parityArms, type ParityBackend } from './harness.ts';
import { liftManagedHold } from './rust-managed.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { performSync } from '../../src/commands/sync.ts';
import { checkPurgeParkedPages } from '../../src/commands/doctor/checks/purge-parks.ts';
import { checkManagedSyncBacklog } from '../../src/commands/doctor/checks/managed-sync-backlog.ts';
import { managedSyncBlockedEntry } from '../../src/commands/doctor/checks/managed-sync-blocked.ts';
import { atomHeldFailedEntry } from '../../src/commands/doctor/checks/atom-holds.ts';
import type { Check } from '../../src/commands/doctor.ts';
import type { DoctorContext } from '../../src/commands/doctor/context.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { listHeldManagedAtoms } from '../../src/core/persistence/atom-maintenance.ts';
import { OWED_PURGE_OP, recordOwedPurge } from '../../src/core/persistence/derived-origin-hold.ts';
import { PURGE_PARK_LIMIT, PURGE_PARK_OP, recordPurgeFailure } from '../../src/core/persistence/purge-parks.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { MANAGED_SYNC_PASS_OP } from '../../src/core/persistence/sync-pass-row.ts';
import { readManagedSyncBacklog } from '../../src/core/persistence/sync-drain.ts';
import { readBlockedManagedSyncs } from '../../src/core/persistence/sync-blocked.ts';
import { recordManagedSyncFailure } from '../../src/core/persistence/sync-failures.ts';
import { readCheckpointBlockerMap } from '../../src/core/persistence/terminal-failures.ts';
import { IDENTITY_DOWNGRADE_OP, recordIdentityDowngrades } from '../../src/core/sync-identity-downgrades.ts';

const { parityTest } = parityArms(testBackends());

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
const note = (title: string, body = `Body of ${title}.`) => ({ type: 'note' as const, title, compiled_truth: body, timeline: '', frontmatter: {} });
const pause = (ms = 25) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Replace every timestamp (ISO text, a Date, or a tombstone's microsecond epoch, which PGLite keeps to the millisecond) with a label; nothing else is touched. */
function shape(value: unknown): unknown {
  if (value instanceof Date) return '<time>';
  if (typeof value === 'string') {
    if (/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d(:\d\d)?)?$/.test(value)) return '<time>';
    // A purge-park fingerprint is a JSON key whose last element is the tombstone's microsecond epoch.
    return value.replace(/"(\d{15,})"/g, '"<us>"');
  }
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'deleted_us' ? '<us>' : shape(v)]));
  return value;
}
const byText = <T>(rows: readonly T[], key: (row: T) => string): T[] => [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

/** A tombstone's `deleted_us`, read off the owed-purge record the engine writes for it (then removed again). */
async function deletedUs(engine: BrainEngine, id: number): Promise<string> {
  await recordOwedPurge(engine, id, 'probe');
  const doc = await engine.readOpCheckpointDoc(OWED_PURGE_OP, String(id)) as { deleted_us: string };
  await engine.deleteOriginHoldRows(OWED_PURGE_OP, [id]);
  return doc.deleted_us;
}

async function putLive(engine: BrainEngine, slug: string, sourceId = 'default', extra: Record<string, unknown> = {}): Promise<number> {
  await engine.putPage(slug, { ...note(slug), ...extra } as never, { sourceId } as never);
  const id = await engine.readLivePageIdBySlug(slug, sourceId);
  if (id === null) throw new Error(`no page ${sourceId}/${slug}`);
  return id;
}

const doctorContext = (engine: BrainEngine) => ({ engine } as unknown as DoctorContext);
/** A doctor entry's checks (an entry that skipped itself would fail the case here, not pass as empty). */
async function checksOf(entry: { run: (ctx: DoctorContext) => Promise<unknown> }, engine: BrainEngine): Promise<Check[]> {
  const out = await entry.run(doctorContext(engine));
  if (!Array.isArray(out)) throw new Error('the doctor entry did not run');
  return out as Check[];
}

describe('the managed-sync and checkpoint reads, on rows a brain really keeps', () => {
  parityTest(
    'purge parks list each failure record whose tombstone still stands, and the doctor check names the parked ones',
    { methods: ['putPage', 'softDeletePage', 'restorePage', 'readLivePageIdBySlug', 'readOpCheckpointDoc', 'recordOwedPurgeRows', 'deleteOriginHoldRows', 'recordPurgeFailureRecord', 'listPurgeParks'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other', {});
      const pages = {
        parked: await putLive(engine, 'park/parked'),
        parkedOther: await putLive(engine, 'park/other', 'other'),
        few: await putLive(engine, 'park/few'),
        back: await putLive(engine, 'park/back'),
        stale: await putLive(engine, 'park/stale'),
      };
      for (const slug of ['park/parked', 'park/few', 'park/back', 'park/stale']) await engine.softDeletePage(slug);
      await engine.softDeletePage('park/other', { sourceId: 'other' } as never);
      const us = {
        parked: await deletedUs(engine, pages.parked),
        parkedOther: await deletedUs(engine, pages.parkedOther),
        few: await deletedUs(engine, pages.few),
        back: await deletedUs(engine, pages.back),
      };
      const fail = async (source_id: string, slug: string, deleted_us: string, times: number, code: string | null, reason: string) => {
        for (let i = 0; i < times; i++) await recordPurgeFailure(engine, { source_id, slug, deleted_us, code, reason });
      };
      await fail('default', 'park/parked', us.parked, PURGE_PARK_LIMIT, 'write_failed', 'the page file is read-only');
      await fail('other', 'park/other', us.parkedOther, PURGE_PARK_LIMIT, null, 'the source has no active writer');
      await fail('default', 'park/few', us.few, 2, 'revision_conflict', 'the page changed');
      await fail('default', 'park/back', us.back, PURGE_PARK_LIMIT, 'write_failed', 'restored below');
      // A record whose tombstone moved on: the page was restored, and one record names a tombstone time that never existed.
      await engine.restorePage('park/back');
      await fail('default', 'park/stale', '1', PURGE_PARK_LIMIT, 'write_failed', 'wrong tombstone');
      await fail('default', 'park/ghost', '2', PURGE_PARK_LIMIT, 'write_failed', 'no such page');

      const rows = await engine.listPurgeParks(PURGE_PARK_OP);
      const listed = rows.map((row) => ({ source: row.park.source_id, slug: row.park.slug, failures: row.park.failures, code: row.park.code, reason: row.park.reason }));
      const check = await checkPurgeParkedPages(engine as BrainEngine);
      const doctor = { status: check.status, message: check.message, details: check.details };
      expect(listed).toEqual([
        { source: 'default', slug: 'park/few', failures: 2, code: 'revision_conflict', reason: 'the page changed' },
        { source: 'default', slug: 'park/parked', failures: 5, code: 'write_failed', reason: 'the page file is read-only' },
        { source: 'other', slug: 'park/other', failures: 5, code: null, reason: 'the source has no active writer' },
      ]);
      expect(doctor.status).toBe('warn');
      expect(doctor.details).toEqual({ parked: 2, truncated: false, pages: [
        { source_id: 'default', slug: 'park/parked', failures: 5, code: 'write_failed', reason: 'the page file is read-only' },
        { source_id: 'other', slug: 'park/other', failures: 5, code: null, reason: 'the source has no active writer' },
      ] });
      expect(doctor.message).toContain('2 soft-deleted page(s) are parked after 5 failed purges each');
      expect(doctor.message).toContain('default/park/parked (write_failed), other/park/other (error)');
      return { rows: shape(rows), doctor };
    },
  );

  parityTest(
    'unfinished cursors, backlog headers, checkpoint-blocked sources and pass stops follow the cursor and failure rows',
    { methods: ['writeOpCheckpointRecord', 'readSourceMembership', 'listUnfinishedManagedSyncCursors', 'listManagedSyncBacklogHeaders', 'listCheckpointBlockedSources', 'listManagedSyncPassStops'] },
    async (engine, backend) => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-managed-checkpoints-')));
      try {
        return await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: join(home, 'failures') }, async () => {
          const names = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
          for (const name of names) await createSource(engine, backend, name, {});
          await archiveSource(engine, backend, 'foxtrot');
          const incarnation: Record<string, string> = {};
          for (const name of names) incarnation[name] = (await engine.readSourceMembership(name))!.incarnation;
          // Generated ids differ per arm: every id in an answer is labelled by its source before it is compared.
          const label = (value: unknown) => JSON.parse(Object.entries(incarnation).reduce((text, [name, id]) => text.split(id).join(`<${name}>`), JSON.stringify(value)));

          const header = (sourceId: string, over: Record<string, unknown> = {}) => ({
            sourceId, incarnation: incarnation[sourceId], index: 2, total: 10, discoveredAt: '2026-11-01T00:00:00.000Z',
            processingOptions: { noEmbed: true }, ...over,
          });
          const atCheckpoint = { pending: { intent: { kind: 'managed_sync_checkpoint' } } };
          const cursor = (fingerprint: string, value: Record<string, unknown>) => engine.writeOpCheckpointRecord('managed-sync', fingerprint, [value]);
          const stop = (sourceId: string, cursorKey: string, over: Record<string, unknown> = {}) => recordManagedSyncFailure(engine, {
            source_id: sourceId, source_incarnation: over.incarnation as string ?? incarnation[sourceId]!, path: `notes/${sourceId}.md`, code: 'write_failed',
            message: `${sourceId} could not be written`, request_id: null, run_id: `run-${sourceId}`, target: null, cursor_key: cursorKey, phase: 'receipt',
            state: 'failed', observation_id: `obs-${sourceId}`, first_seen: '2026-11-02T00:00:00.000Z',
          });

          // alpha: an unfinished cursor with no failure. bravo: a failure older than its cursor (the failure is behind it).
          await cursor('cur-alpha', header('alpha', { progress: { startedAt: 1_700_000_000_000, startIndex: 0, lastAt: 1_700_000_060_000, lastIndex: 2 }, counts: { held: 1 } }));
          await stop('bravo', 'cur-bravo');
          await pause();
          await cursor('cur-bravo', header('bravo'));
          // charlie: a failure newer than its cursor (it blocks the run). delta: a finished cursor.
          await cursor('cur-charlie', header('charlie'));
          await pause();
          await stop('charlie', 'cur-charlie');
          await cursor('cur-delta', header('delta', { done: true, index: 10 }));
          // echo and foxtrot wait at the checkpoint step; foxtrot is archived.
          await cursor('cur-echo', header('echo', atCheckpoint));
          await cursor('cur-foxtrot', header('foxtrot', atCheckpoint));
          // golf: a pass stop, a failure keyed by the pass row's own fingerprint with no cursor. hotel: a failure of an earlier incarnation of the source.
          await stop('golf', `golf:${incarnation.golf}`);
          await stop('hotel', `hotel:${incarnation.hotel}`, { incarnation: '00000000-0000-4000-8000-000000000001' });
          // india: a cursor of an earlier incarnation. juliet: a cursor that recorded none. ghost: a cursor of a source that is gone.
          await cursor('cur-india', header('india', { incarnation: '00000000-0000-4000-8000-000000000002' }));
          const { incarnation: _none, ...noIncarnation } = header('juliet');
          await cursor('cur-juliet', noIncarnation);
          await cursor('cur-ghost', { sourceId: 'ghost', incarnation: '00000000-0000-4000-8000-000000000003', index: 1, total: 4 });

          const answers = {
            unfinished: byText(await engine.listUnfinishedManagedSyncCursors(), (fp) => fp),
            headers: byText(await engine.listManagedSyncBacklogHeaders(), (h) => h.sourceId),
            blocked: byText(await engine.listCheckpointBlockedSources(), (id) => id),
            blockedScoped: [await engine.listCheckpointBlockedSources(['echo']), await engine.listCheckpointBlockedSources(['foxtrot', 'alpha'])],
            stops: byText(await engine.listManagedSyncPassStops(), (row) => row.fingerprint),
            stopsScoped: [(await engine.listManagedSyncPassStops(['golf'])).length, (await engine.listManagedSyncPassStops(['alpha'])).length],
          };
          const callers = {
            blocked: await readBlockedManagedSyncs(engine),
            backlog: (await readManagedSyncBacklog(engine)).map(({ source_id, index, total, remaining, held, resume_command, discovered_at }) => ({ source_id, index, total, remaining, held, resume_command, discovered_at })),
            checkpointBlockers: [...(await readCheckpointBlockerMap(engine)).keys()],
            doctorBlocked: (await checksOf(managedSyncBlockedEntry, engine)).map((check) => ({ name: check.name, status: check.status, message: check.message })),
            doctorBacklog: await checkManagedSyncBacklog(engine).then((check) => check && { name: check.name, status: check.status, message: check.message }),
          };
          // The pinned answers: bravo's failure is older than its cursor (dropped from unfinished, kept in the headers), charlie's is newer
          // (kept, and the run reads blocked); the finished, stale-incarnation, archived and unregistered rows each leave exactly the lists they should.
          expect(answers.unfinished).toEqual(['cur-alpha', 'cur-charlie', 'cur-echo', 'cur-foxtrot', 'cur-ghost', 'cur-india', 'cur-juliet']);
          expect(answers.headers.map((h) => h.sourceId)).toEqual(['alpha', 'bravo', 'charlie', 'echo', 'foxtrot', 'juliet']);
          expect(answers.blocked).toEqual(['echo']);
          expect(answers.blockedScoped).toEqual([['echo'], []]);
          expect(answers.stops.map((row) => [row.fingerprint, row.failure.code, row.failure.source_id])).toEqual([[`golf:${incarnation.golf}`, 'write_failed', 'golf']]);
          expect(answers.stopsScoped).toEqual([1, 0]);
          expect(callers.blocked.map((b) => [b.source_id, b.code])).toEqual([['charlie', 'write_failed'], ['golf', 'write_failed']]);
          expect(callers.backlog.map((b) => b.source_id)).toEqual(['alpha', 'bravo', 'charlie', 'echo', 'foxtrot', 'juliet']);
          expect(callers.checkpointBlockers).toEqual(['echo']);
          // Minutes blocked depend on the clock, so they are labelled; every other word of the doctor text is compared.
          const words = (text: string) => text.replace(/blocked \d+ min/g, 'blocked <n> min');
          const doctor = {
            blocked: callers.doctorBlocked.map((c) => ({ ...c, message: words(c.message) })),
            backlog: callers.doctorBacklog && { ...callers.doctorBacklog, message: words(callers.doctorBacklog.message) },
          };
          expect(doctor.blocked.map((c) => c.status)).toEqual(['fail']);
          expect(doctor.backlog?.status).toBe('warn');
          return shape(label({ answers, callers: { ...callers, doctorBlocked: doctor.blocked, doctorBacklog: doctor.backlog } }));
        });
      } finally { rmSync(home, { recursive: true, force: true }); }
    },
  );

  parityTest(
    'a blocked managed sync leaves a pass stop and a pass row, and a clean one leaves a pass row only',
    { methods: ['readSourceMembership', 'listManagedSyncPassStops', 'readManagedSyncPassRow', 'listLiveManagedSyncPassRows'], timeout: 120_000 },
    async (engine, backend) => {
      if (backend === 'rust') liftManagedHold(engine);
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-managed-checkpoints-sync-')));
      try {
        return await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: join(home, 'failures'), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          const checkout = (id: string, files: Record<string, string>) => {
            const root = join(home, id);
            mkdirSync(join(root, 'notes'), { recursive: true });
            git(root, 'init', '-q', '-b', 'main');
            for (const [path, body] of Object.entries(files)) writeFileSync(join(root, path), body);
            git(root, 'add', '-A');
            git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'notes');
            return root;
          };
          const good = '---\ntitle: Good\n---\nA note that imports.\n';
          // A key that opens a bracket and never closes it: the sync refuses to guess and holds the file.
          const broken = '---\ntitle: [broken\n---\nA note the sync cannot read.\n';
          const roots = { blocked: checkout('blocked', { 'notes/good.md': good, 'notes/broken.md': broken }), clean: checkout('clean', { 'notes/good.md': good }) };
          for (const id of ['blocked', 'clean'] as const) await createSource(engine, backend, id, {}, roots[id]);
          try {
            const reviewed = async (operation: string) => ({ admin_intent: operation, expected_state: await writerAdminState(engine) });
            for (const id of ['blocked', 'clean'] as const) {
              await runPersistenceAdministration(engine, 'writer_claim', { source_id: id, path: roots[id], ...await reviewed('writer_claim') });
            }
            await runPersistenceAdministration(engine, 'writer_activate', { confirm_quiesced: true, ...await reviewed('writer_activate') });
            await engine.setConfig('sync.holds', 'fail');
            const sync = (id: 'blocked' | 'clean') => performSync(engine, { sourceId: id, repoPath: roots[id], noPull: true, noEmbed: true, noExtract: true })
              .then((r) => (r as { status: string }).status, (error: { code?: string }) => {
                if (error?.code === 'engine_capability_missing') throw error;
                return `refused: ${error?.code ?? String(error)}`;
              });
            const statuses = { blocked: await sync('blocked'), clean: await sync('clean') };
            const incarnation = { blocked: (await engine.readSourceMembership('blocked'))!.incarnation, clean: (await engine.readSourceMembership('clean'))!.incarnation };
            const label = (value: unknown) => JSON.parse(Object.entries(incarnation).reduce((text, [name, id]) => text.split(id).join(`<${name}>`), JSON.stringify(value))
              .replace(/\b[0-9a-f]{40}\b/g, '<sha>').replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>'));
            // The telemetry that depends on the machine's speed (timings and durations) is not compared. One more exception, and only this one:
            // on the Rust arm, the clean source's pass row records the confirm-proof cause named in the header (TODOS.md:
            // rust-managed-sync-confirm-proof). Its request high-water mark is 3, not 2, and its round 2 is a whole read, not a patched one.
            // Those exact Rust values are asserted and then replaced by the other arms' values; no other field, row or arm is touched, so the
            // test fails here (and this exception must be removed) the day the Rust store proves the confirm round.
            const steady = (value: unknown, sourceId: string): unknown => {
              const row = value as { telemetry?: Record<string, unknown> & { levels?: unknown }; obligations?: { converged?: Record<string, unknown> } } | null;
              if (!row?.telemetry) return value;
              const { timings_ms: _t, duration_ms: _d, ...telemetry } = row.telemetry;
              if (backend !== 'rust' || sourceId !== 'clean') return { ...row, telemetry };
              expect(row.obligations?.converged?.request_hwm).toBe('3');
              expect(telemetry.levels).toEqual({ heads: 1, whole: 2, patched: 0 });
              return { ...row, obligations: { ...row.obligations, converged: { ...row.obligations!.converged, request_hwm: '2' } },
                telemetry: { ...telemetry, levels: { heads: 1, whole: 1, patched: 1 } } };
            };
            const stops = await engine.listManagedSyncPassStops();
            const single = await engine.readManagedSyncPassRow(MANAGED_SYNC_PASS_OP, `blocked:${incarnation.blocked}`);
            const none = await engine.readManagedSyncPassRow(MANAGED_SYNC_PASS_OP, 'blocked:no-such-incarnation');
            const live = byText(await engine.listLiveManagedSyncPassRows(MANAGED_SYNC_PASS_OP), (row) => row.source_id);
            const liveScoped = (await engine.listLiveManagedSyncPassRows(MANAGED_SYNC_PASS_OP, ['clean'])).map((row) => row.source_id);
            // listManagedSyncPassStops, readManagedSyncPassRow and listLiveManagedSyncPassRows have no caller outside the engine layer that is
            // not already served another way, so they are compared here at the member; the doctor reader that names the stop is compared too.
            const blocked = await readBlockedManagedSyncs(engine);
            expect(statuses).toEqual({ blocked: 'blocked_by_failures', clean: expect.stringMatching(/^(first_sync|synced)$/) });
            expect(stops.map((row) => [row.failure.source_id, row.failure.code, row.failure.path, row.failure.phase])).toEqual([['blocked', 'invalid_params', 'notes/broken.md', 'receipt']]);
            expect(single?.value?.telemetry.outcome).toBe('blocked');
            expect(single?.value?.telemetry.stop_reason).toBe('blocked_by_failures');
            expect(none).toBeNull();
            expect(live.map((row) => [row.source_id, row.value.telemetry.outcome])).toEqual([['blocked', 'blocked'], ['clean', 'synced']]);
            expect(liveScoped).toEqual(['clean']);
            expect(blocked.map((b) => [b.source_id, b.code])).toEqual([['blocked', 'invalid_params']]);
            return shape(label({ statuses, stops, single: single && { ...single, value: steady(single.value, 'blocked') }, live: live.map((row) => ({ ...row, value: steady(row.value, row.source_id) })), blocked }));
          } finally { await disposePersistenceConsumer(engine); }
        });
      } finally { rmSync(home, { recursive: true, force: true }); }
    },
  );

  parityTest(
    'open identity downgrades list the records whose old page is still the tombstone they recorded, with the live slugs at the new path',
    { methods: ['putPage', 'softDeletePage', 'restorePage', 'readLivePageIdBySlug', 'readIdentityDowngradeOldPage', 'writeOpCheckpointRecord', 'listOpenIdentityDowngrades', 'readIdentityDowngradeRows'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'moves', {});
      await createSource(engine, backend, 'elsewhere', {});
      const ids = new Map<number, string>();
      const page = async (sourceId: string, slug: string, path: string) => {
        ids.set(await putLive(engine, slug, sourceId, { source_path: path }), `${sourceId}/${slug}`);
      };
      const pair = (name: string) => ({ from: `notes/${name}-old.md`, to: `notes/${name}-new.md`, similarity: 0.6, reason: 'no_identity_signal' as const });
      // open: the old file's page is a tombstone, the new file imported at its path.
      await page('moves', 'notes/open-old', 'notes/open-old.md');
      await page('moves', 'notes/open-new', 'notes/open-new.md');
      // held: the new file never imported, so no slug stands at the new path.
      await page('moves', 'notes/held-old', 'notes/held-old.md');
      // restored: the old page came back after the record. redeleted: it came back and was deleted again, a different tombstone.
      await page('moves', 'notes/restored-old', 'notes/restored-old.md');
      await page('moves', 'notes/redeleted-old', 'notes/redeleted-old.md');
      // closed: a record that was settled without merging. elsewhere: another source's open record.
      await page('moves', 'notes/closed-old', 'notes/closed-old.md');
      await page('elsewhere', 'notes/away-old', 'notes/away-old.md');
      await page('elsewhere', 'notes/away-new', 'notes/away-new.md');
      for (const name of ['open', 'held', 'restored', 'redeleted', 'closed']) await engine.softDeletePage(`notes/${name}-old`, { sourceId: 'moves' } as never);
      await engine.softDeletePage('notes/away-old', { sourceId: 'elsewhere' } as never);
      const recorded = [
        ...await recordIdentityDowngrades(engine, 'moves', ['open', 'held', 'restored', 'redeleted', 'closed'].map(pair)),
        ...await recordIdentityDowngrades(engine, 'elsewhere', [pair('away')]),
      ];
      expect(recorded.map((record) => record.old_slug)).toEqual(['notes/open-old', 'notes/held-old', 'notes/restored-old', 'notes/redeleted-old', 'notes/closed-old', 'notes/away-old']);
      await engine.restorePage('notes/restored-old', { sourceId: 'moves' } as never);
      await engine.restorePage('notes/redeleted-old', { sourceId: 'moves' } as never);
      await pause();
      await engine.softDeletePage('notes/redeleted-old', { sourceId: 'moves' } as never);
      const closed = recorded.find((record) => record.old_slug === 'notes/closed-old')!;
      // The remedy closes a pair by setting its disposition; the same record is stored again with it.
      await engine.writeOpCheckpointRecord(IDENTITY_DOWNGRADE_OP, String(closed.old_page_id), [{ ...closed, disposition: { kind: 'closed', at: '2026-11-03T00:00:00.000Z' } }]);

      const open = await engine.listOpenIdentityDowngrades(IDENTITY_DOWNGRADE_OP);
      const scoped = await engine.listOpenIdentityDowngrades(IDENTITY_DOWNGRADE_OP, ['elsewhere']);
      const none = await engine.listOpenIdentityDowngrades(IDENTITY_DOWNGRADE_OP, ['default']);
      // The record is keyed by the old page's id, which differs by arm: the id is labelled by the page it names.
      const named = (rows: typeof open) => rows.map((row) => ({ ...row, record: { ...row.record, old_page_id: ids.get(row.record.old_page_id) } }));
      const summary = (rows: typeof open) => rows.map((row) => [row.record.source_id, row.record.old_slug, row.record.new_slug, row.new_slugs]);
      expect(summary(open)).toEqual([
        ['moves', 'notes/open-old', 'notes/open-new', ['notes/open-new']],
        ['moves', 'notes/held-old', null, null],
        ['elsewhere', 'notes/away-old', 'notes/away-new', ['notes/away-new']],
      ]);
      expect(summary(scoped)).toEqual([['elsewhere', 'notes/away-old', 'notes/away-new', ['notes/away-new']]]);
      expect(none).toEqual([]);
      // The listing the sync report and doctor read (readIdentityDowngradeRows) names the same open records.
      const reported = (await engine.readIdentityDowngradeRows<{ old_slug: string }>(null)).map((row) => (typeof row.record === 'string' ? JSON.parse(row.record) : row.record).old_slug).sort();
      expect(reported).toEqual(open.map((row) => row.record.old_slug).sort());
      return { open: shape(named(open)), scoped: shape(named(scoped)), none };
    },
  );

  parityTest(
    'held managed atoms list each held origin of a live source that no later run completed, with the doctor check that names them',
    { methods: ['putPage', 'softDeletePage', 'getPage', 'readSourceMembership', 'writeOpCheckpointRecord', 'listHeldManagedAtomRows'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'atoms', {});
      await createSource(engine, backend, 'vault', { role: 'storage_manifest' });
      const incarnation = { atoms: (await engine.readSourceMembership('atoms'))!.incarnation, vault: (await engine.readSourceMembership('vault'))!.incarnation };
      const page = async (slug: string, sourceId = 'atoms') => {
        const pageId = await putLive(engine, slug, sourceId);
        return { pageId, contentHash: (await engine.getPage(slug, { sourceId }))!.content_hash as string };
      };
      const pages = { held: await page('atoms/held'), moved: await page('atoms/moved'), done: await page('atoms/done'), gone: await page('atoms/gone'), vault: await page('atoms/vault', 'vault') };
      await engine.softDeletePage('atoms/gone', { sourceId: 'atoms' } as never);
      // The record the atom admission writes (atom-maintenance.ts): one row per request, a held one carrying `held: true` and `failure`.
      type Origin = { pageId: number; contentHash: string };
      const held = (sourceId: 'atoms' | 'vault', requestId: string, origin: Origin | { locator: string; contentHash: string }, over: Record<string, unknown> = {}) => ({
        sourceId, incarnation: incarnation[sourceId], requestId, kind: 'pageId' in origin ? 'page' : 'transcript',
        locator: 'pageId' in origin ? `page-${requestId}` : origin.locator, pageId: 'pageId' in origin ? origin.pageId : null, contentHash: origin.contentHash,
        withdrawnAt: null, failure: 'extractor_unavailable', attempts: 3, held: true, ...over,
      });
      const write = async (fingerprint: string, record: Record<string, unknown>) => { await engine.writeOpCheckpointRecord('managed-atoms', fingerprint, [record]); await pause(); };
      const completed = (record: ReturnType<typeof held>) => { const { failure: _f, attempts: _a, held: _h, ...rest } = record; return rest; };
      // Listed: a held page, and a held transcript. Two rows of one request keep the earlier one.
      await write('run-held', held('atoms', 'req-held', pages.held, { locator: 'atoms/held' }));
      await write('run-transcript', held('atoms', 'req-transcript', { locator: 'sessions/a.jsonl', contentHash: 'hash-a' }));
      await write('run-twice-1', held('atoms', 'req-twice', { locator: 'sessions/twice.jsonl', contentHash: 'hash-twice' }, { attempts: 3 }));
      await write('run-twice-2', held('atoms', 'req-twice', { locator: 'sessions/twice.jsonl', contentHash: 'hash-twice' }, { attempts: 4 }));
      // Two request ids that a byte-order sort and an en_US collation put in opposite orders ('-' sorts before 'b' in bytes, and is ignored by en_US).
      await write('run-hyphen', held('atoms', 'req-a-z', { locator: 'sessions/a-z.jsonl', contentHash: 'hash-a-z' }));
      await write('run-plain', held('atoms', 'req-ab', { locator: 'sessions/ab.jsonl', contentHash: 'hash-ab' }));
      // Not listed: its page changed since (the hash differs), the page is gone, a later run completed the same content, the source has the storage_manifest role,
      // and a row of an earlier incarnation of the source.
      await write('run-moved', held('atoms', 'req-moved', { ...pages.moved, contentHash: 'an-older-hash' }, { locator: 'atoms/moved' }));
      await write('run-gone', held('atoms', 'req-gone', pages.gone, { locator: 'atoms/gone' }));
      await write('run-done-held', held('atoms', 'req-done', pages.done, { locator: 'atoms/done' }));
      await write('run-done-later', completed(held('atoms', 'req-done-later', pages.done, { locator: 'atoms/done' })));
      await write('run-t-done-held', held('atoms', 'req-t-done', { locator: 'sessions/b.jsonl', contentHash: 'hash-b' }));
      await write('run-t-done-later', completed(held('atoms', 'req-t-done-later', { locator: 'sessions/b.jsonl', contentHash: 'hash-b' })));
      await write('run-vault', held('vault', 'req-vault', pages.vault, { locator: 'atoms/vault' }));
      await write('run-old-incarnation', held('atoms', 'req-old', { locator: 'sessions/old.jsonl', contentHash: 'hash-old' }, { incarnation: '00000000-0000-4000-8000-000000000004' }));

      const rows = await engine.listHeldManagedAtomRows(undefined, 'storage_manifest');
      const scoped = await engine.listHeldManagedAtomRows(['vault'], 'storage_manifest');
      const vaultOnly = await engine.listHeldManagedAtomRows(['vault'], 'none');
      const listed = await listHeldManagedAtoms(engine as BrainEngine);
      const check = (await checksOf(atomHeldFailedEntry, engine)).map((c) => ({ name: c.name, status: c.status, message: c.message, details: c.details }));
      // The order is the engine's own (request id in byte order), not re-sorted here.
      expect(rows.map((row) => [row.source_id, row.kind, row.locator, row.request_id, row.failure, Number(row.attempts)])).toEqual([
        ['atoms', 'transcript', 'sessions/a-z.jsonl', 'req-a-z', 'extractor_unavailable', 3],
        ['atoms', 'transcript', 'sessions/ab.jsonl', 'req-ab', 'extractor_unavailable', 3],
        ['atoms', 'page', 'atoms/held', 'req-held', 'extractor_unavailable', 3],
        ['atoms', 'transcript', 'sessions/a.jsonl', 'req-transcript', 'extractor_unavailable', 3],
        ['atoms', 'transcript', 'sessions/twice.jsonl', 'req-twice', 'extractor_unavailable', 3],
      ]);
      expect(scoped).toEqual([]);
      expect(vaultOnly.map((row) => row.request_id)).toEqual(['req-vault']);
      expect(listed.map((row) => row.locator)).toEqual(['atoms/held', 'sessions/a-z.jsonl', 'sessions/a.jsonl', 'sessions/ab.jsonl', 'sessions/twice.jsonl']); // listHeldManagedAtoms re-sorts by locale in JS
      expect(check.map((c) => c.status)).toEqual(['warn']);
      return { rows: shape(rows.map((row) => ({ ...row, attempts: Number(row.attempts) }))), scoped, vaultOnly: shape(vaultOnly.map((row) => ({ ...row, attempts: Number(row.attempts) }))), listed: shape(listed), check: shape(check) };
    },
  );
  // Known limits, pinned as they answer today on every arm (TODOS.md: doctor-held-atoms-earlier-completion and
  // doctor-checkpoint-blocked-incarnation). Each asserts today's wrong answer on purpose, so the fix must flip it.
  parityTest(
    'known limit: an earlier completion of the same content hides a later held run of that page',
    { methods: ['putPage', 'getPage', 'readSourceMembership', 'writeOpCheckpointRecord', 'listHeldManagedAtomRows'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'redo', {});
      const incarnation = (await engine.readSourceMembership('redo'))!.incarnation;
      const pageId = await putLive(engine, 'redo/page', 'redo');
      const contentHash = (await engine.getPage('redo/page', { sourceId: 'redo' }))!.content_hash as string;
      const base = { sourceId: 'redo', incarnation, kind: 'page', locator: 'redo/page', pageId, contentHash, withdrawnAt: null };
      // First the extraction succeeds, then the page is extracted again (same content) and that run is held after three attempts.
      await engine.writeOpCheckpointRecord('managed-atoms', 'run-redo-done', [{ ...base, requestId: 'req-redo-1' }]);
      await pause();
      await engine.writeOpCheckpointRecord('managed-atoms', 'run-redo-held', [{ ...base, requestId: 'req-redo-2', failure: 'extractor_unavailable', attempts: 3, held: true }]);
      const rows = await engine.listHeldManagedAtomRows(undefined, 'storage_manifest');
      // Wanted: [['req-redo-2']]. Today the earlier completion matches on kind, page and hash only, so the later hold is hidden.
      expect(rows.map((row) => [row.request_id])).toEqual([]);
      return { rows };
    },
  );

  parityTest(
    'known limit: a checkpoint cursor of an earlier incarnation still lists the current source as checkpoint-blocked',
    { methods: ['writeOpCheckpointRecord', 'readSourceMembership', 'listCheckpointBlockedSources'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'lima', {});
      expect((await engine.readSourceMembership('lima'))!.incarnation).not.toBe('00000000-0000-4000-8000-000000000005');
      await engine.writeOpCheckpointRecord('managed-sync', 'cur-lima-old', [{
        sourceId: 'lima', incarnation: '00000000-0000-4000-8000-000000000005', index: 2, total: 10,
        discoveredAt: '2026-11-01T00:00:00.000Z', processingOptions: { noEmbed: true }, pending: { intent: { kind: 'managed_sync_checkpoint' } },
      }]);
      const blocked = await engine.listCheckpointBlockedSources();
      // Wanted: []. Today the cursor's incarnation is not compared with the source's, so the retired cursor marks lima blocked.
      expect(blocked).toEqual(['lima']);
      return { blocked };
    },
  );
});
