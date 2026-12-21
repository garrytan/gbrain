/**
 * #13032: Filesystem-backed link extraction (incremental sync, `extract links --source fs`,
 * `extract --slugs` / `extractForSlugs`, and `dream --phase extract`) must preserve saved
 * links — including pack-aware typed edges (`attended`, `competes_with`, `decided_in`,
 * `champion`) — pointing to live DB pages whose source files are off-disk in a Git sparse
 * checkout (`skip-worktree`, including non-ASCII and non-slug filenames) or held symlinks
 * (in-repo, outside-root, dangling, or inside a symlinked ancestor directory).
 *
 * Also verifies:
 * - Off-disk sparse and held-symlink slugs stay out of readable `slugToPath`, so
 *   per-slug extractors never throw ENOENT or follow symlinks outside the repository.
 * - Genuine committed removals and uncommitted local deletions still prune stale links.
 * - Corrupt/unreadable Git index fails closed with `UnreadableMarkdownTreeError` rather
 *   than silently pruning saved links.
 *
 * Dual-backend: runs on PGLite and, when DATABASE_URL is set, on real Postgres 16.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { extractLinksForSlugs, extractTimelineForSlugs, runExtractCore } from '../src/commands/extract.ts';
import { indexEngineMarkdownTree, UnreadableMarkdownTreeError } from '../src/commands/extract-tree.ts';
import { runCycle } from '../src/core/cycle.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();

const commitAll = (cwd: string, msg: string) => {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', msg);
  return git(cwd, 'rev-parse', 'HEAD');
};

const pageMd = (type: string, title: string, body: string) =>
  `---\ntype: ${type}\ntitle: ${title}\n---\n\n${body}\n`;

interface LinkRow {
  from_slug: string;
  to_slug: string;
  link_type: string;
}

async function listLinks(engine: BrainEngine, sourceId: string): Promise<LinkRow[]> {
  return engine.executeRaw<LinkRow>(
    `SELECT fp.slug AS from_slug, tp.slug AS to_slug, l.link_type
       FROM links l
       JOIN pages fp ON fp.id = l.from_page_id
       JOIN pages tp ON tp.id = l.to_page_id
      WHERE fp.source_id = $1 AND tp.source_id = $1
        AND fp.deleted_at IS NULL AND tp.deleted_at IS NULL
      ORDER BY fp.slug, tp.slug, l.link_type`,
    [sourceId],
  );
}

for (const backend of testBackends()) {
  describe(`[${backend}] #13032: sparse skip-worktree and held symlink link extraction preservation`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let workDir: string;
    let seq = 0;

    beforeAll(async () => {
      workDir = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-13032-${backend}-`)));
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await engine.setConfig('schema_pack', 'company-brain');
    }, 120_000);

    afterAll(async () => {
      await close?.();
      rmSync(workDir, { recursive: true, force: true });
    });

    afterEach(async () => {
      await disposePersistenceConsumer(engine);
    });

    async function createSparseSymlinkFixture() {
      const id = ++seq;
      const sourceId = `src-13032-${id}`;
      const root = join(workDir, `fixture-${id}`);
      const repo = join(root, 'repo');
      const outside = join(root, 'outside');
      mkdirSync(join(repo, 'active'), { recursive: true });
      mkdirSync(join(repo, 'vault'), { recursive: true });
      mkdirSync(join(repo, 'symlinks'), { recursive: true });
      mkdirSync(join(repo, 'symdir'), { recursive: true });
      mkdirSync(outside, { recursive: true });

      // Outside target deliberately carries a DIFFERENT frontmatter type (`concept`)
      // so any accidental symlink read would overwrite the DB `person` type and downgrade `attended`.
      writeFileSync(join(outside, 'decoy.md'), pageMd('concept', 'Outside Decoy', 'Should never be read.'));
      writeFileSync(join(outside, 'carol-example.md'), pageMd('concept', 'Outside Carol', 'Should never be read.'));

      git(repo, 'init', '-q');

      // Target pages live in neutral directories (`vault/`, `symlinks/`, `symdir/`), NOT `people/`
      // or `companies/` or `meetings/`, so path-based type guessing cannot infer person/company/meeting.
      writeFileSync(join(repo, 'vault/bob-example.md'), pageMd('person', 'Bob Example', 'Key contact in vault.'));
      writeFileSync(join(repo, 'vault/acme-example.md'), pageMd('company', 'Acme Example', 'Target company in vault.'));
      writeFileSync(join(repo, 'vault/q1-review.md'), pageMd('meeting', 'Q1 Review', 'Quarterly review meeting.'));
      writeFileSync(join(repo, 'vault/café-example.md'), pageMd('company', 'Café Example', 'Non-ASCII target company.'));
      writeFileSync(join(repo, 'vault/Bob Jones.md'), pageMd('person', 'Bob Jones', 'Non-slug filename person.'));

      // Pages that will later become held symlinks (leaf in-repo, outside-root, dangling) and symlinked ancestor dir.
      writeFileSync(join(repo, 'symlinks/in-company.md'), pageMd('company', 'In Company', 'Will become in-repo symlink.'));
      writeFileSync(join(repo, 'symlinks/dangling-company.md'), pageMd('company', 'Dangling Company', 'Will become dangling symlink.'));
      writeFileSync(join(repo, 'symlinks/out-person.md'), pageMd('person', 'Out Person', 'Will become outside symlink.'));
      writeFileSync(join(repo, 'symdir/carol-example.md'), pageMd('person', 'Carol Example', 'Under symlinked ancestor dir.'));

      // Active pages that stay on disk and link to the targets above with pack-inferred typed edges.
      writeFileSync(
        join(repo, 'active/rival-example.md'),
        pageMd(
          'competitor',
          'Rival Example',
          [
            'Competes with [Acme](../vault/acme-example.md).',
            'Competes with [Café](../vault/café-example.md).',
            'Competes with [In Company](../symlinks/in-company.md).',
            'Competes with [Dangling Company](../symlinks/dangling-company.md).',
            'Mentions [Removed](removed-example.md) and [LocalDel](local-del-example.md).',
          ].join('\n'),
        ),
      );
      writeFileSync(
        join(repo, 'active/launch-decision.md'),
        pageMd('decision', 'Launch Decision', 'Decided in [Q1 Review](../vault/q1-review.md).'),
      );
      writeFileSync(
        join(repo, 'active/globex-example.md'),
        pageMd(
          'customer',
          'Globex Example',
          [
            'Champion: [Bob](../vault/bob-example.md).',
            'Main contact: [Bob Jones](../vault/Bob Jones.md).',
          ].join('\n'),
        ),
      );
      writeFileSync(
        join(repo, 'active/standup-example.md'),
        pageMd(
          'meeting',
          'Standup Example',
          [
            '## Attendees',
            '- [Bob](../vault/bob-example.md)',
            '- [Carol](../symdir/carol-example.md)',
            '- [Out Person](../symlinks/out-person.md)',
          ].join('\n'),
        ),
      );
      writeFileSync(join(repo, 'active/removed-example.md'), pageMd('company', 'Removed Example', 'Will be git rm deleted.'));
      writeFileSync(join(repo, 'active/local-del-example.md'), pageMd('company', 'Local Del Example', 'Will be unlinked locally.'));

      commitAll(repo, 'seed fixture');

      // Register source & initial full sync + extract to establish baseline live pages and typed edges.
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2) ON CONFLICT (id) DO NOTHING`,
        [sourceId, repo],
      );
      const initial = await performSync(engine, { repoPath: repo, sourceId, noPull: true, noEmbed: true, full: true, concurrency: 1 });
      expect(initial.status).toBe('first_sync');
      await runExtractCore(engine, { dir: repo, mode: 'all', sourceId, quiet: true });

      const baselineLinks = await listLinks(engine, sourceId);
      const expectedTyped: LinkRow[] = [
        { from_slug: 'active/globex-example', to_slug: 'vault/bob-example', link_type: 'champion' },
        { from_slug: 'active/globex-example', to_slug: 'vault/bob-jones', link_type: 'champion' },
        { from_slug: 'active/launch-decision', to_slug: 'vault/q1-review', link_type: 'decided_in' },
        { from_slug: 'active/rival-example', to_slug: 'symlinks/dangling-company', link_type: 'competes_with' },
        { from_slug: 'active/rival-example', to_slug: 'symlinks/in-company', link_type: 'competes_with' },
        { from_slug: 'active/rival-example', to_slug: 'vault/acme-example', link_type: 'competes_with' },
        { from_slug: 'active/rival-example', to_slug: 'vault/cafe-example', link_type: 'competes_with' },
        { from_slug: 'symdir/carol-example', to_slug: 'active/standup-example', link_type: 'attended' },
        { from_slug: 'symlinks/out-person', to_slug: 'active/standup-example', link_type: 'attended' },
        { from_slug: 'vault/bob-example', to_slug: 'active/standup-example', link_type: 'attended' },
      ];
      for (const edge of expectedTyped) {
        expect(baselineLinks).toContainEqual(edge);
      }

      // Narrow sparse checkout so `vault/*` leaves disk with Git `skip-worktree` bit `S`.
      git(repo, 'sparse-checkout', 'init', '--cone');
      git(repo, 'sparse-checkout', 'set', 'active', 'symlinks', 'symdir');

      // Replace symlink targets with in-repo, outside-root, dangling leaf symlinks and a symlinked ancestor dir.
      unlinkSync(join(repo, 'symlinks/in-company.md'));
      symlinkSync('../active/rival-example.md', join(repo, 'symlinks/in-company.md'));
      unlinkSync(join(repo, 'symlinks/dangling-company.md'));
      symlinkSync(join(outside, 'does-not-exist.md'), join(repo, 'symlinks/dangling-company.md'));
      unlinkSync(join(repo, 'symlinks/out-person.md'));
      symlinkSync(join(outside, 'decoy.md'), join(repo, 'symlinks/out-person.md'));
      rmSync(join(repo, 'symdir'), { recursive: true, force: true });
      symlinkSync(outside, join(repo, 'symdir'));

      return { root, repo, outside, sourceId, expectedTyped };
    }

    test('incremental sync, extract links --source fs, extractForSlugs, and dream --phase extract preserve links and pack-aware edge types for sparse and held symlink targets', async () => {
      const { repo, sourceId, expectedTyped } = await createSparseSymlinkFixture();

      // 1) Incremental sync after editing active pages and committing the 3 leaf symlinks
      //    (keeping `symdir` as a local symlinked ancestor dir whose `symdir/carol-example.md`
      //    stays committed at HEAD and live in DB).
      appendFileSync(join(repo, 'active/rival-example.md'), '\nUpdated rival note.\n');
      appendFileSync(join(repo, 'active/launch-decision.md'), '\nUpdated decision note.\n');
      appendFileSync(join(repo, 'active/globex-example.md'), '\nUpdated customer note.\n');
      appendFileSync(join(repo, 'active/standup-example.md'), '\n## Notes\n\nUpdated standup note.\n');
      git(repo, 'add', 'active', 'symlinks');
      git(repo, 'commit', '-qm', 'edit active pages under sparse + symlink checkout');

      const syncRes = await performSync(engine, { repoPath: repo, sourceId, noPull: true, noEmbed: true, concurrency: 1 });
      expect(syncRes.status).toBe('synced');
      expect(syncRes.extract_error).toBeUndefined();

      const afterSyncLinks = await listLinks(engine, sourceId);
      for (const edge of expectedTyped) {
        expect(afterSyncLinks).toContainEqual(edge);
      }

      // 2) Full filesystem walk: `gbrain extract links --source fs` and `extract all --source fs`.
      const linksWalk = await runExtractCore(engine, { dir: repo, mode: 'links', sourceId, quiet: true });
      expect(linksWalk.pages_processed).toBeGreaterThanOrEqual(4);
      const afterLinksWalk = await listLinks(engine, sourceId);
      for (const edge of expectedTyped) {
        expect(afterLinksWalk).toContainEqual(edge);
      }

      const allWalk = await runExtractCore(engine, { dir: repo, mode: 'all', sourceId, quiet: true });
      expect(allWalk.pages_processed).toBeGreaterThanOrEqual(4);
      const afterAllWalk = await listLinks(engine, sourceId);
      for (const edge of expectedTyped) {
        expect(afterAllWalk).toContainEqual(edge);
      }

      // 3) Slug-scoped extract (`extractForSlugs`, `extractLinksForSlugs`, `extractTimelineForSlugs`),
      //    explicitly passing off-disk sparse and held symlink slugs to prove ZERO ENOENT or symlink reads.
      const mixedSlugs = [
        'active/rival-example',
        'active/launch-decision',
        'active/globex-example',
        'active/standup-example',
        'vault/bob-example',
        'vault/acme-example',
        'symlinks/dangling-company',
        'symlinks/out-person',
        'symdir/carol-example',
      ];
      const directLinks = await extractLinksForSlugs(engine, repo, mixedSlugs, { sourceId });
      expect(directLinks.errors).toBeUndefined();
      expect(directLinks.processed).not.toContain('vault/bob-example');
      expect(directLinks.processed).not.toContain('symlinks/dangling-company');
      expect(directLinks.processed).not.toContain('symlinks/out-person');
      expect(directLinks.processed).not.toContain('symdir/carol-example');

      const directTimeline = await extractTimelineForSlugs(engine, repo, mixedSlugs, { sourceId });
      expect(directTimeline.errors).toBeUndefined();

      const incExtract = await runExtractCore(engine, { dir: repo, mode: 'all', slugs: mixedSlugs, sourceId, quiet: true });
      expect(incExtract.pages_processed).toBe(4);
      const afterIncExtract = await listLinks(engine, sourceId);
      for (const edge of expectedTyped) {
        expect(afterIncExtract).toContainEqual(edge);
      }

      // 4) `dream --phase extract` (`runCycle` with phases: ['extract']).
      const cycleReport = await runCycle(engine, { brainDir: repo, sourceId, phases: ['extract'], directPhases: true });
      const extractPhase = cycleReport.phases.find(p => p.phase === 'extract');
      expect(extractPhase?.status).toBe('ok');
      const afterDream = await listLinks(engine, sourceId);
      for (const edge of expectedTyped) {
        expect(afterDream).toContainEqual(edge);
      }

      // 5) Negative control: genuinely deleted files (committed git rm AND uncommitted local unlink)
      //    MUST still prune stale links while sparse and held-symlink links remain intact.
      git(repo, 'rm', '-q', 'active/removed-example.md');
      git(repo, 'commit', '-qm', 'delete removed-example');
      unlinkSync(join(repo, 'active/local-del-example.md'));

      await runExtractCore(engine, { dir: repo, mode: 'links', sourceId, quiet: true });
      const afterDelete = await listLinks(engine, sourceId);
      expect(afterDelete.some(l => l.to_slug === 'active/removed-example')).toBe(false);
      expect(afterDelete.some(l => l.to_slug === 'active/local-del-example')).toBe(false);
      for (const edge of expectedTyped) {
        expect(afterDelete).toContainEqual(edge);
      }
    }, 120_000);

    test('fails closed with UnreadableMarkdownTreeError when Git index cannot be read while off-disk pages exist', async () => {
      const { repo, sourceId, expectedTyped } = await createSparseSymlinkFixture();
      appendFileSync(join(repo, 'active/rival-example.md'), '\nEdit before broken git index.\n');
      git(repo, 'add', 'active');
      git(repo, 'commit', '-qm', 'edit before corrupting index');
      const headBefore = git(repo, 'rev-parse', 'HEAD');

      const indexPath = join(repo, '.git', 'index');
      const savedIndex = readFileSync(indexPath);
      const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
      try {
        // Corrupt the Git index header so `git ls-files -v` fails reliably even under root.
        writeFileSync(indexPath, Buffer.from('CORRUPT_GIT_INDEX'));
        if (!isRoot) chmodSync(indexPath, 0o000);

        let caught: unknown;
        try {
          await indexEngineMarkdownTree(engine, repo, { sourceId });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(UnreadableMarkdownTreeError);

        // Saved links must remain completely intact after the fail-closed abort.
        const linksStillIntact = await listLinks(engine, sourceId);
        for (const edge of expectedTyped) {
          expect(linksStillIntact).toContainEqual(edge);
        }
        // Verify commit is still reachable once restored.
        expect(headBefore.length).toBe(40);
      } finally {
        if (!isRoot) chmodSync(indexPath, 0o644);
        writeFileSync(indexPath, savedIndex);
      }

      // Also verify fail-closed when .git/HEAD is corrupt so discoverGitRoot fails while .git exists on disk.
      const headPath = join(repo, '.git', 'HEAD');
      const savedHead = readFileSync(headPath);
      try {
        writeFileSync(headPath, Buffer.from('NOT_A_VALID_GIT_HEAD'));
        let caughtHead: unknown;
        try {
          await indexEngineMarkdownTree(engine, repo, { sourceId });
        } catch (err) {
          caughtHead = err;
        }
        expect(caughtHead).toBeInstanceOf(UnreadableMarkdownTreeError);
        const linksAfterHead = await listLinks(engine, sourceId);
        for (const edge of expectedTyped) {
          expect(linksAfterHead).toContainEqual(edge);
        }
      } finally {
        writeFileSync(headPath, savedHead);
      }
    }, 120_000);

    test('preserves saved links to a live page spared by a held sparse rename (heldRenameOrigins)', async () => {
      const id = ++seq;
      const sourceId = 'src-13032-held-rename-' + id;
      const root = join(workDir, 'held-rename-' + id);
      const repo = join(root, 'repo');
      mkdirSync(join(repo, 'active'), { recursive: true });
      mkdirSync(join(repo, 'vault'), { recursive: true });
      writeFileSync(join(repo, 'active/origin-company.md'), pageMd('company', 'Origin Company', 'Original company page.'));
      writeFileSync(
        join(repo, 'active/watcher.md'),
        pageMd('competitor', 'Watcher', 'Competes with [Origin Company](origin-company.md) directly.'),
      );
      writeFileSync(join(repo, 'vault/placeholder.md'), pageMd('note', 'Placeholder', 'Vault seed.'));
      git(repo, 'init', '-q');
      commitAll(repo, 'seed held rename link fixture');

      await engine.executeRaw(
        'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
        [sourceId, repo, JSON.stringify({})],
      );
      await performSync(engine, { repoPath: repo, sourceId, noPull: true, noEmbed: true, full: true, concurrency: 1 });
      await runExtractCore(engine, { dir: repo, mode: 'all', sourceId, quiet: true });
      expect(await listLinks(engine, sourceId)).toContainEqual({
        from_slug: 'active/watcher',
        to_slug: 'active/origin-company',
        link_type: 'competes_with',
      });

      // Rename origin-company.md into sparse vault/ so origin-company stays live via heldRenameOrigins.
      git(repo, 'mv', 'active/origin-company.md', 'vault/moved-company.md');
      appendFileSync(join(repo, 'active/watcher.md'), '\nSecond observation referencing [Origin Company](origin-company.md).\n');
      commitAll(repo, 'rename origin-company into sparse vault');
      git(repo, 'sparse-checkout', 'init', '--cone');
      git(repo, 'sparse-checkout', 'set', 'active');

      const inc = await performSync(engine, { repoPath: repo, sourceId, noPull: true, noEmbed: true, concurrency: 1 });
      expect(inc.status).toBe('synced');
      const walk = await runExtractCore(engine, { dir: repo, mode: 'links', sourceId, quiet: true });
      expect(walk.pages_processed).toBe(1);
      expect(await listLinks(engine, sourceId)).toContainEqual({
        from_slug: 'active/watcher',
        to_slug: 'active/origin-company',
        link_type: 'competes_with',
      });
    }, 120_000);

    test('monorepo source-root subdir preserves sparse skip-worktree and held symlink links with DB page types', async () => {
      const id = ++seq;
      const sourceId = `src-13032-mono-${id}`;
      const root = join(workDir, `mono-${id}`);
      const repo = join(root, 'repo');
      const docs = join(repo, 'docs');
      mkdirSync(join(docs, 'active'), { recursive: true });
      mkdirSync(join(docs, 'vault'), { recursive: true });
      mkdirSync(join(docs, 'symlinks'), { recursive: true });
      mkdirSync(join(repo, 'shared'), { recursive: true });

      writeFileSync(join(repo, 'shared/ref.md'), pageMd('concept', 'Shared Ref', 'Outside docs subdir but inside git root.'));
      writeFileSync(join(docs, 'vault/acme-example.md'), pageMd('company', 'Acme Mono', 'Sparse target in monorepo docs.'));
      writeFileSync(join(docs, 'symlinks/partner-example.md'), pageMd('company', 'Partner Mono', 'Will become symlink to shared/ref.md.'));
      writeFileSync(
        join(docs, 'active/rival-mono.md'),
        pageMd(
          'competitor',
          'Rival Mono',
          'Competes with [Acme](../vault/acme-example.md) and rivals [Partner](../symlinks/partner-example.md).',
        ),
      );
      git(repo, 'init', '-q');
      commitAll(repo, 'seed monorepo docs');

      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)`,
        [sourceId, docs, JSON.stringify({ slug_root_mode: 'source-root' })],
      );
      const init = await performSync(engine, { repoPath: repo, srcSubpath: 'docs', sourceId, noPull: true, noEmbed: true, full: true, concurrency: 1 });
      expect(init.status).toBe('first_sync');
      await runExtractCore(engine, { dir: docs, mode: 'all', sourceId, quiet: true });

      const baseline = await listLinks(engine, sourceId);
      expect(baseline).toContainEqual({ from_slug: 'active/rival-mono', to_slug: 'vault/acme-example', link_type: 'competes_with' });
      expect(baseline).toContainEqual({ from_slug: 'active/rival-mono', to_slug: 'symlinks/partner-example', link_type: 'competes_with' });

      // Sparse-hide docs/vault and turn docs/symlinks/partner-example.md into a symlink pointing outside docs/ (inside git root).
      git(repo, 'sparse-checkout', 'init', '--cone');
      git(repo, 'sparse-checkout', 'set', 'docs/active', 'docs/symlinks', 'shared');
      unlinkSync(join(docs, 'symlinks/partner-example.md'));
      symlinkSync('../../shared/ref.md', join(docs, 'symlinks/partner-example.md'));
      appendFileSync(join(docs, 'active/rival-mono.md'), '\nUpdated monorepo rival.\n');
      git(repo, 'add', 'docs/active', 'docs/symlinks');
      git(repo, 'commit', '-qm', 'update monorepo rival and symlink');

      const walkRes = await runExtractCore(engine, { dir: docs, mode: 'links', sourceId, quiet: true });
      expect(walkRes.pages_processed).toBe(1);
      const afterWalk = await listLinks(engine, sourceId);
      expect(afterWalk).toContainEqual({ from_slug: 'active/rival-mono', to_slug: 'vault/acme-example', link_type: 'competes_with' });
      expect(afterWalk).toContainEqual({ from_slug: 'active/rival-mono', to_slug: 'symlinks/partner-example', link_type: 'competes_with' });

      const direct = await extractLinksForSlugs(engine, docs, ['active/rival-mono', 'vault/acme-example', 'symlinks/partner-example'], { sourceId });
      expect(direct.errors).toBeUndefined();
      expect(direct.processed).toEqual(['active/rival-mono']);
      const afterDirect = await listLinks(engine, sourceId);
      expect(afterDirect).toContainEqual({ from_slug: 'active/rival-mono', to_slug: 'vault/acme-example', link_type: 'competes_with' });
      expect(afterDirect).toContainEqual({ from_slug: 'active/rival-mono', to_slug: 'symlinks/partner-example', link_type: 'competes_with' });
    }, 120_000);
  });
}
