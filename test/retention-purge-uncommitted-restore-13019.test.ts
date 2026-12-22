/**
 * #13019: On a managed brain, a 72-hour retention purge must never unlink a file that the user restored from Git
 * history (and has not committed yet) after an earlier delete_page or managed_maintenance_phantom_delete had already
 * removed that file on disk (`write_through.written = true`). Keeping the file without writing an origin-deletion
 * marker lets the user's subsequent `git commit` and `gbrain sync` import the restored file cleanly.
 *
 * Meanwhile, a delete that never removed its file (`write_through.written = false`, e.g. `sync.write_through=false`)
 * still lets the retention purge finish removing the leftover file on disk, and committing a file between preparation
 * and publication still defers cleanly to the committed-file path.
 *
 * Runs on PGLite always, and on real PostgreSQL 16 when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { operationsByName } from '../src/core/operations.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { compactReceipt } from '../src/core/persistence/journal.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { purgeDeletedPagesCoordinated, purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { SYNC_ORIGIN_DELETED_OP } from '../src/core/persistence/sync-pass-row.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

let auditDir: string;
beforeAll(() => { auditDir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13019-audit-'))); });
afterAll(() => { rmSync(auditDir, { recursive: true, force: true }); });

const SYNC_OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const CANONICAL_PERSON = '---\ntitle: Morgan Example\ntype: person\n---\n# Morgan Example\n\nLeads operations at Acme Example.\n';
const PHANTOM_STUB = '---\ntitle: Morgan\ntype: person\n---\n# Morgan\n';
const ROADMAP_NOTE = '---\ntitle: Roadmap Draft\ntype: note\n---\n# Roadmap Draft\n\nMilestones and scope for Acme Example.\n';
const LEFTOVER_NOTE = '---\ntitle: Leftover Draft\ntype: note\n---\n# Leftover Draft\n\nA draft whose soft delete skipped write-through.\n';

async function commitAll(root: string, message: string): Promise<void> {
  await gitAsync(root, 'add', '-A');
  if ((await gitAsync(root, 'status', '--porcelain')).trim()) {
    await gitAsync(root, 'commit', '-qm', message);
  }
}

async function restoreUncommittedFromHistory(root: string, relPath: string): Promise<void> {
  const deletingCommit = (await gitAsync(root, 'rev-list', '-n', '1', 'HEAD', '--', relPath)).trim();
  expect(deletingCommit.length).toBeGreaterThan(0);
  await gitAsync(root, 'checkout', `${deletingCommit}^`, '--', relPath);
  expect(existsSync(join(root, relPath))).toBe(true);
}

async function originDeletedMarkers(engine: BrainEngine, suffix: string): Promise<number> {
  const rows = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM op_checkpoints WHERE op = $1 AND fingerprint LIKE $2',
    [SYNC_ORIGIN_DELETED_OP, `%:${suffix}`],
  );
  return Number(rows[0]?.n ?? 0);
}

async function syncHolds(engine: BrainEngine): Promise<Record<string, [string, unknown, unknown, unknown]>> {
  const rows = await engine.executeRaw<{ record: { path: string; code: string; meta: Record<string, unknown> } }>(
    "SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op = 'sync-hold'",
  );
  return Object.fromEntries(rows.map(({ record }) => [record.path, [record.code, record.meta.side ?? null, record.meta.state ?? null, record.meta.restored ?? null]]));
}

async function latestPurgeSkippedReason(engine: BrainEngine, slug: string): Promise<string | null> {
  const [row] = await engine.executeRaw<{ skipped: string | null }>(
    `SELECT outcome->'write_through'->>'skipped' AS skipped
     FROM persistence_requests
     WHERE source_id = 'default' AND slug = $1 AND operation = 'delete_page' AND state = 'committed'
       AND outcome->>'status' = 'purged'
     ORDER BY sequence DESC LIMIT 1`,
    [slug],
  );
  return row?.skipped ?? null;
}

const repoSetup = ({ root }: { root: string }) => {
  writeFileSync(join(root, '.gitignore'), '\n');
  durableGitRepo(root, ['.gitignore']);
};

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`[${backend}] #13019 retention purge preserves uncommitted user-restored files`, () => {
    test('uncommitted git checkout after remote agent delete_page survives 72h purge, then git commit + sync restores cleanly', () => managedBrain(async ({ engine, ctx, root }) => {
      const rel = 'notes/roadmap-draft.md';
      const slug = 'notes/roadmap-draft';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, rel), ROADMAP_NOTE);
      await commitAll(root, 'add roadmap draft');
      await performManagedSync(engine, SYNC_OPTS);

      // Simulate an untrusted remote agent (MCP caller: remote=true) soft-deleting the page.
      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const remoteCtx = { ...ctx, remote: true } as OperationContext;
      const del = await operationsByName.delete_page!.handler(remoteCtx, {
        slug,
        source_id: 'default',
        request_id: randomUUID(),
        expected_revision: snap.revision,
        wait_ms: 30_000,
      }) as { status?: string };
      expect(del.status).toBe('soft_deleted');
      await settleManagedGitEffects(engine);
      await commitAll(root, 'commit agent deletion');
      await performManagedSync(engine, SYNC_OPTS);
      expect(existsSync(join(root, rel))).toBe(false);

      // Verify remote callers still cannot trigger retention purge directly (fail-closed trust boundary).
      const tombstone = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!;
      await expect(operationsByName.delete_page!.handler(remoteCtx, {
        slug,
        source_id: 'default',
        purge: true,
        retention: true,
        request_id: randomUUID(),
        expected_revision: tombstone.revision,
      })).rejects.toThrow();

      // User restores the file from Git history and leaves it uncommitted before the 72h purge runs.
      await restoreUncommittedFromHistory(root, rel);
      const purged = await purgeDeletedPagesForCycle(engine, 0);
      expect(purged.slugs).toContain(slug);
      expect(existsSync(join(root, rel))).toBe(true);
      expect(readFileSync(join(root, rel), 'utf8')).toBe(ROADMAP_NOTE);
      expect(await latestPurgeSkippedReason(engine, slug)).toBe('restored_file');
      expect(await originDeletedMarkers(engine, rel)).toBe(0);
      expect(await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true })).toBeNull();

      // Sync before commit leaves the uncommitted file untouched; commit + sync imports it cleanly as a live page.
      await performManagedSync(engine, SYNC_OPTS);
      expect(existsSync(join(root, rel))).toBe(true);
      await commitAll(root, 'commit user restore');
      await performManagedSync(engine, SYNC_OPTS);

      const restored = await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true });
      expect(restored).not.toBeNull();
      expect(restored!.page.deleted_at).toBeNull();
      expect(restored!.page.compiled_truth).toContain('Milestones and scope for Acme Example.');
      expect(await syncHolds(engine)).toEqual({});
      expect((await readSyncStatus(engine, 'default', { detail: false })).state).toBe('synced');
      expect(readFileSync(join(root, rel), 'utf8')).toBe(ROADMAP_NOTE);
    }, { databaseUrl, setup: repoSetup }), 240_000);

    for (const compact of [false, true] as const) {
      test(`uncommitted git checkout after managed_maintenance_phantom_delete (${compact ? 'compacted' : 'uncompacted'} receipt) survives 72h purge and commits + syncs cleanly`, () => managedBrain(async ({ engine, root }) => {
        const rel = 'morgan.md';
        const slug = 'morgan';
        mkdirSync(join(root, 'people'), { recursive: true });
        writeFileSync(join(root, 'people', 'morgan-example.md'), CANONICAL_PERSON);
        writeFileSync(join(root, rel), PHANTOM_STUB);
        await commitAll(root, 'add canonical person and stub');
        await performManagedSync(engine, SYNC_OPTS);

        await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => runExtractFacts(engine, { sourceId: 'default', brainDir: root }));
        await settleManagedGitEffects(engine);
        await commitAll(root, 'commit phantom retirement');
        await performManagedSync(engine, SYNC_OPTS);
        expect(existsSync(join(root, rel))).toBe(false);

        const phantomDeletes = await engine.executeRaw<Pick<WriteRequest, 'id' | 'principal_kind' | 'principal_id'>>(
          `SELECT id::text AS id, principal_kind, principal_id
           FROM persistence_requests
           WHERE source_id = 'default' AND slug = $1 AND operation = 'submit_job'
             AND intent->>'kind' = 'managed_maintenance_phantom_delete' AND state = 'committed'`,
          [slug],
        );
        expect(phantomDeletes.length).toBe(1);
        if (compact) {
          expect(await compactReceipt(engine, phantomDeletes[0]!)).not.toHaveProperty('skipped');
        }

        await restoreUncommittedFromHistory(root, rel);
        const purged = await purgeDeletedPagesForCycle(engine, 0);
        expect(purged.slugs).toContain(slug);
        expect(existsSync(join(root, rel))).toBe(true);
        expect(readFileSync(join(root, rel), 'utf8')).toBe(PHANTOM_STUB);
        expect(await latestPurgeSkippedReason(engine, slug)).toBe('restored_file');
        expect(await originDeletedMarkers(engine, rel)).toBe(0);

        await commitAll(root, 'commit restored phantom file');
        await performManagedSync(engine, SYNC_OPTS);

        const restored = await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true });
        expect(restored).not.toBeNull();
        expect(restored!.page.deleted_at).toBeNull();
        expect(await syncHolds(engine)).toEqual({});
        expect((await readSyncStatus(engine, 'default', { detail: false })).state).toBe('synced');
        expect(readFileSync(join(root, rel), 'utf8')).toBe(PHANTOM_STUB);
      }, { databaseUrl, setup: repoSetup }), 240_000);
    }

    test('committed restore before 72h purge after managed_maintenance_phantom_delete is held for consent instead of silently settled deleted_same', () => managedBrain(async ({ engine, root }) => {
      const rel = 'morgan.md';
      const slug = 'morgan';
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(join(root, 'people', 'morgan-example.md'), CANONICAL_PERSON);
      writeFileSync(join(root, rel), PHANTOM_STUB);
      await commitAll(root, 'add canonical person and stub');
      await performManagedSync(engine, SYNC_OPTS);

      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => runExtractFacts(engine, { sourceId: 'default', brainDir: root }));
      await settleManagedGitEffects(engine);
      await commitAll(root, 'commit phantom retirement');
      await performManagedSync(engine, SYNC_OPTS);

      await restoreUncommittedFromHistory(root, rel);
      await commitAll(root, 'commit restore before purge');
      await performManagedSync(engine, SYNC_OPTS);
      expect(await syncHolds(engine)).toEqual({ [rel]: ['file_drift', 'deleted', 'tombstone_edited', true] });

      const purged = await purgeDeletedPagesForCycle(engine, 0);
      expect(purged.slugs).toContain(slug);
      expect(existsSync(join(root, rel))).toBe(true);
      expect(await latestPurgeSkippedReason(engine, slug)).toBe('committed_file');

      await performManagedSync(engine, SYNC_OPTS);
      expect(await syncHolds(engine)).toEqual({ [rel]: ['file_drift', 'deleted', 'purged_differs', true] });
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('legitimate leftover cleanup when delete_page skipped write-through still removes the file, while a no-op repeat delete does not hide an earlier removal', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const leftoverRel = 'notes/leftover-draft.md';
      const leftoverSlug = 'notes/leftover-draft';
      const noopRel = 'notes/noop-repeat.md';
      const noopSlug = 'notes/noop-repeat';
      const undoRel = 'notes/restored-then-kept.md';
      const undoSlug = 'notes/restored-then-kept';

      writeFileSync(join(root, leftoverRel), LEFTOVER_NOTE);
      writeFileSync(join(root, noopRel), ROADMAP_NOTE);
      writeFileSync(join(root, undoRel), LEFTOVER_NOTE.replace('Leftover Draft', 'Restored Then Kept'));
      await commitAll(root, 'seed three notes');
      await performManagedSync(engine, SYNC_OPTS);

      // 1) delete_page with sync.write_through=false leaves the file behind -> retention purge MUST still unlink it.
      await engine.setConfig('sync.write_through', 'false');
      const leftoverSnap = (await engine.readPageSnapshot(leftoverSlug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: leftoverSlug, expected_revision: leftoverSnap.revision, request_id: randomUUID() } });
      expect(existsSync(join(root, leftoverRel))).toBe(true);

      // 2) delete_page removes file, then redundant no-op delete_page (write_through.written=false, noop=true) runs ->
      //    user uncommitted restore MUST still survive purge.
      await engine.setConfig('sync.write_through', 'true');
      const noopSnap = (await engine.readPageSnapshot(noopSlug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: noopSlug, expected_revision: noopSnap.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const noopTombstone = (await engine.readPageSnapshot(noopSlug, { sourceId: 'default', includeDeleted: true }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: noopSlug, expected_revision: noopTombstone.revision, request_id: randomUUID() } });
      await commitAll(root, 'commit noop-repeat deletion');
      await performManagedSync(engine, SYNC_OPTS);
      await restoreUncommittedFromHistory(root, noopRel);

      // 3) delete_page removes file, restore_page revives it, then a later delete_page with write_through=false
      //    leaves the file behind -> retention purge MUST remove the leftover file (old removal was undone).
      const undoSnap1 = (await engine.readPageSnapshot(undoSlug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: undoSlug, expected_revision: undoSnap1.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const undoTomb = (await engine.readPageSnapshot(undoSlug, { sourceId: 'default', includeDeleted: true }))!;
      await submitPageMutation(ctx, { operation: 'restore_page', params: { slug: undoSlug, expected_revision: undoTomb.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await engine.setConfig('sync.write_through', 'false');
      const undoSnap2 = (await engine.readPageSnapshot(undoSlug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: undoSlug, expected_revision: undoSnap2.revision, request_id: randomUUID() } });
      await engine.setConfig('sync.write_through', 'true');
      expect(existsSync(join(root, undoRel))).toBe(true);

      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.slugs.sort()).toEqual([leftoverSlug, noopSlug, undoSlug].sort());
      expect(existsSync(join(root, leftoverRel))).toBe(false);
      expect(existsSync(join(root, undoRel))).toBe(false);
      expect(existsSync(join(root, noopRel))).toBe(true);
      expect(readFileSync(join(root, noopRel), 'utf8')).toBe(ROADMAP_NOTE);
      expect(await latestPurgeSkippedReason(engine, noopSlug)).toBe('restored_file');
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('an uncommitted restore committed between prepare and publish defers via validate(tx) and settles as committed_file', () => managedBrain(async ({ engine, ctx, root }) => {
      const rel = 'notes/roadmap-draft.md';
      const slug = 'notes/roadmap-draft';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, rel), ROADMAP_NOTE);
      await commitAll(root, 'add roadmap draft');
      await performManagedSync(engine, SYNC_OPTS);

      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await commitAll(root, 'commit deletion');
      await performManagedSync(engine, SYNC_OPTS);
      await restoreUncommittedFromHistory(root, rel);

      let committedDuringPrepare = false;
      installFaultHook(async (point, detail) => {
        if (point !== 'consumer:prepared' || detail.operation !== 'delete_page' || committedDuringPrepare) return;
        committedDuringPrepare = true;
        await commitAll(root, 'commit restore mid-purge');
      });
      let first: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
      try {
        first = await purgeDeletedPagesCoordinated(engine, 0);
      } finally {
        installFaultHook(undefined);
      }
      expect(committedDuringPrepare).toBe(true);
      expect(first.deferred).toBe(1);
      expect(existsSync(join(root, rel))).toBe(true);

      const second = await purgeDeletedPagesCoordinated(engine, 0);
      expect(second.slugs).toEqual([slug]);
      expect(existsSync(join(root, rel))).toBe(true);
      expect(await latestPurgeSkippedReason(engine, slug)).toBe('committed_file');
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('restoring an absent file at publication:prepared defers cleanly without wedging the worktree, then retries as restored_file', () => managedBrain(async ({ engine, ctx, root }) => {
      const rel = 'notes/race-restore.md';
      const slug = 'notes/race-restore';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, rel), ROADMAP_NOTE);
      await commitAll(root, 'add race-restore note');
      await performManagedSync(engine, SYNC_OPTS);

      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await commitAll(root, 'commit race-restore deletion');
      await performManagedSync(engine, SYNC_OPTS);
      expect(existsSync(join(root, rel))).toBe(false);

      let restoredMidPublish = false;
      installFaultHook(async (point, detail) => {
        if (point !== 'publication:prepared' || detail.operation !== 'delete_page' || restoredMidPublish) return;
        restoredMidPublish = true;
        await restoreUncommittedFromHistory(root, rel);
      });
      let first: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
      try {
        first = await purgeDeletedPagesCoordinated(engine, 0);
      } finally {
        installFaultHook(undefined);
      }
      expect(restoredMidPublish).toBe(true);
      expect(first.deferred).toBe(1);
      expect(first.failed).toBe(0);
      expect(existsSync(join(root, rel))).toBe(true);
      expect(readFileSync(join(root, rel), 'utf8')).toBe(ROADMAP_NOTE);

      // The worktree must NOT be wedged in recovering / unexpected_file_bytes.
      const stuck = await engine.executeRaw<{ state: string; blocked_reason: string | null }>(
        `SELECT state, blocked_reason FROM persistence_requests WHERE source_id = 'default' AND state = 'recovering'`,
      );
      expect(stuck).toEqual([]);

      const second = await purgeDeletedPagesCoordinated(engine, 0);
      expect(second.slugs).toEqual([slug]);
      expect(second.deferred).toBe(0);
      expect(second.failed).toBe(0);
      expect(existsSync(join(root, rel))).toBe(true);
      expect(await latestPurgeSkippedReason(engine, slug)).toBe('restored_file');

      // Subsequent writes on the worktree remain unblocked.
      const followUp = await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: 'notes/unblocked-after-race', content: LEFTOVER_NOTE, request_id: randomUUID() },
      });
      expect(followUp.state).toBe('committed');
    }, { databaseUrl, setup: repoSetup }), 240_000);

    for (const strict of [false, true] as const) {
      test(`restoring an absent file just before publishing (${strict ? 'strict canonical:git' : 'default'}) never unlinks it, and commit + sync imports it cleanly`, () => managedBrain(async ({ engine, ctx, root }) => {
        await engine.setConfig('persistence.single_write_group', 'true');
        if (strict) await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
        const rel = 'notes/last-moment.md';
        const slug = 'notes/last-moment';
        mkdirSync(join(root, 'notes'), { recursive: true });
        writeFileSync(join(root, rel), ROADMAP_NOTE);
        await commitAll(root, 'add last-moment note');
        await performManagedSync(engine, SYNC_OPTS);

        const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
        await settleManagedGitEffects(engine);
        await commitAll(root, 'commit last-moment deletion');
        await performManagedSync(engine, SYNC_OPTS);
        expect(existsSync(join(root, rel))).toBe(false);
        const headBefore = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();

        let restored = false;
        installFaultHook(async (point, detail) => {
          if (point !== 'publication:before_publication' || detail.operation !== 'delete_page' || restored) return;
          restored = true;
          await restoreUncommittedFromHistory(root, rel);
        });
        let purged: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
        try { purged = await purgeDeletedPagesCoordinated(engine, 0); } finally { installFaultHook(undefined); }
        expect(restored).toBe(true);
        expect(existsSync(join(root, rel))).toBe(true);
        expect(readFileSync(join(root, rel), 'utf8')).toBe(ROADMAP_NOTE);
        expect(purged.failed).toBe(0);

        // The purge published no file and no commit, so a crash or rollback has nothing to undo or replay over the restored file.
        expect(purged.slugs).toEqual([slug]);
        const receipts = await engine.executeRaw<{ mode: string; recovery: boolean }>(
          `SELECT outcome->'persistence'->>'mode' AS mode, recovery IS NOT NULL AS recovery FROM persistence_requests
           WHERE source_id = 'default' AND slug = $1 AND outcome->>'status' = 'purged'`, [slug]);
        expect(receipts).toEqual([{ mode: 'database', recovery: false }]);
        await settleManagedGitEffects(engine);
        expect((await gitAsync(root, 'rev-parse', 'HEAD')).trim()).toBe(headBefore);
        expect(existsSync(join(root, rel))).toBe(true);
        expect(await originDeletedMarkers(engine, rel)).toBe(0);

        await commitAll(root, 'commit last-moment restore');
        await performManagedSync(engine, SYNC_OPTS);
        const live = await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true });
        expect(live).not.toBeNull();
        expect(live!.page.deleted_at).toBeNull();
        expect(await syncHolds(engine)).toEqual({});
        expect(readFileSync(join(root, rel), 'utf8')).toBe(ROADMAP_NOTE);
      }, { databaseUrl, setup: repoSetup }), 240_000);
    }

    for (const broken of ['checkout folder', 'checkout folder at the last check', 'Git repository'] as const) {
      test(`a file that looks missing because the ${broken} cannot be read stops the purge instead of counting as gone`, () => managedBrain(async ({ engine, ctx, root }) => {
        expect(process.getuid?.()).not.toBe(0);
        const rel = 'notes/unreadable.md';
        const slug = 'notes/unreadable';
        mkdirSync(join(root, 'notes'), { recursive: true });
        writeFileSync(join(root, rel), ROADMAP_NOTE);
        await commitAll(root, 'add unreadable note');
        await performManagedSync(engine, SYNC_OPTS);
        const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
        await settleManagedGitEffects(engine);
        await commitAll(root, 'commit unreadable deletion');
        await performManagedSync(engine, SYNC_OPTS);
        mkdirSync(join(root, 'notes'), { recursive: true });
        const folder = join(root, 'notes'), head = join(root, '.git', 'HEAD');
        if (broken === 'checkout folder') await restoreUncommittedFromHistory(root, rel);
        const headRef = readFileSync(head, 'utf8');

        let first: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
        if (broken === 'checkout folder') chmodSync(folder, 0o000);
        else if (broken === 'Git repository') writeFileSync(head, 'unreadable');
        else installFaultHook(async (point, detail) => {
          if (point !== 'publication:prepared' || detail.operation !== 'delete_page') return;
          installFaultHook(undefined);
          await restoreUncommittedFromHistory(root, rel);
          chmodSync(folder, 0o000);
        });
        try { first = await purgeDeletedPagesCoordinated(engine, 0); } finally {
          installFaultHook(undefined);
          chmodSync(folder, 0o755);
          writeFileSync(head, headRef);
        }
        expect(first.slugs).toEqual([]);
        // An unreadable folder already fails preparation (storage_error); the other two defer to the next run.
        if (broken !== 'checkout folder') expect([first.deferred, first.failed]).toEqual([1, 0]);
        expect((await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))?.page.deleted_at).not.toBeNull();
        expect(await engine.executeRaw(`SELECT 1 FROM persistence_requests WHERE source_id = 'default' AND state = 'recovering'`)).toEqual([]);

        // Readable again: the next run decides from what is really there.
        const second = await purgeDeletedPagesCoordinated(engine, 0);
        expect(second.slugs).toEqual([slug]);
        expect(existsSync(join(root, rel))).toBe(broken !== 'Git repository');
        if (broken !== 'Git repository') {
          expect(readFileSync(join(root, rel), 'utf8')).toBe(ROADMAP_NOTE);
          expect(await latestPurgeSkippedReason(engine, slug)).toBe('restored_file');
        }
      }, { databaseUrl, setup: repoSetup }), 240_000);
    }

    test('uncommitted restore after managed_sync_delete survives live-twin cycle purge and commits + syncs cleanly', () => managedBrain(async ({ engine, root }) => {
      const twinA = 'notes/twin-a.md';
      const twinB = 'notes/twin-b.md';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, twinA), ROADMAP_NOTE);
      writeFileSync(join(root, twinB), ROADMAP_NOTE);
      await commitAll(root, 'add twin notes');
      await performManagedSync(engine, SYNC_OPTS);

      // git rm twin-a + commit + sync -> managed_sync_delete tombstone (with twin-b as live twin).
      rmSync(join(root, twinA));
      await commitAll(root, 'remove twin-a');
      await performManagedSync(engine, SYNC_OPTS);
      const tomb = await engine.readPageSnapshot('notes/twin-a', { sourceId: 'default', includeDeleted: true });
      expect(tomb?.page.deleted_at).not.toBeNull();

      // User restores twin-a uncommitted from Git history before the 72h twin cycle purge runs.
      await restoreUncommittedFromHistory(root, twinA);
      const purged = await purgeDeletedPagesForCycle(engine, 0);
      expect(purged.slugs).toContain('notes/twin-a');
      expect(existsSync(join(root, twinA))).toBe(true);
      expect(readFileSync(join(root, twinA), 'utf8')).toBe(ROADMAP_NOTE);
      expect(await latestPurgeSkippedReason(engine, 'notes/twin-a')).toBe('restored_file');
      expect(await originDeletedMarkers(engine, twinA)).toBe(0);

      await commitAll(root, 'commit restored twin-a');
      const synced = await performManagedSync(engine, SYNC_OPTS);
      expect(['synced', 'up_to_date']).toContain(synced.status);
      const restored = await engine.getPage('notes/twin-a', { sourceId: 'default' });
      expect(restored).not.toBeNull();
      expect(restored?.deleted_at).toBeNull();
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('working-tree mode preserves an active tombstone_edited LC-1 hold across retention purge as purged_differs', () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.setConfig('sync.include_working_tree', 'true');
      const rel = 'notes/wt-restore.md';
      const slug = 'notes/wt-restore';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, rel), ROADMAP_NOTE);
      await commitAll(root, 'add working-tree note');
      await performManagedSync(engine, SYNC_OPTS);

      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await commitAll(root, 'commit wt deletion');
      await performManagedSync(engine, SYNC_OPTS);

      // User restores uncommitted; working-tree sync raises an LC-1 tombstone_edited hold.
      await restoreUncommittedFromHistory(root, rel);
      await performManagedSync(engine, SYNC_OPTS);
      expect((await syncHolds(engine))[rel]).toEqual(['file_drift', 'deleted', 'tombstone_edited', true]);

      // Retention purge keeps the file AND preserves the origin-deleted marker because an active tombstone_edited hold exists.
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.slugs).toEqual([slug]);
      expect(existsSync(join(root, rel))).toBe(true);
      expect(await latestPurgeSkippedReason(engine, slug)).toBe('restored_file');
      expect(await originDeletedMarkers(engine, rel)).toBe(1);

      // Next sync re-screens the hold to purged_differs rather than auto-importing without LC-1 consent.
      await performManagedSync(engine, SYNC_OPTS);
      expect((await syncHolds(engine))[rel]).toEqual(['file_drift', 'deleted', 'purged_differs', true]);
      expect(await engine.getPage(slug, { sourceId: 'default' })).toBeNull();
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('compacted written=false phantom delete still cleans leftover file, while deleting revert_version protects subsequent restores', () => managedBrain(async ({ engine, ctx, root }) => {
      // 1) Compacted written=false managed_maintenance_phantom_delete still cleans leftover file on purge.
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(join(root, 'people/morgan-example.md'), CANONICAL_PERSON);
      writeFileSync(join(root, 'morgan.md'), PHANTOM_STUB);
      await commitAll(root, 'add canonical person and phantom');
      await performManagedSync(engine, SYNC_OPTS);
      await engine.setConfig('sync.write_through', 'false');
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => runExtractFacts(engine, { sourceId: 'default', brainDir: root }));
      await engine.setConfig('sync.write_through', 'true');
      expect(existsSync(join(root, 'morgan.md'))).toBe(true);
      const phantomRows = await engine.executeRaw<Pick<WriteRequest, 'id' | 'principal_kind' | 'principal_id'>>(
        `SELECT id::text AS id, principal_kind, principal_id
         FROM persistence_requests
         WHERE source_id = 'default' AND slug = 'morgan' AND operation = 'submit_job'
           AND intent->>'kind' = 'managed_maintenance_phantom_delete' AND state = 'committed'`,
      );
      expect(phantomRows.length).toBe(1);
      expect(await compactReceipt(engine, phantomRows[0]!)).not.toHaveProperty('skipped');

      // 2) Deleting revert_version (targetDeleted=true) removes file on disk; uncommitted restore survives purge.
      const revRel = 'notes/reverted-delete.md';
      const revSlug = 'notes/reverted-delete';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, revRel), ROADMAP_NOTE);
      await commitAll(root, 'add reverted-delete note');
      await performManagedSync(engine, SYNC_OPTS);
      const live1 = (await engine.readPageSnapshot(revSlug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: revSlug, expected_revision: live1.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const tomb1 = (await engine.readPageSnapshot(revSlug, { sourceId: 'default', includeDeleted: true }))!;
      await submitPageMutation(ctx, { operation: 'restore_page', params: { slug: revSlug, expected_revision: tomb1.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const live2 = (await engine.readPageSnapshot(revSlug, { sourceId: 'default' }))!;
      const versions = await engine.executeRaw<{ id: number; is_deleted: boolean | null }>(
        `SELECT id, is_deleted FROM page_versions WHERE page_id = $1 ORDER BY id DESC`,
        [live2.page.id],
      );
      const deletedVersion = versions.find(v => v.is_deleted === true);
      expect(deletedVersion).toBeDefined();
      await submitPageMutation(ctx, {
        operation: 'revert_version',
        params: { slug: revSlug, version_id: deletedVersion!.id, expected_revision: live2.revision, request_id: randomUUID() },
      });
      await settleManagedGitEffects(engine);
      expect(existsSync(join(root, revRel))).toBe(false);
      await commitAll(root, 'commit deleting revert_version');
      await performManagedSync(engine, SYNC_OPTS);
      await restoreUncommittedFromHistory(root, revRel);
      const restoredRevBytes = readFileSync(join(root, revRel), 'utf8');

      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.slugs.sort()).toEqual(['morgan', revSlug].sort());
      // Compacted written=false phantom delete cleaned leftover file even though committed in HEAD:
      expect(existsSync(join(root, 'morgan.md'))).toBe(false);
      // Deleting revert_version protected uncommitted restore byte-for-byte:
      expect(existsSync(join(root, revRel))).toBe(true);
      expect(readFileSync(join(root, revRel), 'utf8')).toBe(restoredRevBytes);
      expect(restoredRevBytes).toContain('Milestones and scope for Acme Example.');
      expect(await latestPurgeSkippedReason(engine, revSlug)).toBe('restored_file');
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('strict canonical:git avoids unexpected_file_bytes on publication:prepared and consumer:prepared restores', () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
      const rel = 'notes/strict-prepared.md';
      const slug = 'notes/strict-prepared';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, rel), ROADMAP_NOTE);
      await commitAll(root, 'add strict-prepared note');
      await performManagedSync(engine, SYNC_OPTS);

      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      expect(existsSync(join(root, rel))).toBe(false);
      await performManagedSync(engine, SYNC_OPTS);

      // 1) Restore at consumer:prepared (pre-recovery guard defers cleanly without wedging).
      let firedConsumer = false;
      installFaultHook(async (point, detail) => {
        if (point !== 'consumer:prepared' || detail.operation !== 'delete_page' || firedConsumer) return;
        firedConsumer = true;
        await restoreUncommittedFromHistory(root, rel);
      });
      let first: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
      try { first = await purgeDeletedPagesCoordinated(engine, 0); } finally { installFaultHook(undefined); }
      expect(firedConsumer).toBe(true);
      expect(first.deferred).toBe(1);
      expect(first.failed).toBe(0);
      expect(existsSync(join(root, rel))).toBe(true);

      // Remove uncommitted file again so next purge enters publication:prepared with an absent target under strict canonical:git.
      rmSync(join(root, rel));
      let firedPub = false;
      installFaultHook(async (point, detail) => {
        if (point !== 'publication:prepared' || detail.operation !== 'delete_page' || firedPub) return;
        firedPub = true;
        await restoreUncommittedFromHistory(root, rel);
      });
      let second: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
      try { second = await purgeDeletedPagesCoordinated(engine, 0); } finally { installFaultHook(undefined); }
      expect(firedPub).toBe(true);
      expect(second.deferred).toBe(1);
      expect(second.failed).toBe(0);
      expect(existsSync(join(root, rel))).toBe(true);
      const wedged = await engine.executeRaw<{ state: string; blocked_reason: string | null }>(
        `SELECT state, blocked_reason FROM persistence_requests WHERE source_id = 'default' AND state = 'recovering'`,
      );
      expect(wedged).toEqual([]);

      // Retry settles database-only as restored_file and preserves the file.
      const third = await purgeDeletedPagesCoordinated(engine, 0);
      expect(third.slugs).toEqual([slug]);
      expect(existsSync(join(root, rel))).toBe(true);
      expect(await latestPurgeSkippedReason(engine, slug)).toBe('restored_file');
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('working-tree tombstone_edited hold raised mid-preparation defers purge and preserves LC-1 marker; stale incarnation holds are ignored', () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.setConfig('sync.include_working_tree', 'true');
      const rel = 'notes/wt-race.md';
      const slug = 'notes/wt-race';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, rel), ROADMAP_NOTE);
      await commitAll(root, 'add wt-race note');
      await performManagedSync(engine, SYNC_OPTS);

      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await commitAll(root, 'commit wt-race deletion');
      await performManagedSync(engine, SYNC_OPTS);

      // Inject a stale-incarnation tombstone_edited hold; it must NOT prevent keepOrigin=true when no current hold exists.
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'`);
      const staleInc = randomUUID();
      await engine.executeRaw(
        `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at) VALUES ('sync-hold', $1, $2::text::jsonb, now())`,
        [`default:${staleInc}:${rel}`, JSON.stringify([{ version: 1, source_id: 'default', incarnation: staleInc, path: rel, source_path: rel, slug, page_id: snap.page.id, code: 'file_drift', meta: { side: 'deleted', state: 'tombstone_edited', restored: true } }])],
      );

      // User restores uncommitted; before purge prepares, there is no CURRENT-incarnation hold yet.
      await restoreUncommittedFromHistory(root, rel);

      // During consumer:prepared, a concurrent working-tree sync records a current-incarnation tombstone_edited hold (with page_id: null to verify path matching too).
      let raced = false;
      installFaultHook(async (point, detail) => {
        if (point !== 'consumer:prepared' || detail.operation !== 'delete_page' || raced) return;
        raced = true;
        await engine.executeRaw(
          `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at) VALUES ('sync-hold', $1, $2::text::jsonb, now())`,
          [`default:${srcRow!.incarnation}:${rel}`, JSON.stringify([{ version: 1, source_id: 'default', incarnation: srcRow!.incarnation, path: rel, source_path: rel, slug, page_id: null, code: 'file_drift', meta: { side: 'deleted', state: 'tombstone_edited', restored: true } }])],
        );
      });
      let first: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
      try { first = await purgeDeletedPagesCoordinated(engine, 0); } finally { installFaultHook(undefined); }
      expect(raced).toBe(true);
      expect(first.deferred).toBe(1);
      expect(first.slugs).toEqual([]);
      expect(existsSync(join(root, rel))).toBe(true);

      // Retry observes the hold, purges DB-only as restored_file, and writes the origin-deleted marker so next sync holds purged_differs.
      const second = await purgeDeletedPagesCoordinated(engine, 0);
      expect(second.slugs).toEqual([slug]);
      expect(existsSync(join(root, rel))).toBe(true);
      expect(await latestPurgeSkippedReason(engine, slug)).toBe('restored_file');
      expect(await originDeletedMarkers(engine, rel)).toBe(1);

      // Remove the synthetic pre-purge hold and commit the restored file; next sync MUST still hold purged_differs via the origin-deleted marker (LC-1 consent gate preserved).
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-hold'`);
      await commitAll(root, 'commit restored wt-race');
      await performManagedSync(engine, SYNC_OPTS);
      expect((await syncHolds(engine))[rel]).toEqual(['file_drift', 'deleted', 'purged_differs', true]);
      expect(await engine.getPage(slug, { sourceId: 'default' })).toBeNull();
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('sync-deleted tombstone keeps GST-2201 auto-restore despite legacy hold, and written=false deleting revert_version cleans leftover file', () => managedBrain(async ({ engine, ctx, root }) => {
      // 1) Sync-deleted tombstone with a pre-existing tombstone_edited hold still sets keepOrigin=true (no marker).
      const relA = 'notes/sync-legacy-a.md';
      const relB = 'notes/sync-legacy-b.md';
      const slugA = 'notes/sync-legacy-a';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, relA), ROADMAP_NOTE);
      writeFileSync(join(root, relB), ROADMAP_NOTE);
      await commitAll(root, 'add sync-legacy twins');
      await performManagedSync(engine, SYNC_OPTS);

      rmSync(join(root, relA));
      await commitAll(root, 'git rm twin A');
      await performManagedSync(engine, SYNC_OPTS);
      const tombA = (await engine.readPageSnapshot(slugA, { sourceId: 'default', includeDeleted: true }))!;
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'`);
      // 2) Deleting revert_version with write_through=false leaves file on disk; retention purge cleans that leftover.
      const revRel = 'notes/reverted-kept.md';
      const revSlug = 'notes/reverted-kept';
      writeFileSync(join(root, revRel), ROADMAP_NOTE + '\nDistinct note for write_through=false revert_version test.\n');
      await commitAll(root, 'add reverted-kept note');
      await performManagedSync(engine, SYNC_OPTS);

      // Now inject the legacy hold on sync-deleted slugA and restore relA uncommitted (after revRel's commitAll).
      await engine.executeRaw(
        `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at) VALUES ('sync-hold', $1, $2::text::jsonb, now())`,
        [`default:${srcRow!.incarnation}:${relA}`, JSON.stringify([{ version: 1, source_id: 'default', incarnation: srcRow!.incarnation, path: relA, source_path: relA, slug: slugA, page_id: null, code: 'file_drift', meta: { side: 'deleted', state: 'tombstone_edited' } }])],
      );
      await restoreUncommittedFromHistory(root, relA);
      const live1 = (await engine.readPageSnapshot(revSlug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: revSlug, expected_revision: live1.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const tomb1 = (await engine.readPageSnapshot(revSlug, { sourceId: 'default', includeDeleted: true }))!;
      await submitPageMutation(ctx, { operation: 'restore_page', params: { slug: revSlug, expected_revision: tomb1.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const live2 = (await engine.readPageSnapshot(revSlug, { sourceId: 'default' }))!;
      const versions = await engine.executeRaw<{ id: number; is_deleted: boolean | null }>(
        `SELECT id, is_deleted FROM page_versions WHERE page_id = $1 ORDER BY id DESC`,
        [live2.page.id],
      );
      const deletedVersion = versions.find(v => v.is_deleted === true)!;
      await engine.setConfig('sync.write_through', 'false');
      await submitPageMutation(ctx, {
        operation: 'revert_version',
        params: { slug: revSlug, version_id: deletedVersion.id, expected_revision: live2.revision, request_id: randomUUID() },
      });
      await settleManagedGitEffects(engine);
      await engine.setConfig('sync.write_through', 'true');
      expect(existsSync(join(root, revRel))).toBe(true);

      const cyclePurged = await purgeDeletedPagesForCycle(engine, 0);
      expect(cyclePurged.slugs.sort()).toEqual([revSlug, slugA].sort());
      // Sync-deleted tombstone preserved GST-2201 keepOrigin=true (0 origin-deleted markers) and kept restored file:
      expect(existsSync(join(root, relA))).toBe(true);
      expect(await latestPurgeSkippedReason(engine, slugA)).toBe('restored_file');
      expect(await originDeletedMarkers(engine, relA)).toBe(0);
      // Deleting revert_version with write_through=false cleaned leftover committed file:
      expect(existsSync(join(root, revRel))).toBe(false);
    }, { databaseUrl, setup: repoSetup }), 240_000);
  });
}
