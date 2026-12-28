/**
 * #13029: preserve committed sparse (skip-worktree) and symlinked (leaf and
 * symlinked-ancestor) pages and holds across full-sync paths (sync --full,
 * chunker_version upgrade trigger, --include-gitignored), monorepo source-root
 * with non-ASCII paths, doctor missing_recorded_files, and incremental renames.
 *
 * Dual-backend: runs on PGLite always, and real Postgres 16 when DATABASE_URL is set.
 * Synthetic fixtures only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { writeChunkerVersion } from '../src/core/sync-anchor.ts';
import { readGitSourceHolds, type GitHoldRecord } from '../src/core/persistence/sync-holds.ts';
import { loadSyncFailures } from '../src/core/sync-failure-ledger.ts';
import { absentRecordedFile, scanMissingRecordedFiles } from '../src/core/persistence/detached-pages.ts';
import { classifyClassicFile, classifyPreservedSourcePath } from '../src/core/classic-file-holds.ts';
import { listSkipWorktreePaths } from '../src/core/sync-reconcile.ts';
import { softDeleteSyncPages } from '../src/core/company-brain/profile.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const backends = testBackends();
const engines: Array<{ name: string; engine: BrainEngine }> = [];
let closePostgres: (() => Promise<void>) | undefined;
let home: string;
const restorePageOp = operations.find(o => o.name === 'restore_page')!;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'example@example.invalid');
  git(dir, 'config', 'user.name', 'Example User');
}

function writeNote(root: string, rel: string, title: string, body = `Synthetic body for ${title}.`): void {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, `---\ntype: note\ntitle: ${title}\n---\n\n${body}\n`);
}

function commitAll(cwd: string, msg: string): string {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** Create an upstream bare repo + clone so sparse checkout can pull upstream edits/adds/renames cleanly. */
function initWithOrigin(prefix: string): { origin: string; writer: string; clone: string } {
  const base = mkdtempSync(join(home, prefix));
  const origin = join(base, 'origin.git');
  const writer = join(base, 'writer');
  const clone = join(base, 'clone');
  mkdirSync(origin, { recursive: true });
  git(origin, 'init', '--bare', '-q');
  initRepo(writer);
  git(writer, 'remote', 'add', 'origin', origin);
  return { origin, writer, clone };
}

function cloneOrigin(origin: string, clone: string): void {
  execFileSync('git', ['clone', '-q', origin, clone], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(clone, 'config', 'user.email', 'example@example.invalid');
  git(clone, 'config', 'user.name', 'Example User');
}

function pushWriter(writer: string): string {
  const branch = git(writer, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(writer, 'push', '-q', '-u', 'origin', branch);
  return git(writer, 'rev-parse', 'HEAD');
}

function pullClone(clone: string): string {
  git(clone, 'pull', '-q', '--ff-only');
  return git(clone, 'rev-parse', 'HEAD');
}

async function registerSource(engine: BrainEngine, localPath: string, config: Record<string, unknown> = {}): Promise<string> {
  const id = `s13029-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await engine.executeRaw(
    'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
    [id, localPath, JSON.stringify(config)],
  );
  return id;
}

async function livePages(engine: BrainEngine, sourceId: string): Promise<Array<{ id: number; slug: string; source_path: string | null; compiled_truth: string }>> {
  const rows = await engine.executeRaw<{ id: number | string; slug: string; source_path: string | null; compiled_truth: string }>(
    'SELECT id, slug, source_path, compiled_truth FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug',
    [sourceId],
  );
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

async function holdsOf(engine: BrainEngine, sourceId: string): Promise<GitHoldRecord[]> {
  return (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
}

function syncSource(engine: BrainEngine, sourceId: string, repoPath: string, extra: Record<string, unknown> = {}) {
  return withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
    performSync(engine, {
      repoPath,
      sourceId,
      noPull: true,
      noEmbed: true,
      noExtract: true,
      concurrency: 1,
      ...extra,
    } as never),
  );
}

beforeAll(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13029-')));
  if (backends.includes('pglite')) {
    const pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    engines.push({ name: 'pglite', engine: pglite });
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push({ name: 'postgres', engine: pg.engine });
    closePostgres = pg.close;
  }
  for (const { engine } of engines) {
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine.setConfig('sync.write_through', 'false');
  }
  _resetWriteThroughCacheForTest();
}, 120_000);

afterAll(async () => {
  for (const { engine } of engines) {
    if (engine.kind === 'pglite') await engine.disconnect();
  }
  await closePostgres?.();
  if (home) rmSync(home, { recursive: true, force: true });
}, 60_000);

const eachEngine = (fn: (engine: BrainEngine, backend: string) => Promise<void>) => async () => {
  for (const { name, engine } of engines) {
    await fn(engine, name);
  }
};

describe('#13029: full sync preserves sparse skip-worktree and symlinked pages and holds', () => {
  test('sparse skip-worktree page and existing hold survive sync --full, chunker_version upgrade, and --include-gitignored, and import when cone widens', eachEngine(async (engine) => {
    const { origin, writer, clone } = initWithOrigin('sparse-');
    writeNote(writer, 'notes/plan.md', 'Plan', 'Initial plan body.');
    writeNote(writer, 'archive/q1-review.md', 'Q1 Review', 'Q1 review v1.');
    commitAll(writer, 'seed notes and archive');
    pushWriter(writer);
    cloneOrigin(origin, clone);

    const sid = await registerSource(engine, clone);
    const first = await syncSource(engine, sid, clone);
    expect(first.status).toBe('first_sync');
    expect((await livePages(engine, sid)).map(p => p.slug)).toEqual(['archive/q1-review', 'notes/plan']);

    // Set sparse cone to notes only -> archive/q1-review.md is off disk with skip-worktree tag S.
    git(clone, 'sparse-checkout', 'init', '--cone');
    git(clone, 'sparse-checkout', 'set', 'notes');

    // Upstream adds a brand-new off-cone note (no page yet) and edits the existing off-cone note.
    writeNote(writer, 'archive/q1-review.md', 'Q1 Review', 'Q1 review v2 upstream edit.');
    writeNote(writer, 'archive/q2-draft.md', 'Q2 Draft', 'Brand new Q2 draft.');
    commitAll(writer, 'upstream edit and new off-cone note');
    pushWriter(writer);
    pullClone(clone);

    // Incremental sync holds both off-cone paths and keeps the existing page.
    const inc = await syncSource(engine, sid, clone);
    expect(inc.status).toBe('synced');
    expect((await livePages(engine, sid)).map(p => p.slug)).toEqual(['archive/q1-review', 'notes/plan']);
    expect((await holdsOf(engine, sid)).map(h => ({ path: h.path, code: h.code, reason: h.meta.reason })).sort((a, b) => a.path.localeCompare(b.path)))
      .toEqual([
        { path: 'archive/q1-review.md', code: 'absent_from_worktree', reason: 'skip_worktree' },
        { path: 'archive/q2-draft.md', code: 'absent_from_worktree', reason: 'skip_worktree' },
      ]);

    // 1. Explicit sync --full must NOT delete archive/q1-review and must NOT drop either hold.
    const fullRes = await syncSource(engine, sid, clone, { full: true });
    expect(fullRes.status).toBe('first_sync');
    expect(fullRes.deleted).toBe(0);
    expect((await livePages(engine, sid)).map(p => p.slug)).toEqual(['archive/q1-review', 'notes/plan']);
    expect((await holdsOf(engine, sid)).map(h => h.path).sort()).toEqual(['archive/q1-review.md', 'archive/q2-draft.md']);

    // 2. Unattended chunker_version upgrade trigger (plain sync, no --full) must preserve page and holds.
    await writeChunkerVersion(engine, sid, 'legacy-stale-chunker-stamp');
    const upgradeRes = await syncSource(engine, sid, clone);
    // #13056: chunker_version upgrade now re-chunks from canonical DB (status 'synced'), never performFullSync ('first_sync').
    expect(upgradeRes.status).toBe('synced');
    expect(upgradeRes.deleted).toBe(0);
    expect((await livePages(engine, sid)).map(p => p.slug)).toEqual(['archive/q1-review', 'notes/plan']);
    expect((await holdsOf(engine, sid)).map(h => h.path).sort()).toEqual(['archive/q1-review.md', 'archive/q2-draft.md']);

    // 3. --include-gitignored (FS-walk full reconcile) must preserve page and holds.
    const ignRes = await syncSource(engine, sid, clone, { includeGitignored: true });
    expect(ignRes.status).toBe('first_sync');
    expect(ignRes.deleted).toBe(0);
    expect((await livePages(engine, sid)).map(p => p.slug)).toEqual(['archive/q1-review', 'notes/plan']);
    expect((await holdsOf(engine, sid)).map(h => h.path).sort()).toEqual(['archive/q1-review.md', 'archive/q2-draft.md']);

    // 4. Widening the sparse cone (no new commit) + plain sync imports both the upstream edit and the new note!
    git(clone, 'sparse-checkout', 'disable');
    const widened = await syncSource(engine, sid, clone);
    expect(widened.status).toBe('synced');
    expect(await holdsOf(engine, sid)).toEqual([]);
    const after = await livePages(engine, sid);
    expect(after.map(p => p.slug)).toEqual(['archive/q1-review', 'archive/q2-draft', 'notes/plan']);
    expect(after.find(p => p.slug === 'archive/q1-review')?.compiled_truth).toContain('Q1 review v2 upstream edit.');
    expect(after.find(p => p.slug === 'archive/q2-draft')?.compiled_truth).toContain('Brand new Q2 draft.');
  }), 180_000);

  test('leaf symlinks and files under symlinked ancestor directories survive sync --full without soft-delete or hold drop', eachEngine(async (engine) => {
    const base = mkdtempSync(join(home, 'symlink-'));
    const repo = join(base, 'repo');
    const outsideDir = join(base, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    writeNote(outsideDir, 'ext.md', 'External', 'Outside file.');
    writeNote(outsideDir, 'sub.md', 'Outside Sub', 'Outside sub file.');

    initRepo(repo);
    writeNote(repo, 'notes/target.md', 'Target', 'In-repo target.');
    writeNote(repo, 'notes/in-link.md', 'In Link', 'Original in-link.');
    writeNote(repo, 'notes/out-link.md', 'Out Link', 'Original out-link.');
    writeNote(repo, 'notes/dangling-link.md', 'Dangling Link', 'Original dangling-link.');
    writeNote(repo, 'anc-in/page.md', 'Anc In', 'Original anc-in page.');
    writeNote(repo, 'anc-out/page.md', 'Anc Out', 'Original anc-out page.');
    writeNote(repo, 'real-in-dir/page.md', 'Real In Dir', 'Real in-dir target.');
    commitAll(repo, 'seed regular pages');

    const sid = await registerSource(engine, repo);
    expect((await syncSource(engine, sid, repo)).status).toBe('first_sync');

    // Replace leaf notes with symlinks + add a brand-new outside symlink with no page yet.
    unlinkSync(join(repo, 'notes/in-link.md'));
    symlinkSync('target.md', join(repo, 'notes/in-link.md'));
    unlinkSync(join(repo, 'notes/out-link.md'));
    symlinkSync(join(outsideDir, 'ext.md'), join(repo, 'notes/out-link.md'));
    unlinkSync(join(repo, 'notes/dangling-link.md'));
    symlinkSync(join(outsideDir, 'does-not-exist.md'), join(repo, 'notes/dangling-link.md'));
    symlinkSync(join(outsideDir, 'sub.md'), join(repo, 'notes/new-out-link.md'));
    commitAll(repo, 'replace leaves with symlinks and add new symlink');

    // Incremental sync holds the leaf symlinks (including new-out-link.md which has no page yet).
    const inc = await syncSource(engine, sid, repo);
    expect(inc.status).toBe('synced');
    expect((await holdsOf(engine, sid)).some(h => h.path === 'notes/new-out-link.md' && h.meta.reason === 'symlink_outside_root')).toBe(true);

    // Replace ancestor directories with symlinks (uncommitted, so files stay in git index while throughSymlink skips them).
    // Note: leaf lstatSync on anc-in/page.md and anc-out/page.md follows the symlinked dir and sees isFile() === true!
    rmSync(join(repo, 'anc-in'), { recursive: true, force: true });
    symlinkSync('real-in-dir', join(repo, 'anc-in'));
    rmSync(join(repo, 'anc-out'), { recursive: true, force: true });
    symlinkSync(outsideDir, join(repo, 'anc-out'));
    writeNote(outsideDir, 'page.md', 'Outside Page', 'Outside page.');

    // Direct classifier check: symlinked ancestor dir must classify as file_unreadable/symlink_* (never null).
    expect(classifyClassicFile(repo, 'anc-in/page.md', repo)).toMatchObject({ code: 'file_unreadable', reason: 'symlink_in_repo' });
    expect(classifyClassicFile(repo, 'anc-out/page.md', repo)).toMatchObject({ code: 'file_unreadable', reason: 'symlink_outside_root' });

    // Full sync must NOT delete any of the 5 live pages behind symlinks/symlinked-ancestors and must keep new-out-link hold.
    const fullRes = await syncSource(engine, sid, repo, { full: true });
    expect(fullRes.status).toBe('first_sync');
    expect(fullRes.deleted).toBe(0);
    const liveSlugs = (await livePages(engine, sid)).map(p => p.slug);
    for (const expected of ['anc-in/page', 'anc-out/page', 'notes/dangling-link', 'notes/in-link', 'notes/out-link']) {
      expect(liveSlugs).toContain(expected);
    }
    const holdsByPath = Object.fromEntries((await holdsOf(engine, sid)).map(h => [h.path, h]));
    expect(holdsByPath['notes/in-link.md']?.meta.reason).toBe('symlink_in_repo');
    expect(holdsByPath['notes/out-link.md']?.meta.reason).toBe('symlink_outside_root');
    expect(holdsByPath['notes/dangling-link.md']?.meta.reason).toBe('symlink_dangling');
    expect(holdsByPath['notes/new-out-link.md']?.meta.reason).toBe('symlink_outside_root');
    expect(holdsByPath['anc-in/page.md']?.meta.reason).toBe('symlink_in_repo');
    expect(holdsByPath['anc-out/page.md']?.meta.reason).toBe('symlink_outside_root');

    // Replace symlinked leaf + symlinked ancestor dir with regular files (no new commit) -> plain sync imports them!
    unlinkSync(join(repo, 'notes/new-out-link.md'));
    writeNote(repo, 'notes/new-out-link.md', 'New Regular', 'Replaced new symlink with regular file.');
    unlinkSync(join(repo, 'anc-out'));
    writeNote(repo, 'anc-out/page.md', 'Anc Out Regular', 'Replaced anc-out symlink dir with real dir.');

    const afterFix = await syncSource(engine, sid, repo);
    expect(afterFix.status).toBe('synced');
    const pagesAfter = await livePages(engine, sid);
    expect(pagesAfter.find(p => p.slug === 'notes/new-out-link')?.compiled_truth).toContain('Replaced new symlink with regular file.');
    expect(pagesAfter.find(p => p.slug === 'anc-out/page')?.compiled_truth).toContain('Replaced anc-out symlink dir with real dir.');
    const remainingHoldPaths = (await holdsOf(engine, sid)).map(h => h.path);
    expect(remainingHoldPaths).not.toContain('notes/new-out-link.md');
    expect(remainingHoldPaths).not.toContain('anc-out/page.md');
  }), 180_000);

  test('monorepo source-root (gitRoot != root) preserves non-ASCII sparse pages, plumbs gitRoot for symlink holds, and deletes genuine removals', eachEngine(async (engine) => {
    const base = mkdtempSync(join(home, 'monorepo-'));
    const repo = join(base, 'repo');
    const docs = join(repo, 'docs');
    initRepo(repo);
    writeNote(repo, 'shared/ref.md', 'Shared Ref', 'Inside gitRoot, outside docs.');
    writeNote(repo, 'docs/notes/plan.md', 'Plan', 'Docs plan.');
    writeNote(repo, 'docs/archive/café/résumé.md', 'Résumé', 'Non-ASCII sparse note v1.');
    writeNote(repo, 'docs/notes/gone.md', 'Gone', 'Will be genuinely deleted.');
    commitAll(repo, 'seed monorepo docs');

    const sid = await registerSource(engine, docs, { slug_root_mode: 'source-root' });
    const first = await syncSource(engine, sid, docs);
    expect(first.status).toBe('first_sync');
    const initialPaths = (await livePages(engine, sid)).map(p => p.source_path).sort();
    expect(initialPaths).toEqual(['archive/café/résumé.md', 'notes/gone.md', 'notes/plan.md']);

    // Add a symlink inside docs/ pointing to ../../shared/ref.md (outside docs/ but INSIDE gitRoot!).
    // Also genuinely delete docs/notes/gone.md.
    symlinkSync('../../shared/ref.md', join(docs, 'notes/repo-link.md'));
    git(repo, 'rm', '-q', 'docs/notes/gone.md');
    commitAll(repo, 'add in-repo symlink across source-root boundary and delete gone.md');

    // Incremental sync holds notes/repo-link.md as symlink_in_repo (because gitRoot = repo).
    const inc = await syncSource(engine, sid, docs);
    expect(inc.status).toBe('synced');
    expect((await holdsOf(engine, sid)).find(h => h.path === 'notes/repo-link.md')?.meta.reason).toBe('symlink_in_repo');

    // Re-add notes/gone2.md, sync, then delete it before full sync so we also verify genuine delete in source-root full sync.
    writeNote(repo, 'docs/notes/gone2.md', 'Gone 2', 'Deleted before full sync.');
    commitAll(repo, 'add gone2');
    await syncSource(engine, sid, docs);
    git(repo, 'rm', '-q', 'docs/notes/gone2.md');
    commitAll(repo, 'delete gone2');

    // Sparse checkout excludes docs/archive (containing non-ASCII café/résumé.md).
    git(repo, 'sparse-checkout', 'init', '--cone');
    git(repo, 'sparse-checkout', 'set', 'docs/notes', 'shared');

    const fullRes = await syncSource(engine, sid, docs, { full: true });
    expect(fullRes.status).toBe('first_sync');
    expect(fullRes.deleted).toBe(1); // gone2.md genuinely deleted!

    const livePaths = (await livePages(engine, sid)).map(p => p.source_path).sort();
    expect(livePaths).toEqual(['archive/café/résumé.md', 'notes/plan.md']);

    const holdsByPath = Object.fromEntries((await holdsOf(engine, sid)).map(h => [h.path, h]));
    expect(holdsByPath['archive/café/résumé.md']).toMatchObject({ code: 'absent_from_worktree', meta: { reason: 'skip_worktree' } });
    // gitRoot plumbed into settleFullSyncHolds -> still symlink_in_repo (not dropped and not downgraded to symlink_outside_root!).
    expect(holdsByPath['notes/repo-link.md']).toMatchObject({ code: 'file_unreadable', meta: { reason: 'symlink_in_repo' } });
  }), 180_000);

  test('companion sites: scanMissingRecordedFiles and absentRecordedFile exclude sparse/symlinked pages, while keeping genuine deletions and remote=true safety', eachEngine(async (engine) => {
    const base = mkdtempSync(join(home, 'companion-'));
    const repo = join(base, 'repo');
    initRepo(repo);
    writeNote(repo, 'notes/keep.md', 'Keep', 'Normal note.');
    writeNote(repo, 'archive/sparse.md', 'Sparse', 'Sparse note.');
    writeNote(repo, 'notes/sym.md', 'Sym', 'Symlink note.');
    writeNote(repo, 'anc/nested.md', 'Nested', 'Ancestor symlink note.');
    writeNote(repo, 'real-dir/nested.md', 'Real Nested', 'Target dir.');
    writeNote(repo, 'notes/deleted.md', 'Deleted', 'Will be committed-deleted.');
    commitAll(repo, 'seed companion fixture');

    const sid = await registerSource(engine, repo);
    await syncSource(engine, sid, repo);

    // Turn notes/sym.md into a symlink, anc into a symlink dir, archive/sparse.md into sparse skip-worktree,
    // and delete notes/deleted.md without syncing yet.
    unlinkSync(join(repo, 'notes/sym.md'));
    symlinkSync('keep.md', join(repo, 'notes/sym.md'));
    git(repo, 'rm', '-q', 'notes/deleted.md');
    commitAll(repo, 'symlink and delete');
    git(repo, 'sparse-checkout', 'init', '--cone');
    git(repo, 'sparse-checkout', 'set', 'notes', 'real-dir', 'anc');
    rmSync(join(repo, 'anc'), { recursive: true, force: true });
    symlinkSync('real-dir', join(repo, 'anc'));

    const scan = await scanMissingRecordedFiles(engine, sid);
    expect(scan).not.toBeNull();
    // Only notes/deleted.md is genuinely missing; sparse, leaf symlink, and symlinked-ancestor pages are NOT flagged!
    expect(scan!.pages.map(p => p.source_path)).toEqual(['notes/deleted.md']);

    // absentRecordedFile: sparse page is NOT absent (full sync keeps it); deleted page IS absent (remote=true refuses with actor='user').
    expect(await absentRecordedFile(engine, sid, { slug: 'archive/sparse', source_path: 'archive/sparse.md' })).toBeNull();
    expect(await absentRecordedFile(engine, sid, { slug: 'notes/sym', source_path: 'notes/sym.md' })).toBeNull();
    expect(await absentRecordedFile(engine, sid, { slug: 'anc/nested', source_path: 'anc/nested.md' })).toBeNull();
    expect(await absentRecordedFile(engine, sid, { slug: 'notes/deleted', source_path: 'notes/deleted.md' })).toBe('notes/deleted.md');

    // Soft-delete notes/deleted and archive/sparse to verify remote=true restore_page:
    // - notes/deleted still refuses canonical_file_absent with actor='user' and no host-path leak
    // - archive/sparse restores cleanly without --detach because sync --full preserves skip-worktree pages
    await softDeleteSyncPages(engine, ['notes/deleted', 'archive/sparse'], { sourceId: sid });
    const deletedSnap = await engine.readPageSnapshot('notes/deleted', { sourceId: sid, includeDeleted: true });
    const sparseSnap = await engine.readPageSnapshot('archive/sparse', { sourceId: sid, includeDeleted: true });
    expect(deletedSnap).not.toBeNull();
    expect(sparseSnap).not.toBeNull();
    const remoteCtx = {
      engine,
      config: { engine: engine.kind },
      logger: { info() {}, warn() {}, error() {} },
      dryRun: false,
      remote: true,
      sourceId: sid,
    } as unknown as OperationContext;
    let err: OperationError | null = null;
    try {
      await restorePageOp.handler(remoteCtx, { slug: 'notes/deleted', source_id: sid, expected_revision: deletedSnap!.revision, request_id: randomUUID() });
    } catch (e) {
      err = e as OperationError;
    }
    expect(err).not.toBeNull();
    expect(err!.code).toBe('source_changed');
    expect(err!.detail).toBe('canonical_file_absent');
    expect(err!.fix?.actor).toBe('user');
    expect(err!.message).not.toContain(repo);

    const restoredSparse = await restorePageOp.handler(remoteCtx, {
      slug: 'archive/sparse',
      source_id: sid,
      expected_revision: sparseSnap!.revision,
      request_id: randomUUID(),
    }) as Record<string, unknown>;
    expect(restoredSparse.status).toBe('restored');

    // Non-git plain folder: genuinely missing file IS still reported by scanMissingRecordedFiles.
    const plain = mkdtempSync(join(home, 'plain-'));
    writeNote(plain, 'notes/plain-keep.md', 'Plain Keep', 'Present.');
    writeNote(plain, 'notes/plain-gone.md', 'Plain Gone', 'Will disappear.');
    const plainSid = await registerSource(engine, plain);
    await syncSource(engine, plainSid, plain);
    unlinkSync(join(plain, 'notes/plain-gone.md'));
    const plainScan = await scanMissingRecordedFiles(engine, plainSid);
    expect(plainScan).not.toBeNull();
    expect(plainScan!.pages.map(p => p.source_path)).toEqual(['notes/plain-gone.md']);
  }), 180_000);

  test('companion site renames.ts: sparse off-cone rename holds destination so widening imports upstream edit, and symlink rename holds cleanly without SYMLINK_NOT_ALLOWED', eachEngine(async (engine) => {
    const { origin, writer, clone } = initWithOrigin('renames-');
    writeNote(writer, 'notes/target.md', 'Target', 'Target body.');
    writeNote(writer, 'archive/old.md', 'Old Archive', 'Archive body line 1.\nArchive body line 2.\nArchive body line 3.\nArchive body line 4.\nArchive body line 5.\nVersion v1.');
    writeNote(writer, 'links/a.md', 'Link A', 'Initial link A.');
    commitAll(writer, 'seed renames fixture');
    pushWriter(writer);
    cloneOrigin(origin, clone);

    const sid = await registerSource(engine, clone);
    expect((await syncSource(engine, sid, clone)).status).toBe('first_sync');

    // Enable sparse checkout excluding archive/
    git(clone, 'sparse-checkout', 'init', '--cone');
    git(clone, 'sparse-checkout', 'set', 'notes', 'links');

    // Row 10: upstream edits archive/old.md -> v2 (held), then renames archive/old.md -> archive/new.md while off-cone.
    writeNote(writer, 'archive/old.md', 'Old Archive', 'Archive body line 1.\nArchive body line 2.\nArchive body line 3.\nArchive body line 4.\nArchive body line 5.\nVersion v2 upstream.');
    commitAll(writer, 'edit off-cone note');
    pushWriter(writer);
    pullClone(clone);
    expect((await syncSource(engine, sid, clone)).status).toBe('synced');

    git(writer, 'mv', 'archive/old.md', 'archive/new.md');
    commitAll(writer, 'rename off-cone note');
    pushWriter(writer);
    pullClone(clone);

    const renameSparseRes = await syncSource(engine, sid, clone);
    expect(renameSparseRes.status).toBe('synced');
    expect((await holdsOf(engine, sid)).map(h => ({ path: h.path, code: h.code, reason: h.meta.reason })))
      .toEqual([{ path: 'archive/new.md', code: 'absent_from_worktree', reason: 'skip_worktree' }]);

    // Widening the cone imports the v2 edit into archive/new and clears the hold!
    git(clone, 'sparse-checkout', 'disable');
    const afterWiden = await syncSource(engine, sid, clone);
    expect(afterWiden.status).toBe('synced');
    expect(await holdsOf(engine, sid)).toEqual([]);
    expect((await livePages(engine, sid)).find(p => p.slug === 'archive/new')?.compiled_truth).toContain('Version v2 upstream.');

    // Row 11: replace links/a.md with a committed symlink, sync, then rename links/a.md -> links/b.md.
    unlinkSync(join(writer, 'links/a.md'));
    symlinkSync('../notes/target.md', join(writer, 'links/a.md'));
    commitAll(writer, 'turn links/a.md into symlink');
    pushWriter(writer);
    pullClone(clone);
    expect((await syncSource(engine, sid, clone)).status).toBe('synced');

    git(writer, 'mv', 'links/a.md', 'links/b.md');
    commitAll(writer, 'rename symlink links/a.md -> links/b.md');
    pushWriter(writer);
    pullClone(clone);

    const renameSymRes = await syncSource(engine, sid, clone);
    expect(renameSymRes.status).toBe('synced');
    expect(renameSymRes.failedFiles).toBeUndefined();
    expect(loadSyncFailures().filter(f => f.source_id === sid)).toEqual([]);
    expect((await holdsOf(engine, sid)).map(h => ({ path: h.path, code: h.code, reason: h.meta.reason })))
      .toEqual([{ path: 'links/b.md', code: 'file_unreadable', reason: 'symlink_in_repo' }]);

    // Replacing links/b.md with a regular file (no new commit) imports it on the next plain sync.
    unlinkSync(join(clone, 'links/b.md'));
    writeNote(clone, 'links/b.md', 'Link B Regular', 'Regular link B content.');
    const fixedSym = await syncSource(engine, sid, clone);
    expect(fixedSym.status).toBe('synced');
    expect(await holdsOf(engine, sid)).toEqual([]);
    expect((await livePages(engine, sid)).find(p => p.slug === 'links/b')?.compiled_truth).toContain('Regular link B content.');
  }), 180_000);

  test('control: genuine committed deletion and local uncommitted deletion still soft-delete on sync --full', eachEngine(async (engine) => {
    const repo = mkdtempSync(join(home, 'control-del-'));
    initRepo(repo);
    writeNote(repo, 'notes/keep.md', 'Keep', 'Still here.');
    writeNote(repo, 'notes/committed-del.md', 'Committed Del', 'Will git rm.');
    writeNote(repo, 'notes/local-del.md', 'Local Del', 'Will unlink locally.');
    commitAll(repo, 'seed control');

    const sid = await registerSource(engine, repo);
    await syncSource(engine, sid, repo);
    expect((await livePages(engine, sid)).map(p => p.slug)).toEqual(['notes/committed-del', 'notes/keep', 'notes/local-del']);

    git(repo, 'rm', '-q', 'notes/committed-del.md');
    commitAll(repo, 'delete committed-del.md');
    unlinkSync(join(repo, 'notes/local-del.md'));

    const fullRes = await syncSource(engine, sid, repo, { full: true });
    expect(fullRes.status).toBe('first_sync');
    expect(fullRes.deleted).toBe(2);
    expect((await livePages(engine, sid)).map(p => p.slug)).toEqual(['notes/keep']);
    expect(await holdsOf(engine, sid)).toEqual([]);
  }), 180_000);

  test('listSkipWorktreePaths handles non-ASCII UTF-8 paths (incl. --sparse-index) and returns null on non-git dirs', () => {
    const plain = mkdtempSync(join(home, 'non-git-lsw-'));
    expect(listSkipWorktreePaths(plain)).toBeNull();

    const repo = mkdtempSync(join(home, 'sparse-idx-lsw-'));
    initRepo(repo);
    writeNote(repo, 'notes/keep.md', 'Keep', 'In cone.');
    writeNote(repo, 'archive/café/résumé.md', 'Résumé', 'UTF-8 off cone.');
    commitAll(repo, 'seed sparse index');
    git(repo, 'sparse-checkout', 'init', '--cone', '--sparse-index');
    git(repo, 'sparse-checkout', 'set', 'notes');

    const skipSet = listSkipWorktreePaths(repo);
    expect(skipSet).not.toBeNull();
    expect(skipSet!.has('archive/café/résumé.md')).toBe(true);
    expect(skipSet!.has('notes/keep.md')).toBe(false);

    // Lowercase 's' (skip-worktree + assume-unchanged) must also be detected by both helpers.
    git(repo, 'update-index', '--assume-unchanged', 'archive/café/résumé.md');
    const assumedSet = listSkipWorktreePaths(repo);
    expect(assumedSet).not.toBeNull();
    expect(assumedSet!.has('archive/café/résumé.md')).toBe(true);
    expect(classifyClassicFile(repo, 'archive/café/résumé.md', repo)).toMatchObject({
      code: 'absent_from_worktree',
      reason: 'skip_worktree',
    });
    expect(classifyPreservedSourcePath(repo, 'archive/café/résumé.md', { gitRoot: repo, skipWorktree: assumedSet })).toMatchObject({
      code: 'absent_from_worktree',
      reason: 'skip_worktree',
    });

    // ENOTDIR symlink traversing a regular file must classify as symlink_dangling (never null).
    symlinkSync('keep.md/child', join(repo, 'notes/enotdir-leaf.md'));
    expect(classifyClassicFile(repo, 'notes/enotdir-leaf.md', repo)).toMatchObject({
      code: 'file_unreadable',
      reason: 'symlink_dangling',
    });
    expect(classifyPreservedSourcePath(repo, 'notes/enotdir-leaf.md', { gitRoot: repo, skipWorktree: assumedSet })).toMatchObject({
      code: 'file_unreadable',
      reason: 'symlink_dangling',
    });
  });

  test('chained rename of a held rename onto sparse skip-worktree preserves rename_from and rename_source_changed guard across incremental and full sync', eachEngine(async (engine) => {
    const repo = mkdtempSync(join(home, 'chained-sparse-rename-'));
    initRepo(repo);
    const body = Array.from({ length: 30 }, (_, i) => `Line ${i} of a synthetic note that keeps git rename detection exact.`).join('\n');
    const writeWithSlug = (rel: string, title: string, explicitSlug?: string) => {
      const full = join(repo, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      const slugLine = explicitSlug ? `slug: ${explicitSlug}\n` : '';
      writeFileSync(full, `---\ntype: note\ntitle: ${title}\n${slugLine}---\n\n${body}\n`);
    };
    writeWithSlug('notes/a.md', 'Alpha', 'notes/a');
    writeWithSlug('notes/x.md', 'Xray', 'notes/x');
    writeWithSlug('notes/s.md', 'Sym Origin', 'notes/s');
    commitAll(repo, 'seed chained rename origins');

    const sid = await registerSource(engine, repo);
    await syncSource(engine, sid, repo);
    const pages0 = new Map((await livePages(engine, sid)).map(p => [p.slug, p]));
    const aOrig = pages0.get('notes/a')!;
    const xOrig = pages0.get('notes/x')!;
    const sOrig = pages0.get('notes/s')!;
    expect(aOrig && xOrig && sOrig).toBeTruthy();

    // First rename onto stale explicit slug: holds b, y, and sym-pending with meta.rename_from.
    git(repo, 'mv', 'notes/a.md', 'notes/b.md');
    git(repo, 'mv', 'notes/x.md', 'notes/y.md');
    mkdirSync(join(repo, 'sym-holder'), { recursive: true });
    git(repo, 'mv', 'notes/s.md', 'sym-holder/s-moved.md');
    commitAll(repo, 'first rename onto stale explicit slug');
    await syncSource(engine, sid, repo);
    const h1 = Object.fromEntries((await holdsOf(engine, sid)).map(h => [h.path, h]));
    expect(Object.keys(h1).sort()).toEqual(['notes/b.md', 'notes/y.md', 'sym-holder/s-moved.md']);
    expect(h1['notes/b.md']!.meta.rename_from?.pageId).toBe(aOrig.id);
    expect(h1['notes/y.md']!.meta.rename_from?.pageId).toBe(xOrig.id);
    const xOriginalRevision = h1['notes/y.md']!.meta.rename_from?.revision;
    expect(typeof xOriginalRevision).toBe('string');

    // Edit notes/x in the DB so its knowledge_revision advances past the recorded rename.
    await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1 WHERE id = $2`, [randomUUID(), xOrig.id]);

    // Chain-rename b -> archive/c and y -> archive/z, then hide archive/ via sparse-checkout.
    mkdirSync(join(repo, 'archive'), { recursive: true });
    git(repo, 'mv', 'notes/b.md', 'archive/c.md');
    git(repo, 'mv', 'notes/y.md', 'archive/z.md');
    commitAll(repo, 'chain-rename held files into archive');
    git(repo, 'sparse-checkout', 'init', '--cone');
    git(repo, 'sparse-checkout', 'set', 'notes', 'sym-holder');

    // Also turn sym-holder/ into a symlinked ancestor directory pointing to an in-repo directory
    // containing a valid regular markdown file, so moveHeldRenames on sync --full must NOT follow it.
    writeWithSlug('notes/real-sym-target.md', 'Real Target');
    mkdirSync(join(repo, 'notes/real-dir'), { recursive: true });
    writeWithSlug('notes/real-dir/s-moved.md', 'S Moved Clean');
    rmSync(join(repo, 'sym-holder'), { recursive: true, force: true });
    symlinkSync('notes/real-dir', join(repo, 'sym-holder'));

    // Incremental sync must hold archive/c.md and archive/z.md with rename_from intact
    // and must NOT move notes/a or notes/x.
    const chainRes = await syncSource(engine, sid, repo);
    expect(chainRes.status).toBe('synced');
    const pagesAfterChain = new Map((await livePages(engine, sid)).map(p => [p.slug, p]));
    expect(pagesAfterChain.get('notes/a')).toMatchObject({ id: aOrig.id, source_path: 'notes/a.md' });
    expect(pagesAfterChain.get('notes/x')).toMatchObject({ id: xOrig.id, source_path: 'notes/x.md' });
    expect(pagesAfterChain.get('notes/s')).toMatchObject({ id: sOrig.id, source_path: 'notes/s.md' });
    expect(pagesAfterChain.has('archive/c')).toBe(false);
    expect(pagesAfterChain.has('archive/z')).toBe(false);
    expect(pagesAfterChain.has('sym-holder/s-moved')).toBe(false);

    const h2 = Object.fromEntries((await holdsOf(engine, sid)).map(h => [h.path, h]));
    expect(Object.keys(h2).sort()).toEqual(['archive/c.md', 'archive/z.md', 'sym-holder/s-moved.md']);
    expect(h2['archive/c.md']).toMatchObject({
      code: 'absent_from_worktree',
      page_id: aOrig.id,
      meta: { reason: 'skip_worktree', rename_from: { sourcePath: 'notes/a.md', slug: 'notes/a', pageId: aOrig.id } },
    });
    expect(h2['archive/z.md']).toMatchObject({
      code: 'absent_from_worktree',
      page_id: xOrig.id,
      meta: { reason: 'skip_worktree', rename_from: { sourcePath: 'notes/x.md', slug: 'notes/x', pageId: xOrig.id, revision: xOriginalRevision } },
    });

    // Full sync while archive/ is still sparse and sym-holder/ is a symlinked ancestor:
    // none of the origin pages move or delete, and every hold retains rename_from.
    const fullWhileHeld = await syncSource(engine, sid, repo, { full: true });
    expect(fullWhileHeld.status).toBe('first_sync');
    const pagesAfterFull = new Map((await livePages(engine, sid)).map(p => [p.slug, p]));
    expect(pagesAfterFull.get('notes/a')).toMatchObject({ id: aOrig.id, source_path: 'notes/a.md' });
    expect(pagesAfterFull.get('notes/x')).toMatchObject({ id: xOrig.id, source_path: 'notes/x.md' });
    expect(pagesAfterFull.get('notes/s')).toMatchObject({ id: sOrig.id, source_path: 'notes/s.md' });
    expect(pagesAfterFull.has('archive/c')).toBe(false);
    expect(pagesAfterFull.has('archive/z')).toBe(false);
    expect(pagesAfterFull.has('sym-holder/s-moved')).toBe(false);

    // Widen sparse checkout and fix frontmatter on archive/c.md and archive/z.md:
    // - notes/a (unchanged) moves to archive/c keeping original id === aOrig.id.
    // - notes/x (edited in DB) stays untouched at notes/x, and archive/z.md holds as rename_held/rename_source_changed.
    git(repo, 'sparse-checkout', 'disable');
    writeWithSlug('archive/c.md', 'C Fixed');
    writeWithSlug('archive/z.md', 'Z Fixed');
    commitAll(repo, 'fix archive/c and archive/z frontmatter');

    const finalRes = await syncSource(engine, sid, repo);
    expect(finalRes.status).toBe('synced');
    const pagesFinal = new Map((await livePages(engine, sid)).map(p => [p.slug, p]));
    expect(pagesFinal.get('archive/c')).toMatchObject({ id: aOrig.id, source_path: 'archive/c.md' });
    expect(pagesFinal.has('notes/a')).toBe(false);
    expect(pagesFinal.get('notes/x')).toMatchObject({ id: xOrig.id, source_path: 'notes/x.md' });
    expect(pagesFinal.has('archive/z')).toBe(false);

    const hFinal = Object.fromEntries((await holdsOf(engine, sid)).map(h => [h.path, h]));
    expect(hFinal['archive/c.md']).toBeUndefined();
    expect(hFinal['archive/z.md']).toMatchObject({
      code: 'rename_held',
      page_id: xOrig.id,
      meta: { reason: 'rename_source_changed', rename_from: { sourcePath: 'notes/x.md', slug: 'notes/x', pageId: xOrig.id, revision: xOriginalRevision } },
    });
  }), 180_000);

  test('fail-closed on unreadable .git/index: preserves sparse holds and refuses false detach; held-rename origins are not flagged missing', eachEngine(async (engine) => {
    const repo = mkdtempSync(join(home, 'corrupt-idx-holds-'));
    initRepo(repo);
    writeNote(repo, 'notes/keep.md', 'Keep', 'In cone.');
    writeNote(repo, 'archive/sparse.md', 'Sparse', 'Off cone.');
    writeNote(repo, 'notes/origin.md', 'Origin', 'Renamed onto sparse.');
    commitAll(repo, 'seed fail-closed hold test');

    const sid = await registerSource(engine, repo);
    await syncSource(engine, sid, repo);

    // Rename origin -> archive/moved.md, hide archive/ via sparse-checkout + assume-unchanged.
    git(repo, 'mv', 'notes/origin.md', 'archive/moved.md');
    commitAll(repo, 'move origin to archive');
    git(repo, 'sparse-checkout', 'init', '--cone');
    git(repo, 'sparse-checkout', 'set', 'notes');
    git(repo, 'update-index', '--assume-unchanged', 'archive/sparse.md');

    await syncSource(engine, sid, repo);
    await syncSource(engine, sid, repo, { full: true });
    const holdsBefore = Object.fromEntries((await holdsOf(engine, sid)).map(h => [h.path, h]));
    expect(holdsBefore['archive/sparse.md']).toMatchObject({ code: 'absent_from_worktree', meta: { reason: 'skip_worktree' } });
    expect(holdsBefore['archive/moved.md']).toMatchObject({
      code: 'absent_from_worktree',
      meta: { reason: 'skip_worktree', rename_from: { sourcePath: 'notes/origin.md', slug: 'notes/origin' } },
    });

    // Companion sites must not flag held-rename origin or assume-unchanged sparse page as missing.
    expect((await scanMissingRecordedFiles(engine, sid))?.pages).toEqual([]);
    expect(await absentRecordedFile(engine, sid, { slug: 'notes/origin', source_path: 'notes/origin.md' })).toBeNull();
    expect(await absentRecordedFile(engine, sid, { slug: 'archive/sparse', source_path: 'archive/sparse.md' })).toBeNull();

    // Repeated full sync with identical hold state must not rewrite or escalate the hold.
    const firstObserved = holdsBefore['archive/sparse.md']!.observed_at;
    await syncSource(engine, sid, repo, { full: true });
    const holdsAfterRepeat = Object.fromEntries((await holdsOf(engine, sid)).map(h => [h.path, h]));
    expect(holdsAfterRepeat['archive/sparse.md']!.observed_at).toBe(firstObserved);

    // Corrupt .git/index: settleFullSyncHolds, absentRecordedFile, and scanMissingRecordedFiles must fail closed.
    const indexPath = join(repo, '.git', 'index');
    const savedIndex = readFileSync(indexPath);
    try {
      writeFileSync(indexPath, Buffer.from('CORRUPT_GIT_INDEX'));
      await syncSource(engine, sid, repo, { full: true });
      const holdsWhileCorrupt = Object.fromEntries((await holdsOf(engine, sid)).map(h => [h.path, h]));
      expect(holdsWhileCorrupt['archive/sparse.md']).toMatchObject({ code: 'absent_from_worktree', meta: { reason: 'skip_worktree' } });
      expect(holdsWhileCorrupt['archive/moved.md']).toMatchObject({ code: 'absent_from_worktree', meta: { reason: 'skip_worktree' } });
      expect(await absentRecordedFile(engine, sid, { slug: 'archive/sparse', source_path: 'archive/sparse.md' })).toBeNull();
      expect((await scanMissingRecordedFiles(engine, sid))?.pages).toEqual([]);
    } finally {
      writeFileSync(indexPath, savedIndex);
    }
  }), 180_000);
});
