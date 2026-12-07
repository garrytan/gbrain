/**
 * BrainEngine parity — the row reads `gbrain sync status` makes (`readSyncStatusSourceRow`, `readSyncStatusCommittedRow`,
 * `readManagedSyncCursorHeader`, `readRetiredManagedSyncCursor`, `readManagedSyncFailureRows`,
 * `readOrphanedManagedSyncFailureRows`, `readSyncHeadRequestRow`, `readSyncRecoveryProbeRow`, `readIdentityDowngradeRows`),
 * which persistence/sync-status.ts, sync-failures.ts, sync-drain.ts and sync-identity-downgrades.ts call instead of raw SQL.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the source row carries the source's incarnation, last commit, drain lock, pass row, Apple Contacts
 *    identity reviews and held deletes, and admission
 *    probes (null while the stored admission reads as normal; otherwise pinned only while an open pass row holds the
 *    live drain lease) and the Apple Contacts identity reviews and held deletes stored for that source; an archived or
 *    missing source has no row. A brain with no managed write has no committed page,
 *    held push or fence, head request, recovery record, cursor, failure or identity downgrade; once requests, Git
 *    effects, fences and refreshes exist, the committed row, head request, recovery probe, cursor receipt and the
 *    source row's failed writeback and open refresh read them on every arm. A managed-sync cursor
 *    reads with its failure and manifest path, the failed cursor first; an old incarnation's cursor counts as retired.
 *    The source row also carries the source's Apple Contacts identity-review and held-deletion checkpoints, raw.
 *    An identity-downgrade record reads while it is open (no disposition, its old page still soft-deleted at the
 *    recorded `old_deleted_at`, in the record's source), oldest `recorded_at` first, with the live slugs of its source
 *    at its new path (null when none); a malformed `old_deleted_at` refuses as the timestamptz cast does.
 *    `listIdentityDowngrades` offers the restore on a bound source, a connector source and a source with no checkout;
 *    on an unbound source with a checkout only a single-process brain (PGLite or Rust) not activated database-only offers it.
 *  - Regression: an engine that refuses these as raw SQL (the Rust engine did, which failed `gbrain sync status`
 *    outright and turned its oldest-blocker and recovery probes `unknown`), or answers a pinned admission wrongly. The
 *    Rust engine also refused readIdentityDowngradeRows once one record existed, rather than join its pages, and
 *    listIdentityDowngrades's restore probe read `sources` through raw SQL, which the Rust engine refuses.
 *  - Why existing coverage misses it: the sync-status tests run on PGLite and Postgres only, and the pins test checks
 *    statement text, not answers.
 *  - Seam: none. Real engines; the seeded-cursor case writes its rows with writeCheckpointAt (harness SQL on the SQL arms, a
 *    store write on Rust), and the other checkpoint case writes through writeOpCheckpointRecord.
 *    The identity-downgrade records go through the harness fixture `recordIdentityDowngrade`.
 */
import { describe, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { syncLockId } from '../../src/core/db-lock.ts';
import { MANAGED_SYNC_PASS_OP } from '../../src/core/persistence/sync-pass-row.ts';
import { writePassRow } from '../../src/core/persistence/sync-pass-row.ts';
import { readManagedSyncFailures } from '../../src/core/persistence/sync-failures.ts';
import { identityRemedyParts, listIdentityDowngrades, recordIdentityDowngrades } from '../../src/core/sync-identity-downgrades.ts';
import { APPLE_CONTACTS_PENDING_DELETES_OP, APPLE_CONTACTS_REVIEW_OP } from '../../src/core/apple-contacts/review-status.ts';
import { requireManagedPersistence } from '../../src/core/rust-engine/errors.ts';
import { claimWorktreeBinding } from '../../src/core/engine-sql/worktree-claim.ts';
import { DATABASE_ONLY_SOURCES_KEY } from '../../src/core/persistence/unbound-source.ts';
import { createSource, parityArms, recordFenceRetirement, recordIdentityDowngrade, writeCheckpointAt } from './harness.ts';
import { admit, claim, failGitEffect, recordRecovery, rid, settle, tokenOf, WRITER } from './managed-sync-fixtures.ts';
import { seedHostBinding, seedSource, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const HOST = '00000000-0000-4000-8000-00000000000a';

const incarnationOf = async (engine: BrainEngine, id: string) => String((await engine.readSourceState(id))!.incarnation);

/** The source row minus what differs per arm (random incarnation, clock stamps). */
async function sourceRow(engine: BrainEngine, id: string) {
  const row = await engine.readSyncStatusSourceRow<Record<string, unknown>, unknown, unknown>(id);
  if (!row) return null;
  const { incarnation, pass_updated_at, pass_read_at, last_sync_at, ...rest } = row;
  return { ...rest, incarnation: incarnation === await incarnationOf(engine, id), pass_updated: pass_updated_at !== null, read_at: pass_read_at !== null, synced: last_sync_at !== null };
}

describe('engine parity: sync status reads', () => {
  parityTest('the source row carries the Apple Contacts identity reviews and held deletes stored for that source only',
    { methods: ['readSyncStatusSourceRow', 'writeOpCheckpointKeys'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      await engine.writeOpCheckpointKeys(APPLE_CONTACTS_REVIEW_OP, 'repo', ['people-b']);
      await engine.writeOpCheckpointKeys(APPLE_CONTACTS_PENDING_DELETES_OP, 'repo', ['delete-floor']);
      const pick = (row: Awaited<ReturnType<typeof sourceRow>>) => row && { reviews: row.identity_reviews, held: row.held_deletes };
      const result = { repo: pick(await sourceRow(engine, 'repo')), other: pick(await sourceRow(engine, 'other')) };
      expect(result).toEqual({ repo: { reviews: ['people-b'], held: ['delete-floor'] }, other: { reviews: null, held: null } });
      return result;
    });

  parityTest('a brain with no managed write: the source row, nothing committed, held, pending, failed or downgraded',
    { methods: ['readSyncStatusSourceRow', 'readSyncStatusCommittedRow', 'readManagedSyncCursorHeader', 'readRetiredManagedSyncCursor', 'readManagedSyncFailureRows',
      'readOrphanedManagedSyncFailureRows', 'readSyncHeadRequestRow', 'readSyncRecoveryProbeRow', 'readIdentityDowngradeRows'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      const inc = await incarnationOf(engine, 'repo');
      const committed = await engine.readSyncStatusCommittedRow('repo');
      const result = {
        source: await sourceRow(engine, 'repo'),
        missing: await engine.readSyncStatusSourceRow('missing'),
        committed: { ...committed, n: Number(committed.n) },
        header: await engine.readManagedSyncCursorHeader('repo', inc, ''),
        retired: await engine.readRetiredManagedSyncCursor('repo', inc),
        failures: await engine.readManagedSyncFailureRows(null),
        scopedFailures: await engine.readManagedSyncFailureRows(['repo']),
        orphaned: await engine.readOrphanedManagedSyncFailureRows(null),
        head: await engine.readSyncHeadRequestRow('repo', { timeoutMs: 2_000 }),
        recovery: await engine.readSyncRecoveryProbeRow('repo', { timeoutMs: 2_000 }).then(row => ({ ...row, n: Number(row.n) })),
        downgrades: await engine.readIdentityDowngradeRows(['repo']),
        callers: { failures: await readManagedSyncFailures(engine, ['repo']), downgrades: await listIdentityDowngrades(engine, ['repo']) },
      };
      expect(result as unknown).toEqual({
        source: {
          incarnation: true, last_commit: null, drain_lock: false, pass_value: null, pass_updated: false, read_at: true, withheld: null, synced: false,
          identity_reviews: null, held_deletes: null,
          admission_stored: null, admission_row_value: null, admission_set_at: null, admission_pinned: null, admission_destructive: null,
          writeback_failed: null, refresh: null, config: {},
        },
        missing: null,
        committed: { n: 0, git_push_held: false, fence_held: false, last_committed_at: null },
        header: null, retired: null, failures: [], scopedFailures: [], orphaned: [], head: null,
        recovery: { n: 0, request_id: null, slug: null, blocked: null },
        downgrades: [], callers: { failures: [], downgrades: [] },
      });
      return result;
    });

  parityTest('the source row carries the Apple Contacts identity reviews and held deletes recorded for that source only',
    { methods: ['readSyncStatusSourceRow', 'writeOpCheckpointKeys'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      await engine.writeOpCheckpointKeys(APPLE_CONTACTS_REVIEW_OP, 'repo', ['review-a', 'review-b']);
      await engine.writeOpCheckpointKeys(APPLE_CONTACTS_PENDING_DELETES_OP, 'repo', ['delete-a']);
      const pick = (row: Awaited<ReturnType<typeof sourceRow>>) => row && { reviews: row.identity_reviews, held: row.held_deletes };
      const result = { repo: pick(await sourceRow(engine, 'repo')), other: pick(await sourceRow(engine, 'other')) };
      expect(result).toEqual({
        repo: { reviews: ['review-a', 'review-b'], held: ['delete-a'] },
        other: { reviews: null, held: null },
      });
      return result;
    });

  parityTest('a restricted admission is pinned only while an open pass row holds the live drain lease',
    { methods: ['readSyncStatusSourceRow', 'writeSyncPassRow', 'acquireCycleLock', 'setConfig'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      const inc = await incarnationOf(engine, 'repo');
      const token = randomUUID();
      await engine.setConfig('sync.admission', ' paused ');
      const unpinned = await sourceRow(engine, 'repo');
      await engine.acquireCycleLock(syncLockId('repo'), { holderPid: 4242, holderHost: 'parity-host', acquisitionToken: token, ttlMinutes: 30, stealGraceSeconds: 0 });
      const lockedNoPass = await sourceRow(engine, 'repo');
      await writePassRow(engine, { source_id: 'repo', incarnation: inc, lease_token: token, step: 1, telemetry: { outcome: 'open', started_at: '2000-01-01T00:00:00.000Z' } } as never, { pin: true });
      const pinned = await sourceRow(engine, 'repo');
      await writePassRow(engine, { source_id: 'repo', incarnation: inc, lease_token: token, step: 2, telemetry: { outcome: 'synced', started_at: '2000-01-01T00:00:00.000Z' } } as never);
      const closed = await sourceRow(engine, 'repo');
      await engine.setConfig('sync.admission', 'normal');
      const normal = await sourceRow(engine, 'repo');
      const probes = (row: Awaited<ReturnType<typeof sourceRow>>) =>
        row && { stored: row.admission_stored, pinned: row.admission_pinned, destructive: row.admission_destructive, lock: row.drain_lock };
      const result = {
        unpinned: probes(unpinned), lockedNoPass: probes(lockedNoPass), pinned: probes(pinned), closed: probes(closed), normal: probes(normal),
        other: probes(await sourceRow(engine, 'other')),
      };
      expect(result).toEqual({
        unpinned: { stored: ' paused ', pinned: false, destructive: false, lock: false },
        lockedNoPass: { stored: ' paused ', pinned: false, destructive: false, lock: true },
        pinned: { stored: ' paused ', pinned: true, destructive: false, lock: true },
        closed: { stored: ' paused ', pinned: false, destructive: false, lock: true },
        normal: { stored: 'normal', pinned: null, destructive: null, lock: true },
        other: { stored: 'normal', pinned: null, destructive: null, lock: false },
      });
      return result;
    });

  parityTest('managed-sync cursors read with their failure and manifest path, the failed one first (a finished one still heads); an old incarnation\'s cursor is retired',
    { methods: ['readManagedSyncCursorHeader', 'readRetiredManagedSyncCursor', 'readManagedSyncFailureRows', 'readOrphanedManagedSyncFailureRows', 'readOpCheckpointRecord'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      const inc = await incarnationOf(engine, 'repo');
      const cursor = (runId: string, over: Record<string, unknown> = {}) =>
        ({ sourceId: 'repo', incarnation: inc, runId, index: 1, target: 'abc', syncOptions: null, processingOptions: null, ...over });
      const failure = (fingerprint: string) => ({ source_id: 'repo', source_incarnation: inc, path: 'y.md', code: 'import_failed', cursor_key: fingerprint });
      // Written in stamp order: the Rust store stamps each write with its own clock (writeCheckpointAt).
      const seeds: Array<[string, string, unknown[], string]> = [
        ['managed-sync', 'k-old', [cursor('run-old', { incarnation: 'retired-incarnation' })], '2025-12-01T00:00:00.000Z'],
        ['managed-sync', 'k-failed', [cursor('run-failed', { index: -1 })], '2026-01-01T00:00:00.000Z'],
        ['managed-sync-manifest', 'run-failed', [{ path: 'x.md' }, { path: 'y.md' }], '2026-01-01T00:00:00.000Z'],
        ['managed-sync-failure', 'k-failed', [failure('k-failed')], '2026-01-01T00:00:01.000Z'],
        ['managed-sync-failure', 'k-orphan', [failure('k-orphan')], '2026-01-01T00:00:02.000Z'],
        ['managed-sync', 'k-new', [cursor('run-new')], '2026-01-02T00:00:00.000Z'],
        ['managed-sync-manifest', 'run-new', [{ path: 'a.md' }, { path: 'b.md' }], '2026-01-02T00:00:00.000Z'],
        ['managed-sync', 'k-done', [cursor('run-done', { done: true })], '2026-01-03T00:00:00.000Z'],
      ];
      for (const [op, fingerprint, keys, at] of seeds) await writeCheckpointAt(engine, backend, op, fingerprint, keys, at);
      const oldStamp = (await engine.readOpCheckpointRecord('managed-sync', 'k-old'))?.updated_at ?? null;
      const rows = await engine.readManagedSyncFailureRows<Record<string, unknown>, unknown, { cursor_key: string }>(['repo']);
      const result = {
        newest: (await engine.readManagedSyncCursorHeader<{ runId: string }>('repo', inc, ''))?.key,
        failedFirst: (await engine.readManagedSyncCursorHeader<{ runId: string }>('repo', inc, 'k-failed'))?.key,
        retired: await engine.readRetiredManagedSyncCursor('repo', inc).then(r => r && { firstSeenIsTheOldCursorStamp: r.first_seen === oldStamp }),
        rows: rows.map(r => ({ key: r.cursor_key, runId: r.value.runId, index: r.value.index, path: r.path, failure: r.failure?.cursor_key ?? null, receipt: r.receipt }))
          .sort((a, b) => a.key.localeCompare(b.key)),
        orphaned: (await engine.readOrphanedManagedSyncFailureRows<{ cursor_key: string }>(null)).map(r => r.failure.cursor_key),
      };
      expect(result).toEqual({
        newest: 'k-done', failedFirst: 'k-failed', retired: { firstSeenIsTheOldCursorStamp: true },
        rows: [
          { key: 'k-failed', runId: 'run-failed', index: -1, path: 'y.md', failure: 'k-failed', receipt: null },
          { key: 'k-new', runId: 'run-new', index: 1, path: 'b.md', failure: null, receipt: null },
        ],
        orphaned: ['k-orphan'],
      });
      return result;
    });

  parityTest('the committed row counts the source\'s managed-sync pages of the last ten minutes, and reports a held Git push, a held fence and the newest managed-sync commit',
    { methods: ['readSyncStatusCommittedRow', 'readSourceMembership', 'insertWriteRequest', 'completeWriteRow', 'selectClaimableEffect', 'transaction'],
      requires: 'managed_persistence', timeout: 60_000 },
    async (engine, backend) => {
      requireManagedPersistence(engine, 'the committed managed-sync read', 'a request names a worktree only on a brain that manages one');
      const owner = randomUUID();
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      await createSource(engine, backend, 'idle', {}, '/srv/brain/idle');
      const wt = { repo: await seedWorktree(engine, owner), other: await seedWorktree(engine, owner) };
      await seedSourceBinding(engine, 'repo', await incarnationOf(engine, 'repo'), wt.repo);
      await seedSourceBinding(engine, 'other', await incarnationOf(engine, 'other'), wt.other);
      const read = async (id: string) => {
        const row = await engine.readSyncStatusCommittedRow(id);
        return { n: Number(row.n), git_push_held: row.git_push_held, fence_held: row.fence_held, last_committed_at: row.last_committed_at === null ? null : Number.isNaN(new Date(row.last_committed_at as string).getTime()) ? 'not a time' : 'stamp' };
      };
      const before = { repo: await read('repo'), idle: await read('idle') };
      const settleAs = async (n: number, source: string, intent: Record<string, unknown>, state: 'committed' | 'failed', worktree: string) => {
        const request = await admit(engine, n, source, intent, { worktreeId: worktree });
        await settle(engine, request, state, state === 'failed' ? { code: 'storage_error', message: 'x' } : {});
        return request;
      };
      const imported = await settleAs(1, 'repo', { kind: 'managed_sync_import' }, 'committed', wt.repo);
      await settleAs(2, 'repo', { kind: 'managed_sync_delete' }, 'committed', wt.repo);
      await settleAs(3, 'repo', { kind: 'put_page' }, 'committed', wt.repo);
      await settleAs(4, 'repo', { kind: 'managed_sync_import' }, 'failed', wt.repo);
      await settleAs(5, 'other', { kind: 'managed_sync_import' }, 'committed', wt.other);
      // A pass checkpoint commits on the worktree: it dates the newest managed-sync commit but is not a page.
      await settleAs(6, 'other', { kind: 'managed_sync_checkpoint', passId: 'p' }, 'committed', wt.other);
      await admit(engine, 7, 'repo', { kind: 'managed_sync_import' }, { worktreeId: wt.repo });
      const counted = { repo: await read('repo'), other: await read('other'), idle: await read('idle') };
      // A Git push that did not land holds the source that owns the effect only, and only for a push code.
      await failGitEffect(engine, imported, { sourceId: 'repo', worktreeId: wt.repo, owner, code: 'push_unconfirmed' });
      const pushHeld = { repo: await read('repo'), other: await read('other') };
      await recordFenceRetirement(engine, 'repo', 'notes/x', 1, { fact: 'a fact', visibility: 'world', state: 'held' });
      const fenceHeld = { repo: await read('repo'), other: await read('other'), idle: await read('idle') };
      const result = { before, counted, pushHeld, fenceHeld };
      const stamp = 'stamp';
      expect(result).toEqual({
        before: { repo: { n: 0, git_push_held: false, fence_held: false, last_committed_at: null }, idle: { n: 0, git_push_held: false, fence_held: false, last_committed_at: null } },
        counted: {
          repo: { n: 2, git_push_held: false, fence_held: false, last_committed_at: stamp },
          other: { n: 1, git_push_held: false, fence_held: false, last_committed_at: stamp },
          idle: { n: 0, git_push_held: false, fence_held: false, last_committed_at: null },
        },
        pushHeld: { repo: { n: 2, git_push_held: true, fence_held: false, last_committed_at: stamp }, other: { n: 1, git_push_held: false, fence_held: false, last_committed_at: stamp } },
        fenceHeld: {
          repo: { n: 2, git_push_held: true, fence_held: true, last_committed_at: stamp },
          other: { n: 1, git_push_held: false, fence_held: false, last_committed_at: stamp },
          idle: { n: 0, git_push_held: false, fence_held: false, last_committed_at: null },
        },
      });
      return result;
    });

  parityTest('the head request is the bound worktree\'s first unfinished request, a running one first, and is none when the source has no binding or nothing is unfinished',
    { methods: ['readSyncHeadRequestRow', 'insertWriteRequest', 'stampWriteClaim', 'completeWriteRow'], requires: 'managed_persistence', timeout: 60_000 },
    async (engine, backend) => {
      requireManagedPersistence(engine, 'the head request read', 'a request names a worktree only on a brain that manages one');
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      await createSource(engine, backend, 'unbound', {}, '/srv/brain/unbound');
      const wt = { repo: await seedWorktree(engine), elsewhere: await seedWorktree(engine) };
      await seedSourceBinding(engine, 'repo', await incarnationOf(engine, 'repo'), wt.repo);
      const ids = new Map<string, string>();
      const view = async (source: string) => {
        const row = await engine.readSyncHeadRequestRow(source, { timeoutMs: 2_000 });
        return row && { ...row, head_request_id: ids.get(row.head_request_id!) ?? row.head_request_id };
      };
      const open = (n: number, kind: string, worktree = wt.repo) => admit(engine, n, 'repo', { kind }, { worktreeId: worktree });
      const noRequests = await view('repo');
      const a = await open(1, 'managed_sync_import');
      ids.set(a.id, 'request-1');
      const queuedOnly = await view('repo');
      const b = await open(2, 'managed_sync_delete');
      ids.set(b.id, 'request-2');
      const c = await open(3, 'put_page');
      ids.set(c.id, 'request-3');
      await claim(engine, b);
      const runningFirst = await view('repo');
      // Another worktree's open request is not this source's head.
      const e = await open(4, 'put_page', wt.elsewhere);
      await settle(engine, b, 'committed');
      const queuedAgain = await view('repo');
      await settle(engine, a, 'failed', { code: 'storage_error', message: 'x' });
      await settle(engine, c, 'cancelled', { code: 'cancelled', message: 'c' });
      const finished = await view('repo');
      const result = { noRequests, queuedOnly, runningFirst, queuedAgain, finished, unbound: await view('unbound'), missing: await view('missing'), others: e.n };
      expect(result).toEqual({
        noRequests: null,
        queuedOnly: { head_state: 'queued', head_request_id: 'request-1', head_write_request_id: rid(1), head_claim_phase: null, head_token: null, head_lapsed: false, head_kind: 'managed_sync_import' },
        runningFirst: { head_state: 'running', head_request_id: 'request-2', head_write_request_id: rid(2), head_claim_phase: { phase: 'parity' }, head_token: tokenOf(2), head_lapsed: false, head_kind: 'managed_sync_delete' },
        queuedAgain: { head_state: 'queued', head_request_id: 'request-1', head_write_request_id: rid(1), head_claim_phase: null, head_token: null, head_lapsed: false, head_kind: 'managed_sync_import' },
        finished: null, unbound: null, missing: null, others: 4,
      });
      return result;
    });

  parityTest('the recovery probe counts the source\'s requests that hold a recovery record and names the first by sequence; none reads as a row of nulls',
    { methods: ['readSyncRecoveryProbeRow', 'insertWriteRequest', 'stampWriteClaim', 'transaction'], requires: 'managed_persistence', timeout: 60_000 },
    async (engine, backend) => {
      requireManagedPersistence(engine, 'the recovery probe', 'a request names a worktree only on a brain that manages one');
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      const wt = await seedWorktree(engine);
      const probe = async (source: string) => engine.readSyncRecoveryProbeRow(source, { timeoutMs: 2_000 }).then(row => ({ ...row, n: Number(row.n) }));
      const none = await probe('repo');
      const plain = await admit(engine, 1, 'repo', { kind: 'managed_sync_import' }, { worktreeId: wt });
      const stray = await admit(engine, 2, 'other', { kind: 'managed_sync_import' }, { worktreeId: wt });
      await claim(engine, stray);
      await recordRecovery(engine, stray);
      const unaffected = await probe('repo');
      const first = await admit(engine, 3, 'repo', { kind: 'put_page' }, { worktreeId: wt, slug: 'notes/first' });
      await claim(engine, first);
      await recordRecovery(engine, first);
      const second = await admit(engine, 4, 'repo', { kind: 'put_page' }, { worktreeId: wt, slug: 'notes/second' });
      await claim(engine, second);
      await recordRecovery(engine, second);
      const result = { none, unaffected, held: await probe('repo'), other: await probe('other'), plain: plain.n };
      expect(result).toEqual({
        none: { n: 0, request_id: null, slug: null, blocked: null },
        unaffected: { n: 0, request_id: null, slug: null, blocked: null },
        held: { n: 2, request_id: rid(3), slug: 'notes/first', blocked: null },
        other: { n: 1, request_id: rid(2), slug: 'notes/r2', blocked: null },
        plain: 1,
      });
      return result;
    });

  parityTest('a managed-sync cursor carries the receipt of its pending request when the writer\'s principal matches, and none otherwise',
    { methods: ['readManagedSyncFailureRows', 'insertWriteRequest', 'completeWriteRow', 'readSourceMembership'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      const inc = await incarnationOf(engine, 'repo');
      const failed = await admit(engine, 1, 'repo', { kind: 'managed_sync_import' });
      await settle(engine, failed, 'conflict', { code: 'revision_conflict', message: 'The page changed under the sync.', detail: { origin: 'parity', attempt: 2 } });
      await admit(engine, 2, 'repo', { kind: 'managed_sync_import' });
      await admit(engine, 3, 'other', { kind: 'managed_sync_import' });
      const writer = (id: string, kind = 'local_cli') => ({ writer: { principal: { kind, id } } });
      const cursor = (runId: string, requestId: string | null, authority: unknown, source = 'repo', incarnation = inc) =>
        ({ sourceId: source, incarnation, runId, index: 1, target: 'abc', syncOptions: null, processingOptions: null, pending: { requestId }, authority });
      const seeds: Array<[string, unknown]> = [
        ['k-failed', cursor('run-1', rid(1), writer(WRITER))],
        ['k-queued', cursor('run-2', rid(2), writer(WRITER))],
        ['k-principal', cursor('run-3', rid(1), writer('someone-else'))],
        ['k-kind', cursor('run-4', rid(1), writer(WRITER, 'service'))],
        ['k-missing', cursor('run-5', rid(99), writer(WRITER))],
        ['k-nopending', cursor('run-6', null, writer(WRITER))],
        ['k-noauthority', cursor('run-7', rid(1), undefined)],
        ['k-othersource', cursor('run-8', rid(3), writer(WRITER), 'other', await incarnationOf(engine, 'other'))],
        ['k-crosssource', cursor('run-9', rid(3), writer(WRITER))],
      ];
      for (const [i, [key, value]] of seeds.entries()) await writeCheckpointAt(engine, backend, 'managed-sync', key, [value], `2026-01-01T00:00:0${i}.000Z`);
      const receipts = (rows: Array<{ cursor_key: string; receipt: unknown }>) => Object.fromEntries(rows.map(r => [r.cursor_key, r.receipt]).sort(([a], [b]) => String(a).localeCompare(String(b))));
      const all = receipts(await engine.readManagedSyncFailureRows(null));
      const scoped = receipts(await engine.readManagedSyncFailureRows(['other']));
      const result = { all, scoped };
      expect(result).toEqual({
        all: {
          'k-crosssource': null, 'k-failed': { state: 'conflict', request_id: rid(1), error_code: 'revision_conflict', error_message: 'The page changed under the sync.', error_detail: { origin: 'parity', attempt: 2 } },
          'k-kind': null, 'k-missing': null, 'k-noauthority': null, 'k-nopending': null,
          'k-othersource': { state: 'queued', request_id: rid(3), error_code: null, error_message: null, error_detail: null },
          'k-principal': null,
          'k-queued': { state: 'queued', request_id: rid(2), error_code: null, error_message: null, error_detail: null },
        },
        scoped: { 'k-othersource': { state: 'queued', request_id: rid(3), error_code: null, error_message: null, error_detail: null } },
      });
      return result;
    });

  parityTest('the source row names the request of the pass\'s failed writeback and the open worktree refresh its source belongs to',
    { methods: ['readSyncStatusSourceRow', 'insertWriteRequest', 'completeWriteRow', 'selectClaimableEffect', 'writeOpCheckpointRecord', 'refreshStore', 'transaction', 'readSourceMembership'],
      requires: 'managed_persistence', timeout: 60_000 },
    async (engine, backend) => {
      requireManagedPersistence(engine, 'the writeback and refresh probes', 'a request names a worktree only on a brain that manages one');
      const owner = randomUUID();
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      await createSource(engine, backend, 'peer', {}, '/srv/brain/peer');
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      const inc = await incarnationOf(engine, 'repo');
      const worktree = await seedWorktree(engine, owner);
      await seedSourceBinding(engine, 'repo', inc, worktree);
      await seedSourceBinding(engine, 'peer', await incarnationOf(engine, 'peer'), worktree, 'peer');
      const pick = async (id: string) => {
        const row = (await sourceRow(engine, id))!;
        const refresh = row.refresh as Record<string, unknown> | null;
        return { writeback_failed: row.writeback_failed, refresh: refresh && {
          ...refresh, id: typeof refresh.id, worktree_id: refresh.worktree_id === worktree, owner_host_id: refresh.owner_host_id === owner,
          barrier_sequence: refresh.barrier_sequence === null ? null : Number.isFinite(Number(refresh.barrier_sequence)) ? 'sequence' : 'bad',
          updated_at: Number.isNaN(new Date(refresh.updated_at as string).getTime()) ? 'bad' : 'stamp' } };
      };
      const none = { repo: await pick('repo'), other: await pick('other') };
      // Two committed requests of the worktree are listed as the pass's writeback; only the one whose Git effect failed names itself.
      const landed = await admit(engine, 1, 'repo', { kind: 'managed_sync_import' }, { worktreeId: worktree });
      await settle(engine, landed, 'committed');
      const held = await admit(engine, 2, 'repo', { kind: 'managed_sync_import' }, { worktreeId: worktree });
      await settle(engine, held, 'committed');
      await failGitEffect(engine, held, { sourceId: 'repo', worktreeId: worktree, owner, code: 'push_unconfirmed' });
      const pass = (writeback: string[]) => [{ obligations: { converged: { writeback } }, telemetry: { pass_id: 'pass-1', outcome: 'open' } }];
      await engine.writeOpCheckpointRecord(MANAGED_SYNC_PASS_OP, `repo:${inc}`, pass([landed.id]));
      const unfailed = await pick('repo');
      await engine.writeOpCheckpointRecord(MANAGED_SYNC_PASS_OP, `repo:${inc}`, pass([landed.id, held.id]));
      const failed = await pick('repo');
      await engine.transaction(async tx => (await tx.refreshStore()).insertDraining({ worktreeId: worktree, sourceIds: ['repo', 'peer'], principalId: randomUUID(), ownerEpoch: '1',
        topologyGeneration: '1', oldHead: 'h1', targetHead: 'h2', upstreamRef: 'origin/main', preserved: [], outcome: { phase: 'parity' } }));
      const refreshing = { repo: await pick('repo'), peer: await pick('peer'), other: await pick('other') };
      const result = { none, unfailed, failed, refreshing };
      const refresh = { id: 'string', worktree_id: true, state: 'draining', source_ids: ['repo', 'peer'], outcome: { phase: 'parity' }, old_head: 'h1', target_head: 'h2', owner_host_id: true, updated_at: 'stamp' };
      expect(result.none).toEqual({ repo: { writeback_failed: null, refresh: null }, other: { writeback_failed: null, refresh: null } });
      expect(result.unfailed).toEqual({ writeback_failed: null, refresh: null });
      expect(result.failed).toEqual({ writeback_failed: rid(2), refresh: null });
      expect(refreshing.repo).toMatchObject({ writeback_failed: rid(2), refresh });
      expect(refreshing.peer).toMatchObject({ writeback_failed: null, refresh });
      expect(refreshing.other).toEqual({ writeback_failed: null, refresh: null });
      return result;
    });

  parityTest('the source row carries the source\'s identity-review and held-deletion checkpoints, and not another source\'s',
    { methods: ['readSyncStatusSourceRow', 'writeOpCheckpointRecord'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'repo', {}, '/srv/brain/repo');
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      const put = (op: string, fingerprint: string, keys: unknown[]) => engine.writeOpCheckpointRecord(op, fingerprint, keys);
      const review = [{ slug: 'people/alice-example', candidates: [{ source_id: 'repo', slug: 'people/alice-example' }], decided: null }];
      const held = [{ ids: ['c1'], held: { code: 'apple_contacts_delete_floor', contacts: 3, owned: 4, since: '2026-01-01T00:00:00.000Z' } }];
      await put(APPLE_CONTACTS_REVIEW_OP, 'repo', review);
      await put(APPLE_CONTACTS_PENDING_DELETES_OP, 'repo', held);
      const decode = (raw: unknown) => typeof raw === 'string' ? JSON.parse(raw) : raw;
      const row = await engine.readSyncStatusSourceRow('repo');
      const other = await engine.readSyncStatusSourceRow('other');
      const result = {
        repo: { identity_reviews: decode(row!.identity_reviews), held_deletes: decode(row!.held_deletes) },
        other: { identity_reviews: other!.identity_reviews, held_deletes: other!.held_deletes },
      };
      expect(result as unknown).toEqual({ repo: { identity_reviews: review, held_deletes: held }, other: { identity_reviews: null, held_deletes: null } });
      return result;
    });

  parityTest('the topology, freshness and movement reads answer a claimed binding the same when called directly', {
    methods: ['worktreeClaimStore', 'writeOpCheckpointRecord', 'listHostTopologyRows', 'listWorktreeMembers', 'listFreshnessTargets',
      'readSourceMovementRows'],
  }, async (engine, backend) => {
    const host = randomUUID();
    const worktree = await seedWorktree(engine, host);
    const incarnations: Record<string, string> = {};
    for (const id of ['mv-b', 'mv-a']) {
      incarnations[id] = await seedSource(engine, backend, id);
      await seedSourceBinding(engine, id, incarnations[id]!, worktree, id);
    }
    await seedHostBinding(engine, worktree, host, '/var/tmp/gbrain-parity-movement');
    const inc = incarnations['mv-a']!;
    await engine.writeOpCheckpointRecord('sync-hold-summary', `mv-a:${inc}`, [{ source_id: 'mv-a', incarnation: inc, count: 2, stalled: 1, fences: 0, concurrent: 0 }]);
    const topology = (await engine.listHostTopologyRows(host)).map(row => ({ ...row, owner_epoch: String(row.owner_epoch), topology_generation: String(row.topology_generation) }));
    const moved = await engine.readSourceMovementRows({ source_id: 'mv-a', worktree_id: worktree, source_incarnation: inc } as never);
    const mark = moved.watermark;
    const hold = moved.hold;
    const result = {
      topology: topology.map(row => ({ ...row, worktree_id: row.worktree_id === worktree, owner_host_id: row.owner_host_id === host })),
      members: await engine.listWorktreeMembers(worktree),
      targets: await engine.listFreshnessTargets(worktree, inc, 24, 10),
      mark: mark && { last_commit_at: mark.last_commit_at ?? null, admitted: Number(mark.admitted), admitted_since: mark.admitted_since ?? null },
      head: moved.head,
      hold: hold && { count: hold.count, stalled: hold.stalled, fences: hold.fences, concurrent: hold.concurrent, stamped: hold.updated_at !== null },
      noHold: (await engine.readSourceMovementRows({ source_id: 'mv-b', worktree_id: worktree, source_incarnation: incarnations['mv-b']! } as never)).hold,
    };
    expect(result).toEqual({
      topology: [{ worktree_id: true, owner_host_id: true, owner_epoch: '0', state: 'active', topology_generation: '1', local_path: '/var/tmp/gbrain-parity-movement', coordination_path: '/var/tmp/gbrain-parity-movement.lock' }],
      members: [{ source_id: 'mv-a', relative_path: 'mv-a' }, { source_id: 'mv-b', relative_path: 'mv-b' }],
      targets: [],
      mark: { last_commit_at: null, admitted: 0, admitted_since: null },
      head: null,
      hold: { count: 2, stalled: 1, fences: 0, concurrent: 0, stamped: true },
      noHold: null,
    });
    return result;
  });

  parityTest('identity-downgrade records read while open, oldest first, with the live slugs of their source at the new path; a malformed old_deleted_at refuses',
    { methods: ['putPage', 'softDeletePage', 'readPageOrigin', 'readIdentityDowngradeRows'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other', {}, '/srv/brain/other');
      const page = (slug: string, sourceId: string, sourcePath: string) =>
        engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Body of ${slug}.`, timeline: '', source_path: sourcePath }, { sourceId });
      const gone = async (slug: string, sourceId: string) => { await page(slug, sourceId, `${slug}.md`); await engine.softDeletePage(slug, { sourceId }); };
      for (const slug of ['notes/a', 'notes/b', 'notes/c', 'notes/d', 'notes/f']) await gone(slug, 'default');
      await gone('notes/h', 'other');
      await page('notes/a2', 'default', 'notes/a2.md');
      await page('notes/h2', 'other', 'notes/h2.md');
      await page('notes/h2-default', 'default', 'notes/h2.md');
      const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;
      const ids = {
        a: await recordIdentityDowngrade(engine, backend, 'default', 'notes/a', { from: 'notes/a.md', to: 'notes/a2.md', recorded_at: at(2) }),
        b: await recordIdentityDowngrade(engine, backend, 'default', 'notes/b', { from: 'notes/b.md', to: 'notes/never.md', recorded_at: at(1) }),
        h: await recordIdentityDowngrade(engine, backend, 'other', 'notes/h', { from: 'notes/h.md', to: 'notes/h2.md', recorded_at: at(3) }),
      };
      // Closed, stale (deleted at another time), not soft-deleted, or naming another source: none of these reads.
      await recordIdentityDowngrade(engine, backend, 'default', 'notes/c', { from: 'notes/c.md', to: 'notes/a2.md', recorded_at: at(4), disposition: { kind: 'closed', at: at(5) } });
      await recordIdentityDowngrade(engine, backend, 'default', 'notes/d', { from: 'notes/d.md', to: 'notes/a2.md', recorded_at: at(4), old_deleted_at: '2000-01-01 00:00:00+00' });
      await recordIdentityDowngrade(engine, backend, 'default', 'notes/a2', { from: 'notes/x.md', to: 'notes/a2.md', recorded_at: at(4), old_deleted_at: '2000-01-01 00:00:00+00' });
      await recordIdentityDowngrade(engine, backend, 'default', 'notes/f', { from: 'notes/f.md', to: 'notes/a2.md', recorded_at: at(4), source_id: 'other' });
      const view = (rows: Array<{ record: unknown; new_slugs: string[] | null }>) => rows.map(row => {
        const record = (typeof row.record === 'string' ? JSON.parse(row.record) : row.record) as Record<string, unknown>;
        return { old_slug: record.old_slug, source_id: record.source_id, to: record.to, recorded_at: record.recorded_at, new_slugs: row.new_slugs,
          id: Object.entries(ids).find(([, id]) => id === Number(record.old_page_id))?.[0] ?? null };
      });
      const reads = {
        all: view(await engine.readIdentityDowngradeRows(null)),
        def: view(await engine.readIdentityDowngradeRows(['default'])),
        other: view(await engine.readIdentityDowngradeRows(['other', 'missing'])),
        none: view(await engine.readIdentityDowngradeRows([])),
      };
      await gone('notes/m', 'default');
      await recordIdentityDowngrade(engine, backend, 'default', 'notes/m', { from: 'notes/m.md', to: 'notes/a2.md', recorded_at: at(6), old_deleted_at: 'garbage' });
      const malformed = await engine.readIdentityDowngradeRows(null).then(() => 'answered',
        (e: Error) => /invalid input syntax for type timestamp with time zone: "garbage"/.test(e.message) ? 'timestamptz refusal' : e.message);
      const result = { ...reads, malformed };
      const A = { old_slug: 'notes/a', source_id: 'default', to: 'notes/a2.md', recorded_at: at(2), new_slugs: ['notes/a2'], id: 'a' };
      const B = { old_slug: 'notes/b', source_id: 'default', to: 'notes/never.md', recorded_at: at(1), new_slugs: null, id: 'b' };
      const H = { old_slug: 'notes/h', source_id: 'other', to: 'notes/h2.md', recorded_at: at(3), new_slugs: ['notes/h2'], id: 'h' };
      expect(result).toEqual({ all: [B, A, H], def: [B, A], other: [H], none: [], malformed: 'timestamptz refusal' });
      return result;
    });

  parityTest('listIdentityDowngrades offers the restore on a bound, a connector and a checkout-less source; an unbound checkout only on a single-process engine not activated database-only',
    { methods: ['putPage', 'softDeletePage', 'readPageOrigin', 'readIdentityDowngradeRows', 'getSource', 'getWorktreeBinding', 'setConfig', 'worktreeClaimStore'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'bound', {}, '/var/tmp/restore-bound');
      await createSource(engine, backend, 'loose', {}, '/var/tmp/restore-loose');
      await createSource(engine, backend, 'conn', { kind: 'google' }, '/var/tmp/restore-conn');
      await createSource(engine, backend, 'bare', {});
      await claimWorktreeBinding(engine, async store => {
        const source = await store.lockSource('bound');
        const id = randomUUID();
        await store.insertWorktree({ id, ownerHostId: HOST, ownerEpoch: 1, topologyGeneration: 1, state: 'active', manifest: {} });
        await store.insertSourceBinding({ sourceId: 'bound', incarnation: source!.incarnation, worktreeId: id, relativePath: '', topologyGeneration: 1 });
        await store.insertHostBinding({ worktreeId: id, hostId: HOST, localPath: '/var/tmp/restore-bound', coordinationPath: '/var/tmp/restore-coord', gitDurability: 'enabled' });
      });
      const sources = ['bound', 'loose', 'conn', 'bare'];
      for (const [i, sourceId] of sources.entries()) {
        await engine.putPage('notes/old', { type: 'note', title: 'old', compiled_truth: 'Old body.', timeline: '', source_path: 'notes/old.md' }, { sourceId });
        await engine.softDeletePage('notes/old', { sourceId });
        await recordIdentityDowngrade(engine, backend, sourceId, 'notes/old', { from: 'notes/old.md', to: 'notes/new.md', recorded_at: `2026-01-0${i + 1}T00:00:00.000Z` });
      }
      const offered = async () => Object.fromEntries((await listIdentityDowngrades(engine)).map(r => [r.source_id, r.restore_available]));
      const all = await offered();
      const scoped = (await listIdentityDowngrades(engine, ['loose'])).map(r => [r.source_id, r.restore_available]);
      await engine.setConfig(DATABASE_ONLY_SOURCES_KEY, JSON.stringify(['loose']));
      const activated = await offered();
      // The unbound checkout follows decideUnboundWrite: a single-process engine (PGLite and Rust) claims it unless it is
      // activated database-only; Postgres refuses it. Each arm answers whether it gave its engine's rule.
      const pglite = backend !== 'postgres';
      const result: Record<string, unknown> = {
        all: { ...all, loose: all.loose === pglite }, scoped: scoped.map(([id, v]) => [id, v === pglite]),
        activated: { ...activated, loose: activated.loose === false },
      };
      expect(result).toEqual({
        all: { bound: true, loose: true, conn: true, bare: true }, scoped: [['loose', true]],
        activated: { bound: true, loose: true, conn: true, bare: true },
      });
      return result;
    });

  parityTest('recordIdentityDowngrades records a renamed file\'s old page with what it carries, and the remedy binds both pages of the pair', {
    methods: ['putPage', 'addLink', 'insertFact', 'softDeletePage', 'readIdentityDowngradeOldPage', 'countIdentityDowngradeCarry', 'readRenameIdentityRows',
      'writeOpCheckpointRecord', 'readIdentityDowngradeRows', 'readIdentityRemedySide', 'readPersistenceBrainId'],
  }, async (engine) => {
    const page = (slug: string, path: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Body of ${slug}.`, timeline: '', source_path: path });
    await page('notes/old', 'notes/old.md');
    await page('notes/new', 'notes/new.md');
    await page('notes/other', 'notes/other.md');
    await engine.addLink('notes/old', 'notes/other', 'see', 'mentions');
    await engine.addLink('notes/other', 'notes/old', 'back', 'mentions');
    await engine.insertFact({ fact: 'The old note names alice-example', entity_slug: 'notes/old', source: 'mcp:remember', valid_from: new Date('2026-05-01T00:00:00Z') } as never, { source_id: 'default' });
    await engine.softDeletePage('notes/old');
    const pairs = [
      { from: 'notes/old.md', to: 'notes/new.md', similarity: 0.4, reason: 'no_identity_signal' as const },
      // No soft-deleted page recorded this path: nothing to carry, nothing recorded.
      { from: 'notes/never.md', to: 'notes/new.md', similarity: 0.4, reason: 'no_identity_signal' as const },
    ];
    const recorded = await recordIdentityDowngrades(engine, 'default', pairs);
    expect(recorded.length).toBe(1);
    const [record] = recorded;
    expect(record!.old_deleted_at).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,6})?\+00$/);
    const listed = await listIdentityDowngrades(engine as never, ['default']);
    const parts = await identityRemedyParts(engine, record!, 'carry');
    const side = (s: { page_id: number; slug: string; revision: string; deleted: boolean } | null) =>
      s && { slug: s.slug, deleted: s.deleted, revision: /^[0-9a-f-]{36}$/.test(s.revision) };
    const result = {
      record: { old_slug: record!.old_slug, new_slug: record!.new_slug, facts: record!.facts, links: record!.links, aliases: record!.aliases,
        recorded_at_is_deleted_at: new Date(record!.recorded_at).getTime() === new Date(record!.old_deleted_at.replace(' ', 'T').replace('+00', 'Z')).getTime() },
      listed: listed.map(r => ({ old_slug: r.old_slug, new_slug: r.new_slug, old_page_id: r.old_page_id === record!.old_page_id })),
      parts: { old: side(parts.old), new: side(parts.new), disposition: parts.disposition, kind: parts.kind },
      direct: {
        oldPage: (await engine.readIdentityDowngradeOldPage('default', 'notes/old.md', 'notes/old'))?.slug ?? null,
        noOldPage: await engine.readIdentityDowngradeOldPage('default', 'notes/new.md', 'notes/new'),
        carry: Object.fromEntries(Object.entries(await engine.countIdentityDowngradeCarry('default', 'notes/old', record!.old_page_id)).map(([k, v]) => [k, Number(v)])),
        sideBySlug: (await engine.readIdentityRemedySide('default', { slug: 'notes/new' }))?.deleted ?? null,
        sideMissing: await engine.readIdentityRemedySide('default', { slug: 'notes/missing' }),
      },
    };
    expect(result).toEqual({
      record: { old_slug: 'notes/old', new_slug: 'notes/new', facts: 1, links: 2, aliases: 0, recorded_at_is_deleted_at: true },
      listed: [{ old_slug: 'notes/old', new_slug: 'notes/new', old_page_id: true }],
      parts: { old: { slug: 'notes/old', deleted: true, revision: true }, new: { slug: 'notes/new', deleted: false, revision: true }, disposition: 'carry', kind: 'rename-identity-v1' },
      direct: { oldPage: 'notes/old', noOldPage: null, carry: { facts: 1, links: 2, aliases: 0 }, sideBySlug: false, sideMissing: null },
    });
    return result;
  });
});
