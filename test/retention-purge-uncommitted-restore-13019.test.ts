/**
 * #13019: on a managed brain the 72-hour retention purge removes a soft-deleted page's database record and never its file,
 * whatever the delete's receipt says: a receipt cannot tell a file the delete left behind from one the user put back since.
 * The purge names each file it leaves. A deletion marker then makes sync ask before a restored file brings the page back,
 * except for a page sync itself deleted (its file's return restores it) and a file the receipt shows the delete left.
 *
 * Runs on PGLite always, and on real PostgreSQL 16 when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrainEngine } from '../src/core/engine.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { runPages } from '../src/commands/pages.ts';
import { performSync } from '../src/commands/sync.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { compactReceipt } from '../src/core/persistence/journal.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { purgeDeletedPagesCoordinated, purgeDeletedPagesForCycle, purgePhaseNote, readKeptFiles } from '../src/core/persistence/purge-deleted.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { SYNC_ORIGIN_DELETED_OP } from '../src/core/persistence/sync-pass-row.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { CONCEPT, NEW, heldConcept, printedJson, raw, state, synthesize } from './helpers/concept-rebuild-9653.ts';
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

/** The restored file is committed and synced: sync asks (`purged_differs`) instead of importing it, and the file stays. */
async function expectSyncAsks(engine: BrainEngine, root: string, rel: string, slug: string, restored: true | null = true): Promise<void> {
  const bytes = readFileSync(join(root, rel), 'utf8');
  await commitAll(root, `commit restored ${slug}`);
  await performManagedSync(engine, SYNC_OPTS);
  expect((await syncHolds(engine))[rel]).toEqual(['file_drift', 'deleted', 'purged_differs', restored]);
  expect(await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true })).toBeNull();
  expect(readFileSync(join(root, rel), 'utf8')).toBe(bytes);
}

const repoSetup = ({ root }: { root: string }) => {
  writeFileSync(join(root, '.gitignore'), '\n');
  durableGitRepo(root, ['.gitignore']);
};

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`[${backend}] #13019 the retention purge never removes a file`, () => {
    test('uncommitted git checkout after remote agent delete_page survives 72h purge, then sync asks before importing it', () => managedBrain(async ({ engine, ctx, root }) => {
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
      expect(purged.kept_files).toEqual([{ source_id: 'default', slug, path: rel }]);
      expect(purgePhaseNote(purged)).toContain('1 left a file in the checkout');
      expect(await originDeletedMarkers(engine, rel)).toBe(1);
      expect(await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true })).toBeNull();

      // Sync before commit leaves the uncommitted file untouched; commit + sync asks before it brings the page back.
      await performManagedSync(engine, SYNC_OPTS);
      expect(existsSync(join(root, rel))).toBe(true);
      await expectSyncAsks(engine, root, rel, slug);

      // The owner purged that text for a reason, so later runs of the command keep naming the file until it is gone.
      const left = [{ source_id: 'default', slug, path: rel }];
      expect(await printedJson(() => runPages(engine, ['purge-deleted', '--dry-run', '--json']))).toMatchObject({ count: 0, files_left_by_earlier_purges: left });
      expect(await printedJson(() => runPages(engine, ['purge-deleted', '--yes', '--json']))).toMatchObject({ count: 0, files_left_by_earlier_purges: left });
      const lines: string[] = [];
      const log = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { lines.push(parts.join(' ')); });
      try { await runPages(engine, ['purge-deleted', '--dry-run']); } finally { log.mockRestore(); }
      expect(lines.join('\n')).toContain(`default/${slug}: ${rel}`);
      rmSync(join(root, rel));
      expect(await printedJson(() => runPages(engine, ['purge-deleted', '--dry-run', '--json']))).not.toHaveProperty('files_left_by_earlier_purges');
    }, { databaseUrl, setup: repoSetup }), 240_000);

    for (const compact of [false, true] as const) {
      test(`uncommitted git checkout after managed_maintenance_phantom_delete (${compact ? 'compacted' : 'uncompacted'} receipt) survives 72h purge and sync asks before importing it`, () => managedBrain(async ({ engine, root }) => {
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
        await expectSyncAsks(engine, root, rel, slug);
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

    test('a file delete_page left behind (write-through off) stays on disk, is named and stays deleted with no question, while a no-op repeat delete does not hide an earlier removal', () => managedBrain(async ({ engine, ctx, root }) => {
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

      // 1) delete_page with sync.write_through=false leaves the file behind -> the purge leaves it too.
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
      //    leaves the file behind -> its receipt is the evidence, not the undone removal's.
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
      expect(purged.kept_files?.map(f => f.path).sort()).toEqual([leftoverRel, noopRel, undoRel].sort());
      for (const rel of [leftoverRel, undoRel, noopRel]) expect(existsSync(join(root, rel))).toBe(true);
      expect(readFileSync(join(root, noopRel), 'utf8')).toBe(ROADMAP_NOTE);
      await expectSyncAsks(engine, root, noopRel, noopSlug);
      // The leftover settles as deleted, without a question. `undoRel` was rendered again by restore_page, so it differs from the synced bytes.
      expect(Object.keys(await syncHolds(engine)).sort()).toEqual([noopRel, undoRel].sort());
      for (const slug of [leftoverSlug, undoSlug]) expect(await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true })).toBeNull();
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('an uncommitted restore committed between prepare and publish stays on disk and in Git, and sync asks', () => managedBrain(async ({ engine, ctx, root }) => {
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
      expect([first.slugs, first.deferred, first.failed]).toEqual([[slug], 0, 0]);
      expect((await gitAsync(root, 'ls-tree', '--name-only', 'HEAD', '--', rel)).trim()).toBe(rel);
      await expectSyncAsks(engine, root, rel, slug);
    }, { databaseUrl, setup: repoSetup }), 240_000);

    for (const strict of [false, true] as const) for (const inGit of [false, true] as const) {
      test(`a file restored after the purge was prepared (${strict ? 'strict canonical:git' : 'default'}, ${inGit ? 'write-through off, removal not committed' : 'removal committed'}) is never unlinked, committed away or wedged`, () => managedBrain(async ({ engine, ctx, root }) => {
        await engine.setConfig('persistence.single_write_group', 'true');
        if (strict) await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
        const rel = 'notes/last-moment.md';
        const slug = 'notes/last-moment';
        mkdirSync(join(root, 'notes'), { recursive: true });
        writeFileSync(join(root, rel), ROADMAP_NOTE);
        await commitAll(root, 'add last-moment note');
        await performManagedSync(engine, SYNC_OPTS);

        // `inGit` is Astra's v2 case: the receipt says the delete left the file, Git still holds it, and it is off disk.
        if (inGit) await engine.setConfig('sync.write_through', 'false');
        const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
        await settleManagedGitEffects(engine);
        if (inGit) { await engine.setConfig('sync.write_through', 'true'); rmSync(join(root, rel)); }
        else { await commitAll(root, 'commit last-moment deletion'); await performManagedSync(engine, SYNC_OPTS); }
        expect(existsSync(join(root, rel))).toBe(false);
        const headBefore = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();

        let restored = false;
        installFaultHook(async (point, detail) => {
          if (point !== 'consumer:prepared' || detail.operation !== 'delete_page' || restored) return;
          restored = true;
          if (inGit) await gitAsync(root, 'checkout', '--', rel); else await restoreUncommittedFromHistory(root, rel);
        });
        let purged: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
        try { purged = await purgeDeletedPagesCoordinated(engine, 0); } finally { installFaultHook(undefined); }
        expect(restored).toBe(true);
        expect([purged.slugs, purged.failed, purged.deferred]).toEqual([[slug], 0, 0]);
        expect(purged.kept_files).toEqual([{ source_id: 'default', slug, path: rel }]);
        expect(readFileSync(join(root, rel), 'utf8')).toBe(ROADMAP_NOTE);

        // The purge published no file and no commit, so a crash or rollback has nothing to undo or replay over the restored file.
        const receipts = await engine.executeRaw<{ mode: string; recovery: boolean }>(
          `SELECT outcome->'persistence'->>'mode' AS mode, recovery IS NOT NULL AS recovery FROM persistence_requests
           WHERE source_id = 'default' AND slug = $1 AND outcome->>'status' = 'purged'`, [slug]);
        expect(receipts).toEqual([{ mode: 'database', recovery: false }]);
        await settleManagedGitEffects(engine);
        expect((await gitAsync(root, 'rev-parse', 'HEAD')).trim()).toBe(headBefore);
        expect(existsSync(join(root, rel))).toBe(true);
        expect(await engine.executeRaw(`SELECT 1 FROM persistence_requests WHERE source_id = 'default' AND state = 'recovering'`)).toEqual([]);
        if (!inGit) await expectSyncAsks(engine, root, rel, slug, strict ? null : true);

        // Later writes on the worktree are not blocked.
        const followUp = await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/unblocked-after-race', content: LEFTOVER_NOTE, request_id: randomUUID() } });
        expect(followUp.state).toBe('committed');
      }, { databaseUrl, setup: repoSetup }), 240_000);
    }

    for (const strict of [false, true] as const) for (const when of ['as the purge commits', 'after the purge and before the next sync'] as const) {
      test(`a file restored ${when} (${strict ? 'strict canonical:git' : 'default'}): sync asks, and a file that stays gone leaves no marker`, () => managedBrain(async ({ engine, ctx, root }) => {
        if (strict) await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
        const [back, gone] = ['notes/late-return', 'notes/stays-gone'];
        mkdirSync(join(root, 'notes'), { recursive: true });
        for (const slug of [back, gone]) writeFileSync(join(root, `${slug}.md`), ROADMAP_NOTE.replaceAll('Roadmap', slug === back ? 'Late' : 'Gone'));
        await commitAll(root, 'add notes');
        await performManagedSync(engine, SYNC_OPTS);
        for (const slug of [back, gone]) {
          const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
          await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
        }
        await settleManagedGitEffects(engine);
        await commitAll(root, 'commit deletions');
        await performManagedSync(engine, SYNC_OPTS);

        const restore = () => restoreUncommittedFromHistory(root, `${back}.md`);
        let restored = false;
        if (when === 'as the purge commits') installFaultHook(async (point, detail) => {
          if (point !== 'publication:before_commit' || detail.operation !== 'delete_page' || restored) return;
          restored = true;
          await restore();
        });
        let purged: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
        try { purged = await purgeDeletedPagesCoordinated(engine, 0); } finally { installFaultHook(undefined); }
        if (!restored) await restore();
        expect([[...purged.slugs].sort(), purged.failed, purged.deferred]).toEqual([[back, gone], 0, 0]);
        await expectSyncAsks(engine, root, `${back}.md`, back, strict ? null : true);

        await performManagedSync(engine, { ...SYNC_OPTS, full: true });
        expect(await originDeletedMarkers(engine, `${back}.md`)).toBe(1);
        expect(await originDeletedMarkers(engine, `${gone}.md`)).toBe(0);
        expect((await syncHolds(engine))[`${gone}.md`]).toBeUndefined();
      }, { databaseUrl, setup: repoSetup }), 240_000);
    }

    const slug = 'notes/draft', rel = 'notes/draft.md';
    for (const how of ['no receipt', 'a deleting revert_version receipt from before outcome.deleted', 'a delete receipt with no write_through', 'a receipt of a delete that found no file (strict)'] as const) {
      test(`${how}: the restored file stays, and the page never comes back without asking`, () => managedBrain(async ({ engine, ctx, root }) => {
        const patch = (sql: string) => engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw(sql); });
        const mutate = async (operation: 'delete_page' | 'restore_page' | 'revert_version', extra: Record<string, unknown> = {}) => {
          const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!;
          await submitPageMutation(ctx, { operation, params: { slug, expected_revision: snap.revision, request_id: randomUUID(), ...extra } });
          await settleManagedGitEffects(engine);
        };
        const strictNoFile = how === 'a receipt of a delete that found no file (strict)';
        if (strictNoFile) await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
        if (how !== 'no receipt') {
          mkdirSync(join(root, 'notes'), { recursive: true });
          writeFileSync(join(root, rel), ROADMAP_NOTE);
          await commitAll(root, 'add draft');
          await performManagedSync(engine, SYNC_OPTS);
          if (strictNoFile) { rmSync(join(root, rel)); await commitAll(root, 'user removes the draft'); }
          await mutate('delete_page');
          if (how.startsWith('a deleting revert_version')) {
            await mutate('restore_page');
            const [version] = await engine.executeRaw<{ id: number }>('SELECT v.id FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug = $1 AND v.is_deleted IS TRUE ORDER BY v.id DESC LIMIT 1', [slug]);
            await mutate('revert_version', { version_id: version!.id });
            await patch(`UPDATE persistence_requests SET outcome = outcome - 'deleted' WHERE operation = 'revert_version'`);
          }
          if (how === 'a delete receipt with no write_through') await patch(`UPDATE persistence_requests SET outcome = outcome - 'write_through' WHERE operation = 'delete_page'`);
        }
        expect(existsSync(join(root, rel))).toBe(false);
        await commitAll(root, 'commit deletion');
        await performManagedSync(engine, SYNC_OPTS);
        await restoreUncommittedFromHistory(root, rel);
        const bytes = readFileSync(join(root, rel), 'utf8');

        const purged = await purgeDeletedPagesCoordinated(engine, 0);
        expect(purged.slugs).toEqual([slug]);
        expect(purged.kept_files).toEqual([{ source_id: 'default', slug, path: rel }]);
        expect(readFileSync(join(root, rel), 'utf8')).toBe(bytes);
        expect(await originDeletedMarkers(engine, rel)).toBe(1);
        await expectSyncAsks(engine, root, rel, slug, null);
      }, { databaseUrl, setup: async ({ engine, root }) => {
        repoSetup({ root });
        if (how !== 'no receipt') return;
        // What a version without the write journal left before the brain was managed: a hidden page, its file gone, no request row.
        mkdirSync(join(root, 'notes'), { recursive: true });
        writeFileSync(join(root, rel), ROADMAP_NOTE);
        await commitAll(root, 'add draft');
        await performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true, noExtract: true } as never);
        await maintenanceTransaction(engine, tx => tx.softDeletePage(slug, { sourceId: 'default' }));
        rmSync(join(root, rel));
      } }), 240_000);
    }

    test('with write-through still off when the purge runs, the file the delete left is named too', () => managedBrain(async ({ engine, ctx, root }) => {
      const slug = 'notes/write-through-off', rel = 'notes/write-through-off.md';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, rel), ROADMAP_NOTE);
      await commitAll(root, 'add note');
      await performManagedSync(engine, SYNC_OPTS);
      await engine.setConfig('sync.write_through', 'false');
      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.slugs).toEqual([slug]);
      expect(purged.kept_files).toEqual([{ source_id: 'default', slug, path: rel }]);
      expect(readFileSync(join(root, rel), 'utf8')).toBe(ROADMAP_NOTE);
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('a file the delete left, then the user removed, committed and restored, stays on disk', () => managedBrain(async ({ engine, ctx, root }) => {
      const slug = 'notes/left-then-restored', rel = 'notes/left-then-restored.md';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, rel), ROADMAP_NOTE);
      await commitAll(root, 'add note');
      await performManagedSync(engine, SYNC_OPTS);
      await engine.setConfig('sync.write_through', 'false');
      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
      await engine.setConfig('sync.write_through', 'true');
      rmSync(join(root, rel));
      await commitAll(root, 'user removes the leftover');
      await performManagedSync(engine, SYNC_OPTS);
      await restoreUncommittedFromHistory(root, rel);
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.kept_files).toEqual([{ source_id: 'default', slug, path: rel }]);
      expect(readFileSync(join(root, rel), 'utf8')).toBe(ROADMAP_NOTE);
    }, { databaseUrl, setup: repoSetup }), 240_000);

    for (const broken of ['checkout folder', 'checkout folder after preparation', 'Git HEAD, unparsable', 'Git HEAD, missing commit'] as const) {
      test(`${broken} unreadable during the purge: the file is never removed and never imported without asking`, () => managedBrain(async ({ engine, ctx, root }) => {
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
        await restoreUncommittedFromHistory(root, rel);
        const folder = join(root, 'notes'), head = join(root, '.git', 'HEAD');
        const headRef = readFileSync(head, 'utf8');
        let first: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
        if (broken === 'checkout folder') chmodSync(folder, 0o000);
        else if (broken === 'checkout folder after preparation') installFaultHook(async (point, detail) => {
          if (point !== 'consumer:prepared' || detail.operation !== 'delete_page') return;
          installFaultHook(undefined);
          chmodSync(folder, 0o000);
        });
        else writeFileSync(head, broken === 'Git HEAD, unparsable' ? 'unreadable' : `${'1'.repeat(40)}\n`);
        try { first = await purgeDeletedPagesCoordinated(engine, 0); } finally {
          installFaultHook(undefined);
          chmodSync(folder, 0o755);
          writeFileSync(head, headRef);
        }
        expect(readFileSync(join(root, rel), 'utf8')).toBe(ROADMAP_NOTE);
        expect(await engine.executeRaw(`SELECT 1 FROM persistence_requests WHERE source_id = 'default' AND state = 'recovering'`)).toEqual([]);
        // A run that could not read the folder may leave the page for the next one; root reads through the mode bits.
        const second = await purgeDeletedPagesCoordinated(engine, 0);
        expect([...first.slugs, ...second.slugs]).toEqual([slug]);
        expect([...(first.kept_files ?? []), ...(second.kept_files ?? [])]).toEqual([{ source_id: 'default', slug, path: rel }]);
        await expectSyncAsks(engine, root, rel, slug);
      }, { databaseUrl, setup: repoSetup }), 240_000);
    }

    test('a working-tree sync that read the restored file before the purge and records its hold after it: the next sync still asks', () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.setConfig('sync.include_working_tree', 'true');
      const rel = 'notes/late-hold.md';
      const slug = 'notes/late-hold';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, rel), ROADMAP_NOTE);
      await commitAll(root, 'add late-hold note');
      await performManagedSync(engine, SYNC_OPTS);
      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: snap.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await commitAll(root, 'commit late-hold deletion');
      await performManagedSync(engine, SYNC_OPTS);
      await restoreUncommittedFromHistory(root, rel);

      let purged: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>> | undefined;
      installFaultHook(async point => {
        if (point !== 'sync:level_read' || purged) return;
        installFaultHook(undefined);
        purged = await purgeDeletedPagesCoordinated(engine, 0);
      });
      try { await performManagedSync(engine, SYNC_OPTS); } finally { installFaultHook(undefined); }
      expect(purged?.slugs).toEqual([slug]);
      await performManagedSync(engine, SYNC_OPTS);
      await expectSyncAsks(engine, root, rel, slug);
    }, { databaseUrl, setup: repoSetup }), 240_000);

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
      expect(await originDeletedMarkers(engine, twinA)).toBe(0);
      expect((await readKeptFiles(engine)).map(f => f.path)).toEqual([twinA]);

      await commitAll(root, 'commit restored twin-a');
      const synced = await performManagedSync(engine, SYNC_OPTS);
      expect(['synced', 'up_to_date']).toContain(synced.status);
      const restored = await engine.getPage('notes/twin-a', { sourceId: 'default' });
      expect(restored).not.toBeNull();
      expect(restored?.deleted_at).toBeNull();
      expect(await readKeptFiles(engine)).toEqual([]);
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
      expect(await originDeletedMarkers(engine, rel)).toBe(1);

      // Next sync re-screens the hold to purged_differs rather than auto-importing without LC-1 consent.
      await performManagedSync(engine, SYNC_OPTS);
      expect((await syncHolds(engine))[rel]).toEqual(['file_drift', 'deleted', 'purged_differs', true]);
      expect(await engine.getPage(slug, { sourceId: 'default' })).toBeNull();
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('files a compacted write-through-off phantom delete left, and a restore after a deleting revert_version, both stay on disk', () => managedBrain(async ({ engine, ctx, root }) => {
      // 1) A compacted written=false managed_maintenance_phantom_delete left its file behind.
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
      expect(purged.kept_files?.map(f => f.path).sort()).toEqual(['morgan.md', revRel].sort());
      expect(existsSync(join(root, 'morgan.md'))).toBe(true);
      expect((await gitAsync(root, 'ls-tree', '--name-only', 'HEAD', '--', 'morgan.md')).trim()).toBe('morgan.md');
      // Deleting revert_version protected uncommitted restore byte-for-byte:
      expect(existsSync(join(root, revRel))).toBe(true);
      expect(readFileSync(join(root, revRel), 'utf8')).toBe(restoredRevBytes);
      expect(restoredRevBytes).toContain('Milestones and scope for Acme Example.');
      // restore_page rendered the file again, so the hold reads as an edited file, not as the original bytes.
      await expectSyncAsks(engine, root, revRel, revSlug, null);
      expect(Object.keys(await syncHolds(engine))).toEqual([revRel]);
    }, { databaseUrl, setup: repoSetup }), 240_000);

    test('sync-deleted tombstone keeps GST-2201 auto-restore despite legacy hold, and a written=false deleting revert_version leaves its file on disk', () => managedBrain(async ({ engine, ctx, root }) => {
      // 1) Sync-deleted tombstone with a pre-existing tombstone_edited hold still writes no marker, and its hold goes with it.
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
      // 2) Deleting revert_version with write_through=false leaves file on disk; the retention purge leaves it too.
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
      const reverts = await engine.executeRaw<{ deleted: string | null }>("SELECT outcome->>'deleted' AS deleted FROM persistence_requests WHERE slug=$1 AND operation='revert_version' AND state='committed'", [revSlug]);
      expect(reverts).toEqual([{ deleted: 'true' }]);

      const cyclePurged = await purgeDeletedPagesForCycle(engine, 0);
      expect(cyclePurged.slugs.sort()).toEqual([revSlug, slugA].sort());
      // Sync-deleted tombstone wrote no deletion marker and kept the restored file:
      expect(existsSync(join(root, relA))).toBe(true);
      expect(await originDeletedMarkers(engine, relA)).toBe(0);
      expect(cyclePurged.kept_files?.map(f => f.path).sort()).toEqual([relA, revRel].sort());
      expect(existsSync(join(root, revRel))).toBe(true);
      expect(await syncHolds(engine)).toEqual({});
      // Once committed, the file sync itself had deleted comes back; sync asks about the one a person deleted.
      await commitAll(root, 'commit the restored files');
      await performManagedSync(engine, SYNC_OPTS);
      expect(await syncHolds(engine)).toEqual({ [revRel]: ['file_drift', 'deleted', 'purged_differs', null] });
      expect((await engine.readPageSnapshot(slugA, { sourceId: 'default' }))?.page.source_path).toBe(relA);
      expect(await engine.readPageSnapshot(revSlug, { sourceId: 'default', includeDeleted: true })).toBeNull();
    }, { databaseUrl, setup: repoSetup }), 240_000);

    for (const [what, file, nested, origin] of [
      ['records no path', 'notes/legacy-page.md', null, () => ({ source_path: null, source_uri: null })],
      ['was captured from a file', 'notes/Captured Page.md', null, (path: string) => ({ source_path: null, source_uri: pathToFileURL(path).href })],
      ['records only its file name', 'notes/example.md', null, () => ({ source_path: 'example.md', source_uri: null })],
      ['records the path from the repository root in a source-root source', 'legacy-page.md', 'source-root', () => ({ source_path: 'content/legacy-page.md', source_uri: null })],
      ['records the path from the source root in a git-root source', 'legacy-page.md', 'git-root', () => ({ source_path: 'legacy-page.md', source_uri: null })],
    ] as const) test(`a deleted page that ${what}: its restored file stays, and sync asks before importing it`, () => managedBrain(async ({ engine, ctx, root }) => {
      const gitRoot = nested ? dirname(root) : root, rel = nested ? `content/${file}` : file;
      await performManagedSync(engine, SYNC_OPTS);
      const [{ slug }] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id='default' AND source_path IN ($1, $2)", [file, rel]) as [{ slug: string }];
      const stored = origin(join(root, file));
      await raw(engine, "UPDATE pages SET source_path=$2, source_uri=$3 WHERE source_id='default' AND slug=$1", [slug, stored.source_path, stored.source_uri]);
      const live = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: live.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      expect(existsSync(join(root, file))).toBe(false);
      await commitAll(gitRoot, 'commit the deletion');
      await performManagedSync(engine, SYNC_OPTS);

      await restoreUncommittedFromHistory(gitRoot, rel);
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.kept_files).toEqual([{ source_id: 'default', slug, path: file }]);
      const bytes = readFileSync(join(root, file), 'utf8');
      await commitAll(gitRoot, 'commit the restored file');
      await performManagedSync(engine, SYNC_OPTS);
      expect(await syncHolds(engine)).toEqual({ [file]: ['file_drift', 'deleted', 'purged_differs', true] });
      expect(await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true })).toBeNull();
      expect(readFileSync(join(root, file), 'utf8')).toBe(bytes);
    }, {
      databaseUrl,
      setup: async ({ engine, root }) => {
        const gitRoot = nested ? dirname(root) : root;
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), ROADMAP_NOTE);
        if (!nested) return durableGitRepo(root, [file]);
        await gitAsync(gitRoot, 'init', '-q');
        await gitAsync(gitRoot, 'config', 'user.name', 'Example');
        await gitAsync(gitRoot, 'config', 'user.email', 'example@example.invalid');
        await commitAll(gitRoot, 'seed the nested source');
        await engine.executeRaw(`UPDATE sources SET config=jsonb_set(config,'{slug_root_mode}','"${nested}"') WHERE id='default'`);
      },
    }), 240_000);

    test('with write-through off when the purge runs, a page that records no path still has its restored file named, and sync asks', () => managedBrain(async ({ engine, ctx, root }) => {
      const slug = 'notes/no-path', rel = 'notes/no-path.md';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, rel), ROADMAP_NOTE);
      await commitAll(root, 'add note');
      await performManagedSync(engine, SYNC_OPTS);
      await raw(engine, "UPDATE pages SET source_path=NULL, source_uri=NULL WHERE source_id='default' AND slug=$1", [slug]);
      const live = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: live.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await commitAll(root, 'commit the deletion');
      await performManagedSync(engine, SYNC_OPTS);
      await restoreUncommittedFromHistory(root, rel);
      await engine.setConfig('sync.write_through', 'false');
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.kept_files).toEqual([{ source_id: 'default', slug, path: rel }]);
      await expectSyncAsks(engine, root, rel, slug);
    }, { databaseUrl, setup: repoSetup }), 240_000);

    for (const [removed, exclude] of [[false, null], [true, null], [true, '**/*.md']] as const) test(`a deleted code page${exclude ? ` with sync.exclude ${exclude}` : ''}: its ${removed ? 'restored' : 'left'} file stays, is named, and never brings the page back without asking`, () => managedBrain(async ({ engine, ctx, root }) => {
      const rel = 'lib/sample.ts', code = { ...SYNC_OPTS, strategy: 'code' as const };
      mkdirSync(join(root, 'lib'), { recursive: true });
      writeFileSync(join(root, rel), 'export function sample(): number {\n  return 1;\n}\n');
      await commitAll(root, 'add code');
      await performManagedSync(engine, code);
      const [{ slug }] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id='default' AND source_path=$1", [rel]) as [{ slug: string }];
      await engine.setConfig('sync.write_through', 'false');
      const live = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: live.revision, request_id: randomUUID() } });
      await engine.setConfig('sync.write_through', 'true');
      if (removed) {
        rmSync(join(root, rel));
        await commitAll(root, 'user removes the code');
        await performManagedSync(engine, code);
        await restoreUncommittedFromHistory(root, rel);
      }
      const bytes = readFileSync(join(root, rel), 'utf8');
      if (exclude) await engine.setConfig('sync.exclude', exclude);
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.slugs).toEqual([slug]);
      expect(purged.kept_files).toEqual([{ source_id: 'default', slug, path: rel }]);
      expect(await originDeletedMarkers(engine, rel)).toBe(1);
      await commitAll(root, 'commit the code');
      await performManagedSync(engine, code);
      expect(await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true })).toBeNull();
      expect(readFileSync(join(root, rel), 'utf8')).toBe(bytes);
    }, { databaseUrl, setup: repoSetup }), 240_000);

    for (const [when, crlf, prefer] of [['before the purge', false, 'file'], ['before the purge', false, 'database'], ['after the purge was prepared', false, 'file'], ['after the purge was prepared, with CRLF line endings', true, 'file']] as const) test(`strict canonical:git, a page written and deleted between two syncs: its file restored ${when} stays, and sync asks (answer: ${prefer})`, () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
      await performManagedSync(engine, SYNC_OPTS);
      const slug = 'notes/short-lived';
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug, content: ROADMAP_NOTE, request_id: randomUUID() } });
      const live = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const rel = live.page.source_path!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: live.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await commitAll(root, 'commit the deletion');
      await performManagedSync(engine, SYNC_OPTS);
      expect(existsSync(join(root, rel))).toBe(false);
      if (crlf) { writeFileSync(join(root, '.gitattributes'), '*.md text eol=crlf\n'); await commitAll(root, 'check out Markdown with CRLF'); await performManagedSync(engine, SYNC_OPTS); }
      let restored = when === 'before the purge';
      if (restored) await restoreUncommittedFromHistory(root, rel);
      else installFaultHook(async (point, detail) => {
        if (point !== 'consumer:prepared' || detail.operation !== 'delete_page' || restored) return;
        restored = true;
        await restoreUncommittedFromHistory(root, rel);
      });
      let purged: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
      try { purged = await purgeDeletedPagesCoordinated(engine, 0); } finally { installFaultHook(undefined); }
      expect([restored, purged.slugs]).toEqual([true, [slug]]);
      expect(purged.kept_files).toEqual([{ source_id: 'default', slug, path: rel }]);
      if (crlf) expect(readFileSync(join(root, rel), 'utf8')).toContain('\r\n');
      await expectSyncAsks(engine, root, rel, slug, null);

      // Either answer goes through, and the strict source has no hold left: `file` imports it, `database` removes it because the user said so.
      const answer = async (expectHash?: string) => (await repairRunner(engine, { apply: expectHash !== undefined, logger: { info() {}, warn() {}, error() {} } }))
        .run('file-drift', await resolveRepairScope(engine, 'default'), { explicit: true, sourceFlag: 'default', held: true, side: 'deleted', state: 'purged_differs', prefer, ...(expectHash ? { expect: expectHash } : {}) });
      const preview = await answer();
      expect(await answer(preview.preview_hash!)).toMatchObject({ applied: 1, failed: [], outcomes: { repaired: 1 } });
      await performManagedSync(engine, SYNC_OPTS);
      expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))?.page.source_path).toBe(prefer === 'file' ? rel : undefined);
      expect(existsSync(join(root, rel))).toBe(prefer === 'file');
      expect(await syncHolds(engine)).toEqual({});
    }, { databaseUrl, setup: repoSetup }), 240_000);

    for (const [kept, attributes] of [['Git keeps', '*.md -text\n'], ['only the staged version has', '*.md text eol=crlf\n']] as const) test(`strict canonical:git, a restored version that differs from the synced one only in line endings ${kept}: sync asks`, () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
      const slug = 'notes/line-endings', rel = `${slug}.md`, lf = '---\ntitle: One Line\ntype: note\n---\nOne line about Acme Example.\n';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, '.gitattributes'), '*.md -text\n');
      writeFileSync(join(root, rel), lf.replaceAll('\n', '\r\n'));
      await commitAll(root, 'add the note with CRLF');
      const first = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();
      writeFileSync(join(root, '.gitattributes'), attributes);
      writeFileSync(join(root, rel), lf);
      await commitAll(root, 'turn it into LF');
      await performManagedSync(engine, SYNC_OPTS);
      const live = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, expected_revision: live.revision, request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await commitAll(root, 'commit the deletion');
      await performManagedSync(engine, SYNC_OPTS);
      await gitAsync(root, 'checkout', first, '--', rel);
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.kept_files).toEqual([{ source_id: 'default', slug, path: rel }]);
      await gitAsync(root, 'commit', '-qm', 'commit the staged version');
      expect((await gitAsync(root, 'show', `HEAD:${rel}`))).toContain('\r\n');
      await expectSyncAsks(engine, root, rel, slug, null);
    }, { databaseUrl, setup: repoSetup }), 240_000);

    for (const committed of [false, true] as const) test(`with write-through off when the purge runs, a page sync itself deleted still comes back with its file (${committed ? 'committed before' : 'committed after'} the purge)`, () => managedBrain(async ({ engine, root }) => {
      const twinA = 'notes/quiet-a.md', twinB = 'notes/quiet-b.md', slug = 'notes/quiet-a';
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, twinA), ROADMAP_NOTE);
      writeFileSync(join(root, twinB), ROADMAP_NOTE);
      await commitAll(root, 'add twins');
      await performManagedSync(engine, SYNC_OPTS);
      rmSync(join(root, twinA));
      await commitAll(root, 'remove one twin');
      await performManagedSync(engine, SYNC_OPTS);
      await restoreUncommittedFromHistory(root, twinA);
      if (committed) await commitAll(root, 'commit the restored twin');
      await engine.setConfig('sync.write_through', 'false');
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect([purged.slugs, purged.deferred]).toEqual(committed ? [[], 1] : [[slug], 0]);
      expect(await originDeletedMarkers(engine, twinA)).toBe(0);
      await commitAll(root, 'commit the restored twin');
      await performManagedSync(engine, SYNC_OPTS);
      expect(await syncHolds(engine)).toEqual({});
      expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))?.page.source_path).toBe(twinA);
      expect(readFileSync(join(root, twinA), 'utf8')).toBe(ROADMAP_NOTE);
    }, { databaseUrl, setup: repoSetup }), 240_000);

    // A managed concept normally has no file; one can come from an import, an older brain or a person writing at its path.
    const comment = (file: string) => file.replace(/^---\n/, '---\n# A note only this file holds.\n');
    const line = (file: string) => `${file}\nA line only this file holds.\n`;
    for (const [what, recorded, edit, when] of [
      ['as gbrain would write it', true, (file: string) => file, 'before'],
      ['with a YAML comment the page comparison does not see', false, comment, 'before'],
      ['edited after the purge was prepared', true, line, 'prepared'],
      ['with an edited body', true, line, 'refused'],
    ] as const) test(`a concept rebuild leaves the concept's file, ${what}`, () => managedBrain(async ({ engine, ctx, root }) => {
      const id = await heldConcept(engine, ctx, root);
      const rel = `${CONCEPT}.md`, path = join(root, rel);
      const held = (await engine.readPageSnapshot(CONCEPT, { sourceId: 'default', includeDeleted: true }))!;
      const written = serializePageToMarkdown(held.page, held.tags), edited = edit(written);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, when === 'prepared' ? written : edited);
      if (recorded) await raw(engine, 'UPDATE pages SET source_path = $2 WHERE id = $1', [id, rel]);
      let late = false;
      if (when === 'prepared') installFaultHook(async point => { if (point === 'consumer:prepared' && !late) { late = true; writeFileSync(path, edited); } });
      const details = await synthesize(engine, root, [1, 2, 3, 4, 5], { text: NEW }).finally(() => installFaultHook(undefined));
      expect(late).toBe(when === 'prepared');
      expect(readFileSync(path, 'utf8')).toBe(edited);

      if (when === 'refused') {
        expect(details.rebuilt).toEqual([]);
        expect(details.rebuild_deferred).toMatchObject([{ concept: CONCEPT, reason: expect.stringContaining('uncoordinated local edit') }]);
        expect(await state(engine)).toMatchObject({ id, live: false });
        return;
      }
      expect(details.rebuilt).toEqual([CONCEPT]);
      expect(await readKeptFiles(engine)).toEqual([{ source_id: 'default', slug: CONCEPT, path: rel }]);
      await commitAll(root, 'commit the old concept file');
      await performManagedSync(engine, SYNC_OPTS);
      expect((await syncHolds(engine))[rel]?.[0]).toBe('file_drift');
      const after = await state(engine);
      expect(after).toMatchObject({ live: true });
      expect(after.body).toContain(NEW);
      expect(readFileSync(path, 'utf8')).toBe(edited);
    }, { databaseUrl, setup: repoSetup }), 300_000);
  });
}
