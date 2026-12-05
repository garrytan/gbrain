/**
 * #11057 (GST-5187): three file-drift / ghost-retirement / stuck-delete-hold defects.
 *
 * 1. Ghost-page retirement apply (`repair file-drift --held --side deleted --state file_gone --prefer file --apply`
 *    and `repair ghost-pages --apply`) must not fail as `changed_since_preview` (`revision_conflict`) on valid
 *    ghosts (root metafiles, non-Markdown files in subdirectory git-root sources, source_path-less pages in
 *    subdirectory git-root sources), must distinguish refusal from revision_conflict, must surface concrete
 *    diagnostic reasons, and must still refuse genuine OCC / file-restored races.
 * 2. `repair file-drift --held` compare hints and `--held --side deleted --state file_gone --prefer file` preview
 *    selection must agree 100%: compare never recommends `--held --side deleted --state file_gone --prefer file`
 *    for holds or states that command does not select and plan.
 * 3. `delete_page` (`--force` / `--purge`) atomically clears orphaned `worktree_dirty`, `file_unreadable`, and
 *    other sync holds when the deleted page's file is absent/removed without touching live-page holds, shared-origin
 *    holds, or database-only deletes whose file still exists on disk; `sync unblock` + `sync --no-pull` release
 *    already-stuck holds on deleted pages whose files are gone; and repo-less brains delete cleanly with zero
 *    phantom hold rows.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { RECOVERY_VERSION } from '../src/core/markdown.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { importCodeFile } from '../src/core/import-file.ts';
import { slugifyCodePath } from '../src/core/sync.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { scanGhostSource } from '../src/core/ghost-pages.ts';
import { GIT_HOLD_OP, GIT_HOLD_SUMMARY_OP, readGitHold, readGitHoldRetryPaths, writeGitHold, type GitHoldCode } from '../src/core/persistence/sync-holds.ts';
import { settledDeletionHolds } from '../src/core/persistence/sync-hold-delete.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { unblockSync } from '../src/core/persistence/sync-status.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { prepareGhostPageRetirement } from '../src/core/repair/ghost-pages.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { maintenancePreflight } from '../src/core/persistence/prepared-maintenance.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const logger = { info() {}, warn() {}, error() {} };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const note = (title: string, body: string) => `---\ntype: concept\ntitle: ${title}\n---\n\n${body}\n`;
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };

async function runDrift(engine: BrainEngine, sourceId: string, opts: Record<string, unknown> & { expect?: string }) {
  return withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () =>
    (await repairRunner(engine, { apply: opts.expect !== undefined, logger }))
      .run('file-drift', await resolveRepairScope(engine, sourceId), { explicit: true, sourceFlag: sourceId, ...opts }));
}

async function seedHold(engine: BrainEngine, input: { sourceId?: string; path: string; sourcePath?: string; slug: string | null; pageId: number | null; code: GitHoldCode; meta?: Record<string, unknown> }) {
  const sourceId = input.sourceId ?? 'default';
  const [src] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
  await engine.transaction(tx => writeGitHold(tx, {
    source_id: sourceId,
    incarnation: src!.incarnation,
    path: input.path,
    source_path: input.sourcePath ?? input.path,
    slug: input.slug,
    page_id: input.pageId,
    code: input.code,
    message: `${input.path} is held (${input.code})`,
    upstream_version: null,
    observed_at: new Date().toISOString(),
    run_id: null,
    mode: 'managed',
    meta: { recovery_version: RECOVERY_VERSION, ...(input.meta ?? {}) },
  }));
}

async function holdRows(engine: BrainEngine, sourceId = 'default') {
  return (await engine.executeRaw<{ r: { path: string; code: string; slug: string | null } }>(
    `SELECT completed_keys->0 AS r FROM op_checkpoints WHERE op=$1 AND completed_keys->0->>'source_id'=$2 ORDER BY fingerprint`,
    [GIT_HOLD_OP, sourceId])).map(row => row.r);
}

async function holdSummary(engine: BrainEngine, sourceId = 'default') {
  const [row] = await engine.executeRaw<{ s: { count: number; stale?: number; dirty?: number; drift?: number } }>(
    `SELECT completed_keys->0 AS s FROM op_checkpoints WHERE op=$1 AND completed_keys->0->>'source_id'=$2`,
    [GIT_HOLD_SUMMARY_OP, sourceId]);
  return row?.s ?? null;
}

const coordinated = (engine: BrainEngine, sourceId: string, sql: string, params: unknown[] = []) =>
  engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => tx.executeRaw(sql, params), TEST_WRITE_ATTRIBUTION));

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`[${backend}] #11057 ghost retirement apply, file_gone hint parity, and delete hold cleanup`, () => {
    test('Bug 1a: root metafile ghost (README.md) retires cleanly on file-drift --prefer file --apply and still refuses if restored', () => managedBrain(async ({ engine, ctx, root }) => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      writeFileSync(join(root, 'README.md'), note('Readme Example', 'Root metafile body.'));
      git(root, 'add', 'README.md');
      git(root, 'commit', '-qm', 'add readme');
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, source_path, content_hash)
        VALUES('default', 'readme', 'concept', 'Readme Example', 'Root metafile body.', 'README.md', 'h1')`);
      await engine.executeRaw(`UPDATE pages SET updated_at = now() - interval '1 hour' WHERE source_id='default' AND slug='readme'`);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      git(root, 'rm', '-q', 'README.md');
      git(root, 'commit', '-qm', 'remove readme', `--date=${new Date(Date.now() + 2000).toISOString()}`);
      const snap = (await engine.readPageSnapshot('readme', { sourceId: 'default' }))!;
      await seedHold(engine, { path: 'README.md', slug: 'readme', pageId: Number(snap.page.id), code: 'file_drift', meta: { side: 'deleted', state: 'file_gone', page_revision: snap.revision } });

      const preview = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file' });
      expect(preview.affected).toBe(1);
      expect(preview.details!.pages).toEqual([expect.objectContaining({ slug: 'readme', action: 'soft_delete' })]);

      // Restoring the file between preview and apply must still refuse as file_restored (OCC preserved).
      writeFileSync(join(root, 'README.md'), note('Readme Example', 'Restored body.'));
      const restored = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file', expect: preview.preview_hash! });
      expect(restored.outcomes).toEqual({ changed_since_preview: 1 });
      expect(restored.outcome_items![0]!.reason).toBe('file_restored');
      expect((await engine.readPageSnapshot('readme', { sourceId: 'default' }))!.page.deleted_at).toBeFalsy();

      // Remove again, re-preview, and apply: must soft-delete cleanly and clear the hold.
      unlinkSync(join(root, 'README.md'));
      const preview2 = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file' });
      expect(preview2.affected).toBe(1);
      const applied = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file', expect: preview2.preview_hash! });
      expect(applied.outcomes).toEqual({ repaired: 1 });
      expect((await engine.readPageSnapshot('readme', { sourceId: 'default', includeDeleted: true }))!.page.deleted_at).toBeTruthy();
      expect(await holdRows(engine)).toEqual([]);
      void ctx;
    }, { databaseUrl, setup: ({ root }) => { git(root, 'init', '-q'); writeFileSync(join(root, 'notes-keep.md'), note('Keep', 'keep')); git(root, 'add', '.'); git(root, 'commit', '-qm', 'init'); } }), 180_000);

    test('Bug 1b: non-Markdown ghost and source_path-less ghost in a subdirectory git-root source retire cleanly without revision_conflict', () => managedBrain(async ({ engine, root }) => {
      const subDir = join(root, 'skills');
      mkdirSync(join(subDir, 'tool-a'), { recursive: true });
      const codeRel = 'tool-a/helper.py';
      const codeGitPath = 'skills/tool-a/helper.py';
      const codeBody = 'print("example")\n';
      writeFileSync(join(subDir, codeRel), codeBody);
      writeFileSync(join(subDir, 'tool-a/guide.md'), note('Guide', 'Guide body.'));
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'add skills subfolder files');

      const codeSlug = 'skills/tool-a/helper-py';
      const guideSlug = 'skills/tool-a/guide';
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`UPDATE sources SET config = config || '{"slug_root_mode":"git-root"}'::jsonb WHERE id='default'`);
      await importCodeFile(engine, codeGitPath, codeBody, { noEmbed: true, sourceId: 'default' });
      const flatSlug = slugifyCodePath(codeGitPath);
      await engine.executeRaw(`UPDATE pages SET slug=$1 WHERE source_id='default' AND slug=$2`, [codeSlug, flatSlug]);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, source_path, content_hash)
        VALUES('default', $1, 'concept', 'Guide', 'Guide body.', NULL, 'h2')`, [guideSlug]);
      await engine.executeRaw(`UPDATE pages SET updated_at = now() - interval '1 hour' WHERE source_id='default'`);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

      git(root, 'rm', '-q', codeGitPath, 'skills/tool-a/guide.md');
      git(root, 'commit', '-qm', 'remove subfolder files', `--date=${new Date(Date.now() + 2000).toISOString()}`);

      const codeSnap = (await engine.readPageSnapshot(codeSlug, { sourceId: 'default' }))!;
      const guideSnap = (await engine.readPageSnapshot(guideSlug, { sourceId: 'default' }))!;
      await seedHold(engine, { path: codeRel, sourcePath: codeGitPath, slug: codeSlug, pageId: Number(codeSnap.page.id), code: 'file_drift', meta: { side: 'deleted', state: 'file_gone', page_revision: codeSnap.revision } });
      await seedHold(engine, { path: 'tool-a/guide.md', sourcePath: 'skills/tool-a/guide.md', slug: guideSlug, pageId: Number(guideSnap.page.id), code: 'file_drift', meta: { side: 'deleted', state: 'file_gone', page_revision: guideSnap.revision } });

      const preview = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file' });
      expect(preview.affected).toBe(2);
      const applied = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file', expect: preview.preview_hash! });
      expect(applied.outcomes).toEqual({ repaired: 2 });
      expect((await engine.readPageSnapshot(codeSlug, { sourceId: 'default', includeDeleted: true }))!.page.deleted_at).toBeTruthy();
      expect((await engine.readPageSnapshot(guideSlug, { sourceId: 'default', includeDeleted: true }))!.page.deleted_at).toBeTruthy();
      expect(await holdRows(engine)).toEqual([]);
    }, { databaseUrl, sourceDir: 'skills', setup: ({ root }) => { git(root, 'init', '-q'); mkdirSync(join(root, 'skills'), { recursive: true }); writeFileSync(join(root, 'skills/keep.md'), note('Keep', 'keep')); git(root, 'add', '.'); git(root, 'commit', '-qm', 'init'); } }), 180_000);

    test('Bug 1c: genuine OCC conflict preserves revision_conflict with concrete reason; preparer refusal reports refused instead of changed_since_preview', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const body = note('Alpha', 'A distinctive multi-line body for move detection.\nSecond line of alpha example content.\nThird line of alpha example content.');
      writeFileSync(join(root, 'notes/occ-alpha.md'), body);
      writeFileSync(join(root, 'notes/move-alpha.md'), body);
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'seed');
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');

      git(root, 'rm', '-q', 'notes/occ-alpha.md', 'notes/move-alpha.md');
      git(root, 'commit', '-qm', 'remove both', `--date=${new Date(Date.now() + 2000).toISOString()}`);
      const occSnap = (await engine.readPageSnapshot('notes/occ-alpha', { sourceId: 'default' }))!;
      const moveSnap = (await engine.readPageSnapshot('notes/move-alpha', { sourceId: 'default' }))!;
      await seedHold(engine, { path: 'notes/occ-alpha.md', slug: 'notes/occ-alpha', pageId: Number(occSnap.page.id), code: 'file_drift', meta: { side: 'deleted', state: 'file_gone', page_revision: occSnap.revision } });
      await seedHold(engine, { path: 'notes/move-alpha.md', slug: 'notes/move-alpha', pageId: Number(moveSnap.page.id), code: 'file_drift', meta: { side: 'deleted', state: 'file_gone', page_revision: moveSnap.revision } });

      // (a) Genuine revision conflict during preparer: mutate page revision right before preparation.
      const occPreview = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file', only: ['notes/occ-alpha.md'] });
      expect(occPreview.affected).toBe(1);
      let mutated = false;
      installFaultHook(async (point, detail) => {
        if (point !== 'consumer:preparing' || detail.operation !== 'submit_job' || mutated) return;
        mutated = true;
        await coordinated(engine, 'default', `UPDATE pages SET knowledge_revision=$1::uuid WHERE source_id='default' AND slug='notes/occ-alpha'`, [randomUUID()]);
      });
      try {
        const occApplied = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file', only: ['notes/occ-alpha.md'], expect: occPreview.preview_hash! });
        expect(occApplied.outcomes).toEqual({ changed_since_preview: 1 });
        expect(occApplied.outcome_items![0]!.reason).toBe('revision_conflict');
        expect(String(occApplied.outcome_items![0]!.detail?.message)).toContain('changed since the preview');
        expect(String(occApplied.outcome_items![0]!.detail?.message)).not.toBe('The ghost page changed since the preview.');
      } finally { installFaultHook(undefined); }

      // (b) Refusal during preparer (file moved in Git after CLI check): must report refused, not changed_since_preview.
      const movePreview = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file', only: ['notes/move-alpha.md'] });
      expect(movePreview.affected).toBe(1);
      let movedInGit = false;
      installFaultHook((point, detail) => {
        if (point !== 'consumer:preparing' || detail.operation !== 'submit_job' || movedInGit) return;
        movedInGit = true;
        mkdirSync(join(root, 'notes'), { recursive: true });
        writeFileSync(join(root, 'notes/move-alpha-dest.md'), body);
        git(root, 'add', 'notes/move-alpha-dest.md');
        git(root, 'commit', '-qm', 'relocate alpha');
      });
      try {
        const moveApplied = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file', only: ['notes/move-alpha.md'], expect: movePreview.preview_hash! });
        expect(moveApplied.outcomes).toEqual({ refused: 1 });
        expect(['moved_to', 'move_unproven']).toContain(String(moveApplied.outcome_items![0]!.reason));
      } finally { installFaultHook(undefined); }
    }, { databaseUrl, setup: ({ root }) => { git(root, 'init', '-q'); } }), 180_000);

    test('Bug 2: --held compare hint and --held --side deleted --state file_gone --prefer file preview agree 100%', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const files = ['eligible', 'both-gone', 'unknown-gone', 'legacy-gone', 'in-head', 'db-ahead', 'unheld-ghost'];
      for (const name of files) writeFileSync(join(root, `notes/${name}.md`), note(name, `Body of ${name}.`));
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'seed all notes');
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');

      // Also create a never-committed page directly in DB (file never in Git).
      await coordinated(engine, 'default', `INSERT INTO pages(source_id, slug, type, title, compiled_truth, source_path, content_hash)
        VALUES('default', 'notes/never-committed', 'concept', 'Never', 'Only in DB.', 'notes/never-committed.md', 'h-never')`);

      // Remove eligible, both-gone, unknown-gone, legacy-gone, db-ahead, unheld-ghost in a commit; remove in-head ONLY from working tree.
      git(root, 'rm', '-q', 'notes/eligible.md', 'notes/both-gone.md', 'notes/unknown-gone.md', 'notes/legacy-gone.md', 'notes/db-ahead.md', 'notes/unheld-ghost.md');
      git(root, 'commit', '-qm', 'delete committed files', `--date=${new Date(Date.now() + 2000).toISOString()}`);
      unlinkSync(join(root, 'notes/in-head.md'));

      // Make db-ahead's DB revision newer than the commit deletion (no import provenance match).
      await coordinated(engine, 'default', `UPDATE pages SET knowledge_revision=$1::uuid, revision_write_request_id=NULL, updated_at=now() + interval '1 hour'
        WHERE source_id='default' AND slug='notes/db-ahead'`, [randomUUID()]);

      const snap = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await seedHold(engine, { path: 'notes/eligible.md', slug: 'notes/eligible', pageId: Number((await snap('notes/eligible')).page.id), code: 'file_drift', meta: { side: 'deleted', state: 'file_gone', page_revision: (await snap('notes/eligible')).revision } });
      await seedHold(engine, { path: 'notes/both-gone.md', slug: 'notes/both-gone', pageId: Number((await snap('notes/both-gone')).page.id), code: 'file_drift', meta: { side: 'both', page_revision: (await snap('notes/both-gone')).revision } });
      await seedHold(engine, { path: 'notes/unknown-gone.md', slug: 'notes/unknown-gone', pageId: Number((await snap('notes/unknown-gone')).page.id), code: 'file_drift', meta: { side: 'unknown', page_revision: (await snap('notes/unknown-gone')).revision } });
      await seedHold(engine, { path: 'notes/legacy-gone.md', slug: 'notes/legacy-gone', pageId: Number((await snap('notes/legacy-gone')).page.id), code: 'file_drift', meta: { page_revision: (await snap('notes/legacy-gone')).revision } });
      await seedHold(engine, { path: 'notes/never-committed.md', slug: 'notes/never-committed', pageId: Number((await snap('notes/never-committed')).page.id), code: 'file_drift', meta: { side: 'deleted', state: 'file_gone', reason: 'never_committed', page_revision: (await snap('notes/never-committed')).revision } });
      await seedHold(engine, { path: 'notes/in-head.md', slug: 'notes/in-head', pageId: Number((await snap('notes/in-head')).page.id), code: 'file_drift', meta: { side: 'deleted', state: 'file_gone', page_revision: (await snap('notes/in-head')).revision } });
      await seedHold(engine, { path: 'notes/db-ahead.md', slug: 'notes/db-ahead', pageId: Number((await snap('notes/db-ahead')).page.id), code: 'file_drift', meta: { side: 'deleted', state: 'file_gone', page_revision: (await snap('notes/db-ahead')).revision } });

      const compared = await runDrift(engine, 'default', { held: true });
      const comparedPages = (compared.details!.pages ?? []) as Array<{ slug: string; why: string }>;
      const hintedSlugs = comparedPages.filter(p => p.why.includes('--state file_gone --prefer file')).map(p => p.slug).sort();

      const preview = await runDrift(engine, 'default', { held: true, side: 'deleted', state: 'file_gone', prefer: 'file' });
      const plannedSlugs = ((preview.details!.pages ?? []) as Array<{ slug: string }>).map(p => p.slug).sort();

      expect(plannedSlugs).toEqual(['notes/eligible']);
      expect(hintedSlugs).toEqual(plannedSlugs);

      // Unheld --slug compare must not recommend --held --side deleted --state file_gone --prefer file either.
      const slugCompared = await runDrift(engine, 'default', { slugs: ['notes/unheld-ghost'] });
      const slugPages = (slugCompared.details!.pages ?? []) as Array<{ slug: string; why: string }>;
      expect(slugPages[0]!.why).not.toContain('--held --side deleted --state file_gone');
      void ctx;
    }, { databaseUrl, setup: ({ root }) => { git(root, 'init', '-q'); } }), 180_000);

    test('Bug 3a: delete_page --force and --purge atomically clear orphaned worktree_dirty and file_unreadable holds while protecting live-page holds', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      for (const slug of ['notes/ghost-dirty', 'notes/ghost-unreadable', 'notes/ghost-purge', 'notes/live-dirty', 'notes/live-unreadable', 'notes/dbonly-present']) {
        writeFileSync(join(root, `${slug}.md`), note(slug, `Body of ${slug}.`));
      }
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'seed pages');
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
      await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);

      // Remove ghost files from HEAD and working tree.
      git(root, 'rm', '-q', 'notes/ghost-dirty.md', 'notes/ghost-unreadable.md', 'notes/ghost-purge.md');
      git(root, 'commit', '-qm', 'delete ghost files');

      // Keep live-dirty modified on disk, live-unreadable as a broken symlink on disk, and dbonly-present present on disk.
      writeFileSync(join(root, 'notes/live-dirty.md'), note('notes/live-dirty', 'Uncommitted dirty edit.'));
      unlinkSync(join(root, 'notes/live-unreadable.md'));
      symlinkSync('/nonexistent/target-example.md', join(root, 'notes/live-unreadable.md'));

      const idOf = async (slug: string) => Number((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.id);
      await seedHold(engine, { path: 'notes/ghost-dirty.md', slug: 'notes/ghost-dirty', pageId: await idOf('notes/ghost-dirty'), code: 'worktree_dirty' });
      await seedHold(engine, { path: 'notes/ghost-unreadable.md', slug: 'notes/ghost-unreadable', pageId: await idOf('notes/ghost-unreadable'), code: 'file_unreadable' });
      await seedHold(engine, { path: 'notes/ghost-purge.md', slug: 'notes/ghost-purge', pageId: await idOf('notes/ghost-purge'), code: 'worktree_dirty' });
      await seedHold(engine, { path: 'notes/live-dirty.md', slug: 'notes/live-dirty', pageId: await idOf('notes/live-dirty'), code: 'worktree_dirty' });
      await seedHold(engine, { path: 'notes/live-unreadable.md', slug: 'notes/live-unreadable', pageId: await idOf('notes/live-unreadable'), code: 'file_unreadable' });
      await seedHold(engine, { path: 'notes/dbonly-present.md', slug: 'notes/dbonly-present', pageId: await idOf('notes/dbonly-present'), code: 'worktree_dirty' });

      expect((await holdSummary(engine))!.count).toBe(6);

      // Soft-delete ghost-dirty and ghost-unreadable via delete_page --force; purge ghost-purge via delete_page --purge --force.
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/ghost-dirty', source_id: 'default', force: true, request_id: randomUUID() } });
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/ghost-unreadable', source_id: 'default', force: true, request_id: randomUUID() } });
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/ghost-purge', source_id: 'default', force: true, purge: true, request_id: randomUUID() } });

      // Database-only delete while file still exists on disk must keep its worktree_dirty hold!
      await engine.setConfig('sync.write_through', 'false');
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/dbonly-present', source_id: 'default', force: true, request_id: randomUUID() } });
      await engine.setConfig('sync.write_through', 'true');

      // Shared-origin soft delete: two live pages share one file with a hold; deleting one must keep the hold for the survivor.
      writeFileSync(join(root, 'notes/shared-example.md'), note('Shared', 'Shared body.'));
      git(root, 'add', 'notes/shared-example.md');
      git(root, 'commit', '-qm', 'add shared file');
      await coordinated(engine, 'default', `INSERT INTO pages(source_id, slug, type, title, compiled_truth, source_path, content_hash)
        VALUES('default', 'notes/shared-a', 'concept', 'Shared', 'Shared body.', 'notes/shared-example.md', 'h-s1'),
              ('default', 'notes/shared-b', 'concept', 'Shared', 'Shared body.', './notes/shared-example.md', 'h-s2')`);
      await seedHold(engine, { path: 'notes/shared-example.md', slug: 'notes/shared-a', pageId: await idOf('notes/shared-a'), code: 'worktree_dirty' });
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/shared-a', source_id: 'default', force: true, request_id: randomUUID() } });

      const remaining = await holdRows(engine);
      expect(remaining.map(r => `${r.path} ${r.code}`)).toEqual([
        'notes/dbonly-present.md worktree_dirty',
        'notes/live-dirty.md worktree_dirty',
        'notes/live-unreadable.md file_unreadable',
        'notes/shared-example.md worktree_dirty',
      ]);
      expect(await holdSummary(engine)).toMatchObject({ count: 4, dirty: 3 });
      expect(existsSync(join(root, 'notes/live-dirty.md'))).toBe(true);
      expect(existsSync(join(root, 'notes/shared-example.md'))).toBe(true);
    }, { databaseUrl, setup: ({ root }) => { git(root, 'init', '-q'); } }), 180_000);

    test('Bug 3b: already-stuck worktree_dirty and file_unreadable holds on soft-deleted pages release via unblock + sync, while live/present holds stay', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      for (const slug of ['notes/stuck-dirty', 'notes/stuck-unreadable', 'notes/deleted-symlink-present', 'notes/live-gone-dirty']) {
        writeFileSync(join(root, `${slug}.md`), note(slug, `Body of ${slug}.`));
      }
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'seed');
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');

      // Remove stuck-dirty, stuck-unreadable, and live-gone-dirty from Git + disk; leave a broken symlink at deleted-symlink-present.
      git(root, 'rm', '-q', 'notes/stuck-dirty.md', 'notes/stuck-unreadable.md', 'notes/deleted-symlink-present.md', 'notes/live-gone-dirty.md');
      git(root, 'commit', '-qm', 'remove files');
      mkdirSync(join(root, 'notes'), { recursive: true });
      symlinkSync('/nonexistent/still-here.md', join(root, 'notes/deleted-symlink-present.md'));

      // Soft-delete the first 3 pages directly (simulating pre-fix delete that left holds behind).
      for (const slug of ['notes/stuck-dirty', 'notes/stuck-unreadable', 'notes/deleted-symlink-present']) {
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.softDeletePage(slug, { sourceId: 'default' }), TEST_WRITE_ATTRIBUTION));
      }
      // Give live-gone-dirty a DB edit so sync keeps it live instead of auto-deleting on Git removal.
      await coordinated(engine, 'default', `UPDATE pages SET knowledge_revision=$1::uuid, revision_write_request_id=NULL WHERE source_id='default' AND slug='notes/live-gone-dirty'`, [randomUUID()]);
      const idOf = async (slug: string) => Number((await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.page.id);
      await seedHold(engine, { path: 'notes/stuck-dirty.md', slug: 'notes/stuck-dirty', pageId: await idOf('notes/stuck-dirty'), code: 'worktree_dirty' });
      await seedHold(engine, { path: 'notes/stuck-unreadable.md', slug: 'notes/stuck-unreadable', pageId: await idOf('notes/stuck-unreadable'), code: 'file_unreadable' });
      await seedHold(engine, { path: 'notes/deleted-symlink-present.md', slug: 'notes/deleted-symlink-present', pageId: await idOf('notes/deleted-symlink-present'), code: 'file_unreadable' });
      await seedHold(engine, { path: 'notes/live-gone-dirty.md', slug: 'notes/live-gone-dirty', pageId: await idOf('notes/live-gone-dirty'), code: 'worktree_dirty' });

      // sync unblock --apply must schedule only the 2 truly orphaned holds (gone from HEAD + disk, deleted page).
      const unblocked = await unblockSync(engine, 'default', { apply: true });
      expect(unblocked.applied.map(a => a.path).sort()).toEqual(['notes/stuck-dirty.md', 'notes/stuck-unreadable.md']);
      expect(unblocked.refused.map(r => r.path).sort()).toEqual(['notes/deleted-symlink-present.md', 'notes/live-gone-dirty.md']);
      expect(unblocked.next?.argv?.slice(0, 2)).toEqual(['gbrain', 'sync']);
      const inc = (await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'"))[0]!.incarnation;
      expect([...(await readGitHoldRetryPaths(engine, 'default', inc))].sort()).toEqual(['notes/stuck-dirty.md', 'notes/stuck-unreadable.md']);

      // Next sync --no-pull clears the 2 orphaned holds while keeping the still-present symlink and live page holds.
      await performManagedSync(engine, OPTS);
      const after = await holdRows(engine);
      expect(after.map(r => r.path).sort()).toEqual(['notes/deleted-symlink-present.md', 'notes/live-gone-dirty.md']);
      expect((await engine.readPageSnapshot('notes/live-gone-dirty', { sourceId: 'default' }))!.page.deleted_at).toBeFalsy();
      await settleManagedGitEffects(engine);
    }, { databaseUrl, setup: ({ root }) => { git(root, 'init', '-q'); } }), 180_000);

    test('Pass 1 hardening: root metafile restored in HEAD refuses, Markdown ghost ignores unrelated <slug>.md dir, and slug_path_ambiguous does not crash ghost scan', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'README.md'), note('Readme', 'Root readme body.'));
      writeFileSync(join(root, 'notes/Recorded_MD.md'), note('Recorded', 'Recorded markdown body.'));
      for (let i = 1; i <= 4; i++) writeFileSync(join(root, 'notes/keep-' + i + '.md'), note('Keep ' + i, 'Healthy body ' + i + '.'));
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'seed');
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');

      const readmeSha = git(root, 'rev-parse', 'HEAD');
      // Seed root README page and backdate pages before the deletion commit so ghostBacking treats them as file_backed.
      await coordinated(engine, 'default', "INSERT INTO pages(source_id, slug, type, title, compiled_truth, source_path, content_hash) VALUES('default', 'readme', 'concept', 'Readme', 'Root readme body.', 'README.md', 'h-readme-hard')");
      await coordinated(engine, 'default', "UPDATE pages SET updated_at = now() - interval '1 hour' WHERE source_id='default'");
      git(root, 'rm', '-q', 'README.md', 'notes/Recorded_MD.md');
      git(root, 'commit', '-qm', 'delete readme and Recorded_MD', '--date=' + new Date(Date.now() + 2000).toISOString());

      // Unrelated directory at <slug>.md must not break retiring notes/recorded_md (whose recorded path is notes/Recorded_MD.md).
      mkdirSync(join(root, 'notes/recorded_md.md'), { recursive: true });

      const scope = await resolveRepairScope(engine, 'default');
      const runGhost = async (opts: Record<string, unknown> & { expect?: string }) =>
        withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () =>
          (await repairRunner(engine, { apply: opts.expect !== undefined, logger })).run('ghost-pages', scope, { explicit: true, sourceFlag: 'default', ...opts }));
      const preview = await runGhost({});
      expect(preview.affected).toBe(2);

      // Also prove post-preparation TOCTOU protection directly: prepare retirement while README.md is gone,
      // then restore README.md in HEAD only (working copy still missing) and verify validate() refuses it.
      const readmeSnap = (await engine.readPageSnapshot('readme', { sourceId: 'default' }))!;
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const owner = { host_id: binding.owner_host_id!, worktree_id: binding.worktree_id, owner_epoch: String(binding.owner_epoch), source_incarnation: binding.source_incarnation };
      const ghost = { source_id: 'default', slug: 'readme', path: 'README.md', revision: readmeSnap.revision, page_id: Number(readmeSnap.page.id) };
      const prepared = await withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () => {
        const auth = (await maintenancePreflight(engine, 'default'))!;
        return prepareGhostPageRetirement(engine, {
          id: randomUUID(), request_id: randomUUID(), source_id: 'default', source_incarnation: binding.source_incarnation,
          operation: 'managed_maintenance_retire_ghost_page', slug: 'readme', page_id: Number(readmeSnap.page.id),
          worktree_id: binding.worktree_id, authority: auth.writer,
          intent: { kind: 'managed_maintenance_retire_ghost_page', expected_revision: readmeSnap.revision, ghost, owner },
        } as never, { engine: databaseUrl ? 'postgres' : 'pglite' } as never);
      });

      // Empty mountpoint (volume unmounted leaving empty dir with no .git) after preparation must refuse validate() with no_checkout.
      const unmountedReadmeRoot = root + '-unmount-readme-' + randomUUID().slice(0, 6);
      renameSync(root, unmountedReadmeRoot);
      mkdirSync(root, { recursive: true });
      try {
        await expect(prepared.validate!(engine)).rejects.toThrow(/no_checkout/);
      } finally {
        rmSync(root, { recursive: true, force: true });
        renameSync(unmountedReadmeRoot, root);
      }

      // Restore README.md in Git HEAD only (working copy still absent) after preview AND after preparation.
      git(root, 'checkout', readmeSha, '--', 'README.md');
      git(root, 'commit', '-qm', 'restore readme in HEAD', '--date=' + new Date(Date.now() + 4000).toISOString());
      unlinkSync(join(root, 'README.md'));
      await expect(prepared.validate!(engine)).rejects.toThrow(/Ghost retirement refused \(ghost_worktree_only\)/);

      const applied = await runGhost({ expect: preview.preview_hash!, yes: true });
      const outcomes = Object.fromEntries((applied.outcome_items ?? []).map(o => [o.item, o]));
      expect(outcomes['default:readme']?.outcome).toBe('refused');
      expect(outcomes['default:readme']?.reason).toBe('ghost_worktree_only');
      expect((await engine.readPageSnapshot('readme', { sourceId: 'default' }))!.page.deleted_at).toBeFalsy();
      expect(outcomes['default:notes/recorded_md']?.outcome).toBe('soft_deleted');
      expect((await engine.readPageSnapshot('notes/recorded_md', { sourceId: 'default', includeDeleted: true }))!.page.deleted_at).toBeTruthy();

      // slug_path_ambiguous on a case-sensitive filesystem: db_only page skips cleanly, regular page returns unknown/ambiguous_storage (never throws).
      mkdirSync(join(root, 'atoms'), { recursive: true });
      writeFileSync(join(root, 'atoms/Atom.md'), note('Atom', 'One.'));
      writeFileSync(join(root, 'atoms/ATOM.md'), note('ATOM', 'Two.'));
      if (existsSync(join(root, 'atoms/Atom.md')) && existsSync(join(root, 'atoms/ATOM.md')) && git(root, 'status', '--porcelain').includes('ATOM.md')) {
        await coordinated(engine, 'default', "INSERT INTO pages(source_id, slug, type, title, compiled_truth, source_path, content_hash) VALUES('default', 'atoms/atom', 'concept', 'Atom', 'DB-only.', NULL, 'h-atom-amb')");
        const dbOnlyScan = await scanGhostSource(engine, 'default');
        expect(dbOnlyScan.status).toBe('known');
        writeFileSync(join(root, 'Foo.md'), note('Foo', 'Upper-lower.'));
        writeFileSync(join(root, 'FOO.md'), note('FOO', 'All-caps.'));
        await coordinated(engine, 'default', "INSERT INTO pages(source_id, slug, type, title, compiled_truth, source_path, content_hash) VALUES('default', 'foo', 'concept', 'Foo', 'Ambiguous.', NULL, 'h-foo-amb')");
        const ambScan = await scanGhostSource(engine, 'default');
        expect(ambScan.status).toBe('unknown');
        expect(ambScan.reason).toBe('ambiguous_storage');
      }
      await settleManagedGitEffects(engine);
    }, { databaseUrl, setup: ({ root }) => { git(root, 'init', '-q'); } }), 180_000);

    test('Pass 1 hardening: repeated noop delete, unmounted checkout root, and live file: URI / ./path claimants preserve holds', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/noop-file.md'), note('Noop', 'Still on disk.'));
      writeFileSync(join(root, 'notes/unmounted.md'), note('Unmounted', 'Checkout will move.'));
      writeFileSync(join(root, 'notes/uri-shared.md'), note('UriShared', 'Shared via file URI.'));
      writeFileSync(join(root, 'notes/dot-shared.md'), note('DotShared', 'Shared via ./ path.'));
      writeFileSync(join(root, 'notes/withheld-shared.md'), note('WithheldShared', 'Shared with private page.'));
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'seed');
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');

      const ctx = { engine, sourceId: 'default', remote: false, config: { engine: databaseUrl ? 'postgres' : 'pglite', embedding_disabled: true } as never, dryRun: false, logger } as OperationContext;
      const idOf = async (slug: string) => Number((await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.page.id);

      await seedHold(engine, { path: 'notes/noop-file.md', slug: 'notes/noop-file', pageId: await idOf('notes/noop-file'), code: 'worktree_dirty' });
      await engine.setConfig('sync.write_through', 'false');
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/noop-file', source_id: 'default', force: true, request_id: randomUUID() } });
      await engine.setConfig('sync.write_through', 'true');
      const repeat = await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/noop-file', source_id: 'default', force: true, request_id: randomUUID() } });
      expect(repeat.noop).toBe(true);
      expect(existsSync(join(root, 'notes/noop-file.md'))).toBe(true);
      expect((await holdRows(engine)).some(r => r.path === 'notes/noop-file.md')).toBe(true);

      git(root, 'rm', '-q', 'notes/uri-shared.md', 'notes/dot-shared.md');
      git(root, 'commit', '-qm', 'remove shared files');
      const uriClaim = pathToFileURL(join(root, 'notes/uri-shared.md')).href;
      await coordinated(engine, 'default', "INSERT INTO pages(source_id, slug, type, title, compiled_truth, source_path, source_uri, content_hash) VALUES('default', 'notes/uri-survivor', 'concept', 'UriSurvivor', 'Body.', NULL, $1, 'h-us'), ('default', 'notes/dot-survivor', 'concept', 'DotSurvivor', 'Body.', './notes/dot-shared.md', NULL, 'h-ds')", [uriClaim]);
      const uriId = await idOf('notes/uri-shared');
      const dotId = await idOf('notes/dot-shared');
      await seedHold(engine, { path: 'notes/uri-shared.md', slug: 'notes/uri-shared', pageId: uriId, code: 'worktree_dirty' });
      await seedHold(engine, { path: 'notes/dot-shared.md', slug: 'notes/dot-shared', pageId: dotId, code: 'worktree_dirty' });

      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/uri-shared', source_id: 'default', force: true, purge: true, request_id: randomUUID() } });
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/dot-shared', source_id: 'default', force: true, purge: true, request_id: randomUUID() } });
      expect((await holdRows(engine)).filter(r => r.path === 'notes/uri-shared.md' || r.path === 'notes/dot-shared.md').map(r => r.path).sort())
        .toEqual(['notes/dot-shared.md', 'notes/uri-shared.md']);
      expect(await settledDeletionHolds(engine, 'default', [
        { path: 'notes/uri-shared.md', source_path: 'notes/uri-shared.md', page_id: uriId, slug: 'notes/uri-shared' },
        { path: 'notes/dot-shared.md', source_path: 'notes/dot-shared.md', page_id: dotId, slug: 'notes/dot-shared' },
      ], { root, slugMode: 'source-root' })).toEqual([]);

      await seedHold(engine, { path: 'notes/unmounted.md', slug: 'notes/unmounted', pageId: await idOf('notes/unmounted'), code: 'worktree_dirty' });
      const movedRoot = root + '-moved-' + randomUUID().slice(0, 6);
      await engine.setConfig('sync.write_through', 'false');
      renameSync(root, movedRoot);
      try {
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/unmounted', source_id: 'default', force: true, request_id: randomUUID() } });
      } finally {
        renameSync(movedRoot, root);
        await engine.setConfig('sync.write_through', 'true');
      }
      expect((await holdRows(engine)).some(r => r.path === 'notes/unmounted.md')).toBe(true);

      // 4. Empty mountpoint (directory exists with NO .git, simulating an unmounted volume) must also fail closed.
      const emptyMountRoot = root + '-moved2-' + randomUUID().slice(0, 6);
      await engine.setConfig('sync.write_through', 'false');
      renameSync(root, emptyMountRoot);
      mkdirSync(root, { recursive: true });
      try {
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/unmounted', source_id: 'default', force: true, purge: true, request_id: randomUUID() } });
      } finally {
        rmSync(root, { recursive: true, force: true });
        renameSync(emptyMountRoot, root);
        await engine.setConfig('sync.write_through', 'true');
      }
      expect((await holdRows(engine)).some(r => r.path === 'notes/unmounted.md')).toBe(true);

      // 5. withheld_source_path claimant (including embedded ./ spelling) keeps hold across delete_page, settledDeletionHolds, and unblockSync.
      git(root, 'rm', '-q', 'notes/withheld-shared.md');
      git(root, 'commit', '-qm', 'remove withheld-shared');
      await coordinated(engine, 'default', "INSERT INTO pages(source_id, slug, type, title, compiled_truth, source_path, source_uri, withheld_source_path, content_hash) VALUES('default', 'notes/private-owner', 'concept', 'PrivateOwner', 'Private.', NULL, NULL, 'notes/./withheld-shared.md', 'h-priv')");
      const whId = await idOf('notes/withheld-shared');
      await seedHold(engine, { path: 'notes/withheld-shared.md', slug: 'notes/withheld-shared', pageId: whId, code: 'worktree_dirty' });
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/withheld-shared', source_id: 'default', force: true, purge: true, request_id: randomUUID() } });
      expect((await holdRows(engine)).some(r => r.path === 'notes/withheld-shared.md')).toBe(true);
      expect(await settledDeletionHolds(engine, 'default', [{ path: 'notes/withheld-shared.md', source_path: 'notes/withheld-shared.md', page_id: whId, slug: 'notes/withheld-shared' }], { root, slugMode: 'source-root' })).toEqual([]);
      const unblockCheck = await unblockSync(engine, 'default', { apply: false });
      expect(unblockCheck.applied.some(a => a.path === 'notes/withheld-shared.md')).toBe(false);

      // 6. File restored on disk before settledDeletionHolds runs must keep its hold.
      writeFileSync(join(root, 'notes/reappeared.md'), note('Reappeared', 'Restored before stamp.'));
      expect(await settledDeletionHolds(engine, 'default', [{ path: 'notes/reappeared.md', source_path: 'notes/reappeared.md', page_id: 999999, slug: 'notes/reappeared' }], { root, slugMode: 'source-root' })).toEqual([]);
      await settleManagedGitEffects(engine);
    }, { databaseUrl, setup: ({ root }) => { git(root, 'init', '-q'); } }), 180_000);

    test('Pass 2 hardening: non-Markdown ghost validate refuses HEAD restore and retirement never clears unrelated <slug>.md hold', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'scripts'), { recursive: true });
      mkdirSync(join(root, 'notes'), { recursive: true });
      for (let i = 1; i <= 4; i++) writeFileSync(join(root, 'notes/base-' + i + '.md'), note('Base ' + i, 'Body ' + i + '.'));
      writeFileSync(join(root, 'scripts/tool.ts'), 'export const tool = 1;\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'seed');
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await importCodeFile(engine, 'scripts/tool.ts', 'export const tool = 1;\n', { noEmbed: true, sourceId: 'default' });
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const toolSlug = slugifyCodePath('scripts/tool.ts');
      // Also commit a Markdown file at <toolSlug>.md so HEAD holds it, remove it only from working tree, and seed a hold on it.
      writeFileSync(join(root, toolSlug + '.md'), note('Shadow Md', 'Unrelated markdown file at slug path.'));
      git(root, 'add', toolSlug + '.md');
      git(root, 'commit', '-qm', 'add unrelated slug md');
      const headWithTool = git(root, 'rev-parse', 'HEAD');
      await coordinated(engine, 'default', "UPDATE pages SET updated_at = now() - interval '1 hour' WHERE source_id='default'");
      git(root, 'rm', '-q', 'scripts/tool.ts');
      git(root, 'commit', '-qm', 'delete tool.ts', '--date=' + new Date(Date.now() + 2000).toISOString());
      // Remove <toolSlug>.md from working tree only (still in HEAD!) and seed a hold on it.
      unlinkSync(join(root, toolSlug + '.md'));
      const toolSnap = (await engine.readPageSnapshot(toolSlug, { sourceId: 'default' }))!;
      await seedHold(engine, { path: toolSlug + '.md', slug: toolSlug, pageId: Number(toolSnap.page.id), code: 'worktree_dirty' });
      await seedHold(engine, { path: 'scripts/tool.ts', slug: toolSlug, pageId: Number(toolSnap.page.id), code: 'worktree_dirty' });

      // 1. Prepare non-Markdown retirement, then restore scripts/tool.ts in HEAD only (working copy still absent): validate() must refuse!
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const owner = { host_id: binding.owner_host_id!, worktree_id: binding.worktree_id, owner_epoch: String(binding.owner_epoch), source_incarnation: binding.source_incarnation };
      const ghost = { source_id: 'default', slug: toolSlug, path: 'scripts/tool.ts', revision: toolSnap.revision, page_id: Number(toolSnap.page.id) };
      const prepared = await withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () => {
        const auth = (await maintenancePreflight(engine, 'default'))!;
        return prepareGhostPageRetirement(engine, {
          id: randomUUID(), request_id: randomUUID(), source_id: 'default', source_incarnation: binding.source_incarnation,
          operation: 'managed_maintenance_retire_ghost_page', slug: toolSlug, page_id: Number(toolSnap.page.id),
          worktree_id: binding.worktree_id, authority: auth.writer,
          intent: { kind: 'managed_maintenance_retire_ghost_page', expected_revision: toolSnap.revision, ghost, owner },
        } as never, { engine: databaseUrl ? 'postgres' : 'pglite' } as never);
      });
      const headBeforeRestore = git(root, 'rev-parse', 'HEAD');
      git(root, 'checkout', headWithTool, '--', 'scripts/tool.ts');
      git(root, 'commit', '-qm', 'restore tool.ts in HEAD', '--date=' + new Date(Date.now() + 4000).toISOString());
      unlinkSync(join(root, 'scripts/tool.ts'));
      await expect(prepared.validate!(engine)).rejects.toThrow(/Ghost retirement refused \(ghost_worktree_only\)/);

      // 2. Delete scripts/tool.ts again in HEAD, retire the non-Markdown ghost: scripts/tool.ts hold clears, but <toolSlug>.md hold (still in HEAD) MUST stay!
      git(root, 'rm', '-q', '--cached', 'scripts/tool.ts');
      git(root, 'commit', '-qm', 'delete tool.ts again', '--date=' + new Date(Date.now() + 6000).toISOString());
      const scope = await resolveRepairScope(engine, 'default');
      const runGhost = async (opts: Record<string, unknown> & { expect?: string }) =>
        withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () =>
          (await repairRunner(engine, { apply: opts.expect !== undefined, logger })).run('ghost-pages', scope, { explicit: true, sourceFlag: 'default', ...opts }));
      const preview = await runGhost({});
      expect(preview.affected).toBe(1);
      const applied = await runGhost({ expect: preview.preview_hash!, yes: true });
      expect(applied.outcomes).toEqual({ soft_deleted: 1 });
      const remaining = (await holdRows(engine)).map(r => r.path);
      expect(remaining).toContain(toolSlug + '.md');
      expect(remaining).not.toContain('scripts/tool.ts');
      void headBeforeRestore;
      await settleManagedGitEffects(engine);
    }, { databaseUrl, setup: ({ root }) => { git(root, 'init', '-q'); } }), 180_000);
  });
}

test('Bug 3c: repo-less brain delete_page --force and --purge succeed cleanly with zero phantom sync-hold-summary rows', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-repoless-11057-'));
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine();
      try {
        await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
        const ctx = { engine, sourceId: 'default', remote: false, config: { engine: 'pglite', embedding_disabled: true } as never, dryRun: false, logger } as OperationContext;
        await withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () => {
          await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/repoless-soft', content: note('Soft', 'Body.'), request_id: randomUUID() } });
          await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/repoless-purge', content: note('Purge', 'Body.'), request_id: randomUUID() } });
          const soft = await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/repoless-soft', force: true, request_id: randomUUID() } });
          expect(soft.status).toBe('soft_deleted');
          const purged = await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/repoless-purge', force: true, purge: true, request_id: randomUUID() } });
          expect(purged.status).toBe('purged');
        });
        expect(await holdRows(engine)).toEqual([]);
        expect(await holdSummary(engine)).toBeNull();
      } finally {
        await disposePersistenceConsumer(engine);
        await close();
      }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);
