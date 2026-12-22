/**
 * #13056 — P1 data-loss regression suite: a classic (unmanaged) `gbrain sync`
 * triggered by a `chunkerStamp()` upgrade when `lastCommit === headCommit`
 * must re-chunk safely from canonical DB state without falling through to
 * `performFullSync`.
 *
 * Covers:
 *   (a) DB-only content edits AND frontmatter-only DB edits (title, tags,
 *       custom fields, visibility) survive the upgrade sync with zero spurious
 *       `page_versions` rows and remain searchable under `remote=true` (while
 *       DB-only `visibility: private` stays withheld from `remote=true`).
 *   (b) Committed pages absent from the working tree (uncommitted delete /
 *       sparse checkout) are NOT soft-deleted during the upgrade sync.
 *   (c) Held pages' chunk freshness is preserved: canonical DB chunks are
 *       re-chunked and re-sealed without clearing the hold or importing the
 *       invalid disk file.
 *   (d) Uncommitted `git mv` during the upgrade sync neither soft-deletes the
 *       original slug nor imports the uncommitted destination; committing the
 *       rename afterward moves the page cleanly via the incremental rename lane
 *       while preserving `page_id`.
 *   (e) Genuine commit changes (`lastCommit !== headCommit`), explicit
 *       `full: true`, `dryRun: true`, and `versionNeverSet` (`chunker_version
 *       IS NULL`) all keep working normally.
 *
 * Runs on PGLite here and on real PostgreSQL 16 through
 * test/e2e/sync-chunker-upgrade-rechunk-13056-postgres.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { chunkerStamp } from '../src/core/chunkers/code.ts';
import { resolveSlugForPath } from '../src/core/sync.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { performSync } from '../src/commands/sync.ts';
import { SAFE_FENCE_CHUNKER_VERSION } from '../src/core/search/safe-chunks.ts';
import postgres from '#postgres';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SYNC_OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true } as const;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitAll(cwd: string, message: string): string {
  git(cwd, 'add', '-A');
  git(
    cwd,
    '-c', 'user.name=Alice Example',
    '-c', 'user.email=alice-example@example.invalid',
    'commit', '-qm', message,
  );
  return git(cwd, 'rev-parse', 'HEAD');
}

function createRepo(files: Record<string, string>, dirs: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-13056-repo-'));
  dirs.push(dir);
  git(dir, 'init', '-q');
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  commitAll(dir, 'initial commit');
  return dir;
}

function noteDoc(title: string, body: string, extraFrontmatter = ''): string {
  const extra = extraFrontmatter ? `${extraFrontmatter.trimEnd()}\n` : '';
  return `---\ntitle: ${title}\ntype: note\n${extra}---\n# ${title}\n\n${body}\n`;
}

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function localCtx(engine: BrainEngine): OperationContext {
  return { engine, config: { engine: engine.kind }, logger: quietLogger, dryRun: false, sourceId: 'default', remote: false };
}

function remoteCtx(engine: BrainEngine): OperationContext {
  return { engine, config: { engine: engine.kind }, logger: quietLogger, dryRun: false, sourceId: 'default', remote: true };
}

async function putPageDbOnly(
  engine: BrainEngine,
  slug: string,
  content: string,
): Promise<void> {
  const page = await engine.getPage(slug, { sourceId: 'default' });
  expect(page).not.toBeNull();
  const revRows = await engine.executeRaw<{ rev: string }>(
    `SELECT knowledge_revision::text AS rev FROM pages WHERE source_id = 'default' AND slug = $1 AND deleted_at IS NULL`,
    [slug],
  );
  await operationsByName['put_page']!.handler(localCtx(engine), {
    slug,
    source_id: 'default',
    content,
    expected_revision: revRows[0]!.rev,
  });
}

async function pageMeta(engine: BrainEngine, slug: string): Promise<{
  id: number;
  title: string;
  compiled_truth: string;
  frontmatter: Record<string, unknown>;
  deleted_at: string | null;
  chunker_version: number | null;
  knowledge_revision: string;
  text_projection_revision: string | null;
  version_count: number;
} | null> {
  const rows = await engine.executeRaw<{
    id: number;
    title: string;
    compiled_truth: string;
    frontmatter: Record<string, unknown>;
    deleted_at: string | null;
    chunker_version: number | null;
    knowledge_revision: string;
    text_projection_revision: string | null;
    version_count: number;
  }>(
    `SELECT p.id::int AS id, p.title, p.compiled_truth, p.frontmatter,
            p.deleted_at::text AS deleted_at, p.chunker_version::int AS chunker_version,
            p.knowledge_revision::text AS knowledge_revision,
            p.text_projection_revision::text AS text_projection_revision,
            (SELECT count(*)::int FROM page_versions v WHERE v.page_id = p.id) AS version_count
       FROM pages p
      WHERE p.source_id = 'default' AND p.slug = $1`,
    [slug],
  );
  return rows[0] ?? null;
}

async function searchSlugs(engine: BrainEngine, query: string, remote: boolean): Promise<string[]> {
  const res = await operationsByName['search']!.handler(
    remote ? remoteCtx(engine) : localCtx(engine),
    { query, match: 'keyword', limit: 20 },
  ) as Array<{ slug: string }> | { results?: Array<{ slug: string }> };
  const rows = Array.isArray(res) ? res : (res.results ?? []);
  return rows.map(r => r.slug);
}

for (const backend of testBackends()) {
  describe(`#13056 chunkerStamp() upgrade canonical-DB re-chunk (${backend})`, () => {
    let pglite: PGLiteEngine | undefined;
    let pgTemplate: { name: string; baseUrl: string; admin: ReturnType<typeof postgres>; dispose: () => Promise<void>; seq: number } | undefined;
    const dirsToClean: string[] = [];

    beforeAll(async () => {
      if (backend === 'postgres') {
        const baseUrl = process.env.DATABASE_URL!;
        const tmpl = await isolatedPersistencePostgres(baseUrl);
        await tmpl.engine.disconnect();
        const name = new URL(tmpl.databaseUrl).pathname.slice(1);
        const admin = postgres(baseUrl, { max: 1, prepare: false });
        pgTemplate = {
          name,
          baseUrl,
          admin,
          seq: 0,
          dispose: async () => {
            await admin.end();
            await tmpl.close();
          },
        };
      } else {
        pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
      }
    }, 120_000);

    afterEach(() => {
      while (dirsToClean.length > 0) {
        rmSync(dirsToClean.pop()!, { recursive: true, force: true });
      }
    });

    afterAll(async () => {
      await pglite?.disconnect();
      await pgTemplate?.dispose();
    }, 60_000);

    async function withFreshBrain(fn: (engine: BrainEngine, home: string) => Promise<void>): Promise<void> {
      const home = mkdtempSync(join(tmpdir(), `gbrain-13056-home-${backend}-`));
      dirsToClean.push(home);
      if (backend === 'postgres') {
        const tmpl = pgTemplate!;
        const dbName = `${tmpl.name}_${tmpl.seq++}`;
        await tmpl.admin.unsafe(`CREATE DATABASE ${dbName} TEMPLATE ${tmpl.name}`);
        const url = new URL(tmpl.baseUrl);
        url.pathname = `/${dbName}`;
        const databaseUrl = url.toString();
        const pgEngine = new PostgresEngine();
        try {
          await pgEngine.connect({ database_url: databaseUrl, poolSize: 4 });
          await withEnv({ GBRAIN_HOME: home, DATABASE_URL: databaseUrl, GBRAIN_DATABASE_URL: databaseUrl }, () =>
            fn(pgEngine, home),
          );
        } finally {
          await pgEngine.disconnect();
          await tmpl.admin.unsafe(`DROP DATABASE ${dbName} WITH (FORCE)`);
        }
      } else {
        await resetPgliteState(pglite!);
        await withEnv({ GBRAIN_HOME: home }, () => fn(pglite!, home));
      }
    }

    test('(a) preserves DB-only content edits, frontmatter-only DB edits, and DB-only visibility: private on chunkerStamp() upgrade', () =>
      withFreshBrain(async (engine) => {
        const repo = createRepo(
          {
            'notes/roadmap.md': noteDoc(
              'Acme Roadmap',
              'Launch scheduled for March.\n\n```typescript\nexport function launchMonth() { return "March"; }\n```',
              'tags: [draft]',
            ),
            'notes/meta-only.md': noteDoc(
              'Original Meta Title',
              'Stable canonical body paragraph for acme-example.',
              'tags: [v1]\nstatus: draft',
            ),
            'notes/secret-plan.md': noteDoc(
              'Public Draft Plan',
              'Canary token zebra-vault-9412 for acme-example.',
            ),
            'src/service.ts': 'export function greetAcme(name: string): string {\n  return `Hello ${name}`;\n}\n',
          },
          dirsToClean,
        );

        const first = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, strategy: 'auto' });
        expect(first.status).toBe('first_sync');

        await engine.setConfig('sync.write_through', 'false');

        // 1. DB-only content + fenced-code edit on notes/roadmap
        await putPageDbOnly(
          engine,
          'notes/roadmap',
          noteDoc(
            'Acme Roadmap',
            'Launch rescheduled to May with phoenix-signal-7731 architecture.\n\n```typescript\nexport function launchMonth() { return "May"; }\n```',
            'tags: [draft, updated]',
          ),
        );

        // 2. Frontmatter-only DB edit on notes/meta-only (body identical to git)
        await putPageDbOnly(
          engine,
          'notes/meta-only',
          noteDoc(
            'Approved Meta Title',
            'Stable canonical body paragraph for acme-example.',
            'tags: [approved, q2]\nstatus: approved\nowner: alice-example',
          ),
        );

        // 3. Frontmatter-only DB privacy edit on notes/secret-plan (disk has NO visibility: private)
        await putPageDbOnly(
          engine,
          'notes/secret-plan',
          noteDoc(
            'Public Draft Plan',
            'Canary token zebra-vault-9412 for acme-example.',
            'visibility: private',
          ),
        );

        const beforeRoadmap = (await pageMeta(engine, 'notes/roadmap'))!;
        const beforeMeta = (await pageMeta(engine, 'notes/meta-only'))!;
        const beforeSecret = (await pageMeta(engine, 'notes/secret-plan'))!;

        // Simulate older chunker stamp on the source and pre-safe-fence chunker version on roadmap
        await engine.executeRaw(`UPDATE sources SET chunker_version = '6' WHERE id = 'default'`);
        await engine.executeRaw(
          `UPDATE pages SET chunker_version = 3 WHERE source_id = 'default' AND slug = 'notes/roadmap'`,
        );

        const upgraded = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, strategy: 'auto' });

        // DB-only content edit survived without version bump or revert
        const afterRoadmap = (await pageMeta(engine, 'notes/roadmap'))!;
        expect(afterRoadmap.compiled_truth).toContain('phoenix-signal-7731');
        expect(afterRoadmap.compiled_truth).not.toContain('March');
        expect(afterRoadmap.knowledge_revision).toBe(beforeRoadmap.knowledge_revision);
        expect(afterRoadmap.version_count).toBe(beforeRoadmap.version_count);
        expect(afterRoadmap.chunker_version).toBeGreaterThanOrEqual(SAFE_FENCE_CHUNKER_VERSION);
        expect(afterRoadmap.text_projection_revision).toBe(afterRoadmap.knowledge_revision);

        // Frontmatter-only DB edit survived intact
        const afterMeta = (await pageMeta(engine, 'notes/meta-only'))!;
        const afterMetaSnap = (await engine.readPageSnapshot('notes/meta-only', { sourceId: 'default' }))!;
        expect(afterMeta.title).toBe('Approved Meta Title');
        expect(afterMetaSnap.tags).toEqual(expect.arrayContaining(['approved', 'q2']));
        expect(afterMeta.frontmatter.status).toBe('approved');
        expect(afterMeta.frontmatter.owner).toBe('alice-example');

        expect(upgraded.status).toBe('synced');
        expect(upgraded.deleted).toBe(0);
        const stampRow = await engine.executeRaw<{ chunker_version: string | null }>(
          `SELECT chunker_version FROM sources WHERE id = 'default'`,
        );
        expect(stampRow[0]?.chunker_version).toBe(chunkerStamp());
        expect(afterMeta.knowledge_revision).toBe(beforeMeta.knowledge_revision);
        expect(afterMeta.version_count).toBe(beforeMeta.version_count);

        // DB-only visibility: private survived intact and stays withheld from remote=true callers
        const afterSecret = (await pageMeta(engine, 'notes/secret-plan'))!;
        expect(afterSecret.frontmatter.visibility).toBe('private');
        expect(afterSecret.knowledge_revision).toBe(beforeSecret.knowledge_revision);
        expect(afterSecret.version_count).toBe(beforeSecret.version_count);

        // Code page was re-chunked and remains sealed
        const codeSlug = resolveSlugForPath('src/service.ts');
        const afterCode = (await pageMeta(engine, codeSlug))!;
        expect(afterCode.deleted_at).toBeNull();
        expect(afterCode.text_projection_revision).toBe(afterCode.knowledge_revision);

        // remote=true reads see the DB-only public edits and NEVER leak the DB-only private page
        expect(await searchSlugs(engine, 'phoenix-signal-7731', true)).toContain('notes/roadmap');
        expect(await searchSlugs(engine, 'Approved Meta Title', true)).toContain('notes/meta-only');
        expect(await searchSlugs(engine, 'zebra-vault-9412', true)).not.toContain('notes/secret-plan');
        expect(await searchSlugs(engine, 'zebra-vault-9412', false)).toContain('notes/secret-plan');
      }), 120_000);

    test('(b) does NOT soft-delete a committed page absent from the working tree on chunkerStamp() upgrade', () =>
      withFreshBrain(async (engine) => {
        const repo = createRepo(
          {
            'notes/keep.md': noteDoc('Keep Note', 'Always present on disk.'),
            'notes/sparse-absent.md': noteDoc('Sparse Absent', 'Unique marker orchard-lantern-4421.'),
          },
          dirsToClean,
        );

        await performSync(engine, { repoPath: repo, ...SYNC_OPTS });

        // Remove committed file from working tree WITHOUT committing (uncommitted delete / sparse checkout)
        rmSync(join(repo, 'notes/sparse-absent.md'));
        await engine.executeRaw(`UPDATE sources SET chunker_version = '7' WHERE id = 'default'`);

        const upgraded = await performSync(engine, { repoPath: repo, ...SYNC_OPTS });

        const absent = await pageMeta(engine, 'notes/sparse-absent');
        expect(absent).not.toBeNull();
        expect(absent!.deleted_at).toBeNull();
        expect(upgraded.status).toBe('synced');
        expect(upgraded.deleted).toBe(0);
        expect(absent!.compiled_truth).toContain('orchard-lantern-4421');
        expect(await searchSlugs(engine, 'orchard-lantern-4421', true)).toContain('notes/sparse-absent');
      }), 120_000);

    test('(c) preserves held page chunk freshness across chunkerStamp() upgrade without clearing the hold', () =>
      withFreshBrain(async (engine) => {
        const repo = createRepo(
          {
            'notes/held-page.md': noteDoc('Held Page', 'Original valid content sapphire-harbor-8810.'),
            'notes/clean.md': noteDoc('Clean Page', 'Clean content.'),
          },
          dirsToClean,
        );

        await performSync(engine, { repoPath: repo, ...SYNC_OPTS });

        // Commit invalid YAML so classic sync puts notes/held-page.md on hold while keeping the valid DB row
        writeFileSync(join(repo, 'notes/held-page.md'), '---\ntitle: [unclosed\n---\nbroken yaml\n', 'utf8');
        commitAll(repo, 'break held-page yaml');
        const heldRun = await performSync(engine, { repoPath: repo, ...SYNC_OPTS });
        expect(heldRun.held?.some(h => h.path === 'notes/held-page.md')).toBe(true);

        // Simulate stale pre-upgrade chunker state on both source and held page
        await engine.executeRaw(`UPDATE sources SET chunker_version = '6' WHERE id = 'default'`);
        await engine.executeRaw(
          `UPDATE pages SET chunker_version = 3, text_projection_revision = NULL
            WHERE source_id = 'default' AND slug = 'notes/held-page'`,
        );

        const upgraded = await performSync(engine, { repoPath: repo, ...SYNC_OPTS });

        // Held page's canonical DB content is intact, freshly re-chunked, sealed, and searchable
        const heldPage = (await pageMeta(engine, 'notes/held-page'))!;
        expect(heldPage.compiled_truth).toContain('sapphire-harbor-8810');
        expect(heldPage.chunker_version).toBeGreaterThanOrEqual(SAFE_FENCE_CHUNKER_VERSION);
        expect(upgraded.status).toBe('synced');
        expect(heldPage.text_projection_revision).toBe(heldPage.knowledge_revision);
        expect(await searchSlugs(engine, 'sapphire-harbor-8810', true)).toContain('notes/held-page');

        // Hold record remains active until the operator repairs the file on disk
        const sourceHolds = await readGitSourceHolds(engine, { sourceIds: ['default'] });
        const heldPaths = (sourceHolds[0]?.holds ?? []).map(h => h.path);
        expect(heldPaths).toContain('notes/held-page.md');
      }), 120_000);

    test('(d) handles uncommitted git mv safely during chunkerStamp() upgrade and preserves page_id once committed', () =>
      withFreshBrain(async (engine) => {
        const repo = createRepo(
          {
            'notes/old-name.md': noteDoc('Rename Target', 'Body with compass-beacon-5519.'),
          },
          dirsToClean,
        );

        await performSync(engine, { repoPath: repo, ...SYNC_OPTS });
        const original = (await pageMeta(engine, 'notes/old-name'))!;

        // Uncommitted git mv (staged in index, HEAD unchanged)
        git(repo, 'mv', 'notes/old-name.md', 'notes/new-name.md');
        await engine.executeRaw(`UPDATE sources SET chunker_version = '6' WHERE id = 'default'`);

        const upgraded = await performSync(engine, { repoPath: repo, ...SYNC_OPTS });

        // Original slug survives with the same page_id; uncommitted destination was NOT imported
        const stillOld = await pageMeta(engine, 'notes/old-name');
        expect(stillOld).not.toBeNull();
        expect(stillOld!.deleted_at).toBeNull();
        expect(upgraded.status).toBe('synced');
        expect(upgraded.deleted).toBe(0);
        expect(stillOld!.id).toBe(original.id);
        expect(await pageMeta(engine, 'notes/new-name')).toBeNull();

        // Committing the git mv lets the normal incremental rename lane preserve page_id
        commitAll(repo, 'commit rename');
        const renamedRun = await performSync(engine, { repoPath: repo, ...SYNC_OPTS });
        expect(renamedRun.renamed).toBeGreaterThanOrEqual(1);
        const moved = await pageMeta(engine, 'notes/new-name');
        expect(moved).not.toBeNull();
        expect(moved!.deleted_at).toBeNull();
        expect(moved!.id).toBe(original.id);
        expect(await pageMeta(engine, 'notes/old-name')).toBeNull();
      }), 120_000);

    test('(e) genuine commit changes, explicit full sync, dry-run, and NULL chunker_version continue working normally', () =>
      withFreshBrain(async (engine) => {
        const repo = createRepo(
          {
            'notes/existing.md': noteDoc('Existing', 'Version one content.'),
            'notes/to-delete.md': noteDoc('To Delete', 'Will be deleted in a commit.'),
          },
          dirsToClean,
        );

        await performSync(engine, { repoPath: repo, ...SYNC_OPTS });
        await engine.setConfig('sync.write_through', 'false');

        // 1. versionNeverSet (chunker_version IS NULL) + dryRun leaves stamp NULL, real run preserves DB edit and stamps
        await putPageDbOnly(
          engine,
          'notes/existing',
          noteDoc('Existing', 'DB-only edit amber-canyon-3301.'),
        );
        await engine.executeRaw(`UPDATE sources SET chunker_version = NULL WHERE id = 'default'`);

        const dry = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, dryRun: true });
        expect(dry.status).toBe('dry_run');
        const stillNull = await engine.executeRaw<{ chunker_version: string | null }>(
          `SELECT chunker_version FROM sources WHERE id = 'default'`,
        );
        expect(stillNull[0]?.chunker_version).toBeNull();

        const upgraded = await performSync(engine, { repoPath: repo, ...SYNC_OPTS });
        expect((await pageMeta(engine, 'notes/existing'))!.compiled_truth).toContain('amber-canyon-3301');
        expect(upgraded.status).toBe('synced');
        const stamped = await engine.executeRaw<{ chunker_version: string | null }>(
          `SELECT chunker_version FROM sources WHERE id = 'default'`,
        );
        expect(stamped[0]?.chunker_version).toBe(chunkerStamp());

        // 2. Genuine new commit: add + modify + delete all apply normally
        writeFileSync(join(repo, 'notes/added.md'), noteDoc('Added', 'Freshly committed note.'), 'utf8');
        writeFileSync(join(repo, 'notes/existing.md'), noteDoc('Existing', 'Version two committed.'), 'utf8');
        rmSync(join(repo, 'notes/to-delete.md'));
        const head2 = commitAll(repo, 'add modify delete');

        const inc = await performSync(engine, { repoPath: repo, ...SYNC_OPTS });
        expect(inc.status).toBe('synced');
        expect(inc.toCommit).toBe(head2);
        expect(inc.added).toBe(1);
        expect(inc.modified).toBe(1);
        expect(inc.deleted).toBe(1);
        expect((await pageMeta(engine, 'notes/added'))?.deleted_at).toBeNull();
        expect((await pageMeta(engine, 'notes/existing'))?.compiled_truth).toContain('Version two committed');
        expect((await pageMeta(engine, 'notes/to-delete'))?.deleted_at).not.toBeNull();

        // 3. Explicit --full re-sync still runs performFullSync normally
        const full = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, full: true });
        expect(full.status).toBe('first_sync');
        expect((await pageMeta(engine, 'notes/added'))?.deleted_at).toBeNull();
      }), 120_000);

    test('(f) item-scoped canonical re-chunk failure keeps chunker_version stale until repaired, while legacy code_without_source_path skips cleanly', () =>
      withFreshBrain(async (engine) => {
        const repo = createRepo(
          {
            'notes/ok.md': noteDoc('OK Note', 'Healthy markdown page.'),
            'src/helper.ts': 'export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n',
            'src/orphan.ts': 'export const orphanCode = 1;\n',
          },
          dirsToClean,
        );

        await performSync(engine, { repoPath: repo, ...SYNC_OPTS, strategy: 'auto' });
        const helperSlug = resolveSlugForPath('src/helper.ts');
        const orphanSlug = resolveSlugForPath('src/orphan.ts');
        const helperMeta = await pageMeta(engine, helperSlug);
        expect(helperMeta).not.toBeNull();

        // Legacy code_without_source_path row is skipped cleanly instead of wedging sync.
        await engine.executeRaw(
          `UPDATE pages SET source_path = NULL, frontmatter = '{}'::jsonb
            WHERE source_id = 'default' AND slug = $1`,
          [orphanSlug],
        );
        await engine.executeRaw(`UPDATE sources SET chunker_version = '6' WHERE id = 'default'`);

        // Inject a real item-scoped constraint failure (SQLSTATE 23514) on chunk install for src/helper.ts.
        await engine.executeRaw(
          `CREATE OR REPLACE FUNCTION test13056_fail_helper_chunk() RETURNS trigger AS $$
           BEGIN
             IF NEW.page_id = ${Number(helperMeta!.id)} THEN
               RAISE EXCEPTION 'test13056 injected item constraint failure' USING ERRCODE = '23514';
             END IF;
             RETURN NEW;
           END;
           $$ LANGUAGE plpgsql`,
        );
        await engine.executeRaw(
          `CREATE TRIGGER test13056_fail_helper_chunk_trg
             BEFORE INSERT ON content_chunks
             FOR EACH ROW EXECUTE FUNCTION test13056_fail_helper_chunk()`,
        );
        try {
          const blocked = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, strategy: 'auto' });
          expect(blocked.status).toBe('blocked_by_failures');
          expect(blocked.failedFiles).toBe(1);
          const stillStale = await engine.executeRaw<{ chunker_version: string | null }>(
            `SELECT chunker_version FROM sources WHERE id = 'default'`,
          );
          expect(stillStale[0]?.chunker_version).toBe('6');
        } finally {
          await engine.executeRaw(`DROP TRIGGER IF EXISTS test13056_fail_helper_chunk_trg ON content_chunks`);
          await engine.executeRaw(`DROP FUNCTION IF EXISTS test13056_fail_helper_chunk()`);
        }

        // Retry after clearing fault succeeds and stamps chunker_version despite legacy orphan code row.
        const retry = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, strategy: 'auto' });
        expect(retry.status).toBe('synced');
        expect(retry.pagesAffected).toContain(helperSlug);
        expect(retry.pagesAffected).not.toContain(orphanSlug);
        const acked = await engine.executeRaw<{ chunker_version: string | null }>(
          `SELECT chunker_version FROM sources WHERE id = 'default'`,
        );
        expect(acked[0]?.chunker_version).toBe(chunkerStamp());
      }), 120_000);

    test('(g) grammar-only drift scopes code re-chunking to drifted languages and skips unrelated sealed code and markdown pages', () =>
      withFreshBrain(async (engine) => {
        const repo = createRepo(
          {
            'src/app.ts': 'export function runApp(): number {\n  return 42;\n}\n',
            'lib/worker.ex': 'defmodule AcmeWorker do\n  def ping, do: :pong\nend\n',
            'notes/fenced.md': noteDoc('Fenced Guide', 'Intro prose.\n\n```ts\nexport const x = 1;\n```\n'),
          },
          dirsToClean,
        );

        await performSync(engine, { repoPath: repo, ...SYNC_OPTS, strategy: 'auto' });
        const tsSlug = resolveSlugForPath('src/app.ts');
        const exSlug = resolveSlugForPath('lib/worker.ex');

        // Simulate a grammar-only bump where ONLY elixir changed
        const current = chunkerStamp();
        const prevElixir = current.replace(/elixir=\d+/, 'elixir=0');
        expect(prevElixir).not.toBe(current);
        await engine.executeRaw(`UPDATE sources SET chunker_version = $1 WHERE id = 'default'`, [prevElixir]);

        const upgraded = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, strategy: 'auto' });
        expect(upgraded.status).toBe('synced');
        expect(upgraded.pagesAffected).toContain(exSlug);
        expect(upgraded.pagesAffected).not.toContain(tsSlug);
        expect(upgraded.pagesAffected).not.toContain('notes/fenced');
      }), 120_000);

    test('(h) sealed v4 fenced markdown re-chunks via content_chunks fence scan preserving vectors and enforcing sync.cost_gate_min_usd', () =>
      withFreshBrain(async (engine) => {
        const repo = createRepo(
          {
            'notes/fenced.md': noteDoc(
              'Fenced Spec',
              'Stable prose paragraph that keeps its embedding vector.\n\n```ts\nexport const answer = 42;\n```\n',
            ),
            'notes/unembedded.md': noteDoc(
              'Unembedded Fenced',
              'Fresh prose needing an embedding.\n\n```py\ndef hello():\n    return "hi"\n```\n',
            ),
          },
          dirsToClean,
        );

        await performSync(engine, { repoPath: repo, ...SYNC_OPTS });

        // Keep chunker_version = 4 (sealed!) so CANDIDATE_SQL exercises its content_chunks fence scan.
        const fencedMeta = await pageMeta(engine, 'notes/fenced');
        expect(fencedMeta).not.toBeNull();
        expect(fencedMeta!.chunker_version).toBe(4);
        const chunksBefore = await engine.executeRaw<{ id: number; chunk_text: string }>(
          `SELECT id::int AS id, chunk_text FROM content_chunks WHERE page_id = $1 ORDER BY chunk_index ASC`,
          [fencedMeta!.id],
        );
        expect(chunksBefore.length).toBeGreaterThan(0);

        const { acceptedEmbeddingInputHashes } = await import('../src/core/embedding-input-hash.ts');
        const { embeddingInputContext, embeddingWriteTarget } = await import('../src/core/page-state/projections.ts');
        const dimRaw = await engine.getConfig('embedding_dimensions');
        const dims = Number(dimRaw) > 0 ? Number(dimRaw) : 1536;
        const unitVec = `[${Array.from({ length: dims }, (_, i) => (i === 0 ? 1 : 0)).join(',')}]`;
        const storedChunks = await engine.getChunks('notes/fenced', { sourceId: 'default' });
        const [fencedCr] = await engine.executeRaw<{ contextual_retrieval_mode: string | null }>(
          `SELECT contextual_retrieval_mode FROM pages WHERE id = $1`,
          [fencedMeta!.id],
        );
        const target = await embeddingWriteTarget(engine);
        const provenance = embeddingInputContext(target, 'Fenced Spec', null, storedChunks);
        for (const chunk of storedChunks) {
          const inputHash = acceptedEmbeddingInputHashes(provenance, fencedCr?.contextual_retrieval_mode ?? null, chunk)[0]!;
          await engine.executeRaw(
            `UPDATE content_chunks
                SET embedding = $1::vector,
                    embedded_at = now(),
                    model = $2,
                    embedded_text_hash = md5(chunk_text),
                    embedding_input_hash = $3
              WHERE id = $4`,
            [unitVec, target.provenanceModel, inputHash, chunk.id],
          );
        }

        // Enforce $0 cost gate and run with noEmbed: false -> unembedded pending chars must defer cleanly (0 inline embed calls).
        await engine.setConfig('sync.cost_gate_min_usd', '0');
        await engine.executeRaw(`UPDATE sources SET chunker_version = '5' WHERE id = 'default'`);

        const upgraded = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, noEmbed: false });
        expect(upgraded.status).toBe('synced');
        expect(upgraded.pagesAffected).toContain('notes/fenced');
        expect(upgraded.pagesAffected).toContain('notes/unembedded');
        expect(upgraded.embedded).toBe(0);
        expect(upgraded.embedDeferralReason).toBe('large_sync');

        // Unchanged chunks on notes/fenced preserved their vectors through preserveEmbeddings: true.
        const preserved = await engine.executeRaw<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM content_chunks WHERE page_id = $1 AND embedding IS NOT NULL`,
          [fencedMeta!.id],
        );
        expect(Number(preserved[0]?.cnt ?? 0)).toBeGreaterThan(0);
      }), 120_000);

    test('(i) aborted opts.signal fails closed before batch scan and keeps chunker_version stale', () =>
      withFreshBrain(async (engine) => {
        const repo = createRepo(
          { 'notes/item.md': noteDoc('Abort Probe', 'Simple note content.') },
          dirsToClean,
        );

        await performSync(engine, { repoPath: repo, ...SYNC_OPTS });
        await engine.executeRaw(`UPDATE sources SET chunker_version = '6' WHERE id = 'default'`);

        const ac = new AbortController();
        ac.abort();
        const res = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, signal: ac.signal });
        expect(res.status).toBe('partial');
        expect(res.reason).toBe('timeout');
        expect(res.embedded).toBe(0);

        const stillStale = await engine.executeRaw<{ chunker_version: string | null }>(
          `SELECT chunker_version FROM sources WHERE id = 'default'`,
        );
        expect(stillStale[0]?.chunker_version).toBe('6');
      }), 120_000);

    test('(j) hasIncrementalWork handoff preserves canonical re-chunk accounting, status, and dry-run counts', () =>
      withFreshBrain(async (engine) => {
        const repo = createRepo(
          {
            'notes/canonical.md': noteDoc('Canonical Note', 'Body to re-chunk from DB.'),
            'notes/held.md': noteDoc('Held Note', 'Clean initial note.'),
          },
          dirsToClean,
        );

        await performSync(engine, { repoPath: repo, ...SYNC_OPTS });

        // Commit invalid frontmatter on notes/held.md so it enters the hold table.
        writeFileSync(join(repo, 'notes/held.md'), '---\ntitle: [still-broken\n---\nbad\n', 'utf8');
        commitAll(repo, 'break held note');
        await performSync(engine, { repoPath: repo, ...SYNC_OPTS });

        // Force a chunker upgrade alongside holdWork (rescreen due on upgrade, importing 0 incremental files).
        await engine.executeRaw(`UPDATE sources SET chunker_version = '5' WHERE id = 'default'`);
        await engine.executeRaw(
          `UPDATE pages SET chunker_version = 3 WHERE source_id = 'default' AND slug = 'notes/canonical'`,
        );

        // Dry run with holdWork must include canonical re-chunk candidates and leave chunker_version stale.
        const dryRes = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, dryRun: true });
        expect(dryRes.status).toBe('dry_run');
        expect(dryRes.modified).toBeGreaterThanOrEqual(1);
        const afterDry = await engine.executeRaw<{ chunker_version: string | null }>(
          `SELECT chunker_version FROM sources WHERE id = 'default'`,
        );
        expect(afterDry[0]?.chunker_version).toBe('5');

        // Real run: hold rescreen imports 0 files, yet status MUST be 'synced' (not 'up_to_date') with canonical pagesAffected!
        const handedOff = await performSync(engine, { repoPath: repo, ...SYNC_OPTS });
        expect(handedOff.status).toBe('synced');
        expect(handedOff.pagesAffected).toContain('notes/canonical');
        expect(handedOff.chunksCreated).toBeGreaterThan(0);
        expect(handedOff.modified).toBeGreaterThanOrEqual(1);
        const stamped = await engine.executeRaw<{ chunker_version: string | null }>(
          `SELECT chunker_version FROM sources WHERE id = 'default'`,
        );
        expect(stamped[0]?.chunker_version).toBe(chunkerStamp());

        // Case 2: chunker upgrade + --working-tree edit merges both canonical re-chunk and dirty file.
        writeFileSync(join(repo, 'notes/dirty-wt.md'), noteDoc('Dirty WT', 'Uncommitted working-tree addition.'), 'utf8');
        await engine.executeRaw(`UPDATE sources SET chunker_version = '5' WHERE id = 'default'`);
        await engine.executeRaw(
          `UPDATE pages SET chunker_version = 3 WHERE source_id = 'default' AND slug = 'notes/canonical'`,
        );
        const wtRes = await performSync(engine, { repoPath: repo, ...SYNC_OPTS, workingTree: true });
        expect(wtRes.status).toBe('synced');
        expect(wtRes.pagesAffected).toContain('notes/canonical');
        expect(wtRes.pagesAffected).toContain('notes/dirty-wt');
        expect(wtRes.added).toBe(1);
        expect(wtRes.modified).toBeGreaterThanOrEqual(1);
      }), 120_000);

    test('(k) segmented pages: seals unsealed segmented page without auto-rechunking sealed v4 segmented pages', () =>
      withFreshBrain(async (engine) => {
        const { importFromContent } = await import('../src/core/import-file.ts');
        const { conversationPage } = await import('./helpers/conversation-page.ts');
        const repo = createRepo(
          { 'notes/anchor.md': noteDoc('Anchor', 'Base committed note.') },
          dirsToClean,
        );

        await performSync(engine, { repoPath: repo, ...SYNC_OPTS });

        // 1. Seed real segmented pages (>1 MiB) and unseal one (simulating interrupted projection).
        const bigBody = conversationPage(1_100_000);
        await importFromContent(engine, 'notes/seg-unsealed', bigBody, { sourceId: 'default', noEmbed: true });
        await importFromContent(engine, 'notes/seg-sealed-v4', bigBody, { sourceId: 'default', noEmbed: true });

        const segBefore = await engine.executeRaw<{ id: number; slug: string; body_storage: string }>(
          `SELECT id::int AS id, slug, body_storage FROM pages
            WHERE source_id = 'default' AND slug IN ('notes/seg-unsealed', 'notes/seg-sealed-v4')`,
        );
        const unsealedRow = segBefore.find(r => r.slug === 'notes/seg-unsealed');
        const sealedRow = segBefore.find(r => r.slug === 'notes/seg-sealed-v4');
        expect(unsealedRow?.body_storage).toBe('segmented');
        expect(sealedRow?.body_storage).toBe('segmented');

        await engine.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE id = $1`, [unsealedRow!.id]);
        await engine.executeRaw(`UPDATE pages SET chunker_version = 4 WHERE id = $1`, [sealedRow!.id]);
        await engine.executeRaw(`UPDATE sources SET chunker_version = '5' WHERE id = 'default'`);

        const upgraded = await performSync(engine, { repoPath: repo, ...SYNC_OPTS });
        expect(upgraded.status).toBe('synced');
        expect(upgraded.pagesAffected).toContain('notes/seg-unsealed');
        expect(upgraded.pagesAffected).not.toContain('notes/seg-sealed-v4');

        // Unsealed segmented page is now sealed, while sealed v4 segmented page kept chunker_version = 4.
        const segStates = await engine.executeRaw<{
          slug: string;
          chunker_version: number | null;
          sealed: boolean;
        }>(
          `SELECT slug, chunker_version::int AS chunker_version,
                  (text_projection_revision IS NOT DISTINCT FROM knowledge_revision) AS sealed
             FROM pages
            WHERE source_id = 'default' AND slug IN ('notes/seg-unsealed', 'notes/seg-sealed-v4')
            ORDER BY slug`,
        );
        const bySlug = new Map(segStates.map(r => [r.slug, r]));
        expect(bySlug.get('notes/seg-unsealed')?.sealed).toBe(true);
        expect(bySlug.get('notes/seg-sealed-v4')?.sealed).toBe(true);
        expect(bySlug.get('notes/seg-sealed-v4')?.chunker_version).toBe(4);
      }), 120_000);
  });
}
