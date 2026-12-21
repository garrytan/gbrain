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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  });
}
