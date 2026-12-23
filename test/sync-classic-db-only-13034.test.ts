/**
 * Regression tests for #13034: classic (unmanaged) incremental and full sync must
 * respect `storage.db_only` in `gbrain.yml` on all delete paths, matching managed
 * sync (#7324 / #8007 / #8015).
 *
 * Covers:
 *   1. Classic incremental sync after `gbrain git commit-push --untrack` and `git rm`
 *      preserves `storage.db_only` pages (and their DB-only rows through purge) while
 *      advancing the bookmark cleanly.
 *   2. Classic incremental `--working-tree` sync filters `storage.db_only` paths BEFORE
 *      the working-tree delete cap / mass-delete valve so kept pages never trip the brake
 *      or block genuine non-`db_only` deletions (and `--dry-run` agrees).
 *   3. Classic full sync (`reconcileFullSyncDeletes`) preserves `storage.db_only` pages
 *      without tripping the full-sync mass-delete valve or re-exporting them, even when
 *      `GBRAIN_ALLOW_MASS_RECONCILE=1`.
 *   4. Frontmatter-overridden slugs under `storage.db_only` (file path outside `db_only`,
 *      stored DB slug inside `db_only`) are preserved in incremental committed sync,
 *      `--working-tree` sync (pre-valve), `runDeletesPhase` defense-in-depth, and full sync.
 *   5. Invalid / unreadable / ambiguous `gbrain.yml` ('unknown') fails closed in both
 *      incremental and full sync, emitting the distinct invalid-config diagnostic and
 *      `storage_invalid_kept` count rather than claiming paths are declared `db_only`,
 *      and recovering once `gbrain.yml` is fixed.
 *   6. Scoped / monorepo `gbrain.yml` root resolution (aligned with `gitignore.ts`):
 *      - `source-root` subdir source with `gbrain.yml` at git root (`notes/meetings/`)
 *      - `source-root` sibling isolation (repo-root `other/meetings/` or `meetings/` does
 *        not match `notes/meetings/`)
 *      - `source-root` subdir source with `gbrain.yml` at scope root (`meetings/`)
 *      - `git-root` (`--src-subpath`) source with `gbrain.yml` at git root
 *      - Monorepo invalid `gbrain.yml` at git root fails closed
 *   7. Controls: undeclared folders genuinely deleted/untracked still soft-delete normally,
 *      and `sync_brain` with `ctx.remote = true` (stdio MCP boundary) preserves `db_only`
 *      and fails closed on invalid `gbrain.yml`.
 *
 * Runs on PGLite, and on Postgres when DATABASE_URL is set (and via
 * test/e2e/sync-classic-db-only-13034-postgres.test.ts). Synthetic fixtures only.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { manageGitignoreAtGitRoot } from '../src/commands/sync/gitignore.ts';
import { runDeletesPhase } from '../src/commands/sync/deletes.ts';
import { createSyncRun, type SyncPlan } from '../src/commands/sync/sync-run.ts';
import { commitAndPush } from '../src/core/git/commit-push.ts';
import { operationsByName } from '../src/core/operations.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { classicDbOnlyVerdict } from '../src/commands/sync/db-only.ts';
import { derivedFileTarget, writeDreamPageFile } from '../src/core/cycle/derived-write-through.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { protectedDbOnlySlugCollisionOwner } from '../src/core/import-identity.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { readersAllow } from '../src/core/access/principals.ts';
import { PAGE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { isImportDbOnlySlug } from '../src/core/persistence/source-storage.ts';
import { writeLabelFile } from '../src/core/repair/label-write.ts';
import { hasUnresolvedDbOnlyDeclaration, loadStorageConfig, storageWriteVerdict } from '../src/core/storage-config.ts';
import { runImport } from '../src/commands/import.ts';
import { createSyncBaselineCommit } from '../src/core/sync-git.ts';
import { ownerRepairFile } from '../src/core/trust/page-handlers.ts';
import { missingRecordedFilesEntry } from '../src/commands/doctor/checks/missing-recorded-files.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { absentRecordedFile, assertRestoreOrigin } from '../src/core/persistence/detached-pages.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { createProgress } from '../src/core/progress.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const isNonRootPosix = process.platform !== 'win32' && (process.getuid?.() ?? 1) !== 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitAll(cwd: string, msg: string): string {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

function writeMd(root: string, rel: string, title: string, extraFrontmatter = '', body?: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  const fm = extraFrontmatter ? `${extraFrontmatter.trim()}\n` : '';
  writeFileSync(full, `---\ntype: note\ntitle: ${title}\n${fm}---\n\n${body ?? `Synthetic note for ${title}.`}\n`);
}

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const chunks: string[] = [];
  const errSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    chunks.push(args.map(String).join(' '));
  });
  const writeSpy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write);
  try {
    const result = await fn();
    return { result, stderr: chunks.join('\n') };
  } finally {
    errSpy.mockRestore();
    writeSpy.mockRestore();
  }
}

async function liveSlugs(engine: BrainEngine, sourceId: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug`,
    [sourceId],
  );
  return rows.map(r => r.slug);
}

for (const backend of testBackends()) {
  describe(`[${backend}] #13034 classic sync respects storage.db_only on delete paths`, () => {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
    let engine: BrainEngine;
    let isolatedDatabaseUrl: string | undefined;
    let closeEngine: () => Promise<void>;
    let workDir: string;
    let seq = 0;

    beforeAll(async () => {
      workDir = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-13034-${backend}-`)));
      if (databaseUrl) {
        const handle = await isolatedPersistencePostgres(databaseUrl);
        engine = handle.engine;
        isolatedDatabaseUrl = handle.databaseUrl;
        closeEngine = handle.close;
      } else {
        const handle = await isolatedSharedSkillsEngine();
        engine = handle.engine;
        closeEngine = handle.close;
      }
    }, 90_000);

    afterAll(async () => {
      if (closeEngine) await closeEngine();
      if (workDir) rmSync(workDir, { recursive: true, force: true });
    }, 60_000);

    async function makeClassicSource(prefix: string, subdir?: string): Promise<{ sourceId: string; repo: string; scopeDir: string; home: string }> {
      const id = `${prefix}-${++seq}`;
      const home = join(workDir, `home-${id}`);
      const repo = join(workDir, `repo-${id}`);
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      git(repo, 'init', '-q');
      git(repo, 'config', 'user.name', 'Example');
      git(repo, 'config', 'user.email', 'example@example.invalid');
      const scopeDir = subdir ? join(repo, subdir) : repo;
      mkdirSync(scopeDir, { recursive: true });
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`,
        [id, scopeDir],
      );
      return { sourceId: id, repo, scopeDir, home };
    }

    function runClassicSync(
      home: string,
      opts: Parameters<typeof performSync>[1],
      extraEnv: Record<string, string | undefined> = {},
    ) {
      return withEnv({ GBRAIN_HOME: home, ...extraEnv }, () =>
        performSync(engine, { noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...opts }),
      );
    }

    async function seedOverriddenRow(sourceId: string, slug: string, sourcePath: string, title: string): Promise<void> {
      await engine.putPage(slug, {
        type: 'note',
        title,
        compiled_truth: `Synthetic body for ${slug}.`,
        timeline: '',
        frontmatter: { type: 'note', title, slug },
      }, { sourceId });
      await engine.executeRaw(
        `UPDATE pages SET source_path = $1 WHERE source_id = $2 AND slug = $3`,
        [sourcePath, sourceId, slug],
      );
    }

    test('incremental sync after git commit-push --untrack and git rm keeps db_only pages and DB-only rows through purge', async () => {
      const { sourceId, repo, home } = await makeClassicSource('untrack');
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      writeMd(repo, 'people/bob-example.md', 'Bob Example');
      writeMd(repo, 'meetings/m1.md', 'Meeting 1');
      writeMd(repo, 'meetings/m2.md', 'Meeting 2');
      writeMd(repo, 'meetings/m3.md', 'Meeting 3');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - people/\n');
      commitAll(repo, 'seed');

      const initial = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(initial.status).toBe('first_sync');
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meetings/m1', 'meetings/m2', 'meetings/m3', 'people/alice-example', 'people/bob-example',
      ]);

      // Attach a DB-only version row on meetings/m1 to verify survival past retention purge.
      const m1Page = await engine.getPage('meetings/m1', { sourceId });
      expect(m1Page).not.toBeNull();
      await engine.executeRaw(
        `INSERT INTO page_versions (page_id, compiled_truth) VALUES ($1, 'db-only snapshot')`,
        [m1Page!.id],
      );

      // Declare meetings/ as db_only, run gitignore helper, commit, then untrack via commitAndPush --untrack.
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - people/\n  db_only:\n    - meetings/\n');
      manageGitignoreAtGitRoot(repo, engine.kind);
      commitAll(repo, 'declare meetings db_only');
      expect((await runClassicSync(home, { repoPath: repo, sourceId })).status).toBe('up_to_date');

      const untrackRes = commitAndPush({
        repo,
        cwd: repo,
        paths: ['meetings'],
        message: 'untrack meetings',
        untrack: true,
      });
      expect(untrackRes.committed).toBeTruthy();
      expect(existsSync(join(repo, 'meetings/m1.md'))).toBe(true);
      expect(git(repo, 'ls-files', 'meetings')).toBe('');

      // Incremental classic sync must keep every meetings/* page and advance the bookmark cleanly.
      const { result: inc, stderr: incErr } = await captureStderr(() =>
        runClassicSync(home, { repoPath: repo, sourceId }),
      );
      expect(inc.status).toBe('up_to_date');
      expect(inc.deleted).toBe(0);
      expect(inc.storage_invalid_kept).toBeUndefined();
      expect(incErr).toContain('storage.db_only');
      expect(incErr).not.toContain('storage section is invalid');
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meetings/m1', 'meetings/m2', 'meetings/m3', 'people/alice-example', 'people/bob-example',
      ]);

      // Follow-up sync is up_to_date (bookmark reached HEAD).
      expect((await runClassicSync(home, { repoPath: repo, sourceId })).status).toBe('up_to_date');

      // Removing a db_only file from disk too + genuine git rm of a tracked page:
      // db_only stays live, tracked page soft-deletes.
      unlinkSync(join(repo, 'meetings/m3.md'));
      git(repo, 'rm', '-q', 'people/bob-example.md');
      commitAll(repo, 'remove tracked bob-example');

      const mixed = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(mixed.status).toBe('synced');
      expect(mixed.deleted).toBe(1);
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meetings/m1', 'meetings/m2', 'meetings/m3', 'people/alice-example',
      ]);

      // Purging deleted pages removes only bob-example; meetings/m1 and its DB-only version survive.
      await engine.purgeDeletedPages(0);
      expect(await engine.getPage('meetings/m1', { sourceId })).not.toBeNull();
      const versions = await engine.executeRaw<{ c: number }>(
        `SELECT count(*)::int AS c FROM page_versions WHERE page_id = $1 AND compiled_truth = 'db-only snapshot'`,
        [m1Page!.id],
      );
      expect(Number(versions[0]?.c ?? 0)).toBe(1);
    }, 90_000);

    test('working-tree sync filters db_only paths before the delete cap/valve and dry-run agrees', async () => {
      const { sourceId, repo, home } = await makeClassicSource('wt-valve');
      for (let i = 1; i <= 12; i++) writeMd(repo, `meetings/m${i}.md`, `Meeting ${i}`);
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      writeMd(repo, 'people/bob-example.md', 'Bob Example');
      writeMd(repo, 'people/charlie-example.md', 'Charlie Example');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      commitAll(repo, 'seed 15 pages');

      await runClassicSync(home, { repoPath: repo, sourceId });
      manageGitignoreAtGitRoot(repo, engine.kind);
      commitAll(repo, 'add gitignore for meetings');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.setConfig(`sync.max_deletes.source.${sourceId}`, '2');

      // Stage untrack of all 12 meetings/ pages (80% of 15, well above max_deletes=2 AND 50% valve)
      // plus 1 genuine uncommitted deletion of people/charlie-example.md.
      git(repo, 'rm', '-r', '-q', '--cached', 'meetings');
      unlinkSync(join(repo, 'people/charlie-example.md'));

      // Dry run reports only the 1 genuine deletion, not 13.
      const dry = await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true, dryRun: true });
      expect(dry.status).toBe('dry_run');
      expect(dry.deleted).toBe(1);

      // Real working-tree sync does NOT trip the delete cap or 50% valve:
      // all 12 meetings/* stay live, people/charlie-example soft-deletes.
      const { result, stderr } = await captureStderr(() =>
        runClassicSync(home, { repoPath: repo, sourceId, workingTree: true }),
      );
      expect(stderr).not.toContain('refusing to delete');
      expect(result.deleted).toBe(1);
      const live = await liveSlugs(engine, sourceId);
      expect(live).toContain('meetings/m1');
      expect(live).toContain('meetings/m12');
      expect(live).toContain('people/alice-example');
      expect(live).toContain('people/bob-example');
      expect(live).not.toContain('people/charlie-example');
      expect(live.length).toBe(14);

      // Denominator parity: when 20 db_only + 10 tracked pages disappear together in the working tree,
      // excluding db_only from filtered.deleted must also exclude them from pageCount so the 50% valve still trips.
      {
        const { sourceId: sid2, repo: repo2, home: home2 } = await makeClassicSource('wt-valve-denom');
        for (let i = 1; i <= 20; i++) writeMd(repo2, `meetings/m${i}.md`, `Meeting ${i}`);
        for (let i = 1; i <= 10; i++) writeMd(repo2, `people/p${i}.md`, `Person ${i}`);
        writeFileSync(join(repo2, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        commitAll(repo2, 'seed 20 db_only + 10 tracked');
        await runClassicSync(home2, { repoPath: repo2, sourceId: sid2 });

        rmSync(join(repo2, 'meetings'), { recursive: true, force: true });
        rmSync(join(repo2, 'people'), { recursive: true, force: true });
        const { result: tripped, stderr: trippedErr } = await captureStderr(() =>
          runClassicSync(home2, { repoPath: repo2, sourceId: sid2, workingTree: true }),
        );
        expect(tripped.deleted).toBe(0);
        expect(trippedErr).toContain('refusing to delete');
        expect(await liveSlugs(engine, sid2)).toHaveLength(30);
      }
    }, 90_000);

    test('full sync (reconcileFullSyncDeletes) preserves db_only pages without tripping valve or re-exporting', async () => {
      const { sourceId, repo, home } = await makeClassicSource('full-sync');
      // 25 db_only pages + 5 tracked pages -> db_only > 50% of 30 (> MASS_RECONCILE_MIN_PAGES=20)
      for (let i = 1; i <= 25; i++) writeMd(repo, `meetings/m${String(i).padStart(2, '0')}.md`, `Meeting ${i}`);
      for (let i = 1; i <= 5; i++) writeMd(repo, `people/p${i}.md`, `Person ${i}`);
      commitAll(repo, 'seed 30 pages');
      await runClassicSync(home, { repoPath: repo, sourceId });

      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      manageGitignoreAtGitRoot(repo, engine.kind);
      git(repo, 'rm', '-r', '-q', '--cached', 'meetings');
      unlinkSync(join(repo, 'meetings/m01.md')); // gone from disk too
      git(repo, 'rm', '-q', 'people/p5.md');     // genuine tracked deletion
      commitAll(repo, 'untrack meetings and delete p5');

      // Even with GBRAIN_ALLOW_MASS_RECONCILE=1, db_only pages must survive full reconcile.
      const { result, stderr } = await captureStderr(() =>
        runClassicSync(home, { repoPath: repo, sourceId, full: true }, { GBRAIN_ALLOW_MASS_RECONCILE: '1' }),
      );
      expect(result.status).toBe('first_sync');
      expect(result.deleted).toBe(1);
      expect(result.storage_invalid_kept).toBeUndefined();
      expect(stderr).toContain('storage.db_only');
      expect(stderr).not.toContain('refusing to reconcile-delete');
      expect(stderr).not.toContain('never committed to git');
      expect(existsSync(join(repo, 'meetings/m01.md'))).toBe(false); // not wrongly re-exported

      const live = await liveSlugs(engine, sourceId);
      expect(live.length).toBe(29);
      expect(live).toContain('meetings/m01');
      expect(live).toContain('meetings/m25');
      expect(live).not.toContain('people/p5');
    }, 90_000);

    test('frontmatter-overridden slugs under storage.db_only are preserved across incremental, working-tree, deletes defense-in-depth, and full sync', async () => {
      const { sourceId, repo, home } = await makeClassicSource('fm-slug');
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      writeMd(repo, 'people/gone-example.md', 'Gone Example');
      // Non-ASCII filename (empty path slug) imports directly via frontmatter slug:
      writeMd(repo, '🌟.md', 'Star Standup', 'slug: meetings/standup');
      // Legacy/pre-existing overridden source_path rows (file under inbox/, stored DB slug under meetings/):
      writeMd(repo, 'inbox/raw-retro.md', 'Retro Raw');
      writeMd(repo, 'inbox/raw-planning.md', 'Planning Raw');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      commitAll(repo, 'seed frontmatter-overridden db_only slugs');

      await runClassicSync(home, { repoPath: repo, sourceId });
      // Rebind inbox/raw-retro.md and inbox/raw-planning.md to frontmatter-overridden db_only slugs (pre-gate legacy shape).
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1 AND slug IN ('inbox/raw-retro', 'inbox/raw-planning')`, [sourceId]);
      await seedOverriddenRow(sourceId, 'meetings/retro', 'inbox/raw-retro.md', 'Retro Raw');
      await seedOverriddenRow(sourceId, 'meetings/planning', 'inbox/raw-planning.md', 'Planning Raw');

      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meetings/planning', 'meetings/retro', 'meetings/standup', 'people/alice-example', 'people/gone-example',
      ]);

      // 1) Working-tree removal with max_deletes=1: 2 frontmatter-overridden db_only files + 1 genuine delete.
      await engine.setConfig(`sync.max_deletes.source.${sourceId}`, '1');
      unlinkSync(join(repo, '🌟.md'));
      unlinkSync(join(repo, 'inbox/raw-retro.md'));
      unlinkSync(join(repo, 'people/gone-example.md'));
      const wt = await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
      expect(wt.deleted).toBe(1);
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meetings/planning', 'meetings/retro', 'meetings/standup', 'people/alice-example',
      ]);

      // Commit the genuine deletion first so the next commit isolates ONLY frontmatter-overridden db_only removals.
      git(repo, 'rm', '-q', 'people/gone-example.md');
      git(repo, 'commit', '-qm', 'commit genuine deletion');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // 2) Committed git rm of ONLY frontmatter-overridden db_only files: incremental sync keeps all 3 and returns up_to_date / deleted 0.
      git(repo, 'rm', '-q', '🌟.md', 'inbox/raw-retro.md', 'inbox/raw-planning.md');
      commitAll(repo, 'remove overridden files');
      const inc = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(inc.status).toBe('up_to_date');
      expect(inc.deleted).toBe(0);
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meetings/planning', 'meetings/retro', 'meetings/standup', 'people/alice-example',
      ]);

      // 3) Full sync reconcile keeps all 3 frontmatter-overridden db_only slugs.
      const full = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(full.deleted).toBe(0);
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meetings/planning', 'meetings/retro', 'meetings/standup', 'people/alice-example',
      ]);

      // 4) Defense-in-depth: runDeletesPhase invoked directly (bypassing preflight) still checks resolved DB slugs!
      const head = git(repo, 'rev-parse', 'HEAD');
      const run = createSyncRun(engine, {
        ckptPaths: { op: 'sync', fingerprint: head },
        onProgress: undefined,
        completedPaths: [],
        checkpointEvery: 50,
        swept: 0,
      });
      const directPlan = {
        opts: { sourceId, noPull: true, noEmbed: true, noExtract: true },
        company: null,
        filtered: { added: [], modified: [], deleted: ['inbox/raw-retro.md'], renamed: [] },
        lastCommit: head,
        pin: head,
        dbOnlyScope: { gitContextRoot: repo, syncScopeRoot: repo, slugRootMode: 'git-root' as const },
      } as unknown as SyncPlan;
      await runDeletesPhase(run, directPlan, createProgress({ mode: 'quiet' }));
      expect(await engine.getPage('meetings/retro', { sourceId })).not.toBeNull();
    }, 90_000);

    test('invalid gbrain.yml (overlap, unresolved syntax, ignored supabase_only) fails closed with distinct #8007 diagnostic', async () => {
      const cases = [
        {
          name: 'overlapping tiers',
          yml: 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n',
          expectedKept: ['meetings/m1', 'people/alice-example', 'people/control'],
          expectedInvalidCount: 2,
          expectedDeleted: 0,
        },
        {
          name: 'multiline split flow list',
          yml: 'storage:\n  db_only: [meetings/,\n    archive/]\n',
          expectedKept: ['meetings/m1', 'people/alice-example', 'people/control'],
          expectedInvalidCount: 2,
          expectedDeleted: 0,
        },
        {
          name: 'ignored deprecated supabase_only next to canonical db_only (#8015)',
          yml: 'storage:\n  db_only: [archive/]\n  supabase_only:\n    - meetings/\n',
          expectedKept: ['archive/a1', 'meetings/m1', 'people/alice-example'],
          expectedInvalidCount: 1,
          expectedDeleted: 1,
          includeArchive: true,
        },
      ];

      for (const c of cases) {
        const { sourceId, repo, home } = await makeClassicSource('invalid-yml');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        writeMd(repo, 'people/control.md', 'Control');
        writeMd(repo, 'meetings/m1.md', 'Meeting 1');
        if (c.includeArchive) writeMd(repo, 'archive/a1.md', 'Archive 1');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), c.yml);
        writeFileSync(join(repo, '.gitignore'), '/meetings/\n' + (c.includeArchive ? '/archive/\n' : ''));
        git(repo, 'rm', '-r', '-q', '--cached', 'meetings');
        if (c.includeArchive) git(repo, 'rm', '-r', '-q', '--cached', 'archive');
        git(repo, 'rm', '-q', 'people/control.md');
        commitAll(repo, `untrack with ${c.name}`);

        // Incremental sync fails closed with distinct invalid-config diagnostic (never falsely claiming db_only for unknown).
        const { result: inc, stderr: incErr } = await captureStderr(() =>
          runClassicSync(home, { repoPath: repo, sourceId }),
        );
        expect(inc.deleted).toBe(c.expectedDeleted);
        expect(inc.storage_invalid_kept).toBe(c.expectedInvalidCount);
        expect(incErr).toContain("gbrain.yml's storage section is invalid or ambiguous about db_only");
        expect(incErr).toContain('gbrain storage status');
        if (!c.includeArchive) {
          expect(incErr).not.toContain('under a storage.db_only folder that gbrain.yml declares');
        }
        expect(await liveSlugs(engine, sourceId)).toEqual(c.expectedKept);

        // Full sync also fails closed with distinct invalid-config diagnostic and storage_invalid_kept.
        const { result: full, stderr: fullErr } = await captureStderr(() =>
          runClassicSync(home, { repoPath: repo, sourceId, full: true }),
        );
        expect(full.deleted).toBe(0);
        expect(full.storage_invalid_kept).toBe(c.expectedInvalidCount);
        expect(fullErr).toContain("gbrain.yml's storage section is invalid or ambiguous about db_only");
        expect(await liveSlugs(engine, sourceId)).toEqual(c.expectedKept);

        // Fixing gbrain.yml restores normal reconciliation on full sync: db_only kept, control deleted.
        writeFileSync(join(repo, 'gbrain.yml'), c.includeArchive
          ? 'storage:\n  db_only: [archive/, meetings/]\n'
          : 'storage:\n  db_only: [meetings/]\n');
        commitAll(repo, 'fix gbrain.yml');
        const fixed = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(fixed.storage_invalid_kept).toBeUndefined();
        expect(await liveSlugs(engine, sourceId)).toEqual(
          c.includeArchive ? ['archive/a1', 'meetings/m1', 'people/alice-example'] : ['meetings/m1', 'people/alice-example'],
        );
      }
    }, 120_000);

    (isNonRootPosix ? test : test.skip)('unreadable gbrain.yml (chmod 000) fails closed with invalid-config diagnostic', async () => {
      const { sourceId, repo, home } = await makeClassicSource('unreadable-yml');
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      writeMd(repo, 'meetings/m1.md', 'Meeting 1');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      commitAll(repo, 'seed');
      await runClassicSync(home, { repoPath: repo, sourceId });

      git(repo, 'rm', '-q', 'people/alice-example.md');
      commitAll(repo, 'remove alice-example');
      const ymlPath = join(repo, 'gbrain.yml');
      chmodSync(ymlPath, 0o000);
      try {
        const { result: inc, stderr: incErr } = await captureStderr(() =>
          runClassicSync(home, { repoPath: repo, sourceId }),
        );
        expect(inc.deleted).toBe(0);
        expect(inc.storage_invalid_kept).toBe(1);
        expect(incErr).toContain("gbrain.yml's storage section is invalid or ambiguous about db_only");
        expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/m1', 'people/alice-example']);

        const { result: full, stderr: fullErr } = await captureStderr(() =>
          runClassicSync(home, { repoPath: repo, sourceId, full: true }),
        );
        expect(full.deleted).toBe(0);
        expect(full.storage_invalid_kept).toBe(1);
        expect(fullErr).toContain("gbrain.yml's storage section is invalid or ambiguous about db_only");
        expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/m1', 'people/alice-example']);
      } finally {
        chmodSync(ymlPath, 0o644);
      }
    }, 90_000);

    test('monorepo source-root and git-root gbrain.yml resolution aligns with gitignore.ts and isolates siblings', async () => {
      // 1) source-root subdir (/repo/notes) with gbrain.yml at git root (/repo/gbrain.yml, where gitignore.ts reads it!)
      {
        const { sourceId, repo, scopeDir, home } = await makeClassicSource('mono-srcroot-gitcfg', 'notes');
        writeMd(scopeDir, 'people/alice-example.md', 'Alice Example');
        writeMd(scopeDir, 'people/gone-example.md', 'Gone Example');
        writeMd(scopeDir, 'meetings/m1.md', 'Meeting 1');
        writeMd(scopeDir, 'inbox/raw.md', 'Overridden');
        commitAll(repo, 'seed monorepo source-root');

        await runClassicSync(home, { repoPath: scopeDir, sourceId });
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1 AND slug = 'inbox/raw'`, [sourceId]);
        await seedOverriddenRow(sourceId, 'meetings/custom', 'inbox/raw.md', 'Overridden');
        expect(await liveSlugs(engine, sourceId)).toEqual([
          'meetings/custom', 'meetings/m1', 'people/alice-example', 'people/gone-example',
        ]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - notes/meetings/\n');
        manageGitignoreAtGitRoot(scopeDir, engine.kind);
        git(repo, 'rm', '-r', '-q', '--cached', 'notes/meetings');
        git(repo, 'rm', '-q', 'notes/inbox/raw.md', 'notes/people/gone-example.md');
        commitAll(repo, 'declare db_only, untrack notes/meetings, remove gone');

        const inc = await runClassicSync(home, { repoPath: scopeDir, sourceId });
        expect(inc.deleted).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual([
          'meetings/custom', 'meetings/m1', 'people/alice-example',
        ]);

        const full = await runClassicSync(home, { repoPath: scopeDir, sourceId, full: true });
        expect(full.deleted).toBe(0);
        expect(await liveSlugs(engine, sourceId)).toEqual([
          'meetings/custom', 'meetings/m1', 'people/alice-example',
        ]);
      }

      // 2) Sibling isolation: git-root gbrain.yml declares top-level meetings/ and other/meetings/, NOT notes/meetings/.
      {
        const { sourceId, repo, scopeDir, home } = await makeClassicSource('mono-sibling', 'notes');
        writeMd(scopeDir, 'people/alice-example.md', 'Alice Example');
        writeMd(scopeDir, 'meetings/m1.md', 'Meeting 1');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n    - other/meetings/\n');
        commitAll(repo, 'seed sibling isolation');

        await runClassicSync(home, { repoPath: scopeDir, sourceId });
        git(repo, 'rm', '-q', 'notes/meetings/m1.md');
        commitAll(repo, 'delete notes/meetings/m1');

        const inc = await runClassicSync(home, { repoPath: scopeDir, sourceId });
        expect(inc.deleted).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual(['people/alice-example']);
      }

      // 3) source-root subdir with gbrain.yml at scope root (/repo/notes/gbrain.yml) declaring meetings/.
      {
        const { sourceId, repo, scopeDir, home } = await makeClassicSource('mono-srcroot-localcfg', 'notes');
        writeMd(scopeDir, 'people/alice-example.md', 'Alice Example');
        writeMd(scopeDir, 'meetings/m1.md', 'Meeting 1');
        commitAll(repo, 'seed local gbrain.yml');

        await runClassicSync(home, { repoPath: scopeDir, sourceId });
        writeFileSync(join(scopeDir, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'notes/meetings/\n');
        git(repo, 'rm', '-r', '-q', '--cached', 'notes/meetings');
        commitAll(repo, 'declare local db_only and untrack notes/meetings');

        expect((await runClassicSync(home, { repoPath: scopeDir, sourceId })).deleted).toBe(0);
        expect((await runClassicSync(home, { repoPath: scopeDir, sourceId, full: true })).deleted).toBe(0);
        expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/m1', 'people/alice-example']);
      }

      // 4) git-root mode (--src-subpath notes) with gbrain.yml at git root declaring notes/meetings/.
      {
        const { sourceId, repo, home } = await makeClassicSource('mono-gitroot', 'notes');
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = $2`, [repo, sourceId]);
        writeMd(repo, 'notes/people/alice-example.md', 'Alice Example');
        writeMd(repo, 'notes/people/gone-example.md', 'Gone Example');
        writeMd(repo, 'notes/meetings/m1.md', 'Meeting 1');
        commitAll(repo, 'seed git-root subpath');

        await runClassicSync(home, { repoPath: repo, srcSubpath: 'notes', sourceId });
        expect(await liveSlugs(engine, sourceId)).toEqual([
          'notes/meetings/m1', 'notes/people/alice-example', 'notes/people/gone-example',
        ]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - notes/meetings/\n');
        manageGitignoreAtGitRoot(repo, engine.kind);
        git(repo, 'rm', '-r', '-q', '--cached', 'notes/meetings');
        git(repo, 'rm', '-q', 'notes/people/gone-example.md');
        commitAll(repo, 'untrack notes/meetings and rm gone');

        const inc = await runClassicSync(home, { repoPath: repo, srcSubpath: 'notes', sourceId });
        expect(inc.deleted).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual(['notes/meetings/m1', 'notes/people/alice-example']);

        const full = await runClassicSync(home, { repoPath: repo, srcSubpath: 'notes', sourceId, full: true });
        expect(full.deleted).toBe(0);
        expect(await liveSlugs(engine, sourceId)).toEqual(['notes/meetings/m1', 'notes/people/alice-example']);
      }

      // 5) Monorepo invalid gbrain.yml at git root fails closed for source-root subdir source.
      {
        const { sourceId, repo, scopeDir, home } = await makeClassicSource('mono-invalid', 'notes');
        writeMd(scopeDir, 'people/alice-example.md', 'Alice Example');
        writeMd(scopeDir, 'meetings/m1.md', 'Meeting 1');
        commitAll(repo, 'seed mono invalid');
        await runClassicSync(home, { repoPath: scopeDir, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked: [notes/meetings/]\n  db_only: [notes/meetings/]\n');
        git(repo, 'rm', '-q', 'notes/meetings/m1.md');
        commitAll(repo, 'invalid git-root gbrain.yml');

        const inc = await runClassicSync(home, { repoPath: scopeDir, sourceId });
        expect(inc.deleted).toBe(0);
        expect(inc.storage_invalid_kept).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/m1', 'people/alice-example']);
      }

      // 6) Subdirectory with spaces ("Notes Archive") in source-root mode matches "Notes Archive/meetings/" and does NOT inherit sibling "notes-archive/".
      {
        const { sourceId, repo, scopeDir, home } = await makeClassicSource('mono-spaces', 'Notes Archive');
        writeMd(scopeDir, 'people/alice-example.md', 'Alice Example');
        writeMd(scopeDir, 'meetings/m1.md', 'Meeting 1');
        writeMd(scopeDir, 'sibling/s1.md', 'Sibling 1');
        commitAll(repo, 'seed spaced subdir');
        await runClassicSync(home, { repoPath: scopeDir, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - "Notes Archive/meetings/"\n    - notes-archive/sibling/\n');
        git(repo, 'rm', '-q', 'Notes Archive/meetings/m1.md', 'Notes Archive/sibling/s1.md');
        commitAll(repo, 'remove spaced subdir files');

        const inc = await runClassicSync(home, { repoPath: scopeDir, sourceId });
        expect(inc.deleted).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/m1', 'people/alice-example']);
      }

      // 7) git-root mode (--src-subpath) with spaces ("Notes Archive") matches "Notes Archive/meetings/" and rejects sibling "notes-archive/".
      {
        const { sourceId, repo, home } = await makeClassicSource('mono-gitroot-spaces', 'Notes Archive');
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = $2`, [repo, sourceId]);
        writeMd(repo, 'Notes Archive/people/alice-example.md', 'Alice Example');
        writeMd(repo, 'Notes Archive/meetings/m1.md', 'Meeting 1');
        writeMd(repo, 'Notes Archive/sibling/s1.md', 'Sibling 1');
        commitAll(repo, 'seed git-root spaced subdir');
        await runClassicSync(home, { repoPath: repo, srcSubpath: 'Notes Archive', sourceId });
        expect(await liveSlugs(engine, sourceId)).toEqual([
          'notes-archive/meetings/m1', 'notes-archive/people/alice-example', 'notes-archive/sibling/s1',
        ]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - "Notes Archive/meetings/"\n    - notes-archive/sibling/\n');
        git(repo, 'rm', '-q', 'Notes Archive/meetings/m1.md', 'Notes Archive/sibling/s1.md');
        commitAll(repo, 'remove git-root spaced subdir files');

        const inc = await runClassicSync(home, { repoPath: repo, srcSubpath: 'Notes Archive', sourceId });
        expect(inc.deleted).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual(['notes-archive/meetings/m1', 'notes-archive/people/alice-example']);

        const full = await runClassicSync(home, { repoPath: repo, srcSubpath: 'Notes Archive', sourceId, full: true });
        expect(full.deleted).toBe(0);
        expect(await liveSlugs(engine, sourceId)).toEqual(['notes-archive/meetings/m1', 'notes-archive/people/alice-example']);
      }

      // 8) git-root mode (--src-subpath notes) with source-local notes/gbrain.yml strips subpath prefix first
      //    (so notes/gbrain.yml declaring [meetings/, notes/] protects notes/meetings/m1 & notes/notes/n1 without matching notes/people/gone-example).
      {
        const { sourceId, repo, home } = await makeClassicSource('mono-gitroot-localcfg', 'notes');
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = $2`, [repo, sourceId]);
        writeMd(repo, 'notes/people/alice-example.md', 'Alice Example');
        writeMd(repo, 'notes/people/gone-example.md', 'Gone Example');
        writeMd(repo, 'notes/meetings/m1.md', 'Meeting 1');
        writeMd(repo, 'notes/notes/n1.md', 'Nested Note 1');
        commitAll(repo, 'seed git-root localcfg');
        await runClassicSync(home, { repoPath: repo, srcSubpath: 'notes', sourceId });

        writeFileSync(join(repo, 'notes/gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n    - notes/\n');
        git(repo, 'rm', '-q', 'notes/meetings/m1.md', 'notes/notes/n1.md', 'notes/people/gone-example.md');
        commitAll(repo, 'remove under local gbrain.yml');

        const inc = await runClassicSync(home, { repoPath: repo, srcSubpath: 'notes', sourceId });
        expect(inc.deleted).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual([
          'notes/meetings/m1', 'notes/notes/n1', 'notes/people/alice-example',
        ]);

        const full = await runClassicSync(home, { repoPath: repo, srcSubpath: 'notes', sourceId, full: true });
        expect(full.deleted).toBe(0);
        expect(await liveSlugs(engine, sourceId)).toEqual([
          'notes/meetings/m1', 'notes/notes/n1', 'notes/people/alice-example',
        ]);
      }

      // 9) git-root mode (--src-subpath notes) with source-local notes/gbrain.yml using git-root slug prefixes
      //    (notes/meetings/ and deprecated supabase_only: [notes/archive/]) preserves cross-subsystem parity.
      {
        const { sourceId, repo, home } = await makeClassicSource('mono-gitroot-localprefixed', 'notes');
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = $2`, [repo, sourceId]);
        writeMd(repo, 'notes/people/alice-example.md', 'Alice Example');
        writeMd(repo, 'notes/people/gone-example.md', 'Gone Example');
        writeMd(repo, 'notes/meetings/m1.md', 'Meeting 1');
        writeMd(repo, 'notes/archive/a1.md', 'Archive 1');
        commitAll(repo, 'seed git-root local prefixed');
        await runClassicSync(home, { repoPath: repo, srcSubpath: 'notes', sourceId });

        writeFileSync(join(repo, 'notes/gbrain.yml'), 'storage:\n  db_only: [notes/meetings/]\n  supabase_only:\n    - notes/archive/\n');
        git(repo, 'rm', '-q', 'notes/meetings/m1.md', 'notes/archive/a1.md', 'notes/people/gone-example.md');
        commitAll(repo, 'remove under git-root-prefixed local gbrain.yml');

        const inc = await runClassicSync(home, { repoPath: repo, srcSubpath: 'notes', sourceId });
        expect(inc.deleted).toBe(1);
        expect(inc.storage_invalid_kept).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual([
          'notes/archive/a1', 'notes/meetings/m1', 'notes/people/alice-example',
        ]);

        const full = await runClassicSync(home, { repoPath: repo, srcSubpath: 'notes', sourceId, full: true });
        expect(full.deleted).toBe(0);
        expect(full.storage_invalid_kept).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual([
          'notes/archive/a1', 'notes/meetings/m1', 'notes/people/alice-example',
        ]);
      }
    }, 120_000);

    test('sweepUnsyncableModified keeps storage.db_only and invalid-config pages when strategy changes', async () => {
      const { sourceId, repo, home } = await makeClassicSource('sweep-unsyncable');
      writeMd(repo, 'meetings/m1.md', 'Meeting 1', '', 'Version 1.');
      writeMd(repo, 'scratch/s1.md', 'Scratch 1', '', 'Version 1.');
      commitAll(repo, 'seed markdown strategy');

      await runClassicSync(home, { repoPath: repo, sourceId, strategy: 'markdown' });
      expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/m1', 'scratch/s1']);

      // 1) Valid storage.db_only: persist strategy='code' on the source and modify both .md files
      //    (making them unsyncable-modified) — sweeps scratch/s1 while keeping meetings/m1.
      await engine.executeRaw(`UPDATE sources SET config = '{"strategy":"code"}'::jsonb WHERE id = $1`, [sourceId]);
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/m1.md', 'Meeting 1', '', 'Version 2.');
      writeMd(repo, 'scratch/s1.md', 'Scratch 1', '', 'Version 2.');
      commitAll(repo, 'modify markdown files under db_only');

      const sweptValid = await runClassicSync(home, { repoPath: repo, sourceId, strategy: 'code' });
      expect(sweptValid.deleted).toBe(1);
      expect(sweptValid.storage_invalid_kept).toBeUndefined();
      const afterValid = await liveSlugs(engine, sourceId);
      expect(afterValid).toContain('meetings/m1');
      expect(afterValid).not.toContain('scratch/s1');

      // 2) Invalid gbrain.yml: modifying meetings/m1.md under strategy='code' holds fail-closed and reports storage_invalid_kept=1.
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked: [meetings/]\n  db_only: [meetings/]\n');
      writeMd(repo, 'meetings/m1.md', 'Meeting 1', '', 'Version 3.');
      commitAll(repo, 'modify markdown file under invalid gbrain.yml');

      const sweptInvalid = await runClassicSync(home, { repoPath: repo, sourceId, strategy: 'code' });
      expect(sweptInvalid.deleted).toBe(0);
      expect(sweptInvalid.storage_invalid_kept).toBe(1);
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/m1');
    }, 90_000);

    test('control: undeclared untracked folder still soft-deletes, and remote=true sync_brain op respects db_only', async () => {
      const { sourceId, repo, home } = await makeClassicSource('control-remote');
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      writeMd(repo, 'scratch/temp1.md', 'Temp 1');
      writeMd(repo, 'meetings/m1.md', 'Meeting 1');
      commitAll(repo, 'seed control + remote');

      await runClassicSync(home, { repoPath: repo, sourceId });
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      manageGitignoreAtGitRoot(repo, engine.kind);
      commitAll(repo, 'declare meetings db_only');
      commitAndPush({ repo, cwd: repo, paths: ['scratch', 'meetings'], message: 'untrack scratch and meetings', untrack: true });

      const syncBrainOp = operationsByName['sync_brain']!;
      expect(syncBrainOp).toBeDefined();
      const remoteCtx: OperationContext = {
        engine,
        config: {} as OperationContext['config'],
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        dryRun: false,
        sourceId,
        remote: true,
        localFederatedSourceIds: [sourceId],
      };

      const opEnv = { GBRAIN_HOME: home, ...(isolatedDatabaseUrl ? { DATABASE_URL: isolatedDatabaseUrl } : {}) };
      const opRes = await withEnv(opEnv, () =>
        syncBrainOp.handler(remoteCtx, { repo, source_id: sourceId, no_pull: true, no_embed: true }),
      ) as { status: string; deleted: number };
      expect(opRes.status).toBe('synced');
      expect(opRes.deleted).toBe(1);
      expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/m1', 'people/alice-example']);

      // Remove unignored scratch/temp1.md from disk (untrack left it on disk); full sync via remote=true keeps meetings/m1 and does not revive scratch/temp1.
      unlinkSync(join(repo, 'scratch/temp1.md'));
      const fullOpRes = await withEnv(opEnv, () =>
        syncBrainOp.handler(remoteCtx, { repo, source_id: sourceId, full: true, no_pull: true, no_embed: true }),
      ) as { status: string; deleted: number };
      expect(fullOpRes.status).toBe('first_sync');
      expect(fullOpRes.deleted).toBe(0);
      expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/m1', 'people/alice-example']);

      // Partial/aborted exit after preflight also preserves storage_invalid_kept when preflight held invalid-config deletions.
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked: [meetings/]\n  db_only: [meetings/]\n');
      git(repo, 'rm', '-q', 'people/alice-example.md');
      writeMd(repo, 'people/bob-example.md', 'Bob Example');
      writeMd(repo, 'people/carol-example.md', 'Carol Example');
      commitAll(repo, 'invalid yml + delete + adds');
      const ac = new AbortController();
      const partialRes = await withEnv({ GBRAIN_SYNC_CHECKPOINT_EVERY: '1' }, () =>
        runClassicSync(home, {
          repoPath: repo,
          sourceId,
          signal: ac.signal,
          onProgress: p => { if (p.phase === 'import') ac.abort(); },
        }),
      );
      expect(partialRes.status).toBe('partial');
      expect(partialRes.storage_invalid_kept).toBe(1);
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/m1');
      expect(await liveSlugs(engine, sourceId)).toContain('people/alice-example');
    }, 90_000);

    test('full sync mass-delete brake excludes on-disk db_only rows from denominator and preserves 20-page floor', async () => {
      // 1) Mixed on-disk + untracked db_only pages must NOT dilute the 50% ratio on ordinary pages.
      const { sourceId, repo, home } = await makeClassicSource('full-brake-mixed');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      for (let i = 1; i <= 24; i++) {
        const id = String(i).padStart(2, '0');
        writeMd(repo, `people/p${id}.md`, `Person ${id}`);
      }
      for (let i = 1; i <= 16; i++) {
        const id = String(i).padStart(2, '0');
        writeMd(repo, `meetings/m${id}.md`, `Meeting ${id}`);
      }
      commitAll(repo, 'seed 24 ordinary + 16 db_only');
      await runClassicSync(home, { repoPath: repo, sourceId });
      expect((await liveSlugs(engine, sourceId)).length).toBe(40);

      // Remove 13/24 ordinary pages (>50% of eligible ordinary population) and untrack 8/16 db_only
      // pages, leaving the other 8 db_only pages still tracked on disk.
      for (let i = 1; i <= 13; i++) git(repo, 'rm', '-q', `people/p${String(i).padStart(2, '0')}.md`);
      for (let i = 1; i <= 8; i++) git(repo, 'rm', '-q', '--cached', `meetings/m${String(i).padStart(2, '0')}.md`);
      for (let i = 1; i <= 8; i++) unlinkSync(join(repo, `meetings/m${String(i).padStart(2, '0')}.md`));
      commitAll(repo, 'remove 13 ordinary + 8 db_only');

      const errChunks: string[] = [];
      const errSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errChunks.push(args.map(String).join(' '));
      });
      let fullRes: Awaited<ReturnType<typeof performSync>>;
      try {
        fullRes = await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: undefined }, () =>
          runClassicSync(home, { repoPath: repo, sourceId, full: true }),
        );
      } finally {
        errSpy.mockRestore();
      }
      expect(fullRes.deleted).toBe(0);
      expect(errChunks.join('')).toContain('refusing to reconcile-delete');
      expect((await liveSlugs(engine, sourceId)).length).toBe(40);

      // 2) Floor preservation: 12 db_only + 18 ordinary (30 total > 20 floor), all 30 files gone -> still trips.
      const s2 = await makeClassicSource('full-brake-floor');
      writeFileSync(join(s2.repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      for (let i = 1; i <= 12; i++) writeMd(s2.repo, `meetings/m${String(i).padStart(2, '0')}.md`, `Meeting ${i}`);
      for (let i = 1; i <= 18; i++) writeMd(s2.repo, `people/p${String(i).padStart(2, '0')}.md`, `Person ${i}`);
      commitAll(s2.repo, 'seed 12 db_only + 18 ordinary');
      await runClassicSync(s2.home, { repoPath: s2.repo, sourceId: s2.sourceId });
      for (let i = 1; i <= 12; i++) git(s2.repo, 'rm', '-q', `meetings/m${String(i).padStart(2, '0')}.md`);
      for (let i = 1; i <= 18; i++) git(s2.repo, 'rm', '-q', `people/p${String(i).padStart(2, '0')}.md`);
      commitAll(s2.repo, 'wipe all 30 files');

      const errChunks2: string[] = [];
      const errSpy2 = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errChunks2.push(args.map(String).join(' '));
      });
      let fullRes2: Awaited<ReturnType<typeof performSync>>;
      try {
        fullRes2 = await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: undefined }, () =>
          runClassicSync(s2.home, { repoPath: s2.repo, sourceId: s2.sourceId, full: true }),
        );
      } finally {
        errSpy2.mockRestore();
      }
      expect(fullRes2.deleted).toBe(0);
      expect(errChunks2.join('')).toContain('refusing to reconcile-delete');
      expect((await liveSlugs(engine, s2.sourceId)).length).toBe(30);
    }, 120_000);

    test('untracking a db_only file paired with an identical tracked addition never deletes or moves the db_only row', async () => {
      const { sourceId, repo, home } = await makeClassicSource('rename-db-only');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      const m1Body = 'Shared meeting transcript line A.\nShared meeting transcript line B.\nShared meeting transcript line C.';
      const m2Body = 'Second meeting transcript line A.\nSecond meeting transcript line B.\nSecond meeting transcript line C.';
      const m3Body = 'Third meeting transcript line A.\nThird meeting transcript line B.\nThird meeting transcript line C.';
      writeMd(repo, 'meetings/m1.md', 'Meeting 1', '', m1Body);
      writeMd(repo, 'meetings/m2.md', 'Meeting 2', '', m2Body);
      writeMd(repo, 'meetings/m3.md', 'Meeting 3', '', m3Body);
      commitAll(repo, 'seed meetings');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Advance canonical DB text on meetings/m1 and meetings/m2, and pre-create a live DB page at archive/m1
      // so Git rename meetings/m1.md -> archive/m1.md collides with a live destination (the fallback-delete path).
      await engine.executeRaw(`UPDATE pages SET compiled_truth = 'DB CANONICAL M1' WHERE source_id = $1 AND slug = 'meetings/m1'`, [sourceId]);
      await engine.executeRaw(`UPDATE pages SET compiled_truth = 'DB CANONICAL M2' WHERE source_id = $1 AND slug = 'meetings/m2'`, [sourceId]);
      await engine.putPage('archive/m1', {
        type: 'note',
        title: 'Existing Archive M1',
        compiled_truth: 'EXISTING ARCHIVE',
      }, { sourceId });

      // Case 1 (live destination) + Case 2 (new destination): untrack meetings/m1.md and meetings/m2.md while
      // adding byte-identical copies at archive/m1.md and archive/m2.md so git diff -M emits exact R100 renames.
      manageGitignoreAtGitRoot(repo, engine.kind);
      git(repo, 'rm', '-q', '--cached', 'meetings/m1.md', 'meetings/m2.md');
      writeMd(repo, 'archive/m1.md', 'Meeting 1', '', m1Body);
      writeMd(repo, 'archive/m2.md', 'Meeting 2', '', m2Body);
      commitAll(repo, 'untrack meetings m1/m2 and add identical archive copies');

      const res = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(res.status).toBe('synced');
      expect(res.deleted).toBe(0);
      const slugs = await liveSlugs(engine, sourceId);
      expect(slugs).toContain('meetings/m1');
      expect(slugs).toContain('meetings/m2');
      expect(slugs).toContain('archive/m1');
      expect(slugs).toContain('archive/m2');
      const m1Row = await engine.getPage('meetings/m1', { sourceId });
      const m2Row = await engine.getPage('meetings/m2', { sourceId });
      expect(m1Row?.compiled_truth).toBe('DB CANONICAL M1');
      expect(m2Row?.compiled_truth).toBe('DB CANONICAL M2');

      // Case 3 (invalid gbrain.yml fail-closed on rename): untrack meetings/m3.md + add identical archive/m3.md.
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked: [meetings/]\n  db_only: [meetings/]\n');
      git(repo, 'rm', '-q', '--cached', 'meetings/m3.md');
      writeMd(repo, 'archive/m3.md', 'Meeting 3', '', m3Body);
      commitAll(repo, 'invalid yml + untrack m3 paired with identical add');

      const invRes = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(invRes.status).toBe('synced');
      expect(invRes.deleted).toBe(0);
      expect(invRes.storage_invalid_kept).toBe(1);
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/m3');
      expect(await liveSlugs(engine, sourceId)).toContain('archive/m3');
    }, 90_000);

    test('full sync records skip_worktree hold before db_only filtering so widening sparse cone retries upstream edits', async () => {
      const { sourceId, repo, home } = await makeClassicSource('full-sparse-db-only');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'people/alice-example.md', 'Alice Example', '', 'Alice v1.');
      writeMd(repo, 'meetings/sparse-note.md', 'Sparse Note', '', 'Sparse body v1.');
      commitAll(repo, 'seed sparse + db_only');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Upstream edits the still-tracked file, then the local checkout sparses out meetings/ (skip-worktree).
      writeMd(repo, 'meetings/sparse-note.md', 'Sparse Note', '', 'Sparse body v2 upstream.');
      commitAll(repo, 'upstream edit while tracked');
      git(repo, 'update-index', '--skip-worktree', 'meetings/sparse-note.md');
      unlinkSync(join(repo, 'meetings/sparse-note.md'));

      // First sync after the edit is --full with overlapping storage.db_only: must record a skip_worktree hold!
      const fullRes = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(fullRes.status).toBe('first_sync');
      expect(fullRes.deleted).toBe(0);
      const holdsAfterFull = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
      const sparseHold = holdsAfterFull.find(h => h.path === 'meetings/sparse-note.md');
      expect(sparseHold).toBeDefined();
      expect(sparseHold?.code).toBe('absent_from_worktree');
      expect(sparseHold?.meta.reason).toBe('skip_worktree');

      // Widen the sparse cone with NO new Git commit: ordinary incremental sync must re-screen the held file
      // and import the v2 upstream edit instead of staying stuck on up_to_date.
      git(repo, 'update-index', '--no-skip-worktree', 'meetings/sparse-note.md');
      git(repo, 'checkout', '--', 'meetings/sparse-note.md');
      const retryRes = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(retryRes.status).toBe('synced');
      const updated = await engine.getPage('meetings/sparse-note', { sourceId });
      expect(updated?.compiled_truth).toContain('Sparse body v2 upstream.');
      const holdsAfterRetry = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
      expect(holdsAfterRetry.some(h => h.path === 'meetings/sparse-note.md')).toBe(false);
    }, 90_000);
    test('spaced and accented storage.db_only folders are kept across incremental, working-tree, rename, and full sync', async () => {
      const { sourceId, repo, home } = await makeClassicSource('spaced-accented');
      writeMd(repo, 'meetings/m1.md', 'Meeting 1');
      writeMd(repo, 'Meeting Notes/kickoff.md', 'Kickoff Meeting');
      writeMd(repo, 'Réunions/compte-rendu.md', 'Compte Rendu');
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      writeMd(repo, 'people/bob-example.md', 'Bob Example');
      commitAll(repo, 'seed spaced and accented folders');

      await runClassicSync(home, { repoPath: repo, sourceId });
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meeting-notes/kickoff',
        'meetings/m1',
        'people/alice-example',
        'people/bob-example',
        'reunions/compte-rendu',
      ]);

      writeFileSync(
        join(repo, 'gbrain.yml'),
        'storage:\n  db_only:\n    - meetings/\n    - "Meeting Notes/"\n    - "Réunions/"\n',
      );
      manageGitignoreAtGitRoot(repo, engine.kind);
      git(repo, 'rm', '-r', '-q', '--cached', 'meetings', 'Meeting Notes', 'Réunions');
      git(repo, 'rm', '-q', 'people/bob-example.md');
      commitAll(repo, 'untrack db_only folders and delete bob');

      const expectedKept = [
        'meeting-notes/kickoff',
        'meetings/m1',
        'people/alice-example',
        'reunions/compte-rendu',
      ];
      const inc = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(inc.status).toBe('synced');
      expect(inc.deleted).toBe(1);
      expect(await liveSlugs(engine, sourceId)).toEqual(expectedKept);

      // Working-tree sync after removing ignored files from disk also keeps all three folders.
      unlinkSync(join(repo, 'Meeting Notes/kickoff.md'));
      unlinkSync(join(repo, 'Réunions/compte-rendu.md'));
      const wt = await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
      expect(wt.deleted).toBe(0);
      expect(await liveSlugs(engine, sourceId)).toEqual(expectedKept);

      // Rename-paired untrack of a spaced/accented db_only file keeps the db_only page intact.
      const sharedBody = 'Identical long body to trigger git rename detection for a spaced db_only folder note.\n'.repeat(6);
      writeMd(repo, 'Meeting Notes/rename-pair.md', 'Rename Pair', '', sharedBody);
      git(repo, 'add', '-f', 'Meeting Notes/rename-pair.md');
      commitAll(repo, 'force-track spaced db_only file');
      await runClassicSync(home, { repoPath: repo, sourceId });
      git(repo, 'rm', '-q', '--cached', 'Meeting Notes/rename-pair.md');
      writeMd(repo, 'people/copied-rename-pair.md', 'Rename Pair', '', sharedBody);
      commitAll(repo, 'untrack spaced db_only file alongside identical tracked copy');
      const renameInc = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(renameInc.deleted).toBe(0);
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meeting-notes/kickoff',
        'meeting-notes/rename-pair',
        'meetings/m1',
        'people/alice-example',
        'people/copied-rename-pair',
        'reunions/compte-rendu',
      ]);

      // Full sync keeps all three folders even with GBRAIN_ALLOW_MASS_RECONCILE=1.
      const full = await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1' }, () =>
        runClassicSync(home, { repoPath: repo, sourceId, full: true }),
      );
      expect(full.deleted).toBe(0);
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meeting-notes/kickoff',
        'meeting-notes/rename-pair',
        'meetings/m1',
        'people/alice-example',
        'people/copied-rename-pair',
        'reunions/compte-rendu',
      ]);
    }, 120_000);

    test('monorepo subfolder sources match spaced/accented db_only folders without sibling rule leakage', async () => {
      // 1) Verdict matrix covering source-root, git-root, repo vs local gbrain.yml, NFD/NFC, and sibling isolation.
      const matrixRoot = join(workDir, `matrix-${++seq}`);
      mkdirSync(matrixRoot, { recursive: true });
      const cases: ReadonlyArray<{
        name: string;
        scope: string;
        configAt: 'repo' | 'source';
        declared: string;
        mode: 'source-root' | 'git-root';
        slug: string;
        expected: boolean;
      }> = [
        { name: 'repo yml spaced scope + spaced subdir (source-root)', scope: 'Team Notes', configAt: 'repo', declared: 'Team Notes/Meeting Notes/', mode: 'source-root', slug: 'meeting-notes/m1', expected: true },
        { name: 'repo yml spaced scope + spaced subdir (git-root)', scope: 'Team Notes', configAt: 'repo', declared: 'Team Notes/Meeting Notes/', mode: 'git-root', slug: 'team-notes/meeting-notes/m1', expected: true },
        { name: 'repo yml spaced scope + accented subdir (source-root)', scope: 'Team Notes', configAt: 'repo', declared: 'Team Notes/Réunions/', mode: 'source-root', slug: 'reunions/r1', expected: true },
        { name: 'repo yml spaced scope + accented subdir (git-root)', scope: 'Team Notes', configAt: 'repo', declared: 'Team Notes/Réunions/', mode: 'git-root', slug: 'team-notes/reunions/r1', expected: true },
        { name: 'source yml git-root-prefixed spaced subdir', scope: 'notes', configAt: 'source', declared: 'notes/Meeting Notes/', mode: 'git-root', slug: 'notes/meeting-notes/m1', expected: true },
        { name: 'source yml spaced scope + spaced subdir', scope: 'Team Notes', configAt: 'source', declared: 'Team Notes/Meeting Notes/', mode: 'git-root', slug: 'team-notes/meeting-notes/m1', expected: true },
        { name: 'repo yml ascii scope + spaced subdir (source-root)', scope: 'notes', configAt: 'repo', declared: 'notes/Meeting Notes/', mode: 'source-root', slug: 'meeting-notes/m1', expected: true },
        { name: 'sibling isolation: spaced rule never protects slug-named sibling (source-root)', scope: 'notes-archive', configAt: 'repo', declared: 'Notes Archive/meetings/', mode: 'source-root', slug: 'meetings/m1', expected: false },
        { name: 'sibling isolation: spaced rule never protects slug-named sibling (git-root)', scope: 'notes-archive', configAt: 'repo', declared: 'Notes Archive/meetings/', mode: 'git-root', slug: 'notes-archive/meetings/m1', expected: false },
        { name: 'sibling isolation: slug rule never protects spaced sibling (source-root)', scope: 'Notes Archive', configAt: 'repo', declared: 'notes-archive/meetings/', mode: 'source-root', slug: 'meetings/m1', expected: false },
        { name: 'sibling isolation: slug rule never protects spaced sibling (git-root)', scope: 'Notes Archive', configAt: 'repo', declared: 'notes-archive/meetings/', mode: 'git-root', slug: 'notes-archive/meetings/m1', expected: false },
        { name: 'non-db_only subdir in same scope stays deletable', scope: 'Team Notes', configAt: 'repo', declared: 'Team Notes/Meeting Notes/', mode: 'source-root', slug: 'people/alice-example', expected: false },
        { name: 'whole-scope rule protects own scope only', scope: 'Notes Archive', configAt: 'repo', declared: 'Notes Archive/', mode: 'source-root', slug: 'people/alice-example', expected: true },
        { name: 'whole-scope rule never leaks to slug-named sibling', scope: 'notes-archive', configAt: 'repo', declared: 'Notes Archive/', mode: 'source-root', slug: 'people/alice-example', expected: false },
        { name: 'NFD scope directory matches NFC repo-root rule', scope: 'Cafe\u0301 Notes', configAt: 'repo', declared: 'Café Notes/Réunions/', mode: 'source-root', slug: 'reunions/r1', expected: true },
      ];
      for (let i = 0; i < cases.length; i++) {
        const c = cases[i]!;
        const gitContextRoot = join(matrixRoot, `case-${i}`);
        const syncScopeRoot = join(gitContextRoot, c.scope);
        mkdirSync(syncScopeRoot, { recursive: true });
        writeFileSync(
          join(c.configAt === 'repo' ? gitContextRoot : syncScopeRoot, 'gbrain.yml'),
          `storage:\n  db_only:\n    - "${c.declared}"\n`,
        );
        expect(classicDbOnlyVerdict({ gitContextRoot, syncScopeRoot, slugRootMode: c.mode }, c.slug)).toBe(c.expected);
      }

      // 2) End-to-end sync on subfolder source with space + repo-root gbrain.yml (incremental + full)
      //    AND sibling source notes-archive verifying zero rule leakage.
      const repo = join(workDir, `sub-e2e-${++seq}`);
      const home = join(workDir, `sub-home-${seq}`);
      mkdirSync(repo, { recursive: true });
      mkdirSync(home, { recursive: true });
      git(repo, 'init', '-q');
      const teamDir = join(repo, 'Team Notes');
      const siblingDir = join(repo, 'team-notes');
      const notesDir = join(repo, 'notes');
      writeMd(teamDir, 'Meeting Notes/m1.md', 'Team Meeting 1');
      writeMd(teamDir, 'Réunions/r1.md', 'Team Reunion 1');
      writeMd(teamDir, 'people/alice-example.md', 'Alice Example');
      writeMd(teamDir, 'people/bob-example.md', 'Bob Example');
      writeMd(siblingDir, 'Meeting Notes/s1.md', 'Sibling Meeting 1');
      writeMd(siblingDir, 'people/carol-example.md', 'Carol Example');
      writeMd(notesDir, 'Meeting Notes/n1.md', 'Notes Meeting 1');
      writeMd(notesDir, 'people/dave-example.md', 'Dave Example');
      writeMd(notesDir, 'people/eve-example.md', 'Eve Example');
      commitAll(repo, 'seed subfolder sources');

      const teamSid = `sub-team-${++seq}`;
      const siblingSid = `sub-sibling-${++seq}`;
      const notesSid = `sub-notes-${++seq}`;
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [teamSid, teamDir]);
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [siblingSid, siblingDir]);
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [notesSid, repo]);

      await runClassicSync(home, { repoPath: teamDir, sourceId: teamSid });
      await runClassicSync(home, { repoPath: siblingDir, sourceId: siblingSid });
      await runClassicSync(home, { repoPath: repo, sourceId: notesSid, srcSubpath: 'notes' });

      writeFileSync(
        join(repo, 'gbrain.yml'),
        'storage:\n  db_only:\n    - "Team Notes/Meeting Notes/"\n    - "Team Notes/Réunions/"\n',
      );
      writeFileSync(
        join(notesDir, 'gbrain.yml'),
        'storage:\n  db_only:\n    - "notes/Meeting Notes/"\n',
      );
      git(repo, 'rm', '-q', 'Team Notes/Meeting Notes/m1.md', 'Team Notes/Réunions/r1.md', 'Team Notes/people/bob-example.md');
      git(repo, 'rm', '-q', 'team-notes/Meeting Notes/s1.md');
      git(repo, 'rm', '-q', 'notes/Meeting Notes/n1.md', 'notes/people/eve-example.md');
      commitAll(repo, 'remove db_only and control files across subfolder sources');

      // Team Notes keeps both spaced & accented db_only pages and deletes bob.
      const teamInc = await runClassicSync(home, { repoPath: teamDir, sourceId: teamSid });
      expect(teamInc.deleted).toBe(1);
      expect(await liveSlugs(engine, teamSid)).toEqual(['meeting-notes/m1', 'people/alice-example', 'reunions/r1']);
      await runClassicSync(home, { repoPath: teamDir, sourceId: teamSid, full: true });
      expect(await liveSlugs(engine, teamSid)).toEqual(['meeting-notes/m1', 'people/alice-example', 'reunions/r1']);

      // Sibling team-notes must NOT inherit Team Notes/Meeting Notes/ rule: s1 IS deleted.
      const sibInc = await runClassicSync(home, { repoPath: siblingDir, sourceId: siblingSid });
      expect(sibInc.deleted).toBe(1);
      expect(await liveSlugs(engine, siblingSid)).toEqual(['people/carol-example']);

      // notes (--src-subpath git-root) with source-local notes/gbrain.yml keeps notes/meeting-notes/n1 and deletes eve.
      const notesInc = await runClassicSync(home, { repoPath: repo, sourceId: notesSid, srcSubpath: 'notes' });
      expect(notesInc.deleted).toBe(1);
      expect(await liveSlugs(engine, notesSid)).toEqual(['notes/meeting-notes/n1', 'notes/people/dave-example']);
      await runClassicSync(home, { repoPath: repo, sourceId: notesSid, srcSubpath: 'notes', full: true });
      expect(await liveSlugs(engine, notesSid)).toEqual(['notes/meeting-notes/n1', 'notes/people/dave-example']);
    }, 150_000);

    test('gbrain doctor missing_recorded_files and absentRecordedFile agree with sync on kept db_only pages', async () => {
      const { sourceId, repo, home } = await makeClassicSource('doctor-db-only');
      writeMd(repo, 'meetings/m1.md', 'Meeting 1');
      writeMd(repo, 'Meeting Notes/kickoff.md', 'Kickoff');
      writeMd(repo, 'Réunions/r1.md', 'Reunion 1');
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      writeMd(repo, 'people/bob-example.md', 'Bob Example');
      commitAll(repo, 'seed doctor test');

      await runClassicSync(home, { repoPath: repo, sourceId });
      writeFileSync(
        join(repo, 'gbrain.yml'),
        'storage:\n  db_only:\n    - meetings/\n    - "Meeting Notes/"\n    - "Réunions/"\n',
      );
      manageGitignoreAtGitRoot(repo, engine.kind);
      git(repo, 'rm', '-r', '-q', '--cached', 'meetings', 'Meeting Notes', 'Réunions');
      commitAll(repo, 'untrack db_only folders');

      await runClassicSync(home, { repoPath: repo, sourceId });
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });

      const runDoctorCheck = async (): Promise<Check> => {
        const checks = await withEnv({ GBRAIN_HOME: home }, () =>
          missingRecordedFilesEntry.run({ engine, sourceIds: [sourceId] } as unknown as DoctorContext),
        ) as Check[];
        return checks[0]!;
      };

      const cleanCheck = await runDoctorCheck();
      expect(cleanCheck.status).toBe('ok');
      expect(cleanCheck.details).toMatchObject({ count: 0 });
      expect(cleanCheck.fix).toBeUndefined();
      expect(cleanCheck.message).not.toContain('soft-deletes them');

      // absentRecordedFile STILL reports physical absence from the syncable tree so explicit detach:true and repair work.
      expect(await absentRecordedFile(engine, sourceId, { slug: 'meetings/m1', source_path: 'meetings/m1.md' })).toBe('meetings/m1.md');
      expect(await absentRecordedFile(engine, sourceId, { slug: 'meeting-notes/kickoff', source_path: 'Meeting Notes/kickoff.md' })).toBe('Meeting Notes/kickoff.md');
      expect(await absentRecordedFile(engine, sourceId, { slug: 'reunions/r1', source_path: 'Réunions/r1.md' })).toBe('Réunions/r1.md');

      // assertRestoreOrigin allows BOTH plain restore (detach:false) AND explicit detach:true on a soft-deleted declared db_only page.
      await engine.executeRaw(`UPDATE pages SET deleted_at = NOW() WHERE source_id = $1 AND slug = 'meeting-notes/kickoff'`, [sourceId]);
      const snapDbOnly = await engine.readPageSnapshot('meeting-notes/kickoff', { sourceId, includeDeleted: true });
      await expect(assertRestoreOrigin(engine, { sourceId, slug: 'meeting-notes/kickoff', snapshot: snapDbOnly, publishesFile: false, detach: false, remote: false })).resolves.toBeUndefined();
      await expect(assertRestoreOrigin(engine, { sourceId, slug: 'meeting-notes/kickoff', snapshot: snapDbOnly, publishesFile: false, detach: true, remote: false })).resolves.toBeUndefined();

      // Temporary invalid gbrain.yml ('unknown') MUST NOT exempt plain restore from canonical_file_absent refusal.
      const savedYml = readFileSync(join(repo, 'gbrain.yml'), 'utf8');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - "Meeting Notes/"\n  db_only:\n    - "Meeting Notes/"\n');
      await expect(assertRestoreOrigin(engine, { sourceId, slug: 'meeting-notes/kickoff', snapshot: snapDbOnly, publishesFile: false, detach: false, remote: false })).rejects.toThrow(/no longer in the checkout/i);
      writeFileSync(join(repo, 'gbrain.yml'), savedYml);
      await engine.executeRaw(`UPDATE pages SET deleted_at = NULL WHERE source_id = $1 AND slug = 'meeting-notes/kickoff'`, [sourceId]);

      // Control: a genuinely removed non-db_only page whose DB row is live is still warned about, alone.
      git(repo, 'rm', '-q', 'people/bob-example.md');
      commitAll(repo, 'remove bob');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(`UPDATE pages SET deleted_at = NULL WHERE source_id = $1 AND slug = 'people/bob-example'`, [sourceId]);

      const warnCheck = await runDoctorCheck();
      expect(warnCheck.status).toBe('warn');
      expect(warnCheck.details).toMatchObject({ count: 1 });
      expect(warnCheck.message).toContain(`${sourceId}:people/bob-example (people/bob-example.md)`);
      expect(warnCheck.message).not.toContain('meetings/');
      expect(warnCheck.message).not.toContain('meeting-notes/');
      expect(warnCheck.message).not.toContain('reunions/');
      expect(await absentRecordedFile(engine, sourceId, { slug: 'people/bob-example', source_path: 'people/bob-example.md' })).toBe('people/bob-example.md');

      // Finding 8: repo-root registered source with sibling Notes Archive/meetings/ vs notes-archive/meetings/
      // doctor and plain restore MUST STILL warn/refuse on missing notes-archive/meetings/a.md.
      writeMd(repo, 'Notes Archive/meetings/b.md', 'Notes Archive B');
      writeMd(repo, 'notes-archive/meetings/a.md', 'Sibling A');
      writeFileSync(
        join(repo, 'gbrain.yml'),
        'storage:\n  db_only:\n    - meetings/\n    - "Meeting Notes/"\n    - "Réunions/"\n    - "Notes Archive/meetings/"\n',
      );
      commitAll(repo, 'add sibling folders');
      await runClassicSync(home, { repoPath: repo, sourceId });
      git(repo, 'rm', '-q', 'Notes Archive/meetings/b.md', 'notes-archive/meetings/a.md');
      commitAll(repo, 'remove both sibling files');
      await engine.executeRaw(`UPDATE pages SET deleted_at = NULL WHERE source_id = $1 AND slug IN ('people/bob-example', 'notes-archive/meetings/a')`, [sourceId]);
      const siblingCheck = await runDoctorCheck();
      expect(siblingCheck.status).toBe('warn');
      expect(siblingCheck.message).toContain('notes-archive/meetings/a.md');
      expect(siblingCheck.message).not.toContain('Notes Archive/meetings/b.md');
      await engine.executeRaw(`UPDATE pages SET deleted_at = NOW() WHERE source_id = $1 AND slug = 'notes-archive/meetings/a'`, [sourceId]);
      const snapSibling = await engine.readPageSnapshot('notes-archive/meetings/a', { sourceId, includeDeleted: true });
      await expect(assertRestoreOrigin(engine, { sourceId, slug: 'notes-archive/meetings/a', snapshot: snapSibling, publishesFile: false, detach: false, remote: false })).rejects.toThrow(/no longer in the checkout/i);
    }, 120_000);
    test('repo-root ancestor db_only and ignored_db_only rules protect nested subfolder sources without sibling leakage', async () => {
      const repo = join(workDir, `ancestor-repo-${++seq}`);
      const home = join(workDir, `ancestor-home-${seq}`);
      mkdirSync(repo, { recursive: true });
      mkdirSync(home, { recursive: true });
      git(repo, 'init', '-q');

      const nestedDir = join(repo, 'Team Notes', 'work');
      const siblingNestedDir = join(repo, 'team-notes', 'work');
      const gitRootNestedDir = join(repo, 'notes', 'work');
      writeMd(nestedDir, 'meetings/m1.md', 'Team Work M1');
      writeMd(nestedDir, 'people/alice-example.md', 'Alice Example');
      writeMd(siblingNestedDir, 'meetings/s1.md', 'Sibling Work S1');
      writeMd(siblingNestedDir, 'people/bob-example.md', 'Bob Example');
      writeMd(gitRootNestedDir, 'meetings/g1.md', 'GitRoot Work G1');
      writeMd(gitRootNestedDir, 'people/carol-example.md', 'Carol Example');
      commitAll(repo, 'seed nested ancestor sources');

      const nestedSid = `anc-nested-${++seq}`;
      const siblingSid = `anc-sibling-${++seq}`;
      const gitRootSid = `anc-gitroot-${++seq}`;
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [nestedSid, nestedDir]);
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [siblingSid, siblingNestedDir]);
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [gitRootSid, repo]);

      await runClassicSync(home, { repoPath: nestedDir, sourceId: nestedSid });
      await runClassicSync(home, { repoPath: siblingNestedDir, sourceId: siblingSid });
      await runClassicSync(home, { repoPath: repo, sourceId: gitRootSid, srcSubpath: 'notes/work' });

      // Repo-root declares parent "Team Notes/" as db_only AND deprecated "supabase_only: [notes/]" alongside canonical key.
      writeFileSync(
        join(repo, 'gbrain.yml'),
        'storage:\n  db_only:\n    - "Team Notes/"\n  supabase_only:\n    - notes/\n',
      );
      git(repo, 'rm', '-q', 'Team Notes/work/meetings/m1.md', 'team-notes/work/meetings/s1.md', 'notes/work/meetings/g1.md');
      commitAll(repo, 'remove nested files under ancestor rules');

      const nestedInc = await runClassicSync(home, { repoPath: nestedDir, sourceId: nestedSid });
      expect(nestedInc.deleted).toBe(0);
      expect(await liveSlugs(engine, nestedSid)).toEqual(['meetings/m1', 'people/alice-example']);
      const nestedFull = await runClassicSync(home, { repoPath: nestedDir, sourceId: nestedSid, full: true });
      expect(nestedFull.deleted).toBe(0);
      expect(await liveSlugs(engine, nestedSid)).toEqual(['meetings/m1', 'people/alice-example']);

      // Sibling team-notes/work MUST NOT inherit ancestor "Team Notes/": s1 IS deleted.
      const sibInc = await runClassicSync(home, { repoPath: siblingNestedDir, sourceId: siblingSid });
      expect(sibInc.deleted).toBe(1);
      expect(await liveSlugs(engine, siblingSid)).toEqual(['people/bob-example']);

      // notes/work (--src-subpath git-root) under ignored supabase_only ancestor "notes/" fails closed ('unknown').
      const grInc = await runClassicSync(home, { repoPath: repo, sourceId: gitRootSid, srcSubpath: 'notes/work' });
      expect(grInc.deleted).toBe(0);
      expect(grInc.storage_invalid_kept).toBe(1);
      expect(await liveSlugs(engine, gitRootSid)).toEqual(['notes/work/meetings/g1', 'notes/work/people/carol-example']);
      const grFull = await runClassicSync(home, { repoPath: repo, sourceId: gitRootSid, srcSubpath: 'notes/work', full: true });
      expect(grFull.deleted).toBe(0);
      expect(await liveSlugs(engine, gitRootSid)).toEqual(['notes/work/meetings/g1', 'notes/work/people/carol-example']);
    }, 150_000);

    test('detached HEAD working-tree sync preserves raw 20-page mass-delete floor when db_only lowers denominator', async () => {
      const { sourceId, repo, home } = await makeClassicSource('detached-floor');
      for (let i = 1; i <= 12; i++) writeMd(repo, `meetings/m${i}.md`, `Meeting ${i}`);
      for (let i = 1; i <= 18; i++) writeMd(repo, `people/p${i}.md`, `Person ${i}`);
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      commitAll(repo, 'seed 12 db_only + 18 ordinary pages');

      await runClassicSync(home, { repoPath: repo, sourceId });
      const headSha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '-q', '--detach', headSha);
      for (let i = 1; i <= 18; i++) unlinkSync(join(repo, `people/p${i}.md`));

      const detachedSync = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(detachedSync.deleted).toBe(0);
      expect((await liveSlugs(engine, sourceId)).length).toBe(30);
    }, 120_000);

    test('held rename replay on full sync respects storage.db_only and invalid gbrain.yml', async () => {
      const { sourceId, repo, home } = await makeClassicSource('held-rename-replay');
      const body = 'Shared long content for stale-frontmatter held rename replay test.\n'.repeat(6);
      writeMd(repo, 'meetings/old.md', 'Old Meeting', 'slug: meetings/old', body);
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      commitAll(repo, 'seed held rename replay');
      await runClassicSync(home, { repoPath: repo, sourceId });

      mkdirSync(join(repo, 'archive'), { recursive: true });
      git(repo, 'mv', 'meetings/old.md', 'archive/new.md');
      commitAll(repo, 'R100 move onto stale slug line');
      await runClassicSync(home, { repoPath: repo, sourceId });
      const holds = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
      expect(holds.some(h => h.path === 'archive/new.md' && h.meta.rename_from?.slug === 'meetings/old')).toBe(true);

      // First, invalid gbrain.yml (tier overlap) must fail closed on held-rename replay:
      // keep meetings/old untouched and preserve the hold on archive/new.md.
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'archive/new.md', 'Old Meeting', '', body);
      commitAll(repo, 'invalid overlapping gbrain.yml and fix destination frontmatter');

      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/old', 'people/alice-example']);
      const invalidHolds = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
      expect(invalidHolds.some(h => h.path === 'archive/new.md' && h.meta.reason === 'storage_invalid')).toBe(true);

      // Once gbrain.yml cleanly declares meetings/ db_only, full sync keeps meetings/old
      // intact as DB-only and imports archive/new.md as its own file-backed page.
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      commitAll(repo, 'fix gbrain.yml to declare meetings db_only');

      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(await liveSlugs(engine, sourceId)).toEqual(['archive/new', 'meetings/old', 'people/alice-example']);

      git(repo, 'rm', '-q', 'archive/new.md');
      commitAll(repo, 'remove archive copy');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/old', 'people/alice-example']);
    }, 120_000);

    test('git-root --src-subpath entering rename protects db_only origin outside subpath', async () => {
      const { sourceId, repo, home } = await makeClassicSource('gitroot-entering-rename');
      const body = 'Identical body for git-root entering rename protection test across subpaths.\n'.repeat(6);
      writeMd(repo, 'private/a.md', 'Private A', '', body);
      writeMd(repo, 'notes/keep.md', 'Keep');
      commitAll(repo, 'seed repo-root source');
      await runClassicSync(home, { repoPath: repo, sourceId });

      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - private/\n');
      manageGitignoreAtGitRoot(repo, engine.kind);
      git(repo, 'rm', '-q', '--cached', 'private/a.md');
      writeMd(repo, 'notes/a.md', 'Private A', '', body);
      commitAll(repo, 'untrack private/a and add identical notes/a');
      expect(git(repo, 'diff', '--name-status', '-M', 'HEAD~1', 'HEAD')).toContain('R100\tprivate/a.md\tnotes/a.md');

      const res = await runClassicSync(home, { repoPath: repo, sourceId, srcSubpath: 'notes' });
      expect(res.deleted).toBe(0);
      expect(await liveSlugs(engine, sourceId)).toEqual(['notes/a', 'notes/keep', 'private/a']);
    }, 120_000);

    test('NFD gbrain.yml vs NFC frontmatter slug, code-strategy flattened slugs, and dangling gbrain.yml symlink stay protected', async () => {
      const { sourceId, repo, home } = await makeClassicSource('nfd-and-symlink');
      writeMd(repo, 'reunions/m.md', 'NFC Frontmatter', 'slug: réunions/m');
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      writeMd(repo, 'people/bob-example.md', 'Bob Example');
      commitAll(repo, 'seed nfc frontmatter');
      await runClassicSync(home, { repoPath: repo, sourceId });

      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - "Re\u0301unions/"\n');
      git(repo, 'rm', '-q', 'reunions/m.md', 'people/bob-example.md');
      commitAll(repo, 'remove nfc frontmatter file and bob');

      const inc = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(inc.deleted).toBe(1);
      expect(await liveSlugs(engine, sourceId)).toEqual(['people/alice-example', 'réunions/m']);
      const full = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(full.deleted).toBe(0);
      expect(await liveSlugs(engine, sourceId)).toEqual(['people/alice-example', 'réunions/m']);

      unlinkSync(join(repo, 'gbrain.yml'));
      symlinkSync('/nonexistent/missing-target-gbrain.yml', join(repo, 'gbrain.yml'));
      git(repo, 'rm', '-q', 'people/alice-example.md');
      commitAll(repo, 'remove alice while gbrain.yml is dangling symlink');
      const symInc = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(symInc.deleted).toBe(0);
      expect(symInc.storage_invalid_kept).toBeGreaterThanOrEqual(1);
      expect(await liveSlugs(engine, sourceId)).toEqual(['people/alice-example', 'réunions/m']);
      const symFull = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(symFull.deleted).toBe(0);
      expect(await liveSlugs(engine, sourceId)).toEqual(['people/alice-example', 'réunions/m']);

      const codeSrc = await makeClassicSource('code-strategy');
      mkdirSync(join(codeSrc.repo, 'private'), { recursive: true });
      mkdirSync(join(codeSrc.repo, 'public'), { recursive: true });
      writeFileSync(join(codeSrc.repo, 'private/a.ts'), 'export const secretExample = 1;\n');
      writeFileSync(join(codeSrc.repo, 'public/b.ts'), 'export const publicExample = 2;\n');
      writeFileSync(join(codeSrc.repo, 'public/keep.ts'), 'export const keepExample = 3;\n');
      commitAll(codeSrc.repo, 'seed code strategy source');
      await runClassicSync(codeSrc.home, { repoPath: codeSrc.repo, sourceId: codeSrc.sourceId, strategy: 'code' });
      expect(await liveSlugs(engine, codeSrc.sourceId)).toEqual(['private-a-ts', 'public-b-ts', 'public-keep-ts']);

      writeFileSync(join(codeSrc.repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - private/\n');
      git(codeSrc.repo, 'rm', '-q', 'private/a.ts', 'public/b.ts');
      commitAll(codeSrc.repo, 'remove private/a.ts and public/b.ts');

      const codeInc = await runClassicSync(codeSrc.home, { repoPath: codeSrc.repo, sourceId: codeSrc.sourceId, strategy: 'code' });
      expect(codeInc.deleted).toBe(1);
      expect(await liveSlugs(engine, codeSrc.sourceId)).toEqual(['gbrain-yml', 'private-a-ts', 'public-keep-ts']);
      const codeFull = await runClassicSync(codeSrc.home, { repoPath: codeSrc.repo, sourceId: codeSrc.sourceId, strategy: 'code', full: true });
      expect(codeFull.deleted).toBe(0);
      expect(await liveSlugs(engine, codeSrc.sourceId)).toEqual(['gbrain-yml', 'private-a-ts', 'public-keep-ts']);
    }, 150_000);

    test('protected rename onto same canonical slug never overwrites DB body or strips private visibility label', async () => {
      const { sourceId, repo, home } = await makeClassicSource('same-slug-private-rename');
      const oldBody = 'Original older file body that matches exact git rename bytes across paths.\n'.repeat(6);
      writeMd(repo, 'Meeting Notes/a.md', 'Meeting A', '', oldBody);
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      commitAll(repo, 'seed spaced meeting note');
      await runClassicSync(home, { repoPath: repo, sourceId });

      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'NEWER CANONICAL DB BODY', frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meeting-notes/a'`,
        [sourceId],
      );

      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - "Meeting Notes/"\n');
      manageGitignoreAtGitRoot(repo, engine.kind);
      git(repo, 'rm', '-q', '--cached', 'Meeting Notes/a.md');
      writeMd(repo, 'meeting-notes/a.md', 'Meeting A', '', oldBody);
      commitAll(repo, 'untrack Meeting Notes/a.md while adding identical meeting-notes/a.md');

      await runClassicSync(home, { repoPath: repo, sourceId });
      const rows = await engine.executeRaw<{ slug: string; compiled_truth: string; vis: string | null }>(
        `SELECT slug, compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meeting-notes/a' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.compiled_truth).toBe('NEWER CANONICAL DB BODY');
      expect(rows[0]!.vis).toBe('private');

      // Direct tracked edit under spaced db_only folder also preserves omitted visibility: private label.
      writeMd(repo, 'Meeting Notes/b.md', 'Meeting B', '', 'Initial spaced note body.');
      git(repo, 'add', '-f', 'Meeting Notes/b.md');
      commitAll(repo, 'force-track spaced meeting note b');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meeting-notes/b'`,
        [sourceId],
      );
      writeMd(repo, 'Meeting Notes/b.md', 'Meeting B', '', 'Updated spaced note body without visibility key.');
      git(repo, 'add', '-f', 'Meeting Notes/b.md');
      commitAll(repo, 'update tracked spaced meeting note b');
      await runClassicSync(home, { repoPath: repo, sourceId });
      const bRows = await engine.executeRaw<{ vis: string | null }>(
        `SELECT frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meeting-notes/b' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(bRows[0]?.vis).toBe('private');

      // Finding C / B1: subsequent sync --full and edits to meeting-notes/a.md must NOT overwrite
      // the canonical DB body or strip visibility: private (and remote get_page must stay refused).
      const remoteCtx = { engine, remote: true, localFederatedSourceIds: [sourceId] } as unknown as OperationContext;
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      const afterFull = await engine.executeRaw<{ compiled_truth: string; vis: string | null }>(
        `SELECT compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meeting-notes/a' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(afterFull[0]?.compiled_truth).toBe('NEWER CANONICAL DB BODY');
      expect(afterFull[0]?.vis).toBe('private');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meeting-notes/a', source_id: sourceId })).rejects.toThrow('Page not found');

      writeMd(repo, 'meeting-notes/a.md', 'Meeting A', '', 'Tracked edit on hyphenated alias must not overwrite DB-only page.');
      commitAll(repo, 'edit hyphenated alias');
      await runClassicSync(home, { repoPath: repo, sourceId });
      const afterEdit = await engine.executeRaw<{ compiled_truth: string; vis: string | null }>(
        `SELECT compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meeting-notes/a' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(afterEdit[0]?.compiled_truth).toBe('NEWER CANONICAL DB BODY');
      expect(afterEdit[0]?.vis).toBe('private');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meeting-notes/a', source_id: sourceId })).rejects.toThrow('Page not found');

      // Finding B: accented Réunions/m.md -> reunions/m.md carrying normalization-equivalent slug: réunions/m
      // must also stay protected across incremental sync and full sync.
      const accentBody = 'Original accented body matching git rename across paths.\n'.repeat(6);
      writeMd(repo, 'Réunions/m.md', 'Accent M', 'slug: réunions/m', accentBody);
      git(repo, 'add', '-f', 'Réunions/m.md');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - "Meeting Notes/"\n    - "Réunions/"\n');
      commitAll(repo, 'seed accented db_only page');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL ACCENT DB BODY', frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'réunions/m'`,
        [sourceId],
      );
      mkdirSync(join(repo, 'reunions'), { recursive: true });
      git(repo, 'mv', 'Réunions/m.md', 'reunions/m.md');
      commitAll(repo, 'rename Réunions/m.md to reunions/m.md with explicit slug');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      const accentRows = await engine.executeRaw<{ compiled_truth: string; vis: string | null }>(
        `SELECT compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'réunions/m' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(accentRows[0]?.compiled_truth).toBe('CANONICAL ACCENT DB BODY');
      expect(accentRows[0]?.vis).toBe('private');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'réunions/m', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);

    test('rename inside db_only folder preserves private visibility label and identity across file move, subfolder move, and held replay', async () => {
      const { sourceId, repo, home } = await makeClassicSource('rename-within-db-only');
      const body = 'Private meeting note body that must remain private across in-tier moves.\n'.repeat(6);
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/m1.md', 'M1', '', body + 'one');
      writeMd(repo, 'meetings/2025/a.md', 'S1', '', body + 'sub1');
      writeMd(repo, 'meetings/2025/b.md', 'S2', '', body + 'sub2');
      writeMd(repo, 'meetings/2025/c.md', 'S3', '', body + 'sub3');
      writeMd(repo, 'meetings/old.md', 'Old', 'slug: meetings/old', body + 'held');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md', 'meetings/2025/a.md', 'meetings/2025/b.md', 'meetings/2025/c.md', 'meetings/old.md');
      commitAll(repo, 'seed tracked db_only files');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Mark all five private in DB only (not in Git files).
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug LIKE 'meetings/%'`,
        [sourceId],
      );
      const remoteCtx = { engine, remote: true, localFederatedSourceIds: [sourceId] } as unknown as OperationContext;

      // 1. Single-file rename inside meetings/
      git(repo, 'mv', 'meetings/m1.md', 'meetings/m2.md');
      commitAll(repo, 'move m1 to m2 within db_only');
      await runClassicSync(home, { repoPath: repo, sourceId });
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/m1');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/m2');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/m2', source_id: sourceId })).rejects.toThrow('Page not found');

      // 2. Subfolder rename inside meetings/
      git(repo, 'mv', 'meetings/2025', 'meetings/archive-2025');
      commitAll(repo, 'rename subfolder within db_only');
      await runClassicSync(home, { repoPath: repo, sourceId });
      for (const s of ['meetings/archive-2025/a', 'meetings/archive-2025/b', 'meetings/archive-2025/c']) {
        expect(await liveSlugs(engine, sourceId)).toContain(s);
        await expect(operationsByName.get_page.handler(remoteCtx, { slug: s, source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3. Held rename replay within db_only (meetings/old.md -> meetings/new.md)
      git(repo, 'mv', 'meetings/old.md', 'meetings/new.md');
      commitAll(repo, 'rename held on stale slug within db_only');
      await runClassicSync(home, { repoPath: repo, sourceId });
      writeMd(repo, 'meetings/new.md', 'Old', '', body + 'held');
      git(repo, 'add', '-f', 'meetings/new.md');
      commitAll(repo, 'fix destination frontmatter');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/old');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/new');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/new', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);

    test('import dedup with frontmatter.id never moves protected db_only or invalid-config origin onto tracked path', async () => {
      const { sourceId, repo, home } = await makeClassicSource('dedup-id-protected-move');
      const body = 'Shared private body with explicit frontmatter id for dedup move guard.\n'.repeat(6);
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - private/\n');
      writeMd(repo, 'private/a.md', 'Private A', 'id: ext-private-1', body);
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      git(repo, 'add', '-f', 'gbrain.yml', 'private/a.md', 'people/alice-example.md');
      commitAll(repo, 'seed private page with frontmatter id');
      await runClassicSync(home, { repoPath: repo, sourceId });

      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'NEWER PRIVATE DB TEXT', frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'private/a'`,
        [sourceId],
      );

      // Untrack and remove private/a.md from checkout disk, then add public/a.md carrying the same id:.
      git(repo, 'rm', '-q', 'private/a.md');
      writeMd(repo, 'public/a.md', 'Private A', 'id: ext-private-1', body);
      commitAll(repo, 'remove private/a and add public/a with same frontmatter id');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });

      const privRows = await engine.executeRaw<{ slug: string; compiled_truth: string; vis: string | null }>(
        `SELECT slug, compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'private/a' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(privRows).toHaveLength(1);
      expect(privRows[0]!.compiled_truth).toBe('NEWER PRIVATE DB TEXT');
      expect(privRows[0]!.vis).toBe('private');

      // Same guard under invalid/overlapping gbrain.yml (unknown verdict).
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - private/\n  db_only:\n    - private/\n');
      writeMd(repo, 'public/b.md', 'Private A', 'id: ext-private-1', body + '\nextra');
      commitAll(repo, 'invalid config plus another same-id copy');
      await runClassicSync(home, { repoPath: repo, sourceId });
      const privAfterInvalid = await engine.executeRaw<{ compiled_truth: string; vis: string | null }>(
        `SELECT compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'private/a' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(privAfterInvalid).toHaveLength(1);
      expect(privAfterInvalid[0]!.compiled_truth).toBe('NEWER PRIVATE DB TEXT');
      expect(privAfterInvalid[0]!.vis).toBe('private');
    }, 150_000);

    test('monorepo and invalid-config tracked edits preserve DB-only private labels and scoped git-root unprefixed override deletes stay protected', async () => {
      const monoRoot = join(workDir, `mono-import-vis-${++seq}`);
      mkdirSync(join(monoRoot, 'notes/private'), { recursive: true });
      mkdirSync(join(monoRoot, 'team/private'), { recursive: true });
      git(monoRoot, 'init', '-qb', 'main');
      writeFileSync(join(monoRoot, 'gbrain.yml'), 'storage:\n  db_only:\n    - notes/private/\n    - private/\n');
      writeFileSync(join(monoRoot, 'team/gbrain.yml'), 'storage:\n  db_only:\n    - private/\n');
      writeMd(monoRoot, 'notes/private/a.md', 'Notes Private A', '', 'v1');
      writeMd(monoRoot, 'notes/inbox/a.md', 'Inbox Override', 'slug: private/a', 'override-body');
      writeMd(monoRoot, 'team/private/a.md', 'Team Private A', '', 'team-v1');
      commitAll(monoRoot, 'seed monorepo visibility fixture');

      const notesSrcId = `mono-notes-vis-${++seq}`;
      const teamSrcId = `mono-team-vis-${++seq}`;
      const notesHome = join(workDir, `home-${notesSrcId}`);
      const teamHome = join(workDir, `home-${teamSrcId}`);
      mkdirSync(notesHome, { recursive: true });
      mkdirSync(teamHome, { recursive: true });
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [notesSrcId, join(monoRoot, 'notes')]);
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [teamSrcId, monoRoot]);

      await runClassicSync(notesHome, { repoPath: join(monoRoot, 'notes'), sourceId: notesSrcId });
      await runClassicSync(teamHome, { repoPath: monoRoot, sourceId: teamSrcId, srcSubpath: 'team' });

      await engine.executeRaw(
        `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'private/a'`,
        [notesSrcId],
      );
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'team/private/a'`,
        [teamSrcId],
      );

      writeMd(monoRoot, 'notes/private/a.md', 'Notes Private A', '', 'v2 without visibility');
      writeMd(monoRoot, 'team/private/a.md', 'Team Private A', '', 'team-v2 without visibility');
      commitAll(monoRoot, 'edit tracked db_only files across monorepo sources');
      await runClassicSync(notesHome, { repoPath: join(monoRoot, 'notes'), sourceId: notesSrcId });
      await runClassicSync(teamHome, { repoPath: monoRoot, sourceId: teamSrcId, srcSubpath: 'team' });

      const notesVis = await engine.executeRaw<{ vis: string | null }>(`SELECT frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'private/a' AND deleted_at IS NULL`, [notesSrcId]);
      const teamVis = await engine.executeRaw<{ vis: string | null }>(`SELECT frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'team/private/a' AND deleted_at IS NULL`, [teamSrcId]);
      expect(notesVis[0]?.vis).toBe('private');
      expect(teamVis[0]?.vis).toBe('private');

      // Invalid gbrain.yml (overlapping tiers) must also preserve stored visibility: private on tracked edits.
      writeFileSync(join(monoRoot, 'team/gbrain.yml'), 'storage:\n  db_tracked:\n    - private/\n  db_only:\n    - private/\n');
      writeMd(monoRoot, 'team/private/a.md', 'Team Private A', '', 'team-v3 under invalid config');
      commitAll(monoRoot, 'edit under overlapping gbrain.yml');
      await runClassicSync(teamHome, { repoPath: monoRoot, sourceId: teamSrcId, srcSubpath: 'team' });
      const teamVisInvalid = await engine.executeRaw<{ vis: string | null }>(`SELECT frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'team/private/a' AND deleted_at IS NULL`, [teamSrcId]);
      expect(teamVisInvalid[0]?.vis).toBe('private');

      // Finding F: scoped git-root (--src-subpath notes) delete of legacy unprefixed frontmatter override
      // slug=private/a stored at notes/inbox/a.md must check repo-root db_only rule private/.
      const scopedSrcId = `mono-override-del-${++seq}`;
      const scopedHome = join(workDir, `home-${scopedSrcId}`);
      mkdirSync(scopedHome, { recursive: true });
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [scopedSrcId, monoRoot]);
      await runClassicSync(scopedHome, { repoPath: monoRoot, sourceId: scopedSrcId, srcSubpath: 'notes' });
      await engine.executeRaw(
        `INSERT INTO pages (slug, type, title, compiled_truth, source_id, source_path, content_hash) VALUES ('private/a', 'note', 'Legacy Override', 'override-body', $1, 'notes/inbox/a.md', 'hash-override-1') ON CONFLICT (source_id, slug) DO UPDATE SET source_path = 'notes/inbox/a.md', deleted_at = NULL`,
        [scopedSrcId],
      );
      git(monoRoot, 'rm', '-q', 'notes/inbox/a.md');
      commitAll(monoRoot, 'remove notes/inbox/a.md backing legacy unprefixed private/a');
      await runClassicSync(scopedHome, { repoPath: monoRoot, sourceId: scopedSrcId, srcSubpath: 'notes' });
      expect(await liveSlugs(engine, scopedSrcId)).toContain('private/a');
      await runClassicSync(scopedHome, { repoPath: monoRoot, sourceId: scopedSrcId, srcSubpath: 'notes', full: true });
      expect(await liveSlugs(engine, scopedSrcId)).toContain('private/a');
    }, 150_000);

    test('malformed storage.db_only lists and small-ordinary-population full/working-tree wipes fail closed', async () => {
      const malformedConfigs = [
        'storage:\n  db_only:\n    - [private/, meetings/]\n',
        'storage:\n  db_only: ["private/" "meetings/"]\n',
        'storage: {db_only: [private/]}\n',
        'storage:\n  "db_only": [private/]\n',
      ];
      for (const [idx, yml] of malformedConfigs.entries()) {
        const { sourceId, repo, home } = await makeClassicSource(`malformed-yml-${idx}`);
        writeMd(repo, 'private/a.md', 'Private A');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        commitAll(repo, 'seed malformed config case');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), yml);
        git(repo, 'rm', '-q', 'private/a.md');
        commitAll(repo, 'remove private/a under malformed gbrain.yml');
        const inc = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(inc.deleted).toBe(0);
        expect(inc.storage_invalid_kept).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual(['people/alice-example', 'private/a']);
      }

      // Finding N2: 25 db_only + 9 ordinary pages = 34 total (> 20); wiping both folders must trip
      // the mass-delete brake on BOTH working-tree sync and --full sync.
      const wipe = await makeClassicSource('small-ordinary-wipe');
      writeFileSync(join(wipe.repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      for (let i = 1; i <= 25; i++) writeMd(wipe.repo, `meetings/m${i}.md`, `M${i}`);
      for (let i = 1; i <= 9; i++) writeMd(wipe.repo, `people/p${i}.md`, `P${i}`);
      git(wipe.repo, 'add', '-f', 'gbrain.yml', 'meetings', 'people');
      commitAll(wipe.repo, 'seed 25 db_only + 9 ordinary pages');
      await runClassicSync(wipe.home, { repoPath: wipe.repo, sourceId: wipe.sourceId });

      rmSync(join(wipe.repo, 'meetings'), { recursive: true, force: true });
      rmSync(join(wipe.repo, 'people'), { recursive: true, force: true });
      const wt = await runClassicSync(wipe.home, { repoPath: wipe.repo, sourceId: wipe.sourceId, workingTree: true });
      expect(wt.deleted).toBe(0);
      expect((await liveSlugs(engine, wipe.sourceId)).filter(s => s.startsWith('people/')).length).toBe(9);

      const full = await runClassicSync(wipe.home, { repoPath: wipe.repo, sourceId: wipe.sourceId, full: true });
      expect(full.deleted).toBe(0);
      expect((await liveSlugs(engine, wipe.sourceId)).filter(s => s.startsWith('people/')).length).toBe(9);
    }, 150_000);

    test('Pass 4 F1 + B2 + M2: nested/quoted/glob/mapping db_only fails closed and trailing comma stays valid for writeDreamPageFile', async () => {
      // B2: trailing comma in flow list must stay valid (master parity) and protect writeDreamPageFile.
      const trailing = await makeClassicSource('p4-trailing-comma');
      writeFileSync(join(trailing.repo, 'gbrain.yml'), 'storage:\n  db_only: [meetings/, people/,]\n');
      writeMd(trailing.repo, 'people/alice-example.md', 'Alice Example');
      commitAll(trailing.repo, 'seed trailing comma config');
      await runClassicSync(trailing.home, { repoPath: trailing.repo, sourceId: trailing.sourceId });

      const parsedTrailing = loadStorageConfig(trailing.repo);
      expect(parsedTrailing?.db_only).toEqual(['meetings/', 'people/']);
      expect(hasUnresolvedDbOnlyDeclaration(trailing.repo, parsedTrailing)).toBe(false);
      await engine.putPage('meetings/z', {
        type: 'meeting',
        title: 'Private Z',
        compiled_truth: 'PRIVATE DREAM BODY',
        timeline: '',
        frontmatter: { visibility: 'private' },
      }, { sourceId: trailing.sourceId });
      const dreamRes = await writeDreamPageFile(engine, trailing.repo, 'meetings/z', trailing.sourceId, {
        nativeSourceId: trailing.sourceId,
        markdown: '---\ntitle: Private Z\n---\nPRIVATE DREAM BODY\n',
      });
      expect(dreamRes).toEqual({ written: false, skipped: 'db_only' });
      expect(existsSync(join(trailing.repo, 'meetings/z.md'))).toBe(false);

      // F1 + M2 + B2 malformed: nested block list, quoted inline storage, multi-line flow storage, mapping item, glob item, unclosed quote
      const badYamls = [
        'storage:\n  db_only:\n    - - private/\n      - meetings/\n',
        '"storage": {db_only: [private/]}\n',
        'storage: {\n  db_tracked: [people/], db_only: [private/]\n}\n',
        'storage:\n  db_only:\n    - dir: private/\n',
        'storage:\n  db_only:\n    - private/**\n',
        'storage:\n  db_only:\n    - "private/\n',
      ];
      for (const [idx, yml] of badYamls.entries()) {
        const { sourceId, repo, home } = await makeClassicSource(`p4-bad-yml-${idx}`);
        writeMd(repo, 'private/a.md', 'Private A');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        commitAll(repo, 'seed bad yml');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), yml);
        expect(hasUnresolvedDbOnlyDeclaration(repo, loadStorageConfig(repo))).toBe(true);
        // writeDreamPageFile must also fail closed on unresolved db_only declaration.
        const dreamBad = await writeDreamPageFile(engine, repo, 'private/z', sourceId, {
          nativeSourceId: sourceId,
          markdown: '---\ntitle: Z\n---\nSECRET\n',
        });
        expect(dreamBad).toEqual({ written: false, skipped: 'db_only' });
        expect(existsSync(join(repo, 'private/z.md'))).toBe(false);

        git(repo, 'rm', '-q', 'private/a.md');
        commitAll(repo, 'delete private/a under malformed yml');
        const inc = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(inc.deleted).toBe(0);
        expect(inc.storage_invalid_kept).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual(['people/alice-example', 'private/a']);
      }
    }, 150_000);

    test('Pass 4 F2: case-only rename with raw-case frontmatter slug (.md and .mdx) does not rebind or overwrite canonical db_only row', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p4-case-rename');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/x/\n');
      const bodyA = 'Shared content body for case-only rename protection test A.\n'.repeat(6);
      const bodyB = 'Shared content body for case-only held replay protection test B.\n'.repeat(6);
      writeMd(repo, 'media/x/A.md', 'Alpha', 'slug: media/x/A', bodyA);
      writeMd(repo, 'media/x/B.mdx', 'Beta', 'slug: media/x/B', bodyB);
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      git(repo, 'add', '-f', 'gbrain.yml', 'media/x/A.md', 'media/x/B.mdx', 'people/alice-example.md');
      commitAll(repo, 'seed uppercase media/x files');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Update DB canonical text + private label on both rows.
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL DB ALPHA', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'media/x/a'`,
        [sourceId],
      );
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL DB BETA', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'media/x/b'`,
        [sourceId],
      );

      // Rename media/x/A.md -> media/x/a.md retaining slug: media/x/A and older body.
      git(repo, 'mv', 'media/x/A.md', 'media/x/a.md');
      commitAll(repo, 'case-only rename media/x/A.md -> media/x/a.md');
      await runClassicSync(home, { repoPath: repo, sourceId });

      const rowsA = await engine.executeRaw<{ compiled_truth: string; source_path: string; vis: string | null }>(
        `SELECT compiled_truth, source_path, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'media/x/a' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(rowsA.length).toBe(1);
      expect(rowsA[0]!.compiled_truth).toBe('CANONICAL DB ALPHA');
      expect(rowsA[0]!.source_path).toBe('media/x/A.md');
      expect(rowsA[0]!.vis).toBe('private');

      // Held rename replay with .mdx case-only destination: initially held by mismatched slug, then fixed to slug: media/x/B.
      git(repo, 'mv', 'media/x/B.mdx', 'media/x/b.mdx');
      writeMd(repo, 'media/x/b.mdx', 'Beta', 'slug: wrong/other', bodyB);
      commitAll(repo, 'hold media/x/b.mdx rename via frontmatter slug conflict');
      await runClassicSync(home, { repoPath: repo, sourceId });

      writeMd(repo, 'media/x/b.mdx', 'Beta', 'slug: media/x/B', bodyB);
      commitAll(repo, 'fix media/x/b.mdx to raw-case frontmatter slug');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });

      const rowsB = await engine.executeRaw<{ compiled_truth: string; source_path: string; vis: string | null }>(
        `SELECT compiled_truth, source_path, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'media/x/b' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(rowsB.length).toBe(1);
      expect(rowsB[0]!.compiled_truth).toBe('CANONICAL DB BETA');
      expect(rowsB[0]!.source_path).toBe('media/x/B.mdx');
      expect(rowsB[0]!.vis).toBe('private');
    }, 150_000);

    test('Pass 4 F3: standalone import from child directory inside configured source root keeps destination storage.db_only authority', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p4-child-import');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/x/\n');
      writeMd(repo, 'media/x/a.md', 'Tracked A', '', 'Original A.');
      writeMd(repo, 'media/x/Alias.md', 'Alias Page', '', 'Original Alias.');
      git(repo, 'add', '-f', 'gbrain.yml', 'media/x/a.md', 'media/x/Alias.md');
      commitAll(repo, 'seed destination repo');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Mark media/x/a private with a managed takes fence; untrack media/x/Alias.md and mark private.
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'Original A.\n\n## Takes\n<!-- gbrain:takes:begin -->\n- Durable take\n<!-- gbrain:takes:end -->', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'media/x/a'`,
        [sourceId],
      );
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL ALIAS DB', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'media/x/alias'`,
        [sourceId],
      );
      git(repo, 'rm', '-q', 'media/x/Alias.md');
      commitAll(repo, 'remove Alias.md');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Import from child directory <repo>/staging containing media/x/a.md and media/x/alias.md into the same source.
      const stagingDir = join(repo, 'staging');
      writeMd(stagingDir, 'media/x/a.md', 'Tracked A', '', 'Updated A from staging.');
      writeMd(stagingDir, 'media/x/alias.md', 'Alias Page', '', 'STALE STAGING ALIAS');

      expect(await isImportDbOnlySlug(engine, sourceId, 'media/x/a', stagingDir, 'media/x/a.md')).toBe(true);
      const aliasPage = await engine.getPage('media/x/alias', { sourceId });
      expect(await protectedDbOnlySlugCollisionOwner(engine, sourceId, aliasPage, stagingDir, 'media/x/alias.md')).toBe('media/x/Alias.md');

      await importFromFile(engine, join(stagingDir, 'media/x/a.md'), 'media/x/a.md', { noEmbed: true, sourceId });
      const resAlias = await importFromFile(engine, join(stagingDir, 'media/x/alias.md'), 'media/x/alias.md', { noEmbed: true, sourceId });
      expect(resAlias.skip_reason).toBe('slug_collision');

      const rowA = await engine.executeRaw<{ compiled_truth: string; vis: string | null }>(
        `SELECT compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'media/x/a' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(rowA[0]!.vis).toBe('private');
      expect(rowA[0]!.compiled_truth).toContain('<!-- gbrain:takes:begin -->');
      const rowAlias = await engine.executeRaw<{ compiled_truth: string; vis: string | null; source_path: string }>(
        `SELECT compiled_truth, frontmatter->>'visibility' AS vis, source_path FROM pages WHERE source_id = $1 AND slug = 'media/x/alias' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(rowAlias[0]!.compiled_truth).toBe('CANONICAL ALIAS DB');
      expect(rowAlias[0]!.vis).toBe('private');
      expect(rowAlias[0]!.source_path).toBe('media/x/Alias.md');
    }, 150_000);

    test('Pass 4 B1 + F4 + L2: in-tier db_only moves on sync --full, amended commits, and chained renames keep visibility: private with zero public copies', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p4-intier-full-chain');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      const bodyId = 'Private meeting with external frontmatter id for full sync and amend move test.\n'.repeat(5);
      const bodyNoId = 'Private meeting without frontmatter id for first-seen full sync rename test.\n'.repeat(5);
      const bodyP1 = 'Chained private meeting one content.\n'.repeat(5);
      const bodyP2 = 'Chained private meeting two content.\n'.repeat(5);
      writeMd(repo, 'meetings/a.md', 'With ID', 'id: move-id-1', bodyId);
      writeMd(repo, 'meetings/old.md', 'No ID', '', bodyNoId);
      writeMd(repo, 'meetings/p1.md', 'Chain One', '', bodyP1);
      writeMd(repo, 'meetings/p2.md', 'Chain Two', '', bodyP2);
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings', 'people');
      commitAll(repo, 'seed in-tier full/chain fixtures');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Mark all 4 db_only rows private in DB only (not in markdown frontmatter).
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug LIKE 'meetings/%'`,
        [sourceId],
      );

      const remoteCtx = { engine, remote: true, localFederatedSourceIds: [sourceId] } as unknown as OperationContext;

      // (a) B1: git mv with frontmatter.id + edit + amended commit -> sync --full must move in place keeping private.
      git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
      writeMd(repo, 'meetings/b.md', 'With ID', 'id: move-id-1', bodyId + '\nAmended edit.');
      git(repo, 'add', '-f', 'meetings/b.md');
      git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '--amend', '--no-edit');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/a');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');

      // Delayed B1 variant: pure identical git mv -> sync --full -> subsequent edit stays private single row.
      git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
      commitAll(repo, 'identical move meetings/b -> meetings/c');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      writeMd(repo, 'meetings/c.md', 'With ID', 'id: move-id-1', bodyId + '\nAmended edit.\nSecond edit.');
      commitAll(repo, 'edit meetings/c after identical full-sync move');
      await runClassicSync(home, { repoPath: repo, sourceId });
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/b');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');

      // (b) F4: pure rename WITHOUT frontmatter.id first observed by sync --full (before any incremental sync).
      git(repo, 'mv', 'meetings/old.md', 'meetings/new.md');
      commitAll(repo, 'pure rename without id');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/old');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/new');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/new', source_id: sourceId })).rejects.toThrow('Page not found');

      // (c) L2: chained rename inside db_only (p2 -> p3 and p1 -> p2 in one commit) keeps both private.
      git(repo, 'mv', 'meetings/p2.md', 'meetings/p3.md');
      git(repo, 'mv', 'meetings/p1.md', 'meetings/p2.md');
      commitAll(repo, 'chained rename p2->p3 and p1->p2');
      await runClassicSync(home, { repoPath: repo, sourceId });
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/p1');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/p2');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/p3');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/p2', source_id: sourceId })).rejects.toThrow('Page not found');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/p3', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);

    test('Pass 4 F5 + L1: paired untrack+copy inside db_only does not rekey still-present origin, and invalid-config rename holds destination without leaking private copy', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p4-untrack-and-invalid-mv');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      const copyBody = 'Identical body for paired untrack+copy inside same db_only tier.\n'.repeat(6);
      const secretBody = 'Confidential note moved while gbrain.yml is temporarily invalid.\n'.repeat(6);
      writeMd(repo, 'meetings/old.md', 'Old Stay', '', copyBody);
      writeMd(repo, 'meetings/secret.md', 'Secret Move', '', secretBody);
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings', 'people');
      commitAll(repo, 'seed F5 and L1 fixtures');
      await runClassicSync(home, { repoPath: repo, sourceId });

      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL OLD DB', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/old'`,
        [sourceId],
      );
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`,
        [sourceId],
      );

      // F5: git rm --cached keeps meetings/old.md on disk + force-add identical meetings/copy.md in same tier.
      git(repo, 'rm', '-q', '--cached', 'meetings/old.md');
      writeMd(repo, 'meetings/copy.md', 'Old Stay', '', copyBody);
      git(repo, 'add', '-f', 'meetings/copy.md');
      git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'paired untrack + copy inside db_only');
      expect(git(repo, 'diff', '--name-status', '-M', 'HEAD~1', 'HEAD')).toContain('R100\tmeetings/old.md\tmeetings/copy.md');
      expect(existsSync(join(repo, 'meetings/old.md'))).toBe(true);
      await runClassicSync(home, { repoPath: repo, sourceId });

      const oldRows = await engine.executeRaw<{ compiled_truth: string; vis: string | null }>(
        `SELECT compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/old' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(oldRows.length).toBe(1);
      expect(oldRows[0]!.compiled_truth).toBe('CANONICAL OLD DB');
      expect(oldRows[0]!.vis).toBe('private');

      // L1: real git mv inside db_only while gbrain.yml is invalid MUST NOT publish an unlabelled copy.
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
      git(repo, 'mv', 'meetings/secret.md', 'meetings/moved-invalid.md');
      git(repo, 'add', 'gbrain.yml');
      git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename inside db_only while gbrain.yml is invalid');
      const invRes = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(invRes.storage_invalid_kept).toBeGreaterThanOrEqual(1);
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/secret');
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved-invalid');

      const remoteCtx = { engine, remote: true, localFederatedSourceIds: [sourceId] } as unknown as OperationContext;
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/moved-invalid', source_id: sourceId })).rejects.toThrow('Page not found');

      // Fixing gbrain.yml and running full sync moves meetings/secret -> meetings/moved-invalid keeping private!
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      git(repo, 'add', 'gbrain.yml');
      git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'fix gbrain.yml');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/moved-invalid');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/moved-invalid', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);

    test('Pass 4 F6 + F7: flattened code aliases and >24MiB streamed Markdown respect protected db_only ownership and privacy', async () => {
      // F6: flattened --strategy code alias colliding with untracked db_only code file.
      const code = await makeClassicSource('p4-code-alias');
      writeFileSync(join(code.repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/x/\n');
      mkdirSync(join(code.repo, 'media/x'), { recursive: true });
      writeFileSync(join(code.repo, 'media/x/a.ts'), 'export const canonicalSecret = 1;\n');
      git(code.repo, 'add', '-f', 'gbrain.yml', 'media/x/a.ts');
      commitAll(code.repo, 'seed db_only code file');
      await runClassicSync(code.home, { repoPath: code.repo, sourceId: code.sourceId, strategy: 'code' });

      git(code.repo, 'rm', '-q', 'media/x/a.ts');
      writeFileSync(join(code.repo, 'media-x-a.ts'), 'export const spoofAlias = 2;\n');
      git(code.repo, 'add', '-f', 'media-x-a.ts');
      commitAll(code.repo, 'replace db_only code file with flattened alias');

      await runClassicSync(code.home, { repoPath: code.repo, sourceId: code.sourceId, strategy: 'code' });
      await runClassicSync(code.home, { repoPath: code.repo, sourceId: code.sourceId, strategy: 'code', full: true });

      const codeRows = await engine.executeRaw<{ compiled_truth: string; source_path: string }>(
        `SELECT compiled_truth, source_path FROM pages WHERE source_id = $1 AND slug = 'media-x-a-ts' AND deleted_at IS NULL`,
        [code.sourceId],
      );
      expect(codeRows.length).toBe(1);
      expect(codeRows[0]!.source_path).toBe('media/x/a.ts');
      expect(codeRows[0]!.compiled_truth).toContain('canonicalSecret');

      // Deleting the alias file must NOT delete the original db_only code page.
      git(code.repo, 'rm', '-q', 'media-x-a.ts');
      commitAll(code.repo, 'remove alias file');
      await runClassicSync(code.home, { repoPath: code.repo, sourceId: code.sourceId, strategy: 'code' });
      expect(await liveSlugs(engine, code.sourceId)).toContain('media-x-a-ts');

      // F7: >24MiB streamed Markdown must hold db_only edits (preserving visibility: private) and skip protected aliases.
      const prevSeg = await engine.getConfig('pages.segmented_storage');
      await engine.setConfig('pages.segmented_storage', 'on');
      try {
        const big = await makeClassicSource('p4-streamed-md');
        writeFileSync(join(big.repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/x/\n    - "Meeting Notes/"\n');
        writeMd(big.repo, 'media/x/big.md', 'Big Private', '', 'Original private text.');
        writeMd(big.repo, 'Meeting Notes/big-alias.md', 'Big Alias', '', 'Original alias text.');
        git(big.repo, 'add', '-f', 'gbrain.yml', 'media/x/big.md', 'Meeting Notes/big-alias.md');
        commitAll(big.repo, 'seed streamed db_only pages');
        await runClassicSync(big.home, { repoPath: big.repo, sourceId: big.sourceId });

        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('media/x/big', 'meeting-notes/big-alias')`,
          [big.sourceId],
        );
        git(big.repo, 'rm', '-q', 'Meeting Notes/big-alias.md');
        commitAll(big.repo, 'remove Meeting Notes/big-alias.md');
        await runClassicSync(big.home, { repoPath: big.repo, sourceId: big.sourceId });

        const policy = await readPageBodyPolicy(engine);
        expect(policy.segmented).toBe(true);
        const hugePad = 'Valid markdown paragraph text for streamed import guard verification.\n\n'.repeat(380_000);
        writeFileSync(join(big.repo, 'media/x/big.md'), `---\ntitle: Big Private\n---\n${hugePad}`);
        mkdirSync(join(big.repo, 'meeting-notes'), { recursive: true });
        writeFileSync(join(big.repo, 'meeting-notes/big-alias.md'), `---\ntitle: Big Alias\n---\n${hugePad}`);

        const bigEditRes = await importFromFile(engine, join(big.repo, 'media/x/big.md'), 'media/x/big.md', {
          noEmbed: true, sourceId: big.sourceId, bodyPolicy: policy,
        });
        expect(bigEditRes.status).toBe('skipped');
        expect(bigEditRes.skip_reason).toBe('file_too_large');
        expect(bigEditRes.error).toContain('db_only page edits require inline privacy and fence preservation');

        const bigAliasRes = await importFromFile(engine, join(big.repo, 'meeting-notes/big-alias.md'), 'meeting-notes/big-alias.md', {
          noEmbed: true, sourceId: big.sourceId, bodyPolicy: policy,
        });
        expect(bigAliasRes.status).toBe('skipped');
        expect(bigAliasRes.skip_reason).toBe('slug_collision');

        const bigRows = await engine.executeRaw<{ slug: string; vis: string | null; source_path: string }>(
          `SELECT slug, frontmatter->>'visibility' AS vis, source_path FROM pages WHERE source_id = $1 AND slug IN ('media/x/big', 'meeting-notes/big-alias') AND deleted_at IS NULL ORDER BY slug`,
          [big.sourceId],
        );
        expect(bigRows).toEqual([
          { slug: 'media/x/big', vis: 'private', source_path: 'media/x/big.md' },
          { slug: 'meeting-notes/big-alias', vis: 'private', source_path: 'Meeting Notes/big-alias.md' },
        ]);
      } finally {
        if (prevSeg === null || prevSeg === undefined) {
          await engine.executeRaw(`DELETE FROM config WHERE key = 'pages.segmented_storage'`, []);
        } else {
          await engine.setConfig('pages.segmented_storage', prevSeg);
        }
      }
    }, 150_000);

    test('Pass 5 B1 + B2 + B3 + RT5-3: anchored/indentless/dangling-symlink/case-folded db_only configs fail closed and Archive [old]/ resolves cleanly', async () => {
      // B1 + RT5-3: anchored flow mapping and indentless anchored/tagged/nested/glob/unclosed items must fail closed.
      const trickyYamls = [
        'storage: &tier {db_only: [meetings/]}\n',
        'storage:\n  db_only:\n  - people/\n  - &m meetings/\n',
        'storage:\n  db_only:\n  - people/\n  - !!str meetings/\n',
        'storage:\n  db_only:\n  - people/\n  - - meetings/\n',
        'storage:\n  db_only:\n  - people/\n  - [meetings/, x/]\n',
        'storage:\n  db_only:\n  - people/\n  - meetings/**\n',
        'storage:\n  db_only:\n  - people/\n  - "meetings/\n',
      ];
      for (const [idx, yml] of trickyYamls.entries()) {
        const { sourceId, repo, home } = await makeClassicSource(`p5-yaml-${idx}`);
        writeMd(repo, 'meetings/a.md', 'Meeting A');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        commitAll(repo, 'seed tricky yaml case');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), yml);
        expect(hasUnresolvedDbOnlyDeclaration(repo, loadStorageConfig(repo))).toBe(true);
        const dreamRes = await writeDreamPageFile(engine, repo, 'meetings/z', sourceId, {
          nativeSourceId: sourceId,
          markdown: '---\ntitle: Z\n---\nSECRET\n',
        });
        expect(dreamRes).toEqual({ written: false, skipped: 'db_only' });
        expect(existsSync(join(repo, 'meetings/z.md'))).toBe(false);

        git(repo, 'rm', '-q', 'meetings/a.md');
        commitAll(repo, 'remove meetings/a under tricky yaml');
        const inc = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(inc.deleted).toBe(0);
        expect(inc.storage_invalid_kept).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/a', 'people/alice-example']);
      }

      // RT5-3 regression: valid YAML literal dir `- Archive [old]/` resolves at both deeper and same indent
      // and is excluded by createSyncBaselineCommit.
      for (const [label, indent] of [['same', '  '], ['deeper', '    ']] as const) {
        const baseDir = join(workDir, `p5-archive-bracket-${label}-${++seq}`);
        mkdirSync(join(baseDir, 'Archive [old]'), { recursive: true });
        mkdirSync(join(baseDir, 'people'), { recursive: true });
        git(baseDir, 'init', '-qb', 'main');
        writeFileSync(join(baseDir, 'gbrain.yml'), `storage:\n  db_only:\n${indent}- Archive [old]/\n`);
        writeMd(baseDir, 'Archive [old]/s.md', 'Archived Secret');
        writeMd(baseDir, 'people/alice-example.md', 'Alice Example');
        const cfg = loadStorageConfig(baseDir);
        expect(cfg?.db_only).toEqual(['Archive [old]/']);
        expect(hasUnresolvedDbOnlyDeclaration(baseDir, cfg)).toBe(false);
        createSyncBaselineCommit(baseDir);
        const committed = git(baseDir, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter(Boolean);
        expect(committed).not.toContain('Archive [old]/s.md');
        expect(committed).toContain('people/alice-example.md');
      }

      // B2: dangling symlink gbrain.yml throws from loadStorageConfig/hasUnresolvedDbOnlyDeclaration
      // and fails closed in writeDreamPageFile (never writes or commits meetings/z.md).
      const sym = await makeClassicSource('p5-dangling-symlink');
      writeMd(sym.repo, 'people/alice-example.md', 'Alice Example');
      commitAll(sym.repo, 'seed dangling symlink write test');
      await runClassicSync(sym.home, { repoPath: sym.repo, sourceId: sym.sourceId });
      symlinkSync('/nonexistent/missing-gbrain.yml', join(sym.repo, 'gbrain.yml'));
      expect(() => loadStorageConfig(sym.repo)).toThrow();
      expect(() => hasUnresolvedDbOnlyDeclaration(sym.repo, null)).toThrow();
      const symDream = await writeDreamPageFile(engine, sym.repo, 'meetings/z', sym.sourceId, {
        nativeSourceId: sym.sourceId,
        markdown: '---\ntitle: Secret Z\n---\nPRIVATE\n',
      });
      expect(symDream).toEqual({ written: false, skipped: 'db_only' });
      expect(existsSync(join(sym.repo, 'meetings/z.md'))).toBe(false);

      // B3: uppercase db_only: [Meetings/] must match lowercase slug meetings/z in writeDreamPageFile.
      const upper = await makeClassicSource('p5-upper-db-only');
      writeFileSync(join(upper.repo, 'gbrain.yml'), 'storage:\n  db_only: [Meetings/]\n');
      writeMd(upper.repo, 'people/alice-example.md', 'Alice Example');
      commitAll(upper.repo, 'seed uppercase db_only');
      await runClassicSync(upper.home, { repoPath: upper.repo, sourceId: upper.sourceId });
      const upperDream = await writeDreamPageFile(engine, upper.repo, 'meetings/z', upper.sourceId, {
        nativeSourceId: upper.sourceId,
        markdown: '---\ntitle: Secret Upper\n---\nPRIVATE\n',
      });
      expect(upperDream).toEqual({ written: false, skipped: 'db_only' });
      expect(existsSync(join(upper.repo, 'meetings/z.md'))).toBe(false);
    }, 150_000);

    test('Pass 5 RT5-1: invalid gbrain.yml holds owner label repairs instead of writing DB-only and losing private labels', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p5-rt5-1-label-repair');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'people/alice-example.md', 'Alice Example', '', 'Sensitive HR record.');
      commitAll(repo, 'seed tracked page with invalid gbrain.yml');
      await runClassicSync(home, { repoPath: repo, sourceId });

      const target = await derivedFileTarget(engine, 'people/alice-example', sourceId);
      expect(target).toEqual({ ok: false, skipped: 'storage_invalid' });
      const ownerTarget = await ownerRepairFile(engine, sourceId, 'people/alice-example');
      expect(ownerTarget).toEqual({ ok: false, reason: 'storage_invalid' });

      const snap = await engine.readPageSnapshot('people/alice-example', { sourceId });
      expect(snap).not.toBeNull();
      const outcome = await writeLabelFile(engine, { source_id: sourceId, slug: 'people/alice-example' }, {
        revision: snap!.revision,
        content: '---\ntitle: Alice Example\nvisibility: private\n---\nSensitive HR record.\n',
        edit: { set: { visibility: 'private' }, remove: [] },
        embed: false,
        preview: 'gbrain repair visibility --slug people/alice-example',
        path: 'people/alice-example.md',
      });
      expect(typeof outcome).toBe('object');
      expect(outcome).toMatchObject({ applied: false, outcome: 'file_backed' });
      expect((outcome as { reason: string }).reason).toContain('storage_invalid');
      // File was not silently bypassed into a DB-only repair.
      const row = await engine.executeRaw<{ vis: string | null }>(
        `SELECT frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'people/alice-example'`,
        [sourceId],
      );
      expect(row[0]?.vis).toBeNull();
    }, 150_000);

    test('Pass 5 RT5-2 + RT5-5: identical stub or template-shared id in db_only never hijacks an existing absent-file db_only page', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p5-rt5-2-stub-dedup');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      commitAll(repo, 'seed db_only source');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Trigger A: standalone import of three identical standup stubs whose staging files are deleted after each import.
      const stub = '---\ntitle: Standup\n---\nNo updates today.\n';
      for (const rel of ['meetings/2025-12-01.md', 'meetings/2025-12-08.md', 'meetings/2025-12-15.md']) {
        mkdirSync(join(repo, 'meetings'), { recursive: true });
        writeFileSync(join(repo, rel), stub);
        await importFromFile(engine, join(repo, rel), rel, { noEmbed: true, sourceId });
        unlinkSync(join(repo, rel));
      }
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meetings/2025-12-01',
        'meetings/2025-12-08',
        'meetings/2025-12-15',
        'people/alice-example',
      ]);

      // Trigger B (classic sync) + RT5-5 (shared template id): remove untracked stubs, then commit new identical/shared-id files.
      writeMd(repo, 'meetings/stub-a.md', 'Stub', '', 'Identical stub body.');
      writeMd(repo, 'meetings/w1.md', 'Weekly', 'id: shared-tpl-1', 'Week 1 private notes.');
      git(repo, 'add', '-f', 'meetings/stub-a.md', 'meetings/w1.md');
      commitAll(repo, 'seed stub-a and w1');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL W1 DB TEXT' WHERE source_id = $1 AND slug = 'meetings/w1'`,
        [sourceId],
      );

      git(repo, 'rm', '-q', 'meetings/stub-a.md', 'meetings/w1.md');
      commitAll(repo, 'remove stub-a and w1 from git');
      await runClassicSync(home, { repoPath: repo, sourceId });

      writeMd(repo, 'meetings/stub-b.md', 'Stub', '', 'Identical stub body.');
      writeMd(repo, 'meetings/w2.md', 'Weekly', 'id: shared-tpl-1', 'Week 2 completely different notes.');
      git(repo, 'add', '-f', 'meetings/stub-b.md', 'meetings/w2.md');
      commitAll(repo, 'add identical stub-b and shared-id w2');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });

      const slugs = await liveSlugs(engine, sourceId);
      expect(slugs).toContain('meetings/stub-a');
      expect(slugs).toContain('meetings/stub-b');
      expect(slugs).toContain('meetings/w1');
      expect(slugs).toContain('meetings/w2');
      const w1Row = await engine.executeRaw<{ compiled_truth: string }>(
        `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/w1' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(w1Row[0]?.compiled_truth).toBe('CANONICAL W1 DB TEXT');
    }, 150_000);

    test('Pass 5 B4 + RT5-4: invalid-config rename holds persist across edits, sync --full, direct --full, and DB revision changes', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private meeting body that must never leak unlabelled.\n'.repeat(6);

      // Row 1: invalid config + git mv -> incremental sync -> STILL invalid + edit moved.md + incremental sync -> must stay held.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-rt5-4-row1');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/secret.md', 'Secret 1', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed row1');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'rename while invalid');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/moved.md', 'Secret 1', '', body + '\nEdited while still invalid.');
        git(repo, 'add', '-f', 'meetings/moved.md');
        commitAll(repo, 'edit moved while still invalid');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/secret');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // Row 2: invalid config + git mv + 1-line edit in same commit (Git R095) -> sync -> fix config -> sync --full -> moves keeping private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-rt5-4-row2');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/secret.md', 'Secret 2', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed row2');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        writeMd(repo, 'meetings/moved.md', 'Secret 2', '', body + '\nOne-line edit in rename commit.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/moved.md');
        commitAll(repo, 'edited rename while invalid');
        await runClassicSync(home, { repoPath: repo, sourceId });
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'fix gbrain.yml');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/secret');
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/moved');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // Row 3: invalid config + git mv -> DIRECT sync --full (no prior incremental sync) -> must hold, never publish.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-rt5-4-row3');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/secret.md', 'Secret 3', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed row3');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'rename while invalid before direct full sync');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/secret');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // Row 4: invalid config + git mv -> sync -> DB row revision changes -> fix config -> sync --full -> stays held (rename_source_changed), never leaks.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-rt5-4-row4');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/secret.md', 'Secret 4', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed row4');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'rename while invalid row4');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Mutate the DB row's body & revision while the rename is held.
        await engine.putPage('meetings/secret', {
          type: 'meeting',
          title: 'Secret 4',
          compiled_truth: 'DB-ONLY UPDATE WHILE HELD',
          timeline: '',
          frontmatter: { visibility: 'private' },
        }, { sourceId });
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'fix gbrain.yml after DB edit');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/secret');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 5 B5 + B6 + B7: edited chained db_only renames preserve privacy, case-collision full replay respects #3942 ownership, and conflicting frontmatter ids veto replay', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // B5a (incremental) + B5b (full): chained db_only move p2->p3, p1->p2 with an edit on p2 (and short-file edit on both).
      for (const mode of ['incremental', 'full'] as const) {
        const { sourceId, repo, home } = await makeClassicSource(`p5-b5-chain-${mode}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const bodyP1 = 'Alpha private roadmap details for meeting one.\n'.repeat(12);
        const bodyP2 = 'Beta confidential hiring notes for meeting two.\n'.repeat(12);
        writeMd(repo, 'meetings/p1.md', 'Chain Alpha', '', bodyP1);
        writeMd(repo, 'meetings/p2.md', 'Chain Beta', '', bodyP2);
        writeMd(repo, 'meetings/s1.md', 'Short One', '', 'Short secret body one.');
        writeMd(repo, 'meetings/s2.md', 'Short Two', '', 'Short secret body two.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings');
        commitAll(repo, 'seed edited chain fixtures');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug LIKE 'meetings/%'`,
          [sourceId],
        );

        git(repo, 'mv', 'meetings/p2.md', 'meetings/p3.md');
        git(repo, 'mv', 'meetings/p1.md', 'meetings/p2.md');
        writeMd(repo, 'meetings/p2.md', 'Chain Alpha', '', bodyP1 + '\nOne appended line on moved p2.');
        git(repo, 'mv', 'meetings/s2.md', 'meetings/s3.md');
        git(repo, 'mv', 'meetings/s1.md', 'meetings/s2.md');
        writeMd(repo, 'meetings/s2.md', 'Short One', '', 'Short secret body one.\nAppended.');
        writeMd(repo, 'meetings/s3.md', 'Short Two', '', 'Short secret body two.\nAppended.');
        git(repo, 'add', '-f', 'meetings/p2.md', 'meetings/p3.md', 'meetings/s2.md', 'meetings/s3.md');
        commitAll(repo, 'edited chained renames');

        await runClassicSync(home, { repoPath: repo, sourceId, full: mode === 'full' });
        for (const s of ['meetings/p2', 'meetings/p3', 'meetings/s2', 'meetings/s3']) {
          expect(await liveSlugs(engine, sourceId)).toContain(s);
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: s, source_id: sourceId })).rejects.toThrow('Page not found');
        }
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/p1');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/s1');
      }

      // B6: case-sensitive collision twin meetings/a.md -> meetings/b.md on sync --full must NOT steal meetings/A.md's private row.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-b6-case-twin');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/A.md', 'Private Upper', '', 'SECRET UPPER BODY');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/A.md');
        commitAll(repo, 'seed uppercase private page');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeMd(repo, 'meetings/a.md', 'Skipped Lower', '', 'UNRELATED LOWER BODY\n'.repeat(6));
        git(repo, 'add', '-f', 'meetings/a.md');
        commitAll(repo, 'add colliding lowercase twin');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'rename only the skipped lowercase twin to b.md');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const upperRow = await engine.executeRaw<{ source_path: string; vis: string | null; compiled_truth: string }>(
          `SELECT source_path, frontmatter->>'visibility' AS vis, compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/a' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(upperRow).toHaveLength(1);
        expect(upperRow[0]!.source_path).toBe('meetings/A.md');
        expect(upperRow[0]!.vis).toBe('private');
        expect(upperRow[0]!.compiled_truth).toContain('SECRET UPPER BODY');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/a', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // B7: sync --full replay must apply confirmRenameIdentities and reject conflicting frontmatter.id pairs.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-b7-id-veto');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const boiler = Array.from({ length: 40 }, (_, i) => `Standard template boilerplate line number ${i}.`).join('\n');
        writeMd(repo, 'meetings/id-first.md', 'First Note', 'id: first', `${boiler}\nFirst tail.`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/id-first.md');
        commitAll(repo, 'seed first id page');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/id-first'`, [sourceId]);

        const [beforeFirst] = await engine.executeRaw<{ id: number | string }>(
          `SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/id-first'`,
          [sourceId],
        );
        git(repo, 'rm', '-q', 'meetings/id-first.md');
        writeMd(repo, 'meetings/id-second.md', 'Second Note', 'id: second', `${boiler}\nSecond tail.`);
        git(repo, 'add', '-f', 'meetings/id-second.md');
        commitAll(repo, 'delete id:first and add high-similarity id:second');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const rows = await engine.executeRaw<{ id: number | string; slug: string; fm_id: string | null; vis: string | null }>(
          `SELECT id, slug, frontmatter->>'id' AS fm_id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug IN ('meetings/id-first', 'meetings/id-second') AND deleted_at IS NULL ORDER BY slug`,
          [sourceId],
        );
        expect(rows.map(r => r.slug)).toEqual(['meetings/id-first', 'meetings/id-second']);
        expect(Number(rows[0]!.id)).toBe(Number(beforeFirst!.id));
        expect(rows[0]!.fm_id).toBe('first');
        expect(rows[0]!.vis).toBe('private');
        expect(Number(rows[1]!.id)).not.toBe(Number(beforeFirst!.id));
        expect(rows[1]!.fm_id).toBe('second');
      }
    }, 150_000);
    test('Pass 6 RT6-1 + OV-C: copy-plus-edit-original in db_only keeps original page id, versions, and visibility: private', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const long = Array.from({ length: 30 }, (_, i) => `Private roadmap paragraph ${i} about acme-example.`).join('\n');

      for (const full of [false, true]) {
        // snap + snapdata: exact copy then edit original; original must keep id, versions, and private label.
        {
          const { sourceId, repo, home } = await makeClassicSource(`p6-rt6-1-snap-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/plan.md', 'Plan', '', long);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/plan.md');
          commitAll(repo, 'seed plan');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/plan'`, [sourceId]);
          const [before] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/plan'`, [sourceId]);
          await engine.executeRaw(`INSERT INTO page_versions (page_id, compiled_truth) VALUES ($1, 'plan-history-marker')`, [Number(before!.id)]);

          copyFileSync(join(repo, 'meetings/plan.md'), join(repo, 'meetings/plan-v1.md'));
          writeMd(repo, 'meetings/plan.md', 'Plan', '', `${long}\nNEW SECRET: acquisition terms for acme-example.`);
          git(repo, 'add', '-f', 'meetings/plan.md', 'meetings/plan-v1.md');
          commitAll(repo, 'snapshot copy + edit original');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          const [afterPlan] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
            `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/plan' AND deleted_at IS NULL`,
            [sourceId],
          );
          expect(Number(afterPlan?.id)).toBe(Number(before!.id));
          expect(afterPlan?.vis).toBe('private');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/plan', source_id: sourceId })).rejects.toThrow('Page not found');
          const [vers] = await engine.executeRaw<{ n: number }>(
            `SELECT count(*)::int AS n FROM page_versions WHERE page_id = $1 AND compiled_truth = 'plan-history-marker'`,
            [Number(before!.id)],
          );
          expect(Number(vers?.n)).toBe(1);
        }

        // stub + snapedit + leavestub: template stub, edited snapshot, and move-plus-reuse-path keep original private.
        {
          const { sourceId, repo, home } = await makeClassicSource(`p6-rt6-1-stub-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/mon.md', 'Daily', '', 'No notes yet.');
          writeMd(repo, 'meetings/x.md', 'X', '', 'Short secret.');
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/mon.md', 'meetings/x.md');
          commitAll(repo, 'seed stub and x');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/mon', 'meetings/x')`, [sourceId]);

          writeMd(repo, 'meetings/tue.md', 'Daily', '', 'No notes yet.');
          writeMd(repo, 'meetings/mon.md', 'Daily', '', 'SECRET MONDAY: confidential budget for alice-example.');
          git(repo, 'mv', 'meetings/x.md', 'meetings/y.md');
          writeMd(repo, 'meetings/x.md', 'X', '', 'Next secret agenda.');
          git(repo, 'add', '-f', 'meetings/tue.md', 'meetings/mon.md', 'meetings/x.md');
          commitAll(repo, 'fill monday + stub tuesday + reuse x');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/mon', source_id: sourceId })).rejects.toThrow('Page not found');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/x', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }

      // snapdirty: staged uncommitted copy + edit original on sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-rt6-1-snapdirty');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/plan.md', 'Plan', '', long);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/plan.md');
        commitAll(repo, 'seed dirty plan');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/plan'`, [sourceId]);

        copyFileSync(join(repo, 'meetings/plan.md'), join(repo, 'meetings/plan-v1.md'));
        writeMd(repo, 'meetings/plan.md', 'Plan', '', `${long}\nNEW STAGED SECRET`);
        git(repo, 'add', '-f', 'meetings/plan.md', 'meetings/plan-v1.md');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/plan', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 6 OV-A + RT6-2: sync.holds=fail blocks invalid-config rename advance, and twice-renamed held origins carry rename_from forward', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private meeting body that must never leak unlabelled.\n'.repeat(8);
      const validYml = 'storage:\n  db_only:\n    - meetings/\n';
      const badYml = 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n';

      // (a) Twice renamed while invalid (incremental and full): rename_from must carry from secret -> moved -> moved2.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p6-rt6-2-twice-bad-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        writeMd(repo, 'meetings/secret.md', 'Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), badYml);
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'mv1 bad');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        git(repo, 'mv', 'meetings/moved.md', 'meetings/moved2.md');
        commitAll(repo, 'mv2 bad');
        await runClassicSync(home, { repoPath: repo, sourceId, full });
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved2');

        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'fix config');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/moved2');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved2', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // (b) Second rename in the same commit that fixes gbrain.yml, then sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-rt6-2-twice-fixed-full');
        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        writeMd(repo, 'meetings/secret.md', 'Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), badYml);
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'mv1 bad');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        git(repo, 'mv', 'meetings/moved.md', 'meetings/moved2.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'fix + mv2');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/moved2');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved2', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // (c) sync.holds=fail: must NOT advance last_commit or publish unlabelled moved file (incremental and full).
      await engine.setConfig('sync.holds', 'fail');
      try {
        for (const full of [false, true]) {
          const { sourceId, repo, home } = await makeClassicSource(`p6-ov-a-holdsfail-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          writeMd(repo, 'meetings/secret.md', 'Secret', '', body);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
          commitAll(repo, 'seed');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

          writeFileSync(join(repo, 'gbrain.yml'), badYml);
          git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'mv bad');
          const blockedRes = await runClassicSync(home, { repoPath: repo, sourceId, full });
          expect(blockedRes.status).toBe('blocked_by_failures');
          expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');

          // Repeated runs while still invalid (past default auto-skip threshold of 3) must stay blocked and never publish moved.
          for (let attempt = 0; attempt < 3; attempt++) {
            const retryRes = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
            expect(retryRes.status).toBe('blocked_by_failures');
            expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');
          }

          // Fix config -> sync replays secret -> moved keeping visibility: private.
          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'fix');
          await runClassicSync(home, { repoPath: repo, sourceId, full: true });
          expect(await liveSlugs(engine, sourceId)).toContain('meetings/moved');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('Pass 6 OV-B: edited db_only chain preserves privacy even when 65 unrelated files are added in the same commit', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p6-ov-b-large-batch-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/s1.md', 'Short One', '', 'Short secret body one.');
        writeMd(repo, 'meetings/s2.md', 'Short Two', '', 'Short secret body two.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/s1.md', 'meetings/s2.md');
        commitAll(repo, 'seed short chain');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/s1', 'meetings/s2')`,
          [sourceId],
        );

        git(repo, 'mv', 'meetings/s2.md', 'meetings/s3.md');
        git(repo, 'mv', 'meetings/s1.md', 'meetings/s2.md');
        writeMd(repo, 'meetings/s2.md', 'Short One', '', 'Short secret body one.\nAppended.');
        writeMd(repo, 'meetings/s3.md', 'Short Two', '', 'Short secret body two.\nAppended.');
        for (let i = 0; i < 65; i++) {
          writeMd(repo, `notes/extra-${String(i).padStart(2, '0')}.md`, `Extra ${i}`, '', `Unrelated note content number ${i}.`);
        }
        git(repo, 'add', '-f', 'meetings/', 'notes/');
        commitAll(repo, 'edited chain plus 65 unrelated adds');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        for (const s of ['meetings/s2', 'meetings/s3']) {
          expect(await liveSlugs(engine, sourceId)).toContain(s);
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: s, source_id: sourceId })).rejects.toThrow('Page not found');
        }
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/s1');
      }
    }, 150_000);

    test('Pass 6 OV-D + OV-E: sync --full composes committed+staged moves and applies unique frontmatter.id move rule on heavily edited files', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private meeting notes for acme-example.\n'.repeat(8);

      // OV-D: committed a -> b followed by staged b -> c before sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-ov-d-two-step');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a -> b');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/a');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // OV-E: heavily edited db_only rename retaining unique frontmatter.id + title (Git emits D/A, not R050+).
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-ov-e-unique-id-full');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/orig.md', 'Board Memo', 'id: unique-board-memo-13034', 'Original brief paragraph one.\nOriginal brief paragraph two.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/orig.md');
        commitAll(repo, 'seed orig');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/orig'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/orig.md');
        const rewritten = Array.from({ length: 25 }, (_, i) => `Completely rewritten confidential paragraph ${i} with new board details.`).join('\n');
        writeMd(repo, 'meetings/renamed.md', 'Board Memo', 'id: unique-board-memo-13034', rewritten);
        git(repo, 'add', '-f', 'meetings/renamed.md');
        commitAll(repo, 'heavy rewrite rename retaining unique id and title');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/renamed');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/orig');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/renamed', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 6 OV-F: storageWriteVerdict and writeDreamPageFile match sync on ./meetings/ and monorepo ancestor Git-root db_only rules', async () => {
      // Sub-case 1: leading ./ in declared storage.db_only.
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-ov-f-dot-slash');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - ./meetings/\n');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        git(repo, 'add', '-f', 'gbrain.yml', 'people/alice-example.md');
        commitAll(repo, 'seed dot-slash');
        await runClassicSync(home, { repoPath: repo, sourceId });

        expect(storageWriteVerdict(repo, 'meetings/z', 'meetings/z.md')).toBe(true);
        const dt = await derivedFileTarget(engine, 'meetings/z', sourceId);
        expect(dt).toEqual({ ok: false, skipped: 'not_canonical' });
        const dw = await writeDreamPageFile(engine, repo, 'meetings/z', sourceId, { nativeSourceId: sourceId, markdown: '# Z\nSecret\n' });
        expect(dw.written).toBe(false);
        expect(existsSync(join(repo, 'meetings/z.md'))).toBe(false);
      }

      // Sub-case 2: monorepo subfolder source rooted at src/ with Git-root gbrain.yml declaring src/meetings/ (and sibling isolation for meetings/).
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-ov-f-monorepo');
        const subDir = join(repo, 'src');
        mkdirSync(join(subDir, 'people'), { recursive: true });
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - src/meetings/\n    - other/\n');
        writeMd(subDir, 'people/alice-example.md', 'Alice Example');
        git(repo, 'add', '-f', 'gbrain.yml', 'src/people/alice-example.md');
        commitAll(repo, 'seed monorepo root config');
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = $2`, [subDir, sourceId]);
        await runClassicSync(home, { repoPath: subDir, sourceId });

        expect(storageWriteVerdict(subDir, 'meetings/z', 'meetings/z.md')).toBe(true);
        expect(storageWriteVerdict(subDir, 'meetings/z')).toBe(true);
        expect(storageWriteVerdict(subDir, 'people/z', 'people/z.md')).toBe(false);
        const dt = await derivedFileTarget(engine, 'meetings/z', sourceId);
        expect(dt).toEqual({ ok: false, skipped: 'not_canonical' });
        const dw = await writeDreamPageFile(engine, subDir, 'meetings/z', sourceId, { nativeSourceId: sourceId, markdown: '# Z\nSecret\n' });
        expect(dw.written).toBe(false);
        expect(existsSync(join(subDir, 'meetings/z.md'))).toBe(false);

        // Sibling isolation: Git-root db_only: [meetings/] must NOT match src/meetings/!
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        expect(storageWriteVerdict(subDir, 'meetings/z', 'meetings/z.md')).toBe(false);
      }
    }, 150_000);

    test('Pass 6 RT6-3: out-of-Git move+edit of gitignored db_only file with frontmatter.id preserves original and inherits privacy labels', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private meeting body that must never leak unlabelled.\n'.repeat(8);

      // Path 1: gitignored db_only folder + sync --full --include-gitignored
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-rt6-3-ignored-sync');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        git(repo, 'add', 'gbrain.yml', '.gitignore', 'people/alice-example.md');
        commitAll(repo, 'seed gitignored meetings');

        writeMd(repo, 'meetings/a.md', 'Weekly', 'id: mtg-ignored-1', body);
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/b.md', 'Weekly', 'id: mtg-ignored-1', `${body}\nOne more secret line.`);
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        // Second pass must remain idempotent and private.
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/a');
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/a', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // Path 2: standalone runImport + importFromFile
      {
        const { sourceId, repo } = await makeClassicSource('p6-rt6-3-runimport');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Weekly', 'id: mtg-import-2', body);
        await runImport(engine, [repo, '--no-embed', '--source-id', sourceId], { sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/b.md', 'Weekly', 'id: mtg-import-2', `${body}\nOne more secret line.`);
        await runImport(engine, [repo, '--no-embed', '--source-id', sourceId], { sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/a', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');

        unlinkSync(join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/c.md', 'Weekly', 'id: mtg-import-2', `${body}\nThird secret line.`);
        await importFromFile(engine, join(repo, 'meetings/c.md'), 'meetings/c.md', { noEmbed: true, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);
    test('Pass 7 B1 + P7-RT-4 + B4: two-batch copy+edit keeps edited original private and rounded-50 edited chain stays confirmed', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // B1 / P7-RT-4: commit a -> b, then stage exact copy b -> c plus edit to still-present b, then sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-b1-twobatch-copy');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Plan', '', 'Short confidential plan for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a -> b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        writeMd(repo, 'meetings/b.md', 'Plan', '', 'Short confidential plan for acme-example.\nNEW SECRET LINE ON B.');
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // B4: edited chain where 26 tokens retained + 53 appended (200*26/105 = 49.52 -> rounds to 50) must stay confirmed.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-b4-rounding-50');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const baseWords = Array.from({ length: 22 }, (_, i) => `tok${i}`).join(' ');
        const extraWords = Array.from({ length: 53 }, (_, i) => `add${i}`).join(' ');
        writeMd(repo, 'meetings/a.md', 'Chain A', '', 'Short distinct alpha note body.');
        writeMd(repo, 'meetings/b.md', 'Chain B', '', baseWords);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed b4 chain');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/a', 'meetings/b')`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeMd(repo, 'meetings/c.md', 'Chain B', '', `${baseWords} ${extraWords}`);
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'exact a->b and rounding-50 edited b->c');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 7 B2 + B3: switching to sync.holds=fail honors existing holds, and already-applied valid move recovers cleanly', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private body for acme-example.\n'.repeat(8);
      const validYml = 'storage:\n  db_only:\n    - meetings/\n';
      const badYml = 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n';

      // B2: hold a -> b under hold mode, then switch to sync.holds=fail and run sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-b2-switch-fail');
        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        writeMd(repo, 'meetings/a.md', 'Private A', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed b2');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), badYml);
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'mv under invalid config');
        await runClassicSync(home, { repoPath: repo, sourceId });

        await engine.setConfig('sync.holds', 'fail');
        try {
          const blocked = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
          expect(blocked.status).toBe('blocked_by_failures');
          expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/b');

          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'fix b2 config');
          const recovered = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
          expect(recovered.status).not.toBe('blocked_by_failures');
          expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        } finally {
          await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        }
      }

      // B3: under sync.holds=fail, valid a -> b applies before an unrelated import failure blocks anchor; fixing the unrelated file must recover cleanly.
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p7-b3-noop-recover');
        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        writeMd(repo, 'meetings/a.md', 'Private A', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed b3');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeFileSync(join(repo, 'broken.md'), '---\ntitle: [unclosed\n---\nBody\n');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'valid move plus unrelated broken frontmatter');
        const firstTry = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(firstTry.status).toBe('blocked_by_failures');

        writeMd(repo, 'broken.md', 'Fixed Broken', '', 'Fixed body.');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'fix unrelated file');
        const secondTry = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(secondTry.status).not.toBe('blocked_by_failures');
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('Pass 7 B5: incremental --working-tree composes committed a->b and staged b->c keeping visibility: private', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private working-tree body for acme-example.\n'.repeat(8);
      const { sourceId, repo, home } = await makeClassicSource('p7-b5-wt-twostep');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/a.md', 'WT Alpha', '', body);
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
      commitAll(repo, 'seed b5');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

      git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
      commitAll(repo, 'commit a -> b');
      git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');

      await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/a');
      await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);

    test('Pass 7 P7-RT-1: edited second rename of a held destination stays private while invalid and after config fix', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 20 }, (_, i) => `Confidential board paragraph ${i} for acme-example.`).join('\n');
      const validYml = 'storage:\n  db_only:\n    - meetings/\n';
      const badYml = 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n';

      for (const full of [false, true]) {
        // Still invalid on edited second rename b -> c, then fix.
        {
          const { sourceId, repo, home } = await makeClassicSource(`p7-rt1-still-bad-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          writeMd(repo, 'meetings/a.md', 'Board Secret', '', body);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
          commitAll(repo, 'seed');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

          writeFileSync(join(repo, 'gbrain.yml'), badYml);
          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'mv1 bad');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
          writeMd(repo, 'meetings/c.md', 'Board Secret', '', `${body}\nOne appended secret line.`);
          git(repo, 'add', '-f', 'meetings/c.md');
          commitAll(repo, 'edited mv2 while still bad');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/c');

          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'fix config');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        }

        // Edited second rename in the same commit that fixes gbrain.yml.
        {
          const { sourceId, repo, home } = await makeClassicSource(`p7-rt1-fix-same-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          writeMd(repo, 'meetings/a.md', 'Board Secret', '', body);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
          commitAll(repo, 'seed');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

          writeFileSync(join(repo, 'gbrain.yml'), badYml);
          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'mv1 bad');
          await runClassicSync(home, { repoPath: repo, sourceId });

          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
          writeMd(repo, 'meetings/c.md', 'Board Secret', '', `${body}\nAppended in fix commit.`);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/c.md');
          commitAll(repo, 'fix + edited mv2');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 150_000);

    test('Pass 7 P7-RT-2 + P7-RT-3: chained invalid-config holds recover cleanly on sync --full, and reusing a held path never mixes pages', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const validYml = 'storage:\n  db_only:\n    - meetings/\n';
      const badYml = 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n';

      // P7-RT-2: chain b -> c and a -> b under invalid config, both held, fix config + sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-rt2-chain-recover');
        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        writeMd(repo, 'meetings/a.md', 'Chain One', '', 'Confidential body for A.\n'.repeat(8));
        writeMd(repo, 'meetings/b.md', 'Chain Two', '', 'Confidential body for B.\n'.repeat(8));
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed rt2');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/a', 'meetings/b')`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), badYml);
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'chain under invalid config');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'fix rt2 config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // P7-RT-3: a -> b held; next commit does b -> c and x -> b (both fix-same and fix-later, incremental and full).
      for (const full of [false, true]) {
        for (const fixSame of [true, false]) {
          const { sourceId, repo, home } = await makeClassicSource(`p7-rt3-reuse-${full}-${fixSame}`);
          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          writeMd(repo, 'meetings/a.md', 'Page A', '', 'SECRET BODY ALPHA.\n'.repeat(8));
          writeMd(repo, 'meetings/x.md', 'Page X', '', 'SECRET BODY XRAY.\n'.repeat(8));
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/x.md');
          commitAll(repo, 'seed rt3');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/a', 'meetings/x')`, [sourceId]);
          const [beforeA] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
          const [beforeX] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/x'`, [sourceId]);

          writeFileSync(join(repo, 'gbrain.yml'), badYml);
          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'hold a -> b');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          if (fixSame) {
            writeFileSync(join(repo, 'gbrain.yml'), validYml);
            git(repo, 'add', 'gbrain.yml');
          }
          git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
          git(repo, 'mv', 'meetings/x.md', 'meetings/b.md');
          commitAll(repo, 'move b->c and x->b');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          if (!fixSame) {
            expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/c');
            expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/b');
            writeFileSync(join(repo, 'gbrain.yml'), validYml);
            git(repo, 'add', 'gbrain.yml');
            commitAll(repo, 'fix later');
            await runClassicSync(home, { repoPath: repo, sourceId, full });
          }

          const rows = await engine.executeRaw<{ id: number | string; slug: string; compiled_truth: string; vis: string | null }>(
            `SELECT id, slug, compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug IN ('meetings/b', 'meetings/c') AND deleted_at IS NULL ORDER BY slug`,
            [sourceId],
          );
          expect(rows.map(r => r.slug)).toEqual(['meetings/b', 'meetings/c']);
          expect(Number(rows[0]!.id)).toBe(Number(beforeX!.id));
          expect(rows[0]!.compiled_truth).toContain('SECRET BODY XRAY');
          expect(rows[0]!.vis).toBe('private');
          expect(Number(rows[1]!.id)).toBe(Number(beforeA!.id));
          expect(rows[1]!.compiled_truth).toContain('SECRET BODY ALPHA');
          expect(rows[1]!.vis).toBe('private');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 150_000);

    test('Pass 7 B6 + P7-RT-5 + B7: out-of-Git db_only move inherits privacy across tombstones and multi-holder ID chains', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private out-of-git body for acme-example.\n'.repeat(8);

      // B6 / P7-RT-5: soft-deleted tombstone at destination slug must still inherit privacy labels.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-b6-tombstone');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        git(repo, 'add', 'gbrain.yml', '.gitignore', 'people/alice-example.md');
        commitAll(repo, 'seed b6');

        writeMd(repo, 'meetings/a.md', 'Weekly', 'id: mtg-tomb-1', body);
        writeMd(repo, 'meetings/b.md', 'Old Tombstone', '', 'Old public text.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        await engine.executeRaw(`UPDATE pages SET deleted_at = NOW() WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);
        unlinkSync(join(repo, 'meetings/b.md'));

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/b.md', 'Weekly', 'id: mtg-tomb-1', `${body}\nSecret revival line.`);
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // B7: public a -> moved+edited to b -> mark b private -> moved+edited to c (same id): c must inherit private from b.
      {
        const { sourceId, repo } = await makeClassicSource('p7-b7-multi-holder');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Chain Note', 'id: mtg-chain-7', body);
        await runImport(engine, [repo, '--no-embed', '--source-id', sourceId], { sourceId });

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/b.md', 'Chain Note', 'id: mtg-chain-7', `${body}\nEdit one.`);
        await runImport(engine, [repo, '--no-embed', '--source-id', sourceId], { sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        renameSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        writeMd(repo, 'meetings/c.md', 'Chain Note', 'id: mtg-chain-7', `${body}\nEdit two secret.`);
        await runImport(engine, [repo, '--no-embed', '--source-id', sourceId], { sourceId });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 7 Warning 1 + Warning 3 + exclude: valid-config ambiguous tie honors --skip-failed, symlinked monorepo root resolves Git-root gbrain.yml, and sync --full --exclude skips excluded destinations', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      // Warning 1: ambiguous tie under VALID gbrain.yml + sync.holds=fail does not falsely blame gbrain.yml and honors --skip-failed.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-w1-valid-tie');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/t1.md', 'Tpl', '', 'red orange yellow green blue indigo violet one');
        writeMd(repo, 'meetings/t2.md', 'Tpl', '', 'red orange yellow green blue indigo violet two');
        writeMd(repo, 'meetings/m.md', 'Tpl', '', 'north south east west up down left right');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed valid tie');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug LIKE 'meetings/%'`,
          [sourceId],
        );
        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tpl', '', 'red orange yellow green blue indigo violet three');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'ambiguous tie under valid config');

        await engine.setConfig('sync.holds', 'fail');
        try {
          const blocked = await runClassicSync(home, { repoPath: repo, sourceId });
          expect(blocked.status).toBe('blocked_by_failures');
          const unblocked = await runClassicSync(home, { repoPath: repo, sourceId, skipFailed: true });
          expect(unblocked.status).not.toBe('blocked_by_failures');
          for (const slug of ['meetings/m', 'meetings/t1', 'meetings/t2']) {
            await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug, source_id: sourceId })).rejects.toThrow('Page not found');
          }
        } finally {
          await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        }
      }

      // Warning 3: symlinked src/ path still resolves enclosing Git-root gbrain.yml.
      {
        const { repo } = await makeClassicSource('p7-w3-symlink');
        const subDir = join(repo, 'src');
        mkdirSync(join(subDir, 'people'), { recursive: true });
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - src/meetings/\n');
        const linkDir = join(workDir, `p7-link-${++seq}`);
        symlinkSync(subDir, linkDir);
        expect(storageWriteVerdict(linkDir, 'meetings/z', 'meetings/z.md')).toBe(true);
      }

      // --exclude: full replay must not rekey onto an explicitly --exclude'd destination.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-exclude-full');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/keep.md', 'Keep', 'id: exc-id-1', 'Confidential body.\n'.repeat(6));
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/keep.md');
        commitAll(repo, 'seed exclude');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/keep.md', 'meetings/ignored-dest.md');
        commitAll(repo, 'move to excluded destination');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['meetings/ignored-*'] });
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/keep');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/ignored-dest');
      }
    }, 150_000);
    test('Pass 9 P8-OV-1 + P8-OV-2 + P8-OV-3 + P8-RT-3: committed+edited staged rename, non-vacated untracked intermediate, and staged-only chain keep privacy', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 12 }, (_, i) => `Private note line ${i} about acme-example.`).join('\n');

      // 1) P8-OV-1 / P7-OV-B5: committed a->b + staged edited b->c (R099) with unique title & no frontmatter id.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-ov1-edited-leg-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Unique Board Call', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a to b');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        writeMd(repo, 'meetings/c.md', 'Unique Board Call', '', `${body}\nSmall appended line.`);
        git(repo, 'add', '-f', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, ...(full ? { full: true } : { workingTree: true }) });
        const [rowC] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowC?.id)).toBe(Number(orig!.id));
        expect(rowC?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) P8-OV-2 / P7-OV-B1: committed a->b, untrack b while keeping & editing b on disk, stage identical c.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov2-untracked-mid');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Board Memo', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a to b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        git(repo, 'rm', '-q', '--cached', 'meetings/b.md');
        writeMd(repo, 'meetings/b.md', 'Board Memo', '', `${body}\nNEW PRIVATE EDIT ON B.`);
        git(repo, 'add', '-f', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
        const [rowB] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowB?.id)).toBe(Number(orig!.id));
        expect(rowB?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) P8-OV-3 / P8-RT-3: staged-only chain (b->c, a->b) with unchanged HEAD on incremental --working-tree.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov3-staged-chain');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Note', '', 'Alpha distinct body.');
        writeMd(repo, 'meetings/b.md', 'Beta Secret', '', 'Beta private secret body.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);
        const [origB] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');

        await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
        const [rowC] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowC?.id)).toBe(Number(origB!.id));
        expect(rowC?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 9 P8-RT-2 + Warnings 2 & 3: broken/re-paired Git chains (R100+A, M099, M+R075), path reuse, and cross-tier merged-notes tie stay private', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) R100 a b + A c (long single-line body, c edited at start) in both incremental and full.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-rt2-singleline-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const singleA = Array.from({ length: 40 }, (_, i) => `alpha${i}`).join(' ');
        const singleB = Array.from({ length: 40 }, (_, i) => `secretbeta${i}`).join(' ');
        writeMd(repo, 'meetings/a.md', 'Single A', '', singleA);
        writeMd(repo, 'meetings/b.md', 'Single B', '', singleB);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed single-line a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeMd(repo, 'meetings/c.md', 'Single B', '', `EDITED ${singleB}`);
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'chain with edited single-line c');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) D a + M099 b + A c (both files edited, staged) in full and --working-tree.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-rt2-m099-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const bodyA = Array.from({ length: 14 }, (_, i) => `Alpha line ${i} completely distinct words.`).join('\n');
        const bodyB = Array.from({ length: 14 }, (_, i) => `Secret beta clause ${i} confidential acme-example.`).join('\n');
        writeMd(repo, 'meetings/a.md', 'Note A', '', bodyA);
        writeMd(repo, 'meetings/b.md', 'Note B', '', bodyB);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed m099 chain');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeMd(repo, 'meetings/b.md', 'Note A', '', `${bodyA}\nEdited A.`);
        writeMd(repo, 'meetings/c.md', 'Note B', '', `${bodyB}\nEdited B.`);
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, ...(full ? { full: true } : { workingTree: true }) });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) M b + R075 a c (small unedited files with shared frontmatter) in incremental and full.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-rt2-r075-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const sharedFm = 'tags: [weekly, team, sync, planning]\nowner: team-a\nproject: acme-example';
        writeMd(repo, 'meetings/a.md', 'Shared Header A', sharedFm, 'Short body alpha.');
        writeMd(repo, 'meetings/b.md', 'Shared Header B', sharedFm, 'Short secret body beta.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed shared-fm small chain');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'chain small shared-fm files');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 4) Warning 2: path reuse (git mv b c + brand-new b) keeps c private in incremental and full.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-w2-reuse-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/b.md', 'Private Roadmap', '', 'Confidential Q4 numbers for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/b.md');
        commitAll(repo, 'seed b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        writeMd(repo, 'meetings/b.md', 'Fresh Public Agenda', '', 'Completely new unrelated public agenda.');
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'move b to c and create fresh b');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 5) Warning 3: public non-db_only note + private db_only note tied for new db_only destination never leaks.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-w3-merged-tie');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'aaa-notes/pub.md', 'Pub Note', '', 'Unique alpha one two three four five.');
        writeMd(repo, 'meetings/priv.md', 'Priv Note', '', 'Unique beta six seven eight nine ten.');
        git(repo, 'add', '-f', 'gbrain.yml', 'aaa-notes/pub.md', 'meetings/priv.md');
        commitAll(repo, 'seed pub and priv');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/priv'`, [sourceId]);

        git(repo, 'rm', '-q', 'aaa-notes/pub.md', 'meetings/priv.md');
        writeMd(repo, 'meetings/merged.md', 'Merged Note', '', 'Unique alpha one two three four five.\nUnique beta six seven eight nine ten.');
        git(repo, 'add', '-f', 'meetings/merged.md');
        commitAll(repo, 'merge pub and priv into meetings/merged');

        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/merged', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 9 P8-RT-4: ordinary git mv + edit with shared or changed title never publishes private db_only text unlabelled', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 12 }, (_, i) => `Confidential weekly item ${i} for acme-example.`).join('\n');

      for (const full of [false, true]) {
        // Shared title ("Weekly") + edit
        {
          const { sourceId, repo, home } = await makeClassicSource(`p9-rt4-shared-title-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/m1.md', 'Weekly', '', body);
          writeMd(repo, 'meetings/m2.md', 'Weekly', '', 'Public weekly status update.');
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md', 'meetings/m2.md');
          commitAll(repo, 'seed two weekly notes');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/m1'`, [sourceId]);

          git(repo, 'mv', 'meetings/m1.md', 'meetings/n1.md');
          writeMd(repo, 'meetings/n1.md', 'Weekly', '', `${body}\nAppended private follow-up.`);
          git(repo, 'add', '-f', 'meetings/n1.md');
          commitAll(repo, 'move m1 to n1 with edit');

          await runClassicSync(home, { repoPath: repo, sourceId, full });
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/n1', source_id: sourceId })).rejects.toThrow('Page not found');
          expect(await liveSlugs(engine, sourceId)).toContain('meetings/m1');

          // Subsequent edit to n1 syncs cleanly while staying private, and an unrelated new public note in a later commit stays public.
          writeMd(repo, 'meetings/n1.md', 'Weekly', '', `${body}\nSecond follow-up.`);
          writeMd(repo, 'meetings/standup.md', 'Public Standup', '', 'Ordinary public standup note.');
          git(repo, 'add', '-f', 'meetings/n1.md', 'meetings/standup.md');
          commitAll(repo, 'edit n1 and add unrelated public standup');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/n1', source_id: sourceId })).rejects.toThrow('Page not found');
          const pub = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/standup', source_id: sourceId });
          expect((pub as { title?: string }).title).toBe('Public Standup');
        }

        // Changed title during move + edit
        {
          const { sourceId, repo, home } = await makeClassicSource(`p9-rt4-changed-title-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/m1.md', 'Original Title', '', body);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md');
          commitAll(repo, 'seed m1');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/m1'`, [sourceId]);

          git(repo, 'mv', 'meetings/m1.md', 'meetings/n1.md');
          writeMd(repo, 'meetings/n1.md', 'Renamed Title', '', `${body}\nAppended line.`);
          git(repo, 'add', '-f', 'meetings/n1.md');
          commitAll(repo, 'move m1 to n1 with changed title');

          await runClassicSync(home, { repoPath: repo, sourceId, full });
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/n1', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 150_000);

    test('Pass 9 P8-OV-4 + P8-OV-5 + P7-RT-3: chained revision guard, failed chained recovery under sync.holds=fail, and held path reuse isolation', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Meeting body line ${i} for acme-example.`).join('\n');

      // 1) P8-OV-4: hold a->b, edit a in DB, fix config, commit b->c; incremental replay (both hold and fail) must not overwrite DB edit to a.
      for (const policy of ['hold', 'fail'] as const) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-ov4-rev-${policy}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Rev Guard', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Edit a in DB (bumps knowledge_revision and changes compiled_truth).
        await engine.executeRaw(
          `UPDATE pages SET compiled_truth = 'DB_AUTHORITATIVE_EDIT', knowledge_revision = gen_random_uuid() WHERE source_id = $1 AND slug = 'meetings/a'`,
          [sourceId],
        );

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'fix config and move b->c');

        if (policy === 'fail') await engine.setConfig('sync.holds', 'fail');
        try {
          await runClassicSync(home, { repoPath: repo, sourceId });
          const [rowA] = await engine.executeRaw<{ compiled_truth: string }>(
            `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/a' AND deleted_at IS NULL`,
            [sourceId],
          );
          expect(rowA?.compiled_truth).toBe('DB_AUTHORITATIVE_EDIT');
          expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/c');
        } finally {
          if (policy === 'fail') await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        }
      }

      // 2) P8-OV-5: hold private a->b, switch to sync.holds=fail, commit b->c with invalid config, fail without clearing b, fix config, retry -> c private with a's id.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-ov5-fail-chain-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Fail Chain', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        await engine.setConfig('sync.holds', 'fail');
        try {
          git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
          commitAll(repo, 'second move b->c still invalid');
          const blocked = await runClassicSync(home, { repoPath: repo, sourceId, full });
          expect(blocked.status).toBe('blocked_by_failures');
          // b's hold MUST still exist so origin a is not lost!
          const holdsAfterBlock = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
          expect((holdsAfterBlock[0]?.holds ?? []).some(h => h.path === 'meetings/b.md' && h.meta.rename_from?.slug === 'meetings/a')).toBe(true);

          // Fix config and retry -> a moves cleanly to c keeping id & private label.
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          commitAll(repo, 'fix config');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const [rowC] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
            `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
            [sourceId],
          );
          expect(Number(rowC?.id)).toBe(Number(orig!.id));
          expect(rowC?.vis).toBe('private');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        } finally {
          await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        }
      }

      // 3) P7-RT-3 / P6-RT-2 (Opus #2 2x2 matrix): public a held at b, then git rm b; git mv x b (x private) with config fixed same-commit OR later-commit, incremental AND full.
      for (const fixTiming of ['same', 'later'] as const) {
        for (const full of [false, true]) {
          const { sourceId, repo, home } = await makeClassicSource(`p9-rt3-reuse-${fixTiming}-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/a.md', 'Public Alpha', '', 'Public alpha content.');
          writeMd(repo, 'meetings/x.md', 'Private Xray', '', 'Top secret xray content for acme-example.');
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/x.md');
          commitAll(repo, 'seed public a and private x');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/x'`, [sourceId]);
          const [origA] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
          const [origX] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/x'`, [sourceId]);

          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          commitAll(repo, 'hold public a at b');
          await runClassicSync(home, { repoPath: repo, sourceId });

          git(repo, 'rm', '-q', 'meetings/b.md');
          git(repo, 'mv', 'meetings/x.md', 'meetings/b.md');
          if (fixTiming === 'same') writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          commitAll(repo, 'replace b with private x');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          if (fixTiming === 'later') {
            writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
            commitAll(repo, 'fix config later');
            await runClassicSync(home, { repoPath: repo, sourceId, full });
          }

          const [rowA] = await engine.executeRaw<{ id: number | string; compiled_truth: string }>(
            `SELECT id, compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/a' AND deleted_at IS NULL`,
            [sourceId],
          );
          const [rowB] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
            `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
            [sourceId],
          );
          expect(Number(rowA?.id)).toBe(Number(origA!.id));
          expect(rowA?.compiled_truth).toContain('Public alpha');
          expect(Number(rowB?.id)).toBe(Number(origX!.id));
          expect(rowB?.vis).toBe('private');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 150_000);

    test('Pass 9 P8-OV-6 + P8-OV-7 + P8-RT-1 + P8-RT-5: conflicting ID veto never auto-promotes, full live-destination holds durably, and origin_unknown clears cleanly', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Line ${i} of confidential document for acme-example.`).join('\n');

      // 1) P8-OV-6: hold a->b, fix config, commit inexact b->c with conflicting frontmatter.id -> next sync must NEVER auto-promote a->c.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov6-id-conflict');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Doc A', 'id: doc-a-id', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [origA] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        writeMd(repo, 'meetings/c.md', 'Doc A', 'id: doc-different-id', `${body}\nSmall change with different id.`);
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'fix config and commit conflicting-id b->c');

        await runClassicSync(home, { repoPath: repo, sourceId });
        await runClassicSync(home, { repoPath: repo, sourceId });

        const [rowA] = await engine.executeRaw<{ id: number | string }>(
          `SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a' AND deleted_at IS NULL`,
          [sourceId],
        );
        const [rowC] = await engine.executeRaw<{ id: number | string }>(
          `SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowA?.id)).toBe(Number(origA!.id));
        if (rowC) {
          expect(Number(rowC.id)).not.toBe(Number(origA!.id));
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }

      // 2) P8-OV-7 / P8-RT-1: live public b + private no-ID a -> git rm b; git mv a b -> two sync --full runs must never overwrite public b with private a.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov7-full-collision-2runs');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Private A', '', 'SECRET_PAYLOAD_FROM_A');
        writeMd(repo, 'meetings/b.md', 'Public B', '', 'ORIGINAL_PUBLIC_B');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        commitAll(repo, 'remove b file while keeping db_only b live');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move private a onto live public b');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const pubB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }) as { compiled_truth?: string };
        expect(pubB.compiled_truth).toContain('ORIGINAL_PUBLIC_B');
        expect(pubB.compiled_truth).not.toContain('SECRET_PAYLOAD_FROM_A');
      }

      // 3) P8-RT-5: origin_unknown hold from live_destination clears when a is soft-deleted (and moves a->b when b is soft-deleted).
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-rt5-clear-del-a-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Note A', '', 'Body from A');
        writeMd(repo, 'meetings/b.md', 'Note B', '', 'Body from B');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a onto live b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        // Soft-delete origin a -> hold on b must clear and subsequent edits to b must sync!
        await engine.deletePage('meetings/a', { sourceId });
        writeMd(repo, 'meetings/b.md', 'Note B Updated', '', 'UPDATED_AFTER_DELETE_A');
        git(repo, 'add', '-f', 'meetings/b.md');
        commitAll(repo, 'edit b after deleting a');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const [rowB] = await engine.executeRaw<{ compiled_truth: string }>(
          `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(rowB?.compiled_truth).toContain('UPDATED_AFTER_DELETE_A');
        const holdsAfter = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
        expect((holdsAfter[0]?.holds ?? []).some(h => h.path === 'meetings/b.md')).toBe(false);
      }
    }, 150_000);

    test('Pass 9 P8-OV-8 + P8-OV-9 + P8-RT-6: --exclude preserves held destinations, composes intermediate moves, and matches scope-relative paths under --src-subpath', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 8 }, (_, i) => `Private note body ${i} for acme-example.`).join('\n');

      // 1) P8-OV-8: hold a->b, fix config, sync --full --exclude meetings/b.md, then sync --full without --exclude -> a moves to b keeping private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov8-exclude-held');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Held Exc', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        commitAll(repo, 'fix config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['meetings/b.md'] });
        const holdsAfterExc = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
        expect((holdsAfterExc[0]?.holds ?? []).some(h => h.path === 'meetings/b.md')).toBe(true);

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const [rowB] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowB?.id)).toBe(Number(orig!.id));
        expect(rowB?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) P8-OV-9: multi-batch commit a->b + stage b->c with --full --exclude meetings/b.md -> a moves to c keeping private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov9-exclude-mid-multi');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Multi Mid Exc', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a->b');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['meetings/b.md'] });
        const [rowC] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowC?.id)).toBe(Number(orig!.id));
        expect(rowC?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) P8-RT-6: single-batch chain b->c + a->b with --exclude meetings/b.md -> c keeps b's private label in full and incremental.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-rt6-exclude-chain-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Chain A', '', 'Distinct alpha text.');
        writeMd(repo, 'meetings/b.md', 'Chain B', '', 'Distinct private beta text.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed chain');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'chain b->c and a->b');

        await runClassicSync(home, { repoPath: repo, sourceId, full, exclude: ['meetings/b.md'] });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 4) Scoped --src-subpath src (git-root mode) with scope-relative --exclude meetings/* matches src/meetings/b.md consistently.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-exclude-subpath');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - src/meetings/\n');
        writeMd(repo, 'src/meetings/a.md', 'Scoped Exc', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'src/meetings/a.md');
        commitAll(repo, 'seed scoped');
        await runClassicSync(home, { repoPath: repo, sourceId, srcSubpath: 'src' });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'src/meetings/a'`, [sourceId]);

        git(repo, 'mv', 'src/meetings/a.md', 'src/meetings/b.md');
        commitAll(repo, 'move scoped a->b');
        await runClassicSync(home, { repoPath: repo, sourceId, srcSubpath: 'src', full: true, exclude: ['meetings/*'] });
        expect(await liveSlugs(engine, sourceId)).toContain('src/meetings/a');
        expect(await liveSlugs(engine, sourceId)).not.toContain('src/meetings/b');
      }
    }, 150_000);

    test('Pass 9 P8-OV-10 + P8-OV-11 + P6-RT-3 + P7-OV-B7: exact access-policy label merge (scalar/empty readable_by, access: restricted) and live-destination move-back inheritance', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) P8-OV-10a: scalar readable_by: 'alice-example' survives out-of-Git move+edit.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov10-scalar-readers');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'meetings/r1.md', 'Scalar Readers', 'id: r-scalar-1', 'Secret body for alice only.');
        commitAll(repo, 'seed config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":"alice-example"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/r1'`, [sourceId]);

        unlinkSync(join(repo, 'meetings/r1.md'));
        writeMd(repo, 'meetings/r2.md', 'Scalar Readers', 'id: r-scalar-1', 'Edited secret body for alice only.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        const r2 = await engine.getPage('meetings/r2', { sourceId });
        expect(readersAllow(r2?.frontmatter, ['member:alice-example'])).toBe(true);
        expect(readersAllow(r2?.frontmatter, ['member:bob-example'])).toBe(false);
        expect(readersAllow(r2?.frontmatter, [])).toBe(false);
      }

      // 2) P8-OV-10b: empty deny-all readable_by: [] survives out-of-Git move+edit.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov10-empty-readers');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'meetings/e1.md', 'Deny All', 'id: r-empty-1', 'Deny all body.');
        commitAll(repo, 'seed config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":[]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/e1'`, [sourceId]);

        unlinkSync(join(repo, 'meetings/e1.md'));
        writeMd(repo, 'meetings/e2.md', 'Deny All', 'id: r-empty-1', 'Edited deny all body.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        const e2 = await engine.getPage('meetings/e2', { sourceId });
        expect(readersAllow(e2?.frontmatter, ['member:alice-example'])).toBe(false);
        expect(readersAllow(e2?.frontmatter, [])).toBe(false);
      }

      // 3) P8-OV-10c: older access: restricted wins over newer access: public (and over visibility: public).
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov10-access-restricted');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'meetings/p1.md', 'Alias Restricted', 'id: alias-chain-1', 'V1 secret.');
        commitAll(repo, 'seed config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"access":"restricted"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/p1'`, [sourceId]);

        unlinkSync(join(repo, 'meetings/p1.md'));
        writeMd(repo, 'meetings/p2.md', 'Alias Restricted', 'id: alias-chain-1', 'V2 edit.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = (frontmatter - 'visibility') || '{"access":"public"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/p2'`, [sourceId]);

        unlinkSync(join(repo, 'meetings/p2.md'));
        writeMd(repo, 'meetings/p3.md', 'Alias Restricted', 'id: alias-chain-1', 'V3 edit.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/p3', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 4) P8-OV-11 + Warning 1: repeated move back onto retained live public a inherits b's DB-private label.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov11-live-return');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Return Note', 'id: return-id-1', 'Initial public text.');
        commitAll(repo, 'seed config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        // Move+edit a -> b, mark b DB-private, then move+edit b -> a with same ID.
        unlinkSync(join(repo, 'meetings/a.md'));
        writeMd(repo, 'meetings/b.md', 'Return Note', 'id: return-id-1', 'Private notes drafted at b.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        unlinkSync(join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/a.md', 'Return Note', 'id: return-id-1', 'CONFIDENTIAL_MOVED_BACK_TO_A');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/a', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);
    test('Pass 10 P9-OV-1: disappearing db_only page never grants readable_by to or hides an unrelated new page added in the same commit', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Disappearing readable_by page + unrelated new note in SAME commit: unrelated note must NOT inherit bob-example grant.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-ov1-no-grant-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/secret-bob.md', 'Bob Meeting', '', 'Confidential alpha discussion for acme-example quarter one.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret-bob.md');
        commitAll(repo, 'seed bob note');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret-bob'`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/secret-bob.md');
        writeMd(repo, 'meetings/unrelated-note.md', 'Unrelated Garden Log', '', 'Completely unrelated gardening notes about tomatoes and basil.');
        git(repo, 'add', '-f', 'meetings/unrelated-note.md');
        commitAll(repo, 'remove bob note and add unrelated note');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const unrelated = await engine.getPage('meetings/unrelated-note', { sourceId });
        expect(unrelated).not.toBeNull();
        expect(unrelated?.frontmatter?.readable_by).toBeUndefined();
        expect(unrelated?.frontmatter?.visibility).toBeUndefined();
      }

      // 2) Disappearing visibility:private page + unrelated public note in SAME commit: unrelated note stays remotely readable.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-ov1-no-hide-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/priv-old.md', 'Old Private', '', 'Highly confidential board memo about fund-a projections.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/priv-old.md');
        commitAll(repo, 'seed priv');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/priv-old'`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/priv-old.md');
        writeMd(repo, 'meetings/public-new.md', 'Public Changelog', '', 'Public release notes describing bicycle routes across oakland.');
        git(repo, 'add', '-f', 'meetings/public-new.md');
        commitAll(repo, 'remove priv and add unrelated public');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const pub = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/public-new', source_id: sourceId }) as { compiled_truth?: string };
        expect(pub.compiled_truth).toContain('bicycle routes');
      }
    }, 150_000);

    test('Pass 10 P9-OV-2 + P7-OV-B1: non-vacated copy across batches on --full, tracked M+A with --working-tree, and unstaged move to untracked file keep privacy', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 12 }, (_, i) => `Private confidential line ${i} for acme-example.`).join('\n');

      // 1) --full across batches: commit a->b, untrack but keep/edit b, stage identical c -> c must stay private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov2-full-copy');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Priv', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a->b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        git(repo, 'rm', '--cached', '-q', 'meetings/b.md');
        writeMd(repo, 'meetings/b.md', 'Alpha Priv Edited', '', `${body}\nEdited local copy at b.`);
        git(repo, 'add', '-f', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Tracked M b + A c with --working-tree after committed a->b -> c must stay private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov2-wt-tracked-ma');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Tracked Copy', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a->b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        writeMd(repo, 'meetings/b.md', 'Tracked Copy Edited', '', `${body}\nEdited b.`);
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) Plain unstaged move to untracked c on --full -> a moves to c keeping page ID and privacy.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov2-untracked');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Unstaged Move', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/c.md'));
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const [rowC] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowC?.id)).toBe(Number(orig!.id));
        expect(rowC?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 10 P9-OV-3 + P9-OV-4 + P8-RT-2 + P8-RT-4 + RT9-4: Unicode 64 KiB byte cap, cross-paired ties, incremental replaced-file downgrade, and swaps keep privacy', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) P9-OV-3: Unicode >64 KiB bytes / <64K UTF-16 code units copy+edit keeps c private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov3-unicode-64k');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const cjkBody = '漢字仮 '.repeat(6500) + 'z '.repeat(18000);
        writeMd(repo, 'meetings/u.md', 'Unicode Secret', '', cjkBody);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/u.md');
        commitAll(repo, 'seed unicode');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/u'`, [sourceId]);

        copyFileSync(join(repo, 'meetings/u.md'), join(repo, 'meetings/u-copy.md'));
        writeMd(repo, 'meetings/u.md', 'Unicode Secret', '', `${cjkBody} extra`);
        git(repo, 'add', '-f', 'meetings/u.md', 'meetings/u-copy.md');
        commitAll(repo, 'copy unicode and edit original');
        await runClassicSync(home, { repoPath: repo, sourceId });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/u-copy', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) P9-OV-4: Cross-paired tie (M b, M d identical old/new + R075 a->c) never publishes private text at c, b, or d.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-ov4-cross-tie-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const hdr = 'Common Header\nLine one shared\nLine two shared\nLine three shared\n';
        writeMd(repo, 'meetings/a.md', 'Doc', '', `${hdr}SECRET_ALPHA_TEXT`);
        writeMd(repo, 'meetings/b.md', 'Doc', '', `${hdr}SECRET_BETA_TEXT`);
        writeMd(repo, 'meetings/d.md', 'Doc', '', `${hdr}SECRET_BETA_TEXT`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md', 'meetings/d.md');
        commitAll(repo, 'seed cross tie');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/a','meetings/b')`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/a.md');
        writeMd(repo, 'meetings/b.md', 'Doc', '', `${hdr}SECRET_ALPHA_TEXT`);
        writeMd(repo, 'meetings/d.md', 'Doc', '', `${hdr}SECRET_ALPHA_TEXT`);
        writeMd(repo, 'meetings/c.md', 'Doc', '', `${hdr}SECRET_BETA_TEXT`);
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/d.md', 'meetings/c.md');
        commitAll(repo, 'cross-paired tie');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        // c must NOT be published remotely (held ambiguous); public d must NOT be overwritten with private a's SECRET_ALPHA_TEXT.
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        const gotD = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/d', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotD?.compiled_truth) expect(gotD.compiled_truth).not.toContain('SECRET_ALPHA_TEXT');
      }

      // 3) RT9-4a: Incremental git mv -f a c + edit + changed title onto existing public c keeps c private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-rt4-inc-repl');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const body = Array.from({ length: 10 }, (_, i) => `Private secret line ${i} from alpha.`).join('\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Title', '', body);
        writeMd(repo, 'meetings/c.md', 'Public C', '', 'Public text originally at c.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/c.md');
        commitAll(repo, 'seed a and c');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', '-f', 'meetings/a.md', 'meetings/c.md');
        writeMd(repo, 'meetings/c.md', 'Completely Different Title', '', `${body}\nAppended secret line.`);
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'replace c with edited a');
        await runClassicSync(home, { repoPath: repo, sourceId });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 4) RT9-4b: Plain swap a <-> b (small AND large, incremental AND full) never publishes private a.
      for (const size of ['small', 'large'] as const) {
        for (const full of [false, true]) {
          const { sourceId, repo, home } = await makeClassicSource(`p10-rt4-swap-${size}-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          const aBody = size === 'small' ? 'SECRET_ALPHA_SMALL_PAYLOAD one two three.' : Array.from({ length: 20 }, (_, i) => `SECRET_ALPHA_LARGE line ${i} confidential.`).join('\n');
          const bBody = size === 'small' ? 'PUBLIC_BETA_SMALL_PAYLOAD four five six.' : Array.from({ length: 20 }, (_, i) => `PUBLIC_BETA_LARGE line ${i} ordinary.`).join('\n');
          writeMd(repo, 'meetings/a.md', 'Alpha Swap', '', aBody);
          writeMd(repo, 'meetings/b.md', 'Beta Swap', '', bBody);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
          commitAll(repo, 'seed swap');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

          writeMd(repo, 'meetings/a.md', 'Beta Swap', '', bBody);
          writeMd(repo, 'meetings/b.md', 'Alpha Swap', '', aBody);
          git(repo, 'add', '-f', 'meetings/a.md', 'meetings/b.md');
          commitAll(repo, 'swap a and b');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          const gotB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
          if (gotB?.compiled_truth) expect(gotB.compiled_truth).not.toContain('SECRET_ALPHA');
        }
      }
    }, 150_000);

    test('Pass 10 P9-RT-1 + P8-OV-9: renaming a held live_destination or ambiguous tie file keeps it held and never publishes private text', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Live collision a->b (held) then git mv b c: public b stays intact, c is held and NOT remotely readable.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt1-live-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv A', '', 'SECRET_FROM_A_PAYLOAD');
        writeMd(repo, 'meetings/b.md', 'Pub B', '', 'ORIGINAL_PUBLIC_B_TEXT');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'rename held b to c');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        const pubB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }) as { compiled_truth?: string };
        expect(pubB.compiled_truth).toContain('ORIGINAL_PUBLIC_B_TEXT');
        expect(pubB.compiled_truth).not.toContain('SECRET_FROM_A_PAYLOAD');
        const holdsAfter = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
        expect((holdsAfter[0]?.holds ?? []).some(h => h.path === 'meetings/c.md')).toBe(true);
      }

      // 2) Ambiguous tie t1(private)/t2(public)->m, then git mv m n: n stays held and NOT remotely readable.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt1-rename-tie-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/t1.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_TIE_ONE');
        writeMd(repo, 'meetings/t2.md', 'Tie', '', 'red orange yellow green blue indigo violet PUBLIC_TIE_TWO');
        writeMd(repo, 'meetings/m.md', 'Dest', '', 'north south east west up down left right initial');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed tie');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/t1'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'red orange yellow green blue indigo violet SHARED_SECRET_THREE');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'tie onto m');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/m.md', 'meetings/n.md');
        commitAll(repo, 'move held m to n');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/n', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 10 P9-RT-2 + P8-RT-5: deleting one tied origin or deleting live_destination origin without editing file never publishes private text', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Multi-origin private tie t1/t2 -> m (public): soft-delete the recorded origin first, then the other; m must NEVER publish private text.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt2-tie-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/t1.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_T1');
        writeMd(repo, 'meetings/t2.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_T2');
        writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed ties');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_MERGED');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'ambiguous tie onto public m');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const holdsInit = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
        const mHold = holdsInit.find(h => h.path === 'meetings/m.md');
        expect(mHold).toBeDefined();
        const recordedSlug = mHold?.meta.rename_from?.slug ?? 'meetings/t2';
        const otherSlug = recordedSlug === 'meetings/t1' ? 'meetings/t2' : 'meetings/t1';

        // Delete the recorded origin and trigger a sync (with an unrelated ping commit for incremental) -> other origin is still live, so m stays protected!
        await engine.deletePage(recordedSlug, { sourceId });
        writeMd(repo, 'notes/ping-1.md', 'Ping 1', '', 'Unrelated ping 1.');
        git(repo, 'add', '-f', 'notes/ping-1.md');
        commitAll(repo, 'ping 1');
        await runClassicSync(home, { repoPath: repo, sourceId, full });
        const gotM1 = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM1?.compiled_truth) expect(gotM1.compiled_truth).not.toContain('SECRET_MERGED');

        // Delete the second origin too -> even when all tied origins are soft-deleted, m must NEVER publish SECRET_MERGED!
        await engine.deletePage(otherSlug, { sourceId });
        writeMd(repo, 'notes/ping-2.md', 'Ping 2', '', 'Unrelated ping 2.');
        git(repo, 'add', '-f', 'notes/ping-2.md');
        commitAll(repo, 'ping 2');
        await runClassicSync(home, { repoPath: repo, sourceId, full });
        const gotM2 = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM2?.compiled_truth) expect(gotM2.compiled_truth).not.toContain('SECRET_MERGED');
      }

      // 2) Live collision a(private)->b(public): soft-delete a WITHOUT editing b -> public b is NOT overwritten with private a.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt2-uned-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv A', '', 'SECRET_A_UNEDITED');
        writeMd(repo, 'meetings/b.md', 'Pub B', '', 'ORIGINAL_B_KEPT');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await engine.deletePage('meetings/a', { sourceId });
        writeMd(repo, 'notes/ping-b.md', 'Ping B', '', 'Unrelated ping b.');
        git(repo, 'add', '-f', 'notes/ping-b.md');
        commitAll(repo, 'ping b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const gotB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotB?.compiled_truth) {
          expect(gotB.compiled_truth).not.toContain('SECRET_A_UNEDITED');
          expect(gotB.compiled_truth).toContain('ORIGINAL_B_KEPT');
        }
      }
    }, 150_000);

    test('Pass 10 P9-RT-3 + P8-OV-7: --exclude preserves existing holds on incremental sync and retains fresh/chained rename protection for the next unexcluded sync', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Private excluded note line ${i} for acme-example.`).join('\n');

      // 1) Existing a->b storage hold + incremental sync --exclude meetings/b.md -> hold preserved; later sync moves a->b keeping private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-rt3-inc-exc');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Inc Exc Hold', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config move');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        commitAll(repo, 'fix config');
        await runClassicSync(home, { repoPath: repo, sourceId, exclude: ['meetings/b.md'] });
        const holdsAfterExc = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
        expect((holdsAfterExc[0]?.holds ?? []).some(h => h.path === 'meetings/b.md')).toBe(true);

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Fresh git mv a b + sync --exclude meetings/b.md (incremental AND full), then unexcluded sync --full -> b stays private.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt3-fresh-exclude-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Fresh Exc', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId, full, exclude: ['meetings/b.md'] });
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/b');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const [rowB] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowB?.id)).toBe(Number(orig!.id));
        expect(rowB?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) Chained existing hold a->b, fix config, commit b->c, sync --exclude c, then edit c + sync -> c keeps a's page ID & privacy.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-rt3-chained-exclude');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Chain Exc', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'fix config and move b->c');
        await runClassicSync(home, { repoPath: repo, sourceId, exclude: ['meetings/c.md'] });

        writeMd(repo, 'meetings/c.md', 'Chain Exc', '', `${body}\nMinor edit at c.`);
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'edit c');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 10 P9-RT-5 + P9-OV-9 + P9-OV-10 + P7-OV-B2 + P7-OV-B3: sync.holds=fail never auto-skips protected collisions, full replay noop checks DB revision, and unreadable-tree exit keeps failed-chain holds', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Protected body line ${i} for acme-example.`).join('\n');

      // 1) P9-RT-5: sync.holds=fail on live_destination must NEVER auto-skip after 5 syncs or bypass via --skip-failed.
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p10-rt5-no-autoskip');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv A', '', 'SECRET_NO_AUTOSKIP');
        writeMd(repo, 'meetings/b.md', 'Pub B', '', 'PUBLIC_B_INTACT');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');

        for (let i = 0; i < 4; i++) {
          const r = await runClassicSync(home, { repoPath: repo, sourceId });
          expect(r.status).toBe('blocked_by_failures');
        }
        const skipped = await runClassicSync(home, { repoPath: repo, sourceId, skipFailed: true });
        expect(skipped.status).toBe('blocked_by_failures');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const pubB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }) as { compiled_truth?: string };
        expect(pubB.compiled_truth).toContain('PUBLIC_B_INTACT');
        expect(pubB.compiled_truth).not.toContain('SECRET_NO_AUTOSKIP');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }

      // 2) P9-OV-9: interrupted full replay moves a->b, user edits b in DB before retry -> retry must NOT overwrite newer DB edit.
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov9-noop-revision');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Rev Guard', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeFileSync(join(repo, 'broken.md'), '---\ntitle: [unclosed\n---\nBody\n');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'valid move plus broken file');
        const firstTry = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(firstTry.status).toBe('blocked_by_failures');

        // Edit b in DB (bumps knowledge_revision and changes compiled_truth) before fixing broken.md and retrying.
        await engine.executeRaw(
          `UPDATE pages SET compiled_truth = 'NEWER_DB_EDIT_MUST_SURVIVE', knowledge_revision = gen_random_uuid() WHERE source_id = $1 AND slug = 'meetings/b'`,
          [sourceId],
        );
        writeMd(repo, 'broken.md', 'Fixed Broken', '', 'Fixed body.');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'fix broken');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const [rowB] = await engine.executeRaw<{ compiled_truth: string }>(
          `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(rowB?.compiled_truth).toContain('NEWER_DB_EDIT_MUST_SURVIVE');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }

      // 3) P9-OV-10: unreadable-tree partial exit must NOT clear a failed chain's missing held origin b.
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov10-unr-hold');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Chain Partial', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'move held b->c while invalid');
        const unreadableDir = join(repo, 'locked-dir');
        mkdirSync(unreadableDir, { recursive: true });
        writeFileSync(join(unreadableDir, 'x.md'), '# Locked\n');
        chmodSync(unreadableDir, 0o000);
        try {
          await engine.setConfig('sync.holds', 'fail');
          const partialRes = await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
          expect(partialRes.status).toBe('partial');
          const holdsAfter = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
          expect((holdsAfter[0]?.holds ?? []).some(h => h.path === 'meetings/b.md')).toBe(true);
        } finally {
          chmodSync(unreadableDir, 0o755);
          await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        }
      }
    }, 150_000);

    test('Pass 10 P9-OV-11 + P9-RT-6: streamed Markdown preserves inherited db_only privacy labels and pruned bookmark commit keeps moved private page protected', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) P9-OV-11: streamed Markdown (> PAGE_MAX_BYTES with pages.segmented_storage=on) inherits private label from deleted origin.
      const prevSeg = await engine.getConfig('pages.segmented_storage');
      await engine.setConfig('pages.segmented_storage', 'on');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov11-streamed-md');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const secretHead = Array.from({ length: 20 }, (_, i) => `Confidential executive briefing paragraph ${i} for acme-example.`).join('\n');
        writeMd(repo, 'meetings/a.md', 'Executive Briefing', '', secretHead);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed streamed source');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        // Delete a.md and add big-b.md > PAGE_MAX_BYTES containing secretHead at the start (diff is D+A because file expanded >24 MiB).
        git(repo, 'rm', '-q', 'meetings/a.md');
        const padLine = 'Detailed meeting archive paragraph describing quarterly engineering milestones and operational notes for acme-example.\n';
        const bigBody = `${secretHead}\n\n` + padLine.repeat(Math.ceil((PAGE_MAX_BYTES + 65536) / Buffer.byteLength(padLine)));
        writeMd(repo, 'meetings/big-b.md', 'Expanded Briefing', '', bigBody);
        git(repo, 'add', '-f', 'meetings/big-b.md');
        commitAll(repo, 'replace a with streamed >24 MiB big-b');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/big-b', source_id: sourceId })).rejects.toThrow('Page not found');
      } finally {
        if (prevSeg !== null && prevSeg !== undefined) await engine.setConfig('pages.segmented_storage', String(prevSeg));
        else await engine.executeRaw(`DELETE FROM config WHERE key = 'pages.segmented_storage'`);
      }

      // 2) P9-RT-6: pruned/amended old bookmark commit (unreachable last_commit) still keeps moved no-ID private page protected in both incremental and full sync.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt6-pruned-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const body = Array.from({ length: 12 }, (_, i) => `Pruned anchor confidential line ${i} for acme-example.`).join('\n');
        writeMd(repo, 'meetings/a.md', 'Pruned Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed pruned');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        git(repo, 'commit', '--amend', '-m', 'amended commit dropping old anchor');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 180_000);
    test('Pass 11 P9-OV-1: short unrelated notes and shared-template meetings never inherit positive readable_by grants', async () => {
      // 1) Astra #1 + Opus #3 Repro A: short 1-word title + 2-word body notes sharing only YAML frontmatter boilerplate.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-ov1-short-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/salary.md', 'Salary', '', 'Raise approved.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/salary.md');
        commitAll(repo, 'seed short salary');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/salary'`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/salary.md');
        writeMd(repo, 'meetings/garden.md', 'Garden', '', 'Planted tomatoes.');
        git(repo, 'add', '-f', 'meetings/garden.md');
        commitAll(repo, 'delete short salary and add short garden');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const garden = await engine.getPage('meetings/garden', { sourceId });
        expect(garden).not.toBeNull();
        expect(garden?.frontmatter?.readable_by).toBeUndefined();
        expect(garden?.frontmatter?.visibility).toBeUndefined();
      }

      // 2) Opus #3 Repro B: two unrelated meetings sharing a template where old note is only edited.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-ov1-tpl-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const tplHead = '## Attendees\n\n## Agenda\n\n## Discussion Notes\n\n## Action Items\n\n## Decisions\n\n';
        writeMd(repo, 'meetings/m1.md', 'Comp Review', '', `${tplHead}Compensation adjustment for alice-example.`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md');
        commitAll(repo, 'seed template m1');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/m1'`,
          [sourceId],
        );

        writeMd(repo, 'meetings/m1.md', 'Comp Review', '', `${tplHead}Compensation adjustment for alice-example finalized.`);
        writeMd(repo, 'meetings/m2.md', 'Sprint Planning', '', `${tplHead}Ship search latency patch for acme-example.`);
        git(repo, 'add', '-f', 'meetings/m1.md', 'meetings/m2.md');
        commitAll(repo, 'edit m1 and add unrelated template m2');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const m2 = await engine.getPage('meetings/m2', { sourceId });
        expect(m2).not.toBeNull();
        expect(m2?.frontmatter?.readable_by).toBeUndefined();
        expect(m2?.frontmatter?.visibility).toBeUndefined();
      }
    }, 150_000);

    test('Pass 11 P9-OV-2: cross-batch copy with intermediate tracked and unedited stays private on --working-tree and --full', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Confidential cross-batch line ${i} for acme-example.`).join('\n');

      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-ov2-aonly-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`,
          [sourceId],
        );

        // Commit a->b, then copy b to c while leaving b tracked and completely UNEDITED (second batch is A-only!).
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a->b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        git(repo, 'add', '-f', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, ...(full ? { full: true } : { workingTree: true }) });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 11 P10-OV-3: restoring only primary candidate of a multi-origin tie never cancels the hold', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-ov3-tie-restore-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const t1Body = 'alpha beta gamma delta epsilon zeta eta SECRET_T1_ONLY';
        const t2Body = 'alpha beta gamma delta epsilon zeta eta SECRET_T2_ONLY';
        writeMd(repo, 'meetings/t1.md', 'Tie', '', t1Body);
        writeMd(repo, 'meetings/t2.md', 'Tie', '', t2Body);
        writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed ties');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_MERGED_TIE');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'ambiguous tie onto public m');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const mHold = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === 'meetings/m.md');
        expect(mHold).toBeDefined();
        const primaryPath = mHold!.meta.rename_from!.sourcePath;
        const primaryBody = primaryPath === 'meetings/t1.md' ? t1Body : t2Body;

        // Restore ONLY the recorded primary's exact file and commit edited merged text with a new title at m while the other origin stays live & absent.
        writeMd(repo, primaryPath, 'Tie', '', primaryBody);
        writeMd(repo, 'meetings/m.md', 'Renamed Public M', '', 'alpha beta gamma delta epsilon zeta eta SECRET_MERGED_TIE edited');
        git(repo, 'add', '-f', primaryPath, 'meetings/m.md');
        commitAll(repo, 'restore primary only and edit m');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_MERGED_TIE');
      }
    }, 150_000);

    test('Pass 11 P10-OV-4: clearing last tied origin keeps durable hold until labelled import commits', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const { sourceId, repo, home } = await makeClassicSource('p11-ov4-durable-clear');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/t1.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_DURABLE_1');
      writeMd(repo, 'meetings/t2.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_DURABLE_2');
      writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
      commitAll(repo, 'seed');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`,
        [sourceId],
      );

      git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
      writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_DURABLE_MERGED');
      git(repo, 'add', '-f', 'meetings/m.md');
      commitAll(repo, 'tie onto m');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Soft-delete both tied origins, then make m unreadable during incremental sync so import fails after preflight.
      await engine.deletePage('meetings/t1', { sourceId });
      await engine.deletePage('meetings/t2', { sourceId });
      writeMd(repo, 'notes/ping.md', 'Ping', '', 'Unrelated ping.');
      git(repo, 'add', '-f', 'notes/ping.md');
      commitAll(repo, 'ping');

      const mAbs = join(repo, 'meetings/m.md');
      // Corrupt frontmatter temporarily in working tree with --working-tree + sync.holds=fail so importFile fails after preflight.
      const savedBytes = readFileSync(mAbs, 'utf-8');
      writeFileSync(mAbs, '---\ntitle: [broken\n---\nalpha beta gamma delta epsilon zeta eta SECRET_DURABLE_MERGED\n');
      await engine.setConfig('sync.holds', 'fail');
      try {
        await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        writeFileSync(mAbs, savedBytes);
      }

      // Durable hold must still exist because the labelled import of m did NOT commit!
      const holdsMid = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
      expect(holdsMid.some(h => h.path === 'meetings/m.md')).toBe(true);

      // Now retry with full sync — m must NEVER publish SECRET_DURABLE_MERGED publicly.
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
      if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_DURABLE_MERGED');
    }, 150_000);

    test('Pass 11 P10-OV-5 + P9-RT-2: unrelated collision replacement drops positive readable_by while purged origin + edited file fails closed private', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Astra #5: a (readable_by: bob) collides with b; delete a and replace b with unrelated text -> b must NOT acquire bob's readable_by.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-ov5-replace-grant-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Note A', '', 'Confidential compensation memo for acme-example.');
        writeMd(repo, 'meetings/b.md', 'Note B', '', 'Public project kickoff notes.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await engine.deletePage('meetings/a', { sourceId });
        writeMd(repo, 'meetings/b.md', 'Gardening Plan', '', 'Completely unrelated vegetable garden planting schedule.');
        git(repo, 'add', '-f', 'meetings/b.md');
        commitAll(repo, 'replace b with unrelated content');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const rowB = await engine.getPage('meetings/b', { sourceId });
        expect(rowB).not.toBeNull();
        expect(rowB?.frontmatter?.readable_by).toBeUndefined();
      }

      // 2) Opus #8 (P9-RT-2): t1 & t2 (private) tie onto public m; HARD-DELETE (purge) both rows and add 1 word to m -> m stays private!
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-rt2-purge-edit-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/t1.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_PURGE_1');
        writeMd(repo, 'meetings/t2.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_PURGE_2');
        writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_PURGE_MERGED');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'tie onto m');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Hard-delete both origin rows (simulating purge) and add 1 word to m.
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`, [sourceId]);
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_PURGE_MERGED extra');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'edit m after purge');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_PURGE_MERGED');
      }
    }, 150_000);

    test('Pass 11 P9-RT-1 + P9-RT-3: moving held collision or excluded rename out of db_only preserves privacy on incremental and --full', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 8 }, (_, i) => `Confidential out-of-tier line ${i} for acme-example.`).join('\n');

      // 1) Opus #5 (P9-RT-1): private a collides with live b (held), git mv b -> notes-c.md, sync, then sync --full -> notes-c must NOT publish secret.
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt1-held-out-tier');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv A', '', `${body}\nSECRET_OUT_TIER_1`);
        writeMd(repo, 'meetings/b.md', 'Pub B', '', 'Original public B content.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/b.md', 'notes-c.md');
        commitAll(repo, 'move held b outside db_only');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Astra #6 + Opus #6 (P9-RT-3): move private meetings/a.md -> notes/b.md with --exclude notes/b.md, then unexcluded sync (inc & full) -> notes/b stays private!
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-rt3-exc-out-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv Out', '', `${body}\nSECRET_EXC_OUT`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        mkdirSync(join(repo, 'notes'), { recursive: true });
        git(repo, 'mv', 'meetings/a.md', 'notes/b.md');
        commitAll(repo, 'move a outside db_only');
        await runClassicSync(home, { repoPath: repo, sourceId, exclude: ['notes/b.md'] });
        expect(await liveSlugs(engine, sourceId)).not.toContain('notes/b');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 11 P7-OV-B2: --skip-failed on ambiguous private tie under sync.holds=fail never lets subsequent --full publish private text', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const { sourceId, repo, home } = await makeClassicSource('p11-b2-skip-tie-full');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/t1.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_SKIP_1');
      writeMd(repo, 'meetings/t2.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_SKIP_2');
      writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_PUBLIC_M');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
      commitAll(repo, 'seed');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`,
        [sourceId],
      );

      git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
      writeMd(repo, 'meetings/m.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_SKIP_MERGED');
      git(repo, 'add', '-f', 'meetings/m.md');
      commitAll(repo, 'ambiguous tie onto public m');

      await engine.setConfig('sync.holds', 'fail');
      try {
        const blocked = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(blocked.status).toBe('blocked_by_failures');
        const skipped = await runClassicSync(home, { repoPath: repo, sourceId, skipFailed: true });
        expect(skipped.status).not.toBe('blocked_by_failures');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_SKIP_MERGED');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('Pass 11 P9-OV-9 + P7-OV-B3: incremental retry honors full-replay revision guard and repeated dirty full sync succeeds without false block', async () => {
      const body = Array.from({ length: 10 }, (_, i) => `Replay guard line ${i} for acme-example.`).join('\n');

      // 1) Astra #7 (P9-OV-9): blocked full sync moves a->b, user edits b in DB, fixes broken.md, retries with INCREMENTAL sync -> newer DB edit survives!
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p11-ov9-inc-retry');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Inc Guard', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeFileSync(join(repo, 'broken.md'), '---\ntitle: [unclosed\n---\nBody\n');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'move plus broken');
        const firstTry = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(firstTry.status).toBe('blocked_by_failures');

        await engine.executeRaw(
          `UPDATE pages SET compiled_truth = 'NEWER_DB_EDIT_INC_RETRY', knowledge_revision = gen_random_uuid() WHERE source_id = $1 AND slug = 'meetings/b'`,
          [sourceId],
        );
        writeMd(repo, 'broken.md', 'Fixed', '', 'Fixed body.');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'fix broken');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const [rowB] = await engine.executeRaw<{ compiled_truth: string }>(
          `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(rowB?.compiled_truth).toContain('NEWER_DB_EDIT_INC_RETRY');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }

      // 2) Astra #8 (P7-OV-B3): under sync.holds=fail, unstaged a->c, run sync --full TWICE without committing -> second run succeeds cleanly!
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p11-b3-repeat-dirty-full');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Repeat Dirty', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/c.md'));
        const first = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(first.status).not.toBe('blocked_by_failures');

        const second = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(second.status).not.toBe('blocked_by_failures');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('Pass 11 P9-RT-6: pruned-anchor recovery pages past 100 rows without mass-holding live files and covers .mdx and excluded moves', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Pruned scale secret line ${i} for acme-example.`).join('\n');

      // 1) Opus #1 + Astra #9: 120 live pages + private meetings/a moved to meetings/b with pruned anchor -> b stays private AND 0 unrelated live notes held!
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt6-over-100');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Pruned Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed alpha first');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        // Seed 115 newer live pages so meetings/a falls past default LIMIT 100 (updated_desc).
        for (let i = 1; i <= 115; i++) {
          const pad = String(i).padStart(3, '0');
          writeMd(repo, `meetings/z-${pad}.md`, `Live Page ${pad}`, '', `Unique live content number ${pad} for acme-example.`);
        }
        git(repo, 'add', '-f', 'meetings/');
        commitAll(repo, 'seed 115 newer pages');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        git(repo, 'commit', '--amend', '-m', 'amended move past 100 rows');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');

        const holdsAfter = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
        expect(holdsAfter.length).toBe(0);
      }

      // 2) Astra #9: .mdx destination and --exclude move with pruned anchor both stay protected.
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt6-mdx-exc');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/mdx-a.md', 'Mdx Secret', '', `${body}\nMDX_SECRET`);
        writeMd(repo, 'meetings/exc-a.md', 'Exc Secret', '', `${body}\nEXC_SECRET`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/mdx-a.md', 'meetings/exc-a.md');
        commitAll(repo, 'seed mdx and exc');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/mdx-a','meetings/exc-a')`, [sourceId]);

        git(repo, 'mv', 'meetings/mdx-a.md', 'meetings/mdx-b.mdx');
        git(repo, 'mv', 'meetings/exc-a.md', 'meetings/exc-b.md');
        git(repo, 'commit', '--amend', '-m', 'pruned mdx and exc moves');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['meetings/exc-b.md'] });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/mdx-b', source_id: sourceId })).rejects.toThrow('Page not found');

        // Unexcluded full sync must still keep exc-b private via durable hold!
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/exc-b', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 180_000);

    test('Pass 11 P10-RT-1: pruned-anchor recovery never overwrites unrelated long-absent db_only pages on weak similarity or template ID', async () => {
      // 1) Opus #2: long-absent meetings/old ("Weekly sync with alice") + new meetings/new.md ("Weekly sync with bob") with pruned anchor -> BOTH pages survive intact!
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt1-no-overwrite');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/old.md', 'Weekly Sync Alice', '', 'Weekly sync with alice-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/old.md');
        commitAll(repo, 'seed old');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Untrack old (normal long-absent db_only page).
        git(repo, 'rm', '-q', 'meetings/old.md');
        commitAll(repo, 'untrack old db_only');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Add unrelated similar note and prune bookmark.
        writeMd(repo, 'meetings/new.md', 'Weekly Sync Bob', '', 'Weekly sync with bob-example.');
        git(repo, 'add', '-f', 'meetings/new.md');
        git(repo, 'commit', '--amend', '-m', 'amended add new');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const oldPage = await engine.getPage('meetings/old', { sourceId });
        const newPage = await engine.getPage('meetings/new', { sourceId });
        expect(oldPage).not.toBeNull();
        expect(oldPage?.compiled_truth).toContain('alice-example');
        expect(newPage).not.toBeNull();
        expect(newPage?.compiled_truth).toContain('bob-example');
      }

      // 2) Astra #10: long-absent w1 + new w2 sharing a template frontmatter id with different titles/bodies -> w1 is NOT rekeyed onto w2!
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt1-tpl-id');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/w1.md', 'Week One Review', 'id: weekly-tpl-shared', 'First week retrospective on database migrations.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
        commitAll(repo, 'seed w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'rm', '-q', 'meetings/w1.md');
        commitAll(repo, 'untrack w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/w2.md', 'Week Two Planning', 'id: weekly-tpl-shared', 'Second week roadmap for frontend accessibility.');
        git(repo, 'add', '-f', 'meetings/w2.md');
        git(repo, 'commit', '--amend', '-m', 'amended add w2');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('database migrations');
      }
    }, 150_000);

    test('Pass 11 P10-RT-2: public replaced Git rename in same commit as a protected move still imports cleanly', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p11-rt2-public-replaced');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      const common = Array.from({ length: 12 }, (_, i) => `Common public shared paragraph line ${i} for acme-example.`).join('\n') + '\n';
      const alphaTail = 'alpha-1 alpha-2 alpha-3 alpha-4 alpha-5 alpha-6 PUBLIC_ALPHA_CONTENT';
      const betaTail = 'beta-1 beta-2 beta-3 beta-4 beta-5 beta-6 PUBLIC_BETA_CONTENT';
      writeMd(repo, 'notes/a.md', 'Unique Public Doc', '', `${common}${alphaTail}`);
      writeMd(repo, 'notes/b.md', 'Other Public Doc', '', `${common}${betaTail}`);
      writeMd(repo, 'meetings/p.md', 'Prot P', '', 'Protected meeting P body for acme-example.');
      writeMd(repo, 'meetings/q.md', 'Prot Q', '', 'Original meeting Q body for acme-example.');
      git(repo, 'add', '-f', 'gbrain.yml', 'notes/a.md', 'notes/b.md', 'meetings/p.md', 'meetings/q.md');
      commitAll(repo, 'seed public cross-pair and protected p/q');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Cross-pair public notes (Git sees R notes/a -> notes/c with unique title, M notes/b exact OID of old a) in the SAME commit as protected meetings/p replacing meetings/q!
      git(repo, 'rm', '-q', 'notes/a.md');
      writeMd(repo, 'notes/b.md', 'Unique Public Doc', '', `${common}${alphaTail}`);
      writeMd(repo, 'notes/c.md', 'Unique Public Doc', '', `${common}${betaTail}`);
      git(repo, 'rm', '-q', 'meetings/p.md');
      writeMd(repo, 'meetings/q.md', 'Prot P', '', 'Protected meeting P body for acme-example.');
      git(repo, 'add', '-f', 'notes/b.md', 'notes/c.md', 'meetings/q.md');
      commitAll(repo, 'public cross-pair plus protected move onto modified q');

      await runClassicSync(home, { repoPath: repo, sourceId });
      const slugs = await liveSlugs(engine, sourceId);
      expect(slugs).toContain('notes/c');
      expect(slugs).not.toContain('notes/a');
      const pageC = await engine.getPage('notes/c', { sourceId });
      expect(pageC?.compiled_truth).toContain('PUBLIC_BETA_CONTENT');
    }, 150_000);

    test('Pass 11 P10-OV-11 + P10-RT-3: untracked non-markdown backups never rekey DB pages and inherited privacy outside db_only survives subsequent syncs', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Astra #11 (P10-OV-11): deleting tracked meetings/a.md while leaving identical untracked meetings/backup.scratch must NOT rekey meetings/a!
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-ov11-scratch');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Scratch Guard', '', 'Exact content copied to unsupported backup.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });

        copyFileSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/backup.scratch'));
        unlinkSync(join(repo, 'meetings/a.md'));
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const pageA = await engine.getPage('meetings/a', { sourceId });
        expect(pageA).not.toBeNull();
        expect(pageA?.source_path).toBe('meetings/a.md');
      }

      // 2) Opus #9 (P10-RT-3): move private meetings/a.md -> notes-b.md (outside db_only), sync (private), then sync --full AND edit typo + incremental sync -> STAYS private!
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt3-out-persist');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Out Persist', '', 'Top secret payload moved out of db_only.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'notes-b.md');
        commitAll(repo, 'move a outside db_only');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-b', source_id: sourceId })).rejects.toThrow('Page not found');

        // Run sync --full -> must stay private!
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-b', source_id: sourceId })).rejects.toThrow('Page not found');

        // Fix a typo and run incremental sync -> must still stay private!
        writeMd(repo, 'notes-b.md', 'Out Persist', '', 'Top secret payload moved out of db_only (typo fixed).');
        git(repo, 'add', '-f', 'notes-b.md');
        commitAll(repo, 'fix typo on notes-b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-b', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);
    test('Pass 12 P9-OV-1: heading-only notes, Status+Done notes with differing headings, and deleted template R073 never copy readable_by', async () => {
      // 1) Opus #6: heading-only Standup notes with different headings never copy bob's readable_by or clobber carol's readable_by.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-ov1-headonly-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/x.md', 'Standup', '', '## Alpha\n\n## Beta');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/x.md');
        commitAll(repo, 'seed heading-only x');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/x'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/x.md');
        writeMd(repo, 'meetings/z.md', 'Standup', '', '## Gamma\n\n## Delta');
        writeMd(repo, 'meetings/y.md', 'Standup', 'readable_by:\n  - member:carol-example', '## Epsilon\n\n## Zeta');
        git(repo, 'add', '-f', 'meetings/z.md', 'meetings/y.md');
        commitAll(repo, 'delete x and add heading-only z and y');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const z = await engine.getPage('meetings/z', { sourceId });
        const y = await engine.getPage('meetings/y', { sourceId });
        expect(z?.frontmatter?.readable_by).toBeUndefined();
        expect(y?.frontmatter?.readable_by).toEqual(['member:carol-example']);
      }

      // 2) Astra p9-ov-1 (Status + Done under differing headings AND deleted template R073).
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-ov1-tpl-del-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const bigTpl = '## Attendees\n\n## Agenda\n\n## Discussion Notes\n\n## Action Items\n\n## Decisions\n\n## Risks\n\n## Timeline\n\n## Followups\n\n';
        writeMd(repo, 'meetings/m1.md', 'Comp Review', '', `${bigTpl}Compensation adjustment for alice-example.`);
        writeMd(repo, 'meetings/s1.md', 'Billing Status', '', '## Billing Migration\n\nDone.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md', 'meetings/s1.md');
        commitAll(repo, 'seed template m1 and status s1');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/m1','meetings/s1')`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/m1.md', 'meetings/s1.md');
        writeMd(repo, 'meetings/m2.md', 'Sprint Planning', '', `${bigTpl}Ship search latency patch for acme-example.`);
        writeMd(repo, 'meetings/s2.md', 'Search Status', '', '## Search Index\n\nDone.');
        git(repo, 'add', '-f', 'meetings/m2.md', 'meetings/s2.md');
        commitAll(repo, 'delete m1/s1 and add unrelated m2/s2');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const m2 = await engine.getPage('meetings/m2', { sourceId });
        const s2 = await engine.getPage('meetings/s2', { sourceId });
        expect(m2?.frontmatter?.readable_by).toBeUndefined();
        expect(s2?.frontmatter?.readable_by).toBeUndefined();
      }
    }, 150_000);

    test('Pass 12 P9-OV-2: excluded cross-batch A-only copy retains protection for subsequent unexcluded --full', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Confidential excluded cross-batch line ${i} for acme-example.`).join('\n');

      for (const fullFirst of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-ov2-exc-aonly-${fullFirst}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a->b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        git(repo, 'add', '-f', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, ...(fullFirst ? { full: true } : { workingTree: true }), exclude: ['meetings/c.md'] });
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/c');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 12 P10-OV-3: restoring both tie originals while keeping partial secret in destination never cancels origin_unknown hold', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-ov3-both-restore-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const t1Body = 'alpha beta gamma delta epsilon zeta eta SECRET_T1_ONLY';
        const t2Body = 'alpha beta gamma delta epsilon zeta eta SECRET_T2_ONLY';
        writeMd(repo, 'meetings/t1.md', 'Tie', '', t1Body);
        writeMd(repo, 'meetings/t2.md', 'Tie', '', t2Body);
        writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed ties');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_MERGED_TIE');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'ambiguous tie onto public m');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Restore BOTH originals exactly and pad m with extra public words while retaining partial secret text.
        writeMd(repo, 'meetings/t1.md', 'Tie', '', t1Body);
        writeMd(repo, 'meetings/t2.md', 'Tie', '', t2Body);
        writeMd(repo, 'meetings/m.md', 'Public Summary', '', 'alpha beta gamma delta SECRET_T2_ONLY edited gives us the public conclusions here');
        git(repo, 'add', '-f', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'restore both originals and pad m');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_T2_ONLY');
      }
    }, 150_000);

    test('Pass 12 P10-OV-4: incremental sync keeps held destination private after soft- or hard-deleting origin without reviving deleted page', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 8 }, (_, i) => `Private held delete-origin line ${i} for acme-example.`).join('\n');

      for (const mode of ['soft-exclude', 'hard-exclude', 'soft-invalid'] as const) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-ov4-${mode}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Held Del Orig', '', `${body}\nSECRET_DEL_ORIG`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        if (mode === 'soft-invalid') {
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        }
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId, ...(mode === 'soft-invalid' ? {} : { exclude: ['meetings/b.md'] }) });
        if (mode === 'soft-invalid') {
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          commitAll(repo, 'fix config');
        }

        if (mode === 'hard-exclude') await engine.deletePage('meetings/a', { sourceId });
        else await engine.softDeletePage('meetings/a', { sourceId });

        writeMd(repo, 'notes/ping.md', 'Ping', '', 'Unrelated ping commit.');
        git(repo, 'add', '-f', 'notes/ping.md');
        commitAll(repo, 'ping');
        await runClassicSync(home, { repoPath: repo, sourceId });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 12 P9-RT-2 + N1: reused slug after purge fails closed private and short soft-deleted held note never leaks on edit', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Astra + Opus #3 (P9-RT-2): purge private a, create unrelated public page at same slug meetings/a, append 1 word to held b -> b stays private!
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-rt2-reused-slug-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv A', '', 'Confidential acquisition terms for acme-example SECRET_REUSED_SLUG.');
        writeMd(repo, 'meetings/b.md', 'Pub B', '', 'Public project kickoff notes.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        // Purge meetings/a, create a BRAND NEW public page at meetings/a (different pageId!), and append 1 word to b.
        await engine.deletePage('meetings/a', { sourceId });
        writeMd(repo, 'meetings/a.md', 'Fresh Public A', '', 'Brand new public page reusing slug meetings/a.');
        writeMd(repo, 'meetings/b.md', 'Priv A', '', 'Confidential acquisition terms for acme-example SECRET_REUSED_SLUG updated.');
        git(repo, 'add', '-f', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'reuse slug a and edit b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const gotB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotB?.compiled_truth) expect(gotB.compiled_truth).not.toContain('SECRET_REUSED_SLUG');
      }

      // 2) Astra N1: short held note (Pay / SECRET_SHORT) with readable_by soft-deleted via softDeletePage, then 1 word appended -> stays private, no readable_by grant!
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-n1-short-softdel-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Pay', '', 'SECRET_SHORT');
        writeMd(repo, 'meetings/b.md', 'Public B', '', 'Public note B.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed short');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide short a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await engine.softDeletePage('meetings/a', { sourceId });
        writeMd(repo, 'meetings/b.md', 'Pay', '', 'SECRET_SHORT updated');
        git(repo, 'add', '-f', 'meetings/b.md');
        commitAll(repo, 'edit short held b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        const rowB = await engine.getPage('meetings/b', { sourceId });
        expect(rowB?.frontmatter?.readable_by).toBeUndefined();
      }
    }, 150_000);

    test('Pass 12 P7-OV-B2: forced --skip-failed hold is persisted BEFORE bookmark advance', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const { sourceId, repo, home } = await makeClassicSource('p12-b2-crash-order');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/t1.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_CRASH_1');
      writeMd(repo, 'meetings/t2.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_CRASH_2');
      writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
      commitAll(repo, 'seed');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`, [sourceId]);

      git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
      writeMd(repo, 'meetings/m.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_CRASH_MERGED');
      git(repo, 'add', '-f', 'meetings/m.md');
      commitAll(repo, 'tie onto m');

      await engine.setConfig('sync.holds', 'fail');
      let threw = false;
      const origSetConfig = engine.setConfig.bind(engine);
      const spy = spyOn(engine, 'setConfig').mockImplementation(async (k: string, v: string) => {
        if (k === 'sync.last_run' && !threw) { threw = true; throw new Error('simulated crash after anchor write'); }
        return origSetConfig(k, v);
      });
      try {
        await runClassicSync(home, { repoPath: repo, sourceId, skipFailed: true }).catch(() => undefined);
      } finally {
        spy.mockRestore();
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }

      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
      if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_CRASH_MERGED');
    }, 150_000);

    test('Pass 12 P9-OV-9: incremental retry protects newer DB edit even when title change downgrades rename to delete+add', async () => {
      const body = Array.from({ length: 10 }, (_, i) => `Replay downgrade guard line ${i} for acme-example.`).join('\n');
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p12-ov9-downgraded-retry');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Inc Guard', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeFileSync(join(repo, 'broken.md'), '---\ntitle: [unclosed\n---\nBody\n');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'move plus broken');
        const firstTry = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(firstTry.status).toBe('blocked_by_failures');

        await engine.executeRaw(
          `UPDATE pages SET compiled_truth = 'NEWER_DB_EDIT_DOWNGRADED', knowledge_revision = gen_random_uuid() WHERE source_id = $1 AND slug = 'meetings/b'`,
          [sourceId],
        );
        // Fix broken.md AND tweak title of b.md so Git R095 downgrades to delete+add!
        writeMd(repo, 'broken.md', 'Fixed', '', 'Fixed body.');
        writeMd(repo, 'meetings/b.md', 'Inc Guards', '', body);
        git(repo, 'add', '-f', 'broken.md', 'meetings/b.md');
        commitAll(repo, 'fix broken and tweak title');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const [rowB] = await engine.executeRaw<{ compiled_truth: string }>(
          `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(rowB?.compiled_truth).toContain('NEWER_DB_EDIT_DOWNGRADED');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('Pass 12 P7-OV-B3: uncommitted chain (mv b c; mv a b) and committed a->b + uncommitted b->c never falsely block under sync.holds=fail', async () => {
      const bodyA = Array.from({ length: 8 }, (_, i) => `Alpha chain body line ${i} for acme-example.`).join('\n');
      const bodyB = Array.from({ length: 8 }, (_, i) => `Beta chain body line ${i} for fund-a.`).join('\n');

      // 1) Opus #5: mv b c; mv a b uncommitted -> --full #1, --full #2, commit, plain sync, edit c -> ALL succeed cleanly!
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p12-b3-chain-uncommit');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Doc A', '', bodyA);
        writeMd(repo, 'meetings/b.md', 'Doc B', '', bodyB);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        renameSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
        const r1 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r1.status).not.toBe('blocked_by_failures');

        const r2 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r2.status).not.toBe('blocked_by_failures');

        git(repo, 'add', '-A', 'meetings/');
        commitAll(repo, 'commit chain move');
        const r3 = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(r3.status).not.toBe('blocked_by_failures');

        writeMd(repo, 'meetings/c.md', 'Doc B', '', `${bodyB}\nUPDATED_AFTER_CHAIN`);
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'edit c after chain');
        const r4 = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(r4.status).not.toBe('blocked_by_failures');
        const rowC = await engine.getPage('meetings/c', { sourceId });
        expect(rowC?.compiled_truth).toContain('UPDATED_AFTER_CHAIN');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }

      // 2) Astra p7-ov-b3: commit a->b unsynced + leave b->c uncommitted -> two --full runs succeed cleanly!
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p12-b3-commit-plus-wt');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Chain Split', '', bodyA);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a->b unsynced');
        renameSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));

        const f1 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(f1.status).not.toBe('blocked_by_failures');
        const f2 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(f2.status).not.toBe('blocked_by_failures');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('Pass 12 P10-RT-1: pruned-anchor never overwrites absent page on same template title, template ID+title, or skip-worktree', async () => {
      // 1) Astra p10-rt-1: identical long title with disjoint 1-word bodies -> both survive intact!
      {
        const { sourceId, repo, home } = await makeClassicSource('p12-rt1-same-title');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/old.md', 'Weekly Team Planning And Status Review', '', 'FIRST_ENTRY');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/old.md');
        commitAll(repo, 'seed old');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'rm', '-q', 'meetings/old.md');
        commitAll(repo, 'untrack old');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/new.md', 'Weekly Team Planning And Status Review', '', 'SECOND_ENTRY');
        git(repo, 'add', '-f', 'meetings/new.md');
        git(repo, 'commit', '--amend', '-m', 'pruned add new');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const oldPage = await engine.getPage('meetings/old', { sourceId });
        const newPage = await engine.getPage('meetings/new', { sourceId });
        expect(oldPage?.compiled_truth).toContain('FIRST_ENTRY');
        expect(newPage?.compiled_truth).toContain('SECOND_ENTRY');
      }

      // 2) Opus #1: same template ID + same title with completely different bodies -> w1 survives intact!
      {
        const { sourceId, repo, home } = await makeClassicSource('p12-rt1-id-plus-title');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/w1.md', 'Weekly Review', 'id: weekly-tpl-same', 'January architecture review for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
        commitAll(repo, 'seed w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'rm', '-q', 'meetings/w1.md');
        commitAll(repo, 'untrack w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/w2.md', 'Weekly Review', 'id: weekly-tpl-same', 'February hiring pipeline update for fund-a.');
        git(repo, 'add', '-f', 'meetings/w2.md');
        git(repo, 'commit', '--amend', '-m', 'pruned add w2');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1?.compiled_truth).toContain('January architecture');
      }
    }, 150_000);

    test('Pass 12 N2 + N3: pruned-anchor protects byte-identical short moves and distinct second copies of private pages', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Astra N2: byte-identical short move Pay / SECRET_SHORT with pruned anchor stays private!
      {
        const { sourceId, repo, home } = await makeClassicSource('p12-n2-short-pruned');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Pay', '', 'SECRET_SHORT');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed short');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        git(repo, 'commit', '--amend', '-m', 'pruned short move');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Astra N3: pruned anchor with a->b unchanged AND second copy c with identical body -> BOTH b and c stay private!
      {
        const { sourceId, repo, home } = await makeClassicSource('p12-n3-second-copy');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const secretBody = 'Longer body of private content here SECRET_LONG_COPY for acme-example.';
        writeMd(repo, 'meetings/a.md', 'Alpha Pruned Secret', '', secretBody);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeMd(repo, 'meetings/c.md', 'Another Title', '', secretBody);
        git(repo, 'add', '-f', 'meetings/c.md');
        git(repo, 'commit', '--amend', '-m', 'pruned move plus second copy');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 12 P10-RT-3: inherited privacy outside db_only survives delete+restore and subsequent renames', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Astra p10-rt-3: move private meetings/a -> notes-b, delete notes-b + sync, restore notes-b + sync -> stays private!
      {
        const { sourceId, repo, home } = await makeClassicSource('p12-rt3-restore');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Out Restore', '', 'Private payload restored outside db_only.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'notes-b.md');
        commitAll(repo, 'move out');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-b', source_id: sourceId })).rejects.toThrow('Page not found');

        git(repo, 'rm', '-q', 'notes-b.md');
        commitAll(repo, 'delete notes-b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'checkout', 'HEAD~1', '--', 'notes-b.md');
        commitAll(repo, 'restore notes-b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Opus #4 (p10-rt-3): move private meetings/a -> notes/b, then git mv notes/b -> notes/c (full, uncommitted full, and edited incremental) -> stays private!
      for (const variant of ['full', 'uncommitted-full', 'edited-inc'] as const) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-rt3-${variant}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Out Rename', '', 'Private payload renamed again outside db_only for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        mkdirSync(join(repo, 'notes'), { recursive: true });
        git(repo, 'mv', 'meetings/a.md', 'notes/b.md');
        commitAll(repo, 'move a->notes/b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        if (variant === 'uncommitted-full') {
          renameSync(join(repo, 'notes/b.md'), join(repo, 'notes/c.md'));
          await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        } else if (variant === 'full') {
          git(repo, 'mv', 'notes/b.md', 'notes/c.md');
          commitAll(repo, 'move notes/b->notes/c');
          await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        } else {
          git(repo, 'rm', '-q', 'notes/b.md');
          writeMd(repo, 'notes/c.md', 'Out Rename Edited', '', 'Private payload renamed again outside db_only for acme-example (typo fixed).');
          git(repo, 'add', '-f', 'notes/c.md');
          commitAll(repo, 'rename and edit notes/b->notes/c');
          await runClassicSync(home, { repoPath: repo, sourceId });
        }
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 12 N4: full sync with --include-gitignored protects unstaged move onto gitignored Markdown path', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const { sourceId, repo, home } = await makeClassicSource('p12-n4-gitignored');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/a.md', 'Ignored Move', '', 'Confidential gitignored meeting content for acme-example.');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
      commitAll(repo, 'seed');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

      writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
      git(repo, 'add', '-f', '.gitignore');
      commitAll(repo, 'ignore meetings');
      await runClassicSync(home, { repoPath: repo, sourceId });

      renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
      await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
      await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);
    test('Pass 13 P12-RT-N1: excluded unrelated note sharing template ID or ~50% words never overwrites kept db_only page', async () => {
      for (const variant of ['tpl-id', 'half-words'] as const) {
        for (const mode of ['plain', 'edited', 'full'] as const) {
          const { sourceId, repo, home } = await makeClassicSource(`p13-n1-${variant}-${mode}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          const fm1 = variant === 'tpl-id' ? 'id: weekly-tpl-shared' : '';
          const body1 = variant === 'tpl-id'
            ? 'January hiring notes for alice-example.'
            : 'alpha beta gamma delta epsilon zeta canonical original payload';
          writeMd(repo, 'meetings/w1.md', 'Week One', fm1, body1);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
          commitAll(repo, 'seed w1');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(
            `UPDATE pages SET compiled_truth = compiled_truth || E'\nDB_ONLY_CANONICAL_EDIT', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/w1'`,
            [sourceId],
          );

          git(repo, 'rm', '-q', 'meetings/w1.md');
          const body2 = variant === 'tpl-id'
            ? 'February roadmap priorities for acme-example.'
            : 'alpha beta gamma delta epsilon zeta completely separate note';
          writeMd(repo, 'meetings/w2.md', 'Week Two', fm1, body2);
          git(repo, 'add', '-f', 'meetings/w2.md');
          commitAll(repo, 'rm w1 add w2');

          await runClassicSync(home, { repoPath: repo, sourceId, exclude: ['meetings/w2.md'] });

          if (mode === 'edited') {
            writeMd(repo, 'meetings/w2.md', 'Week Two Edited', fm1, `${body2}\nMinor tweak.`);
            git(repo, 'add', '-f', 'meetings/w2.md');
            commitAll(repo, 'edit w2');
            await runClassicSync(home, { repoPath: repo, sourceId });
          } else if (mode === 'full') {
            await runClassicSync(home, { repoPath: repo, sourceId, full: true });
          } else {
            await runClassicSync(home, { repoPath: repo, sourceId });
          }

          const w1 = await engine.getPage('meetings/w1', { sourceId });
          expect(w1).not.toBeNull();
          expect(w1?.compiled_truth).toContain('DB_ONLY_CANONICAL_EDIT');
        }
      }
    }, 180_000);

    test('Pass 13 P12-RT-N2: excluded copy of inherited-private page outside db_only never moves live original or publishes it', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const { sourceId, repo, home } = await makeClassicSource('p13-n2-exc-inherited');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      const body = Array.from({ length: 8 }, (_, i) => `Confidential inherited line ${i} for acme-example.`).join('\n');
      writeMd(repo, 'meetings/a.md', 'Secret Inherited', '', body);
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
      commitAll(repo, 'seed a');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

      mkdirSync(join(repo, 'notes'), { recursive: true });
      git(repo, 'mv', 'meetings/a.md', 'notes/b0.md');
      commitAll(repo, 'move a->notes/b0');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/b0', source_id: sourceId })).rejects.toThrow('Page not found');

      git(repo, 'mv', 'notes/b0.md', 'notes/b.md');
      commitAll(repo, 'move b0->b');
      copyFileSync(join(repo, 'notes/b.md'), join(repo, 'notes/c.md'));
      git(repo, 'add', '-f', 'notes/c.md');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['notes/c.md'] });

      commitAll(repo, 'commit c');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/b', source_id: sourceId })).rejects.toThrow('Page not found');
      await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/c', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);

    test('Pass 13 P12-RT-N3: private heading-only outline, 3-token edited note, and CJK note stay private after move + edit', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const cases = [
        {
          tag: 'outline',
          titleA: 'Outline Alpha',
          bodyA: Array.from({ length: 14 }, (_, i) => `## Confidential Section ${i + 1}`).join('\n\n'),
          titleB: 'Outline Beta',
          bodyB: Array.from({ length: 15 }, (_, i) => `## Confidential Section ${i + 1}`).join('\n\n'),
        },
        {
          tag: 'short3',
          titleA: 'Comp Alpha',
          bodyA: 'SECRET salary 250000',
          titleB: 'Comp Beta',
          bodyB: 'SECRET salary 260000',
        },
        {
          tag: 'cjk',
          titleA: '中文机密一',
          bodyA: '第一条内部财务机密记录。\n第二条员工薪酬方案摘要。',
          titleB: '中文机密二',
          bodyB: '第一条内部财务机密记录。\n第二条员工薪酬方案摘要补充说明。',
        },
      ];
      for (const c of cases) {
        for (const full of [false, true]) {
          const { sourceId, repo, home } = await makeClassicSource(`p13-n3-${c.tag}-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/a.md', c.titleA, '', c.bodyA);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
          commitAll(repo, 'seed');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          writeMd(repo, 'meetings/b.md', c.titleB, '', c.bodyB);
          git(repo, 'add', '-f', 'meetings/b.md');
          commitAll(repo, 'move and edit');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 180_000);

    test('Pass 13 P9-OV-1: deleted template-ID note never grants positive readable_by to unrelated note with same template id', async () => {
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p13-ov1-tplid-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/m1.md', 'Comp Review', 'id: meeting-tpl', 'Private compensation figures for alice-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md');
        commitAll(repo, 'seed m1');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/m1'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/m1.md');
        writeMd(repo, 'meetings/m2.md', 'Sprint Retro', 'id: meeting-tpl', 'Unrelated deployment velocity discussion for acme-example.');
        git(repo, 'add', '-f', 'meetings/m2.md');
        commitAll(repo, 'rm m1 add m2');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const m2 = await engine.getPage('meetings/m2', { sourceId });
        expect(m2).not.toBeNull();
        expect(m2?.frontmatter?.readable_by).toBeUndefined();
      }
    }, 150_000);

    test('Pass 13 P10-RT-1: pruned-anchor protects source-root skip-worktree, template ID+3/4 body, and same-title template notes', async () => {
      // 1) Astra B1a: source-root at docs/ with real git update-index --skip-worktree on docs/meetings/w1.md
      {
        const { sourceId, repo, scopeDir, home } = await makeClassicSource('p13-rt1-sparse-sub', 'docs');
        mkdirSync(join(scopeDir, 'meetings'), { recursive: true });
        writeFileSync(join(scopeDir, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(scopeDir, 'meetings/w1.md', 'Project Decision', '', 'Decision for project: postpone');
        git(repo, 'add', '-f', 'docs/gbrain.yml', 'docs/meetings/w1.md');
        commitAll(repo, 'seed sparse source-root');
        await runClassicSync(home, { repoPath: scopeDir, sourceId });

        git(repo, 'update-index', '--skip-worktree', 'docs/meetings/w1.md');
        unlinkSync(join(scopeDir, 'meetings/w1.md'));
        writeMd(scopeDir, 'meetings/w2.md', 'Project Decision', '', 'Decision for project: launch');
        git(repo, 'add', '-f', 'docs/meetings/w2.md');
        git(repo, 'commit', '--amend', '-m', 'pruned sparse add w2');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: scopeDir, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('postpone');
      }

      // 2) Astra B1b: template ID weekly-template + different titles + 3/4 shared words -> w1 never overwritten!
      {
        const { sourceId, repo, home } = await makeClassicSource('p13-rt1-tpl-3of4');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/w1.md', 'Week One', 'id: weekly-template', 'Decision for project: postpone');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
        commitAll(repo, 'seed w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'rm', '-q', 'meetings/w1.md');
        commitAll(repo, 'untrack w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/w2.md', 'Week Two', 'id: weekly-template', 'Decision for project: launch');
        git(repo, 'add', '-f', 'meetings/w2.md');
        git(repo, 'commit', '--amend', '-m', 'pruned add w2');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('postpone');
      }

      // 3) Opus #9: same title Weekly Review + shared boilerplate lines + different Decision -> w1 never overwritten!
      {
        const { sourceId, repo, home } = await makeClassicSource('p13-rt1-tpl-lines');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const tpl = 'Attendees: alice-example, bob-example\nLocation: San Francisco Room B\nDuration: 30 minutes\nAgenda: Weekly engineering sync\n';
        writeMd(repo, 'meetings/w1.md', 'Weekly Review', '', `${tpl}Decision: postpone release`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
        commitAll(repo, 'seed w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'rm', '-q', 'meetings/w1.md');
        commitAll(repo, 'untrack w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/w2.md', 'Weekly Review', '', `${tpl}Decision: launch release`);
        git(repo, 'add', '-f', 'meetings/w2.md');
        git(repo, 'commit', '--amend', '-m', 'pruned add w2');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('postpone release');
      }
    }, 180_000);

    test('Pass 13 P11-OV-N1: soft-deleted held 3-token, 4-token, and heading-only notes stay private on slight edit', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const cases = [
        { tag: 'tok3', titleA: 'Pay', bodyA: 'SECRET 250000 USD', titleB: 'Pay', bodyB: 'SECRET 250000 EUR' },
        { tag: 'tok4', titleA: 'Plan', bodyA: 'alpha beta gamma delta', titleB: 'Plan', bodyB: 'alpha beta zeta omega' },
        { tag: 'head', titleA: 'Outline', bodyA: '## Revenue Forecast\n\n## Hiring Budget', titleB: 'Outline', bodyB: '## Revenue Forecast\n\n## Updated Schedule' },
      ];
      for (const c of cases) {
        for (const full of [false, true]) {
          const { sourceId, repo, home } = await makeClassicSource(`p13-n1h-${c.tag}-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/a.md', c.titleA, '', c.bodyA);
          writeMd(repo, 'meetings/b.md', 'Public B', '', 'Public filler note.');
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
          commitAll(repo, 'seed');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

          git(repo, 'rm', '-q', 'meetings/b.md');
          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          commitAll(repo, 'collide a->b');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          await engine.softDeletePage('meetings/a', { sourceId });
          writeMd(repo, 'meetings/b.md', c.titleB, '', c.bodyB);
          git(repo, 'add', '-f', 'meetings/b.md');
          commitAll(repo, 'edit b after soft-delete');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 180_000);

    test('Pass 13 P12-OV-B2: rounded bag score 100 with differing headings never masquerades as exact R100 rename', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p13-b2-no-fake-r100');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/w1.md', 'Week One', '', '## Cancel deployment\n\nNo blockers reported.');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
      commitAll(repo, 'seed w1');
      await runClassicSync(home, { repoPath: repo, sourceId });

      unlinkSync(join(repo, 'meetings/w1.md'));
      writeMd(repo, 'meetings/w2.md', 'Week Two', '', '## Launch product\n\nNo blockers reported.');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });

      const w1 = await engine.getPage('meetings/w1', { sourceId });
      const w2 = await engine.getPage('meetings/w2', { sourceId });
      expect(w1).not.toBeNull();
      expect(w1?.compiled_truth).toContain('Cancel deployment');
      expect(w2?.compiled_truth).toContain('Launch product');
    }, 150_000);

    test('Pass 13 P12-OV-B3: full-sync retry protects post-replay DB edits on inherited out-of-folder moves and D+A retries', async () => {
      // 1) Inherited out-of-folder move notes/b -> notes/c blocked by malformed file under sync.holds=fail, then DB edit + --full retry
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p13-b3-inh-full');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Inherited Doc', '', 'Confidential inherited doc for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        mkdirSync(join(repo, 'notes'), { recursive: true });
        git(repo, 'mv', 'meetings/a.md', 'notes/b.md');
        commitAll(repo, 'move a->notes/b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'notes/b.md', 'notes/c.md');
        writeFileSync(join(repo, 'notes/broken.md'), '---\ntitle: [broken\n---\nBad frontmatter.\n');
        git(repo, 'add', '-f', 'notes/broken.md');
        commitAll(repo, 'move b->c with broken file');
        const r1 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r1.status).toBe('blocked_by_failures');

        // Normal DB write changing revision & content_hash on notes/c
        const curC = await engine.getPage('notes/c', { sourceId });
        expect(curC).not.toBeNull();
        await engine.putPage('notes/c', {
          type: curC!.type,
          title: curC!.title,
          compiled_truth: `${curC!.compiled_truth}\nNEWER_DB_EDIT_ON_C`,
          frontmatter: curC!.frontmatter,
        }, { sourceId });

        writeMd(repo, 'notes/broken.md', 'Fixed', '', 'Fixed frontmatter.');
        git(repo, 'add', '-f', 'notes/broken.md');
        commitAll(repo, 'fix broken');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const afterC = await engine.getPage('notes/c', { sourceId });
        expect(afterC?.compiled_truth).toContain('NEWER_DB_EDIT_ON_C');

        // 2) Full-sync D+A retry after blocked full replay + DB edit on meetings/b
        {
          const { sourceId: sid2, repo: repo2, home: home2 } = await makeClassicSource('p13-b3-da-full');
          writeFileSync(join(repo2, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo2, 'meetings/a.md', 'Original Title', '', 'Confidential body for acme-example full D+A retry.');
          git(repo2, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
          commitAll(repo2, 'seed');
          await runClassicSync(home2, { repoPath: repo2, sourceId: sid2 });

          git(repo2, 'mv', 'meetings/a.md', 'meetings/b.md');
          writeFileSync(join(repo2, 'broken.md'), '---\ntitle: [broken\n---\nBad.\n');
          git(repo2, 'add', '-f', 'broken.md');
          commitAll(repo2, 'move + broken');
          const r1b = await runClassicSync(home2, { repoPath: repo2, sourceId: sid2, full: true });
          expect(r1b.status).toBe('blocked_by_failures');

          const curB = await engine.getPage('meetings/b', { sourceId: sid2 });
          expect(curB).not.toBeNull();
          await engine.putPage('meetings/b', {
            type: curB!.type,
            title: curB!.title,
            compiled_truth: `${curB!.compiled_truth}\nNEWER_DB_EDIT_ON_B`,
            frontmatter: curB!.frontmatter,
          }, { sourceId: sid2 });

          writeMd(repo2, 'meetings/b.md', 'Totally Different Title', '', 'Rewritten disk body for acme-example.');
          writeMd(repo2, 'broken.md', 'Fixed', '', 'Fixed.');
          git(repo2, 'add', '-f', 'meetings/b.md', 'broken.md');
          commitAll(repo2, 'downgrade + fix');
          await runClassicSync(home2, { repoPath: repo2, sourceId: sid2, full: true });

          const afterB = await engine.getPage('meetings/b', { sourceId: sid2 });
          expect(afterB?.compiled_truth).toContain('NEWER_DB_EDIT_ON_B');
        }
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 180_000);

    test('Pass 13 P12-OV-B4: detached-HEAD working-tree retry preserves withheld deletions when raw floor applies to old denominator', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p13-b4-detached-retry');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      mkdirSync(join(repo, 'notes'), { recursive: true });
      for (let i = 1; i <= 12; i++) writeMd(repo, `meetings/m${i}.md`, `Meeting ${i}`, '', `DB-only note ${i}.`);
      for (let i = 1; i <= 18; i++) writeMd(repo, `notes/n${i}.md`, `Note ${i}`, '', `Ordinary note ${i}.`);
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/', 'notes/');
      commitAll(repo, 'seed 12 db_only + 18 ordinary');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Detach HEAD cleanly
      const sha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '--detach', sha);

      // Uncommitted: remove all 18 ordinary + add 18 unrelated ordinary
      for (let i = 1; i <= 18; i++) {
        unlinkSync(join(repo, `notes/n${i}.md`));
        writeMd(repo, `notes/new${i}.md`, `New Note ${i}`, '', `Replacement ordinary note ${i}.`);
      }

      const r1 = await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
      expect(r1.deleted).toBe(0);
      const r2 = await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
      expect(r2.deleted).toBe(0);
      const slugs = await liveSlugs(engine, sourceId);
      for (let i = 1; i <= 18; i++) expect(slugs).toContain(`notes/n${i}`);
    }, 180_000);

    test('Pass 13 P12-RT-N4: single-commit git mv a b && cp b c keeps both b and c private on incremental and full sync', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 8 }, (_, i) => `Single-commit mv+cp confidential line ${i} for acme-example.`).join('\n');
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p13-n4-mvcp-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Single Commit Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'single commit mv a->b and cp b->c');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Pass 14 P13-RT-1: excluded_copy hold uses separate copy_of metadata so re-holding (bad frontmatter, symlink, chmod, mv+full, broken gbrain.yml) never turns into a rename', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const YML = 'storage:\n  db_only:\n    - meetings/\n';
      const TPL = 'id: weekly-tpl-p14';
      const seedExcludedCopy = async (tag: string) => {
        const s = await makeClassicSource(tag);
        const { sourceId, repo, home } = s;
        writeFileSync(join(repo, 'gbrain.yml'), YML);
        writeMd(repo, 'keep.md', 'Keep', '', 'keep');
        writeMd(repo, 'meetings/w1.md', 'Week One', TPL, 'January hiring notes for alice-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'keep.md', 'meetings/w1.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        const origW1 = await engine.getPage('meetings/w1', { sourceId });
        expect(origW1).not.toBeNull();
        await engine.putPage('meetings/w1', {
          type: origW1!.type,
          title: origW1!.title,
          compiled_truth: `${origW1!.compiled_truth}\nCANONICAL_DB_EDIT_P14`,
          frontmatter: { ...(origW1!.frontmatter as Record<string, unknown>), visibility: 'private' },
        }, { sourceId });
        git(repo, 'rm', '-q', 'meetings/w1.md');
        writeMd(repo, 'meetings/w2.md', 'Week Two', TPL, 'February roadmap priorities for acme-example.');
        git(repo, 'add', '-f', 'meetings/w2.md');
        commitAll(repo, 'rm w1 add unrelated w2');
        await runClassicSync(home, { repoPath: repo, sourceId, exclude: ['meetings/w2.md'] });
        const holdsAfterExc = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
        const w2Hold = holdsAfterExc.find(h => h.path === 'meetings/w2.md');
        return { ...s, w2Hold };
      };

      for (const full of [false, true]) {
        // 1) Malformed frontmatter re-hold -> fix -> sync
        {
          const { sourceId, repo, home, w2Hold } = await seedExcludedCopy(`p14-rt1-badfm-${full}`);
          writeFileSync(join(repo, 'meetings/w2.md'), `---\ntitle: [broken\n${TPL}\n---\n\nFebruary roadmap priorities for acme-example.\n`);
          git(repo, 'add', '-f', 'meetings/w2.md');
          commitAll(repo, 'break w2');
          await runClassicSync(home, { repoPath: repo, sourceId });
          writeMd(repo, 'meetings/w2.md', 'Week Two', TPL, 'February roadmap priorities for acme-example.');
          git(repo, 'add', '-f', 'meetings/w2.md');
          commitAll(repo, 'fix w2');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const w1 = await engine.getPage('meetings/w1', { sourceId });
          expect(w1).not.toBeNull();
          expect(w1?.compiled_truth).toContain('CANONICAL_DB_EDIT_P14');
          expect(w2Hold?.meta.rename_from).toBeUndefined();
          expect(w2Hold?.meta.copy_of?.sourcePath).toBe('meetings/w1.md');
        }
        // 2) Symlink re-hold -> restore regular file -> sync
        {
          const { sourceId, repo, home } = await seedExcludedCopy(`p14-rt1-sym-${full}`);
          unlinkSync(join(repo, 'meetings/w2.md'));
          symlinkSync(join(repo, 'keep.md'), join(repo, 'meetings/w2.md'));
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          unlinkSync(join(repo, 'meetings/w2.md'));
          writeMd(repo, 'meetings/w2.md', 'Week Two', TPL, 'February roadmap priorities for acme-example.');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const w1 = await engine.getPage('meetings/w1', { sourceId });
          expect(w1).not.toBeNull();
          expect(w1?.compiled_truth).toContain('CANONICAL_DB_EDIT_P14');
        }
        // 3) chmod 000 re-hold -> chmod 644 -> sync
        {
          const { sourceId, repo, home } = await seedExcludedCopy(`p14-rt1-chmod-${full}`);
          const w2Path = join(repo, 'meetings/w2.md');
          chmodSync(w2Path, 0o000);
          try {
            await runClassicSync(home, { repoPath: repo, sourceId });
          } finally {
            chmodSync(w2Path, 0o644);
          }
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const w1 = await engine.getPage('meetings/w1', { sourceId });
          expect(w1).not.toBeNull();
          expect(w1?.compiled_truth).toContain('CANONICAL_DB_EDIT_P14');
        }
        // 4) git mv w2 -> w3 while gbrain.yml broken -> fix gbrain.yml -> sync
        {
          const { sourceId, repo, home } = await seedExcludedCopy(`p14-rt1-badyml-mv-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only: [unclosed\n');
          git(repo, 'mv', 'meetings/w2.md', 'meetings/w3.md');
          git(repo, 'add', '-f', 'gbrain.yml');
          commitAll(repo, 'break yml and mv w2->w3');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          writeFileSync(join(repo, 'gbrain.yml'), YML);
          git(repo, 'add', '-f', 'gbrain.yml');
          commitAll(repo, 'fix yml');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const w1 = await engine.getPage('meetings/w1', { sourceId });
          expect(w1).not.toBeNull();
          expect(w1?.compiled_truth).toContain('CANONICAL_DB_EDIT_P14');
        }
      }

      // 5) git mv w2 -> w3 then sync --full twice
      {
        const { sourceId, repo, home } = await seedExcludedCopy('p14-rt1-mv-full-twice');
        git(repo, 'mv', 'meetings/w2.md', 'meetings/w3.md');
        commitAll(repo, 'mv w2->w3');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('CANONICAL_DB_EDIT_P14');
      }

      // 6) P12-RT-N2 re-hold variant: excluded copy notes/c.md hits malformed frontmatter -> fixed -> --full keeps both notes/b and notes/c private
      {
        const { sourceId, repo, home } = await makeClassicSource('p14-rt1-n2-badfm');
        writeFileSync(join(repo, 'gbrain.yml'), YML);
        const body = Array.from({ length: 8 }, (_, i) => `Confidential inherited rehold line ${i} for acme-example.`).join('\n');
        writeMd(repo, 'meetings/a.md', 'Secret Inherited Rehold', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        mkdirSync(join(repo, 'notes'), { recursive: true });
        git(repo, 'mv', 'meetings/a.md', 'notes/b0.md');
        commitAll(repo, 'move a->notes/b0');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'notes/b0.md', 'notes/b.md');
        commitAll(repo, 'move b0->b');
        copyFileSync(join(repo, 'notes/b.md'), join(repo, 'notes/c.md'));
        git(repo, 'add', '-f', 'notes/c.md');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['notes/c.md'] });
        commitAll(repo, 'commit c');

        writeFileSync(join(repo, 'notes/c.md'), `---\ntitle: [broken\n---\n\n${body}\n`);
        git(repo, 'add', '-f', 'notes/c.md');
        commitAll(repo, 'break c frontmatter');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        copyFileSync(join(repo, 'notes/b.md'), join(repo, 'notes/c.md'));
        git(repo, 'add', '-f', 'notes/c.md');
        commitAll(repo, 'fix c frontmatter');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await engine.getPage('notes/b', { sourceId })).not.toBeNull();
        expect(await engine.getPage('notes/c', { sourceId })).not.toBeNull();
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 240_000);

    test('Pass 14 P13-RT-2: uncommitted unrelated note with shared template ID never overwrites kept db_only page across working-tree, full, and detached HEAD', async () => {
      const YML = 'storage:\n  db_only:\n    - meetings/\n';
      const TPL = 'id: weekly-tpl-uncommitted';
      for (const mode of ['wt', 'full-uncommitted', 'detached-plain'] as const) {
        const { sourceId, repo, home } = await makeClassicSource(`p14-rt2-${mode}`);
        writeFileSync(join(repo, 'gbrain.yml'), YML);
        writeMd(repo, 'keep.md', 'Keep', '', 'keep');
        writeMd(repo, 'meetings/w1.md', 'Week One', TPL, 'January hiring notes for alice-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'keep.md', 'meetings/w1.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        const origW1 = await engine.getPage('meetings/w1', { sourceId });
        expect(origW1).not.toBeNull();
        await engine.putPage('meetings/w1', {
          type: origW1!.type,
          title: origW1!.title,
          compiled_truth: `${origW1!.compiled_truth}\nCANONICAL_UNCOMMITTED_EDIT`,
          frontmatter: origW1!.frontmatter,
        }, { sourceId });

        if (mode === 'detached-plain') git(repo, 'checkout', '-q', '--detach', git(repo, 'rev-parse', 'HEAD'));
        unlinkSync(join(repo, 'meetings/w1.md'));
        writeMd(repo, 'meetings/w2.md', 'Week Two', TPL, 'Unrelated February roadmap priorities for acme-example.');

        await runClassicSync(home, {
          repoPath: repo,
          sourceId,
          ...(mode === 'wt' ? { workingTree: true } : {}),
          ...(mode === 'full-uncommitted' ? { full: true } : {}),
        });

        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('CANONICAL_UNCOMMITTED_EDIT');
      }
    }, 180_000);

    test('Pass 14 P13-RT-3: full-sync retry refreshes replay checkpoint after sync own D+A import so subsequent syncs recover cleanly', async () => {
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p14-rt3-sweep-recover');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Original Title', '', 'Confidential body for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeFileSync(join(repo, 'broken.md'), '---\ntitle: [broken\n---\nBad.\n');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'mv + broken');
        const r1 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r1.status).toBe('blocked_by_failures');

        writeMd(repo, 'meetings/b.md', 'Totally Different', '', 'Rewritten disk body ONE.');
        git(repo, 'add', '-f', 'meetings/b.md');
        commitAll(repo, 'rewrite b while broken remains');
        const r2 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r2.status).toBe('blocked_by_failures');

        writeMd(repo, 'broken.md', 'Fixed', '', 'ok');
        writeMd(repo, 'meetings/b.md', 'Totally Different', '', 'Rewritten disk body TWO.');
        git(repo, 'add', '-f', 'broken.md', 'meetings/b.md');
        commitAll(repo, 'fix broken and edit b');
        const r3 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r3.status).not.toBe('blocked_by_failures');

        const rowB = await engine.getPage('meetings/b', { sourceId });
        expect(rowB?.compiled_truth).toContain('Rewritten disk body TWO.');
        const holds = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
        expect(holds.length).toBe(0);
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 180_000);
  });
}
