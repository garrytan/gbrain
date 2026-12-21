/**
 * Regression suite for #13020: phantom redirect must not resurrect deleted or
 * moved canonical files, nor fold facts from deleted or moved stub files
 * (classic and managed modes, across source_path and file:// source_uri).
 *
 * Runs on PGLite by default and on PostgreSQL 16 when DATABASE_URL is set
 * (also wrapped in test/e2e/phantom-redirect-missing-files-13020-postgres.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { runPhantomRedirectPass, tryRedirectPhantom } from '../src/core/cycle/phantom-redirect.ts';
import { preparePhantomMerge, reverifyManagedPhantomFile } from '../src/core/cycle/phantom-redirect-managed.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseFactsFence } from '../src/core/facts-fence.ts';
import { replaceableFile } from '../src/core/facts/file-body-guard.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { CANONICAL_FILE_MISSING } from '../src/core/persistence/publication-failure.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const CLAIM = 'Speaks French and Japanese fluently';
const CANONICAL_SLUG = 'people/alice-example';
const STUB_SLUG = 'alice';

const renderFacts = (rows: string[]): string => [
  '## Facts',
  '',
  '<!--- gbrain:facts:begin -->',
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
  ...rows,
  '<!--- gbrain:facts:end -->',
  '',
].join('\n');

const CANONICAL_MD = [
  '---',
  'title: Alice Example',
  'type: person',
  '---',
  '# Alice Example',
  '',
  'Leads product engineering at Acme Example.',
  '',
].join('\n');

const STUB_MD = [
  '---',
  'title: Alice',
  'type: person',
  '---',
  '# Alice',
  '',
  renderFacts([`| 1 | ${CLAIM} | fact | 1.0 | world | medium | 2026-01-15 |  | chat |  |`]),
].join('\n');

const claimsOf = (text: string): string[] => parseFactsFence(text).facts.map(f => f.claim);

function writeRel(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
  return full;
}

async function factRows(engine: BrainEngine, sourceId: string, slug: string) {
  return engine.executeRaw<{ id: number; fact: string; expired_at: unknown }>(
    'SELECT id, fact, expired_at FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 ORDER BY id',
    [sourceId, slug],
  );
}

async function committedKinds(engine: BrainEngine, sourceId: string, slug: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ kind: string | null }>(
    "SELECT intent->>'kind' AS kind FROM persistence_requests WHERE source_id = $1 AND slug = $2 AND state = 'committed' ORDER BY sequence",
    [sourceId, slug],
  );
  return rows.map(r => r.kind ?? '');
}

async function initGitRepo(root: string): Promise<void> {
  await gitAsync(root, 'init', '-q');
  await gitAsync(root, 'config', 'user.name', 'Example Author');
  await gitAsync(root, 'config', 'user.email', 'author@example.invalid');
  await gitAsync(root, 'add', '-A');
  await gitAsync(root, 'commit', '-qm', 'seed');
}

for (const backend of testBackends()) {
  describe(`[${backend}] phantom redirect missing file guards (#13020)`, () => {
    let engine: BrainEngine;
    let closeEngine: () => Promise<void>;
    let tmpRoot: string;

    beforeAll(async () => {
      tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-phantom-13020-${backend}-`)));
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = pg.engine;
        closeEngine = pg.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({ database_path: join(tmpRoot, 'pglite-db') });
        await pglite.initSchema();
        engine = pglite;
        closeEngine = () => pglite.disconnect();
      }
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('sync.write_through', 'true');
      _resetWriteThroughCacheForTest();
    }, 120_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await closeEngine();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    async function setupClassicSynced(opts: {
      canonicalRel?: string;
      stubRel?: string;
      useFileUriForCanonical?: boolean;
      useFileUriForStub?: boolean;
    } = {}) {
      const id = `classic-${randomUUID().slice(0, 8)}`;
      const runDir = mkdtempSync(join(tmpRoot, `${id}-`));
      const brain = join(runDir, 'brain');
      const home = join(runDir, 'home');
      const audit = join(runDir, 'audit');
      mkdirSync(brain, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(audit, { recursive: true });

      const canonicalRel = opts.canonicalRel ?? 'people/alice-example.md';
      const stubRel = opts.stubRel ?? 'alice.md';
      const canonicalAbs = writeRel(brain, canonicalRel, CANONICAL_MD);
      const stubAbs = writeRel(brain, stubRel, STUB_MD);
      await initGitRepo(brain);

      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [id, brain]);
      await engine.setConfig('sync.write_through', 'true');
      _resetWriteThroughCacheForTest();

      await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: audit }, async () => {
        await performSync(engine, { repoPath: brain, sourceId: id, noPull: true, noEmbed: true, concurrency: 1 } as never);
      });

      if (opts.useFileUriForCanonical) {
        await engine.executeRaw(
          'UPDATE pages SET source_path = NULL, source_uri = $1 WHERE source_id = $2 AND slug = $3',
          [`file://${canonicalAbs}`, id, CANONICAL_SLUG],
        );
      }
      if (opts.useFileUriForStub) {
        await engine.executeRaw(
          'UPDATE pages SET source_path = NULL, source_uri = $1 WHERE source_id = $2 AND slug = $3',
          [`file://${stubAbs}`, id, STUB_SLUG],
        );
      }

      return { id, brain, home, audit, canonicalAbs, stubAbs, canonicalRel, stubRel };
    }

    async function withManagedFixture(
      opts: { strict?: boolean; stubRel?: string; useFileUriForStub?: boolean },
      fn: (f: { id: string; root: string; home: string; audit: string; stubAbs: string; canonicalAbs: string }) => Promise<void>,
    ) {
      const id = `managed-${randomUUID().slice(0, 8)}`;
      const runDir = mkdtempSync(join(tmpRoot, `${id}-`));
      const root = join(runDir, 'brain');
      const home = join(runDir, 'home');
      const audit = join(runDir, 'audit');
      mkdirSync(root, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(audit, { recursive: true });

      const stubRel = opts.stubRel ?? 'alice.md';
      const canonicalRel = 'people/alice-example.md';

      try {
        await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: audit }, async () => {
          await disposePersistenceConsumer(engine);
          await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
          const cfg = opts.strict ? { canonical: 'git' } : {};
          await engine.executeRaw(
            'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::jsonb)',
            [id, root, cfg],
          );
          await engine.setConfig('sync.write_through', 'true');
          _resetWriteThroughCacheForTest();

          const canonicalAbs = join(root, canonicalRel);
          const stubAbs = join(root, stubRel);
          writeRel(root, 'README.md', '# Seed\n');
          if (opts.strict) {
            durableGitRepo(root, ['README.md']);
          } else {
            await initGitRepo(root);
          }

          await claimWorktree(engine, id, root);

          const ctx = {
            engine,
            sourceId: id,
            remote: false as const,
            config: { engine: engine.kind, embedding_disabled: true },
            dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          };
          await submitPageMutation(ctx, {
            operation: 'put_page',
            params: { slug: CANONICAL_SLUG, content: CANONICAL_MD, request_id: randomUUID() },
          });

          // Seed stub without put_page provenance keys so it satisfies phantomHasResidue === false.
          await engine.putPage(STUB_SLUG, {
            type: 'person',
            title: 'Alice',
            compiled_truth: `# Alice\n\n${renderFacts([`| 1 | ${CLAIM} | fact | 1.0 | world | medium | 2026-01-15 |  | chat |  |`])}`.trim(),
            timeline: '',
            frontmatter: {},
          }, { sourceId: id });
          const stubSnap = (await engine.readPageSnapshot(STUB_SLUG, { sourceId: id }))!;
          writeRel(root, stubRel, serializePageToMarkdown(stubSnap.page, stubSnap.tags));
          if (opts.useFileUriForStub) {
            await engine.executeRaw(
              'UPDATE pages SET source_path = NULL, source_uri = $1 WHERE source_id = $2 AND slug = $3',
              [`file://${stubAbs}`, id, STUB_SLUG],
            );
          } else {
            await engine.executeRaw(
              'UPDATE pages SET source_path = $1, source_uri = NULL WHERE source_id = $2 AND slug = $3',
              [stubRel, id, STUB_SLUG],
            );
          }
          await runExtractFacts(engine, { sourceId: id, slugs: [STUB_SLUG] });
          await settleManagedGitEffects(engine, id);
          await gitAsync(root, 'add', '-A');
          const st = (await gitAsync(root, 'status', '--porcelain')).trim();
          if (st) await gitAsync(root, 'commit', '-qm', 'seed-stub');

          await disposePersistenceConsumer(engine);
          await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');

          await fn({ id, root, home, audit, stubAbs, canonicalAbs });
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      }
    }

    // ─── 1. Classic canonical side ──────────────────────────────────

    test('classic canonical: uncommitted delete is NOT resurrected and stub stays live', async () => {
      const f = await setupClassicSynced();
      rmSync(f.canonicalAbs);

      const res = await withEnv({ GBRAIN_HOME: f.home, GBRAIN_AUDIT_DIR: f.audit }, () =>
        runExtractFacts(engine, { sourceId: f.id, brainDir: f.brain }),
      );

      expect(res.phantomsRedirected).toBe(0);
      expect(res.phantomsSkippedDrift).toBe(1);
      expect(existsSync(f.canonicalAbs)).toBe(false);
      expect(existsSync(f.stubAbs)).toBe(true);
      expect(await engine.getPage(STUB_SLUG, { sourceId: f.id })).not.toBeNull();
    }, 120_000);

    test('classic canonical: uncommitted git mv is NOT resurrected and creates no duplicate page after commit + sync', async () => {
      const f = await setupClassicSynced();
      const renamedRel = 'people/alice-smith-example.md';
      const renamedAbs = join(f.brain, renamedRel);
      await gitAsync(f.brain, 'mv', f.canonicalRel, renamedRel);

      const res = await withEnv({ GBRAIN_HOME: f.home, GBRAIN_AUDIT_DIR: f.audit }, () =>
        runExtractFacts(engine, { sourceId: f.id, brainDir: f.brain }),
      );

      expect(res.phantomsRedirected).toBe(0);
      expect(res.phantomsSkippedDrift).toBe(1);
      expect(existsSync(f.canonicalAbs)).toBe(false);
      expect(readFileSync(renamedAbs, 'utf-8')).toBe(CANONICAL_MD);
      expect(existsSync(f.stubAbs)).toBe(true);

      await gitAsync(f.brain, 'add', '-A');
      await gitAsync(f.brain, 'commit', '-qm', 'rename canonical');
      await withEnv({ GBRAIN_HOME: f.home, GBRAIN_AUDIT_DIR: f.audit }, () =>
        performSync(engine, { repoPath: f.brain, sourceId: f.id, noPull: true, noEmbed: true, concurrency: 1 } as never),
      );
      expect(await engine.getPage(CANONICAL_SLUG, { sourceId: f.id })).toBeNull();
      expect(await engine.getPage('people/alice-smith-example', { sourceId: f.id })).not.toBeNull();
    }, 120_000);

    test('classic canonical: file:// source_uri (without source_path) is NOT resurrected when deleted', async () => {
      const f = await setupClassicSynced({ canonicalRel: 'People/Alice Example.md', useFileUriForCanonical: true });
      rmSync(f.canonicalAbs);

      const res = await withEnv({ GBRAIN_HOME: f.home, GBRAIN_AUDIT_DIR: f.audit }, () =>
        runExtractFacts(engine, { sourceId: f.id, brainDir: f.brain }),
      );

      expect(res.phantomsRedirected).toBe(0);
      expect(res.phantomsSkippedDrift).toBe(1);
      expect(existsSync(f.canonicalAbs)).toBe(false);
      expect(existsSync(join(f.brain, 'people/alice-example.md'))).toBe(false);
      expect(existsSync(f.stubAbs)).toBe(true);
    }, 120_000);

    test('classic canonical: concurrent delete inside redirect transaction rolls back without resurrecting file', async () => {
      const f = await setupClassicSynced();
      let deleted = false;
      const racing = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'transaction') {
            return async <T>(fn: (tx: BrainEngine) => Promise<T>) => {
              if (deleted || !existsSync(`${f.canonicalAbs}.tmp`)) return target.transaction(fn);
              deleted = true;
              return target.transaction(async tx => {
                const origCreateVersion = tx.createVersion;
                tx.createVersion = async (...args) => {
                  rmSync(f.canonicalAbs, { force: true });
                  return origCreateVersion.apply(tx, args);
                };
                try { return await fn(tx); } finally { tx.createVersion = origCreateVersion; }
              });
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const passRes = await withEnv({ GBRAIN_HOME: f.home, GBRAIN_AUDIT_DIR: f.audit }, () =>
        runPhantomRedirectPass(racing, f.brain, f.id, false),
      );
      expect(deleted).toBe(true);
      expect(passRes.redirected).toBe(0);
      expect(passRes.skipped_drift).toBe(1);
      expect(existsSync(f.canonicalAbs)).toBe(false);
      expect(existsSync(`${f.canonicalAbs}.tmp`)).toBe(false);
      expect(existsSync(f.stubAbs)).toBe(true);
    }, 120_000);

    test('classic canonical control: genuinely DB-only canonical (no source_path / no file:// source_uri) still materializes', async () => {
      const id = `dbonly-canon-${randomUUID().slice(0, 8)}`;
      const runDir = mkdtempSync(join(tmpRoot, `${id}-`));
      const brain = join(runDir, 'brain');
      const home = join(runDir, 'home');
      const audit = join(runDir, 'audit');
      mkdirSync(brain, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(audit, { recursive: true });
      await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [id, brain]);

      await engine.putPage(CANONICAL_SLUG, {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: '# Alice Example\n\nBio from remote web capture.\n',
        timeline: '',
        frontmatter: {},
        source_uri: 'https://example.invalid/alice',
      }, { sourceId: id });
      await engine.putPage(STUB_SLUG, {
        type: 'person',
        title: 'Alice',
        compiled_truth: `# Alice\n\n${renderFacts([`| 1 | ${CLAIM} | fact | 1.0 | world | medium | 2026-01-15 |  | chat |  |`])}`,
        timeline: '',
        frontmatter: {},
      }, { sourceId: id });
      const stubAbs = writeRel(brain, 'alice.md', STUB_MD);
      await engine.executeRaw('UPDATE pages SET source_path = $1 WHERE source_id = $2 AND slug = $3', ['alice.md', id, STUB_SLUG]);

      const page = (await engine.getPage(STUB_SLUG, { sourceId: id }))!;
      const res = await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: audit }, () =>
        tryRedirectPhantom(engine, page, id, brain, false),
      );
      expect(res.outcome).toBe('redirected');
      expect(existsSync(join(brain, 'people/alice-example.md'))).toBe(true);
      expect(claimsOf(readFileSync(join(brain, 'people/alice-example.md'), 'utf-8'))).toContain(CLAIM);
      expect(existsSync(stubAbs)).toBe(false);
    }, 120_000);

    // ─── 2. Classic stub side ───────────────────────────────────────

    test('classic stub: uncommitted delete is held and stub facts are NOT folded into canonical', async () => {
      const f = await setupClassicSynced();
      rmSync(f.stubAbs);

      const res = await withEnv({ GBRAIN_HOME: f.home, GBRAIN_AUDIT_DIR: f.audit }, () =>
        runExtractFacts(engine, { sourceId: f.id, brainDir: f.brain }),
      );

      expect(res.phantomsRedirected).toBe(0);
      expect(res.phantomsSkippedDrift).toBe(1);
      expect(readFileSync(f.canonicalAbs, 'utf-8')).toBe(CANONICAL_MD);
      expect(claimsOf(readFileSync(f.canonicalAbs, 'utf-8'))).toEqual([]);
      expect(await factRows(engine, f.id, CANONICAL_SLUG)).toEqual([]);
      expect(await engine.getPage(STUB_SLUG, { sourceId: f.id })).not.toBeNull();
    }, 120_000);

    test('classic stub: uncommitted git mv is held and facts are NOT duplicated across both pages after commit + sync', async () => {
      const f = await setupClassicSynced();
      const movedRel = 'people/alice.md';
      await gitAsync(f.brain, 'mv', f.stubRel, movedRel);

      const res = await withEnv({ GBRAIN_HOME: f.home, GBRAIN_AUDIT_DIR: f.audit }, () =>
        runExtractFacts(engine, { sourceId: f.id, brainDir: f.brain }),
      );

      expect(res.phantomsRedirected).toBe(0);
      expect(res.phantomsSkippedDrift).toBe(1);
      expect(readFileSync(f.canonicalAbs, 'utf-8')).toBe(CANONICAL_MD);
      expect(claimsOf(readFileSync(f.canonicalAbs, 'utf-8'))).toEqual([]);

      await gitAsync(f.brain, 'add', '-A');
      await gitAsync(f.brain, 'commit', '-qm', 'promote stub');
      await withEnv({ GBRAIN_HOME: f.home, GBRAIN_AUDIT_DIR: f.audit }, () =>
        performSync(engine, { repoPath: f.brain, sourceId: f.id, noPull: true, noEmbed: true, concurrency: 1 } as never),
      );
      expect(claimsOf(readFileSync(join(f.brain, movedRel), 'utf-8'))).toEqual([CLAIM]);
      expect(claimsOf(readFileSync(f.canonicalAbs, 'utf-8'))).toEqual([]);
    }, 120_000);

    test('classic stub: non-default source_path (Alice.md) holds when deleted and unlinks real file when intact', async () => {
      const missing = await setupClassicSynced({ stubRel: 'Alice.md' });
      rmSync(missing.stubAbs);
      const rMissing = await withEnv({ GBRAIN_HOME: missing.home, GBRAIN_AUDIT_DIR: missing.audit }, () =>
        runExtractFacts(engine, { sourceId: missing.id, brainDir: missing.brain }),
      );
      expect(rMissing.phantomsRedirected).toBe(0);
      expect(rMissing.phantomsSkippedDrift).toBe(1);
      expect(readFileSync(missing.canonicalAbs, 'utf-8')).toBe(CANONICAL_MD);

      const intact = await setupClassicSynced({ stubRel: 'Alice.md' });
      const rIntact = await withEnv({ GBRAIN_HOME: intact.home, GBRAIN_AUDIT_DIR: intact.audit }, () =>
        runExtractFacts(engine, { sourceId: intact.id, brainDir: intact.brain }),
      );
      expect(rIntact.phantomsRedirected).toBe(1);
      expect(claimsOf(readFileSync(intact.canonicalAbs, 'utf-8'))).toContain(CLAIM);
      expect(existsSync(intact.stubAbs)).toBe(false);
    }, 120_000);

    test('classic stub: file:// source_uri (without source_path) holds when deleted and redirects cleanly when intact', async () => {
      const missing = await setupClassicSynced({ stubRel: 'Alice.md', useFileUriForStub: true });
      rmSync(missing.stubAbs);
      const rMissing = await withEnv({ GBRAIN_HOME: missing.home, GBRAIN_AUDIT_DIR: missing.audit }, () =>
        runExtractFacts(engine, { sourceId: missing.id, brainDir: missing.brain }),
      );
      expect(rMissing.phantomsRedirected).toBe(0);
      expect(rMissing.phantomsSkippedDrift).toBe(1);
      expect(readFileSync(missing.canonicalAbs, 'utf-8')).toBe(CANONICAL_MD);

      const intact = await setupClassicSynced({ stubRel: 'Alice.md', useFileUriForStub: true });
      const rIntact = await withEnv({ GBRAIN_HOME: intact.home, GBRAIN_AUDIT_DIR: intact.audit }, () =>
        runExtractFacts(engine, { sourceId: intact.id, brainDir: intact.brain }),
      );
      expect(rIntact.phantomsRedirected).toBe(1);
      expect(claimsOf(readFileSync(intact.canonicalAbs, 'utf-8'))).toContain(CLAIM);
      expect(existsSync(intact.stubAbs)).toBe(false);
    }, 120_000);

    test('classic stub control: genuinely DB-only stub redirects cleanly and replaceableFile contract is unchanged', async () => {
      const id = `dbonly-stub-${randomUUID().slice(0, 8)}`;
      const runDir = mkdtempSync(join(tmpRoot, `${id}-`));
      const brain = join(runDir, 'brain');
      const home = join(runDir, 'home');
      const audit = join(runDir, 'audit');
      mkdirSync(brain, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(audit, { recursive: true });
      await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [id, brain]);

      const canonicalAbs = writeRel(brain, 'people/alice-example.md', CANONICAL_MD);
      await engine.putPage(CANONICAL_SLUG, {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: '# Alice Example\n\nLeads product engineering at Acme Example.',
        timeline: '',
        frontmatter: {},
      }, { sourceId: id });
      await engine.executeRaw('UPDATE pages SET source_path = $1 WHERE source_id = $2 AND slug = $3', ['people/alice-example.md', id, CANONICAL_SLUG]);

      // DB-only stub: no source_path, no file:// source_uri, no file on disk.
      await engine.putPage(STUB_SLUG, {
        type: 'person',
        title: 'Alice',
        compiled_truth: `# Alice\n\n${renderFacts([`| 1 | ${CLAIM} | fact | 1.0 | world | medium | 2026-01-15 |  | chat |  |`])}`,
        timeline: '',
        frontmatter: {},
      }, { sourceId: id });

      // Unrelated callers of replaceableFile still observe { ok: true, expectedFileBytes: null } for absent files.
      expect(await replaceableFile(engine, id, STUB_SLUG, join(brain, 'alice.md'))).toEqual({
        ok: true,
        expectedFileBytes: null,
      });

      const page = (await engine.getPage(STUB_SLUG, { sourceId: id }))!;
      const res = await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: audit }, () =>
        tryRedirectPhantom(engine, page, id, brain, false),
      );
      expect(res.outcome).toBe('redirected');
      expect(claimsOf(readFileSync(canonicalAbs, 'utf-8'))).toContain(CLAIM);
    }, 120_000);

    // ─── 3. Managed stub side ───────────────────────────────────────

    test('managed stub: uncommitted delete is refused cleanly without folding facts into canonical', async () => {
      await withManagedFixture({}, async ({ id, root, stubAbs, canonicalAbs }) => {
        rmSync(stubAbs);
        const res = await runExtractFacts(engine, { sourceId: id, brainDir: root });

        expect(res.phantomsRedirected).toBe(0);
        expect(res.phantomsSkippedDrift).toBe(1);
        expect(claimsOf(readFileSync(canonicalAbs, 'utf-8'))).toEqual([]);
        expect(await factRows(engine, id, CANONICAL_SLUG)).toEqual([]);
        expect(await committedKinds(engine, id, CANONICAL_SLUG)).not.toContain('managed_maintenance_phantom_merge');
        expect((await engine.readPageSnapshot(STUB_SLUG, { sourceId: id, includeDeleted: true }))?.page.deleted_at ?? null).toBeNull();
      });
    }, 120_000);

    test('managed stub: uncommitted git mv is refused cleanly without folding facts into canonical', async () => {
      await withManagedFixture({}, async ({ id, root, canonicalAbs }) => {
        await gitAsync(root, 'mv', 'alice.md', 'people/alice.md');
        const res = await runExtractFacts(engine, { sourceId: id, brainDir: root });

        expect(res.phantomsRedirected).toBe(0);
        expect(res.phantomsSkippedDrift).toBe(1);
        expect(claimsOf(readFileSync(canonicalAbs, 'utf-8'))).toEqual([]);
        expect(await factRows(engine, id, CANONICAL_SLUG)).toEqual([]);
        expect(await committedKinds(engine, id, CANONICAL_SLUG)).not.toContain('managed_maintenance_phantom_merge');
      });
    }, 120_000);

    test('managed stub (strict canonical_git=true): uncommitted delete and git mv still refuse fail-closed', async () => {
      await withManagedFixture({ strict: true }, async ({ id, root, stubAbs, canonicalAbs }) => {
        rmSync(stubAbs);
        const res = await runExtractFacts(engine, { sourceId: id, brainDir: root });
        expect(res.phantomsRedirected).toBe(0);
        expect(res.phantomsSkippedDrift).toBe(1);
        expect(claimsOf(readFileSync(canonicalAbs, 'utf-8'))).toEqual([]);
        expect(await committedKinds(engine, id, CANONICAL_SLUG)).not.toContain('managed_maintenance_phantom_merge');
      });

      await withManagedFixture({ strict: true }, async ({ id, root, canonicalAbs }) => {
        await gitAsync(root, 'mv', 'alice.md', 'people/alice.md');
        const res = await runExtractFacts(engine, { sourceId: id, brainDir: root });
        expect(res.phantomsRedirected).toBe(0);
        expect(res.phantomsSkippedDrift).toBe(1);
        expect(claimsOf(readFileSync(canonicalAbs, 'utf-8'))).toEqual([]);
        expect(await committedKinds(engine, id, CANONICAL_SLUG)).not.toContain('managed_maintenance_phantom_merge');
      });
    }, 120_000);

    test('managed stub: non-default path (Alice.md) and file:// source_uri refuse when missing and succeed when intact', async () => {
      await withManagedFixture({ stubRel: 'Alice.md', useFileUriForStub: true }, async ({ id, root, stubAbs, canonicalAbs }) => {
        rmSync(stubAbs);
        const res = await runExtractFacts(engine, { sourceId: id, brainDir: root });
        expect(res.phantomsRedirected).toBe(0);
        expect(res.phantomsSkippedDrift).toBe(1);
        expect(claimsOf(readFileSync(canonicalAbs, 'utf-8'))).toEqual([]);
        expect(await committedKinds(engine, id, CANONICAL_SLUG)).not.toContain('managed_maintenance_phantom_merge');
      });

      await withManagedFixture({ stubRel: 'Alice.md', useFileUriForStub: true }, async ({ id, root, stubAbs, canonicalAbs }) => {
        const res = await runExtractFacts(engine, { sourceId: id, brainDir: root });
        expect(res.phantomsRedirected).toBe(1);
        expect(claimsOf(readFileSync(canonicalAbs, 'utf-8'))).toContain(CLAIM);
        expect(existsSync(stubAbs)).toBe(false);
        expect(await committedKinds(engine, id, CANONICAL_SLUG)).toContain('managed_maintenance_phantom_merge');
        expect(await committedKinds(engine, id, STUB_SLUG)).toContain('managed_maintenance_phantom_delete');
      });
    }, 120_000);

    test('managed stub coordinator invariant: preparePhantomMerge refuses missing file directly (remote=false & remote=true) and catches TOCTOU delete in validate(tx)', async () => {
      await withManagedFixture({}, async ({ id, stubAbs }) => {
        const canonicalSnap = (await engine.readPageSnapshot(CANONICAL_SLUG, { sourceId: id }))!;
        const stubSnap = (await engine.readPageSnapshot(STUB_SLUG, { sourceId: id }))!;
        const binding = (await getWorktreeBinding(engine, id))!;
        const [src] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id = $1', [id]);

        const buildRow = (remote: boolean): WriteRequest => ({
          id: randomUUID(),
          sequence: '1',
          request_id: randomUUID(),
          principal: 'test:local',
          operation: 'submit_job',
          source_id: id,
          source_incarnation: src!.incarnation,
          slug: CANONICAL_SLUG,
          page_id: canonicalSnap.page.id,
          worktree_id: binding.worktree_id,
          topology_generation: binding.topology_generation,
          target_kind: 'page',
          state: 'running',
          authority: {
            version: 1,
            principal: 'test:local',
            remote,
            sourceId: id,
            sourceIncarnation: src!.incarnation,
            operations: ['submit_job'],
            slugPrefixes: null,
          } as unknown as WriteRequest['authority'],
          intent: {
            kind: 'managed_maintenance_phantom_merge',
            expected_revision: canonicalSnap.revision,
            content: serializePageToMarkdown(canonicalSnap.page, canonicalSnap.tags),
            phantom_slug: STUB_SLUG,
            phantom_page_id: stubSnap.page.id,
            phantom_revision: stubSnap.revision,
            row_map: [[1, 1]],
          },
          caller_intent: null,
          execution_token: randomUUID(),
          created_at: new Date(),
          updated_at: new Date(),
        } as unknown as WriteRequest);

        const cfg = { engine: engine.kind, embedding_disabled: true } as never;

        // 1. Prepare while stub file is intact, then delete stub file BEFORE validate(tx) runs (TOCTOU window).
        const prepared = await preparePhantomMerge(engine, buildRow(false), cfg);
        rmSync(stubAbs);
        let validateErr: unknown;
        try {
          await engine.transaction(tx => prepared.validate!(tx));
        } catch (err) {
          validateErr = err;
        }
        expect(validateErr).toBeInstanceOf(OperationError);
        expect((validateErr as OperationError).code).toBe('source_changed');
        expect((validateErr as OperationError).detail).toBe(CANONICAL_FILE_MISSING);

        // 2. Calling preparePhantomMerge directly with missing stub file refuses for both remote=false and remote=true.
        for (const remote of [false, true]) {
          let prepErr: unknown;
          try {
            await preparePhantomMerge(engine, buildRow(remote), cfg);
          } catch (err) {
            prepErr = err;
          }
          expect(prepErr).toBeInstanceOf(OperationError);
          expect((prepErr as OperationError).code).toBe('source_changed');
          expect((prepErr as OperationError).detail).toBe(CANONICAL_FILE_MISSING);
        }
      });
    }, 120_000);

    // ─── Round 2 hardening: origin twins, confinement, managed recovery ──

    test('classic: origin twin sharing canonical file via file:// source_uri holds as drift and never unlinks canonical file', async () => {
      const { id, brain, home, audit, canonicalAbs, stubAbs } = await setupClassicSynced();
      // Both pages represent the same facts-only file at people/alice-example.md so stub is an eligible phantom
      // whose bytes match canonicalAbs (which previously would have unlinked canonicalAbs after redirect).
      writeFileSync(canonicalAbs, STUB_MD, 'utf-8');
      rmSync(stubAbs);
      const stubPageBefore = (await engine.getPage(STUB_SLUG, { sourceId: id }))!;
      await engine.executeRaw(
        'UPDATE pages SET compiled_truth = $1 WHERE source_id = $2 AND slug = $3',
        [stubPageBefore.compiled_truth, id, CANONICAL_SLUG],
      );
      await engine.executeRaw(
        'UPDATE pages SET source_path = NULL, source_uri = $1 WHERE source_id = $2 AND slug = $3',
        [`file://${canonicalAbs}`, id, STUB_SLUG],
      );
      await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: audit }, async () => {
        const stubPage = (await engine.getPage(STUB_SLUG, { sourceId: id }))!;
        const res = await tryRedirectPhantom(engine, stubPage, id, brain, false);
        expect(res.outcome).toBe('drift');
      });
      expect(existsSync(canonicalAbs)).toBe(true);
      expect((await engine.getPage(STUB_SLUG, { sourceId: id }))?.deleted_at ?? null).toBeNull();
    });

    test('classic: stub sharing file with a third live claimant holds as drift and never unlinks shared file', async () => {
      const { id, brain, home, audit, stubAbs } = await setupClassicSynced();
      await engine.putPage('notes/alice-copy', {
        title: 'Alice Copy',
        type: 'note',
        compiled_truth: 'Mirror note.',
      }, { sourceId: id });
      await engine.executeRaw(
        'UPDATE pages SET source_path = NULL, source_uri = $1 WHERE source_id = $2 AND slug = $3',
        [`file://${stubAbs}`, id, 'notes/alice-copy'],
      );
      await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: audit }, async () => {
        const stubPage = (await engine.getPage(STUB_SLUG, { sourceId: id }))!;
        const res = await tryRedirectPhantom(engine, stubPage, id, brain, false);
        expect(res.outcome).toBe('drift');
      });
      expect(existsSync(stubAbs)).toBe(true);
      expect((await engine.getPage(STUB_SLUG, { sourceId: id }))?.deleted_at ?? null).toBeNull();
    });

    test('classic: escaping stub symlink holds as drift without reading outside target (including local_path=NULL fallback)', async () => {
      const { id, brain, home, audit, stubAbs, canonicalAbs } = await setupClassicSynced();
      const outsideDir = mkdtempSync(join(tmpdir(), 'gbrain-13020-outside-'));
      try {
        const outsideSecret = join(outsideDir, 'secret.md');
        writeFileSync(outsideSecret, readFileSync(stubAbs, 'utf-8'));
        rmSync(stubAbs);
        symlinkSync(outsideSecret, stubAbs);

        await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: audit }, async () => {
          // 1. With sources.local_path set: resolvePageWriteTarget rejects path_escapes_source_root.
          const stubPage = (await engine.getPage(STUB_SLUG, { sourceId: id }))!;
          const resWithRoot = await tryRedirectPhantom(engine, stubPage, id, brain, false);
          expect(resWithRoot.outcome).toBe('drift');
          expect(existsSync(outsideSecret)).toBe(true);
          expect((await engine.getPage(STUB_SLUG, { sourceId: id }))?.deleted_at ?? null).toBeNull();

          // 2. With sources.local_path = NULL (no_repo_configured fallback): still refuses escaping symlink.
          await engine.executeRaw('UPDATE sources SET local_path = NULL WHERE id = $1', [id]);
          await engine.executeRaw("DELETE FROM config WHERE key = 'sync.repo_path'");
          const resNoRepo = await tryRedirectPhantom(engine, stubPage, id, brain, false);
          expect(resNoRepo.outcome).toBe('drift');
          expect(existsSync(outsideSecret)).toBe(true);

          // 3. With sources.local_path = NULL and recorded canonical file missing on disk: holds as drift (no resurrection).
          rmSync(stubAbs);
          rmSync(canonicalAbs);
          writeFileSync(stubAbs, readFileSync(outsideSecret, 'utf-8'));
          const resMissingCanon = await tryRedirectPhantom(engine, stubPage, id, brain, false);
          expect(resMissingCanon.outcome).toBe('drift');
          expect(existsSync(canonicalAbs)).toBe(false);
        });
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    test('managed: deleted canonical file returns drift with zero failure warnings and never resurrects canonical file', async () => {
      await withManagedFixture({}, async ({ id, root, home, audit, canonicalAbs, stubAbs }) => {
        rmSync(canonicalAbs);
        expect(existsSync(canonicalAbs)).toBe(false);

        const res = await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: audit }, () =>
          runExtractFacts(engine, { sourceId: id, brainDir: root }),
        );
        expect(res.phantomsRedirected).toBe(0);
        expect(res.phantomsSkippedDrift).toBe(1);
        expect(res.warnings).toEqual([]);
        expect(existsSync(canonicalAbs)).toBe(false);
        expect(existsSync(stubAbs)).toBe(true);
        expect((await engine.getPage(STUB_SLUG, { sourceId: id }))?.deleted_at ?? null).toBeNull();
      });
    }, 120_000);

    test('managed: validate(tx) rejects TOCTOU stub edit, escaping symlink swap, and handles expectedBeforeHash === null', async () => {
      await withManagedFixture({}, async ({ id, root, stubAbs }) => {
        const canonicalSnap = (await engine.readPageSnapshot(CANONICAL_SLUG, { sourceId: id }))!;
        const stubSnap = (await engine.readPageSnapshot(STUB_SLUG, { sourceId: id }))!;
        const binding = (await getWorktreeBinding(engine, id))!;
        const [src] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id = $1', [id]);
        const buildRow = (): WriteRequest => ({
          id: randomUUID(),
          request_id: randomUUID(),
          principal: 'test:local',
          operation: 'submit_job',
          source_id: id,
          source_incarnation: src!.incarnation,
          slug: CANONICAL_SLUG,
          page_id: canonicalSnap.page.id,
          worktree_id: binding.worktree_id,
          topology_generation: binding.topology_generation,
          target_kind: 'page',
          state: 'running',
          authority: {
            version: 1,
            principal: 'test:local',
            remote: false,
            sourceId: id,
            sourceIncarnation: src!.incarnation,
            operations: ['submit_job'],
            slugPrefixes: null,
          } as unknown as WriteRequest['authority'],
          intent: {
            kind: 'managed_maintenance_phantom_merge',
            expected_revision: canonicalSnap.revision,
            content: serializePageToMarkdown(canonicalSnap.page, canonicalSnap.tags),
            phantom_slug: STUB_SLUG,
            phantom_page_id: stubSnap.page.id,
            phantom_revision: stubSnap.revision,
            row_map: [[1, 1]],
          },
          caller_intent: null,
          execution_token: randomUUID(),
          created_at: new Date(),
          updated_at: new Date(),
        } as unknown as WriteRequest);

        const cfg = { engine: engine.kind, embedding_disabled: true } as never;
        const origBytes = readFileSync(stubAbs, 'utf-8');
        const outsideDir = mkdtempSync(join(tmpdir(), 'gbrain-13020-managed-out-'));
        try {
          // 1. TOCTOU edit between preparePhantomMerge and validate(tx) -> file_database_drift.
          const prepEdit = await preparePhantomMerge(engine, buildRow(), cfg);
          writeFileSync(stubAbs, `${origBytes}\nLocal edit after prepare.\n`);
          let editErr: unknown;
          try { await engine.transaction(tx => prepEdit.validate!(tx)); } catch (err) { editErr = err; }
          expect(editErr).toBeInstanceOf(OperationError);
          expect((editErr as OperationError).code).toBe('source_changed');
          expect((editErr as OperationError).detail).toBe('file_database_drift');

          // Restore original stub bytes for next sub-case.
          writeFileSync(stubAbs, origBytes);

          // 2. TOCTOU symlink escape between preparePhantomMerge and validate(tx) -> path_escapes_source_root.
          const prepSym = await preparePhantomMerge(engine, buildRow(), cfg);
          const outsideFile = join(outsideDir, 'outside.md');
          writeFileSync(outsideFile, origBytes);
          rmSync(stubAbs);
          symlinkSync(outsideFile, stubAbs);
          let symErr: unknown;
          try { await engine.transaction(tx => prepSym.validate!(tx)); } catch (err) { symErr = err; }
          expect(symErr).toBeInstanceOf(OperationError);
          expect((symErr as OperationError).code).toBe('source_changed');
          expect((symErr as OperationError).detail).toBe('path_escapes_source_root');

          // 3. reverifyManagedPhantomFile handles expectedBeforeHash === null cleanly.
          const absentPath = join(root, 'withheld-stub.md');
          expect(() => reverifyManagedPhantomFile(
            { path: absentPath, root, content: null, expectedBeforeHash: null },
            id,
            'withheld-stub',
          )).not.toThrow();
          writeFileSync(absentPath, 'unexpected file appeared\n');
          let appearErr: unknown;
          try {
            reverifyManagedPhantomFile(
              { path: absentPath, root, content: null, expectedBeforeHash: null },
              id,
              'withheld-stub',
            );
          } catch (err) { appearErr = err; }
          expect(appearErr).toBeInstanceOf(OperationError);
          expect((appearErr as OperationError).code).toBe('source_changed');
          expect((appearErr as OperationError).detail).toBe('file_database_drift');
        } finally {
          rmSync(outsideDir, { recursive: true, force: true });
        }
      });
    }, 120_000);

    test('managed: recovers on next cycle after post-admission stub deletion is restored without DB revision change', async () => {
      await withManagedFixture({}, async ({ id, root, home, audit, stubAbs, canonicalAbs }) => {
        const origStub = readFileSync(stubAbs, 'utf-8');
        // Delete stub ONLY after pre-admission passes (during preparePhantomMerge) to trigger a terminal conflict receipt.
        const origRead = engine.readPageSnapshot;
        let deletedOnce = false;
        engine.readPageSnapshot = (async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
          if (!deletedOnce && slug === STUB_SLUG && new Error().stack?.includes('preparePhantomMerge')) {
            deletedOnce = true;
            rmSync(stubAbs);
          }
          return origRead.call(this, slug, opts);
        }) as BrainEngine['readPageSnapshot'];
        let first: Awaited<ReturnType<typeof runExtractFacts>>;
        try {
          first = await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: audit }, () =>
            runExtractFacts(engine, { sourceId: id, brainDir: root }),
          );
        } finally {
          delete (engine as { readPageSnapshot?: unknown }).readPageSnapshot;
        }
        expect(deletedOnce).toBe(true);
        expect(first.phantomsRedirected).toBe(0);
        expect(first.phantomsSkippedDrift).toBe(1);

        // User restores the exact stub file on disk WITHOUT changing any DB revisions.
        writeFileSync(stubAbs, origStub);
        const second = await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: audit }, () =>
          runExtractFacts(engine, { sourceId: id, brainDir: root }),
        );
        expect(second.phantomsRedirected).toBe(1);
        expect(second.warnings).toEqual([]);
        expect(existsSync(stubAbs)).toBe(false);
        expect(readFileSync(canonicalAbs, 'utf-8')).toContain(CLAIM);
      });
    }, 120_000);
  });
}
