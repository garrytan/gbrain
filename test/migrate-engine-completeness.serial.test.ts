/**
 * #4350 — `gbrain migrate` must carry the WHOLE brain, not just pages.
 *
 * Pre-fix, the engine migration copied pages/chunks/tags/timeline/links/
 * sources plus exactly three config keys. Everything else was silently
 * dropped: the facts table (hot memory — `recall` came back empty on the
 * new engine) and every other config row (`sync.repo_path` among them, so
 * the first `sync` on the new engine had to be re-pointed by hand).
 *
 * Pinned here:
 *  1. Facts migrate verbatim: ids, supersession chains (`superseded_by`
 *     self-FK where an OLD row points at a NEWER id), embeddings, and the
 *     id sequence (a post-migration insert must not collide).
 *  2. ALL config rows migrate except the explicit engine-local denylist
 *     (`version` = the target's own schema ledger; the physical-column
 *     registry keys) — and the denylist is skipped loudly, not silently.
 *  3. The run prints a per-table copied-count summary so any omission is
 *     visible instead of silent.
 */

import { describe, test, expect, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  runMigrateEngine,
  copyMigrationFacts,
  copyMigrationConfig,
  MIGRATE_CONFIG_ENGINE_LOCAL_KEYS,
} from '../src/commands/migrate-engine.ts';
import { loadConfigFileOnly, saveConfig } from '../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runEmbedCore } from '../src/commands/embed.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { readContentChunksEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { holdPageEmbedding } from '../src/core/page-embedding-budget.ts';
import { dropKeptPages } from '../src/core/persistence/kept-pages.ts';
import { repairTableRules } from '../src/core/table-rules.ts';
import { migrate, onTarget, source as from, useTwoBrains } from './helpers/migrate-two-brains.ts';

describe('runMigrateEngine — facts + config completeness (#4350)', () => {
  afterEach(() => {
    _resetCliExitVerdictForTests();
  });

  test('facts (chains, embeddings, sequence) and non-engine-local config rows arrive on the target', async () => {
    const gbrainHome = mkdtempSync(join(tmpdir(), 'gbrain-migrate-home-'));
    const targetDbPath = join(mkdtempSync(join(tmpdir(), 'gbrain-migrate-target-')), 'brain.pglite');
    const prevGbrainHome = process.env.GBRAIN_HOME;
    const prevDatabaseUrl = process.env.DATABASE_URL;
    const prevGbrainDatabaseUrl = process.env.GBRAIN_DATABASE_URL;
    const prevExitCode = process.exitCode;
    const originalLog = console.log;

    let source: PGLiteEngine | null = null;
    let target: PGLiteEngine | null = null;

    try {
      // #427-style hermeticity: no live DATABASE_URL must leak into config
      // engine inference.
      delete process.env.DATABASE_URL;
      delete process.env.GBRAIN_DATABASE_URL;
      process.env.GBRAIN_HOME = gbrainHome;
      saveConfig({ engine: 'postgres', database_url: 'postgresql://unused/guard-only' });

      source = new PGLiteEngine();
      await source.connect({});
      await source.initSchema();
      await source.putPage('a-page', {
        type: 'note', title: 'A', compiled_truth: 'body', timeline: '', frontmatter: {},
      });

      // f1 → superseded by f3 (supersession sets the OLD row's superseded_by
      // to the NEW, HIGHER id — the exact ordering an id-ordered naive copy
      // would trip over on the self-FK). f2 carries an embedding.
      const f1 = await source.insertFact(
        { fact: 'user prefers dark mode', kind: 'preference', source: 'cli:think' },
        { source_id: 'default' },
      );
      const dim = parseInt((await source.getConfig('embedding_dimensions')) ?? '1536', 10);
      const emb = new Float32Array(dim);
      emb[0] = 0.5;
      emb[1] = -0.25;
      const f2 = await source.insertFact(
        { fact: 'user is based in lisbon', source: 'mcp:extract_facts', embedding: emb },
        { source_id: 'default' },
      );
      const f3 = await source.insertFact(
        { fact: 'user prefers light mode', kind: 'preference', source: 'cli:think' },
        { source_id: 'default', supersedeId: f1.id },
      );

      // Config rows the pre-fix allowlist dropped...
      await source.setConfig('sync.repo_path', '/tmp/example-vault');
      await source.setConfig('search.mode', 'tokenmax');
      // ...and engine-local rows that must NOT follow the data:
      // `version` is the schema-migration ledger — the target's own
      // initSchema owns it; a stale source value must not clobber it.
      await source.setConfig('version', '1');
      await source.setConfig('embedding_columns', '{"voyage": {"model": "voyage-3"}}');

      // Rows an earlier repair of a main table set aside live outside the schema the copy lists.
      await source.executeRaw('ALTER TABLE takes DROP CONSTRAINT takes_page_id_fkey');
      await source.executeRaw("INSERT INTO takes (page_id, row_num, claim, kind, holder) VALUES (999999, 1, 'Page is gone', 'take', 'world')");
      expect((await repairTableRules(source, 'takes')).set_aside).toEqual({ missing_parent: 1 });
      await source.executeRaw("UPDATE pages SET id = 4711 WHERE slug = 'a-page'");
      await source.executeRaw(`INSERT INTO gbrain_repair.set_aside (table_name, why, row_data, source_ids, page_ids) VALUES ('timeline_entries', 'taken_out_of_page', '{"page_id": 4711, "summary": "Price agreed"}', '{default}', '{4711}')`);
      await source.executeRaw("INSERT INTO kept_pages (id, source_id, slug, page_id, deleted_at) VALUES (30, 'default', 'gone-page', 4712, now() - interval '1 day'), (31, 'default', 'gone-page', 4712, now())");
      await source.executeRaw(`INSERT INTO gbrain_repair.set_aside (table_name, why, row_data, source_ids, page_ids) VALUES ('timeline_entries', 'taken_out_of_page', '{"page_id": 4712, "summary": "Launch moved"}', '{default}', '{4712}')`);

      const logLines: string[] = [];
      console.log = (...args: unknown[]) => { logLines.push(args.join(' ')); };
      try {
        await runMigrateEngine(source, ['--to', 'pglite', '--path', targetDbPath]);
      } finally {
        console.log = originalLog;
      }
      expect(currentExitCode()).toBe(0);

      target = new PGLiteEngine();
      await target.connect({ database_path: targetDbPath });

      // 1. All three facts arrived, ids preserved.
      const rows = await target.executeRaw<{
        id: number | string;
        fact: string;
        expired_at: unknown;
        superseded_by: number | string | null;
        has_embedding: boolean;
      }>(`SELECT id, fact, expired_at, superseded_by,
                 (embedding IS NOT NULL) AS has_embedding
            FROM facts ORDER BY id`);
      expect(rows.length).toBe(3);
      expect(rows.map(r => Number(r.id))).toEqual([f1.id, f2.id, f3.id]);

      // Supersession chain intact: f1 expired and pointing at f3.
      expect(rows[0].expired_at).not.toBeNull();
      expect(Number(rows[0].superseded_by)).toBe(f3.id);
      // Embedding survived the copy.
      expect(rows[1].has_embedding).toBe(true);

      // 2. The id sequence advanced past the copied rows: a fresh insert on
      //    the target must not collide with a migrated id.
      const post = await target.insertFact(
        { fact: 'post-migration insert', source: 'cli:test' },
        { source_id: 'default' },
      );
      expect(post.status).toBe('inserted');
      expect(post.id).toBeGreaterThan(f3.id);

      expect(await target.executeRaw("SELECT table_name, why, row_data->>'claim' AS claim FROM gbrain_repair.set_aside ORDER BY id")).toEqual([
        { table_name: 'takes', why: 'missing_parent', claim: 'Page is gone' }, ...Array(3).fill({ table_name: 'timeline_entries', why: 'taken_out_of_page', claim: null })]);
      const [copied] = await target.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'a-page'");
      expect(Number(copied!.id)).not.toBe(4711);
      expect((await target.executeRaw<{ pages: number[] }>('SELECT to_jsonb(page_ids) AS pages FROM gbrain_repair.set_aside ORDER BY id')).map(row => row.pages)).toEqual([[], [Number(copied!.id)], [-30], [-31]]);
      expect((await target.executeRaw<{ sources: string[] }>('SELECT to_jsonb(source_ids) AS sources FROM gbrain_repair.set_aside ORDER BY id')).map(row => row.sources)).toEqual([[], ['default'], ['default'], ['default']]);
      await dropKeptPages(target, 'default', { ids: [31] });
      expect((await target.executeRaw<{ page: number }>("SELECT (row_data->>'page_id')::int AS page FROM gbrain_repair.set_aside WHERE page_ids <> '{}'"))).toEqual([{ page: 4711 }, { page: 4712 }]);
      await dropKeptPages(target, 'default', { ids: [30] });
      expect(await target.executeRaw("SELECT 1 FROM gbrain_repair.set_aside WHERE row_data->>'page_id' = '4712'")).toEqual([]);
      expect(logLines.join('\n')).toContain('set-aside rows     3 (gbrain_repair.set_aside)');

      // 3. Config rows arrived...
      expect(await target.getConfig('sync.repo_path')).toBe('/tmp/example-vault');
      expect(await target.getConfig('search.mode')).toBe('tokenmax');
      // ...while engine-local keys did not: the target keeps its own schema
      // ledger position (set by its own initSchema, i.e. the latest version),
      // and the physical-column registry does not advertise columns the
      // target database doesn't have.
      const { LATEST_VERSION } = await import('../src/core/migrate.ts');
      expect(await target.getConfig('version')).toBe(String(LATEST_VERSION));
      expect(await target.getConfig('embedding_columns')).toBeNull();

      // 4. The per-table summary makes the copy auditable: facts, files and
      //    config counts are printed, so a future omission is visible.
      const summary = logLines.join('\n');
      expect(summary).toMatch(/facts\s+3/);
      expect(summary).toMatch(/files\s+0/);
      expect(summary).toMatch(/config rows\s+/);
    } finally {
      console.log = originalLog;
      if (source) await source.disconnect();
      if (target) await target.disconnect();
      _resetCliExitVerdictForTests();
      process.exitCode = prevExitCode ?? 0;
      if (prevGbrainHome !== undefined) process.env.GBRAIN_HOME = prevGbrainHome; else delete process.env.GBRAIN_HOME;
      if (prevDatabaseUrl !== undefined) process.env.DATABASE_URL = prevDatabaseUrl;
      if (prevGbrainDatabaseUrl !== undefined) process.env.GBRAIN_DATABASE_URL = prevGbrainDatabaseUrl;
      rmSync(gbrainHome, { recursive: true, force: true });
      rmSync(join(targetDbPath, '..'), { recursive: true, force: true });
    }
  }, 60000);
});

describe('runMigrateEngine — facts-only foreign target guard', () => {
  afterEach(() => {
    _resetCliExitVerdictForTests();
  });

  test('a facts-only target (zero pages, no manifest) refuses instead of wiping facts', async () => {
    const gbrainHome = mkdtempSync(join(tmpdir(), 'gbrain-migrate-home-'));
    const targetDbPath = join(mkdtempSync(join(tmpdir(), 'gbrain-migrate-target-')), 'brain.pglite');
    const prevGbrainHome = process.env.GBRAIN_HOME;
    const prevDatabaseUrl = process.env.DATABASE_URL;
    const prevGbrainDatabaseUrl = process.env.GBRAIN_DATABASE_URL;
    const prevExitCode = process.exitCode;
    const originalLog = console.log;
    const originalError = console.error;

    let source: PGLiteEngine | null = null;
    let target: PGLiteEngine | null = null;

    try {
      delete process.env.DATABASE_URL;
      delete process.env.GBRAIN_DATABASE_URL;
      process.env.GBRAIN_HOME = gbrainHome;
      saveConfig({ engine: 'postgres', database_url: 'postgresql://unused/guard-only' });

      // Target: a DB-only remember corpus — zero pages, one conversation
      // fact. The page_count-only guard can't see it, so pre-fix the
      // migration proceeded and copyMigrationFacts's DELETE FROM facts
      // destroyed the target's only copy (conversation facts have no
      // markdown fence to re-sync from).
      target = new PGLiteEngine();
      await target.connect({ database_path: targetDbPath });
      await target.initSchema();
      const kept = await target.insertFact(
        { fact: 'target-only conversation memory', kind: 'preference', source: 'cli:think' },
        { source_id: 'default' },
      );
      await target.disconnect();
      target = null;

      source = new PGLiteEngine();
      await source.connect({});
      await source.initSchema();
      await source.putPage('a-page', {
        type: 'note', title: 'A', compiled_truth: 'body', timeline: '', frontmatter: {},
      });
      await source.insertFact(
        { fact: 'source fact that must NOT replace target memory', source: 'cli:think' },
        { source_id: 'default' },
      );

      const errLines: string[] = [];
      console.log = () => {};
      console.error = (...args: unknown[]) => { errLines.push(args.join(' ')); };
      try {
        await runMigrateEngine(source, ['--to', 'pglite', '--path', targetDbPath]);
      } finally {
        console.log = originalLog;
        console.error = originalError;
      }

      // Refused with the same shape as the page guard: non-zero verdict +
      // the actionable overwrite/empty-brain message.
      expect(currentExitCode()).toBe(1);
      const stderr = errLines.join('\n');
      expect(stderr).toContain('not empty');
      expect(stderr).toContain('facts');
      expect(stderr).toContain('--force');

      // The destructive delete never ran: the target's memory survives
      // verbatim and nothing from the source landed.
      target = new PGLiteEngine();
      await target.connect({ database_path: targetDbPath });
      const facts = await target.executeRaw<{ id: number | string; fact: string }>(
        'SELECT id, fact FROM facts ORDER BY id',
      );
      expect(facts.length).toBe(1);
      expect(Number(facts[0].id)).toBe(kept.id);
      expect(facts[0].fact).toBe('target-only conversation memory');
      const pages = await target.executeRaw<{ n: number | string }>('SELECT COUNT(*) AS n FROM pages');
      expect(Number(pages[0].n)).toBe(0);
    } finally {
      console.log = originalLog;
      console.error = originalError;
      if (source) await source.disconnect();
      if (target) await target.disconnect();
      _resetCliExitVerdictForTests();
      process.exitCode = prevExitCode ?? 0;
      if (prevGbrainHome !== undefined) process.env.GBRAIN_HOME = prevGbrainHome; else delete process.env.GBRAIN_HOME;
      if (prevDatabaseUrl !== undefined) process.env.DATABASE_URL = prevDatabaseUrl;
      if (prevGbrainDatabaseUrl !== undefined) process.env.GBRAIN_DATABASE_URL = prevGbrainDatabaseUrl;
      rmSync(gbrainHome, { recursive: true, force: true });
      rmSync(join(targetDbPath, '..'), { recursive: true, force: true });
    }
  }, 60000);
});

describe('runMigrateEngine — files-only foreign target guard & files copy failure (#13091)', () => {
  afterEach(() => {
    _resetCliExitVerdictForTests();
  });

  test('a files-only foreign target (zero pages, zero facts, no manifest) refuses instead of wiping files', async () => {
    const gbrainHome = mkdtempSync(join(tmpdir(), 'gbrain-migrate-files-guard-home-'));
    const targetDbPath = join(mkdtempSync(join(tmpdir(), 'gbrain-migrate-files-guard-target-')), 'brain.pglite');
    const prevGbrainHome = process.env.GBRAIN_HOME;
    const prevDatabaseUrl = process.env.DATABASE_URL;
    const prevGbrainDatabaseUrl = process.env.GBRAIN_DATABASE_URL;
    const prevExitCode = process.exitCode;
    const originalLog = console.log;
    const originalError = console.error;
    let source: PGLiteEngine | null = null;
    let target: PGLiteEngine | null = null;
    try {
      delete process.env.DATABASE_URL;
      delete process.env.GBRAIN_DATABASE_URL;
      process.env.GBRAIN_HOME = gbrainHome;
      saveConfig({ engine: 'postgres', database_url: 'postgresql://unused/guard-only' });

      target = new PGLiteEngine();
      await target.connect({ database_path: targetDbPath });
      await target.initSchema();
      await target.upsertFile({
        source_id: 'default', page_slug: null, filename: 'keep.pdf',
        storage_path: 'unsorted/keep.pdf', mime_type: 'application/pdf', size_bytes: 2048, content_hash: 'sha256:keep', metadata: {},
      });
      await target.disconnect();
      target = null;

      source = new PGLiteEngine();
      await source.connect({});
      await source.initSchema();
      await source.putPage('a-page', { type: 'note', title: 'A', compiled_truth: 'body', timeline: '', frontmatter: {} });

      const errLines: string[] = [];
      console.log = () => {};
      console.error = (...args: unknown[]) => { errLines.push(args.join(' ')); };
      try {
        await runMigrateEngine(source, ['--to', 'pglite', '--path', targetDbPath]);
      } finally {
        console.log = originalLog;
        console.error = originalError;
      }

      expect(currentExitCode()).toBe(1);
      const stderr = errLines.join('\n');
      expect(stderr).toContain('not empty');
      expect(stderr).toContain('files');
      expect(stderr).toContain('--force');

      target = new PGLiteEngine();
      await target.connect({ database_path: targetDbPath });
      const files = await target.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY id');
      expect(files).toEqual([{ storage_path: 'unsorted/keep.pdf' }]);
    } finally {
      console.log = originalLog;
      console.error = originalError;
      if (source) await source.disconnect();
      if (target) await target.disconnect();
      _resetCliExitVerdictForTests();
      process.exitCode = prevExitCode ?? 0;
      if (prevGbrainHome !== undefined) process.env.GBRAIN_HOME = prevGbrainHome; else delete process.env.GBRAIN_HOME;
      if (prevDatabaseUrl !== undefined) process.env.DATABASE_URL = prevDatabaseUrl;
      if (prevGbrainDatabaseUrl !== undefined) process.env.GBRAIN_DATABASE_URL = prevGbrainDatabaseUrl;
      rmSync(gbrainHome, { recursive: true, force: true });
      rmSync(join(targetDbPath, '..'), { recursive: true, force: true });
    }
  }, 60000);

  test('PGLite -> PGLite copies files, refuses config flip on simulated files failure with dedicated heading, and resumes cleanly', async () => {
    const gbrainHome = mkdtempSync(join(tmpdir(), 'gbrain-migrate-files-home-'));
    const targetDbPath = join(mkdtempSync(join(tmpdir(), 'gbrain-migrate-files-target-')), 'brain.pglite');
    const prevGbrainHome = process.env.GBRAIN_HOME;
    const prevDatabaseUrl = process.env.DATABASE_URL;
    const prevGbrainDatabaseUrl = process.env.GBRAIN_DATABASE_URL;
    const prevExitCode = process.exitCode;
    const originalLog = console.log;
    const originalError = console.error;
    const originalWarn = console.warn;
    let source: PGLiteEngine | null = null;
    let target: PGLiteEngine | null = null;
    try {
      delete process.env.DATABASE_URL;
      delete process.env.GBRAIN_DATABASE_URL;
      process.env.GBRAIN_HOME = gbrainHome;
      saveConfig({ engine: 'postgres', database_url: 'postgresql://unused/guard-only' });

      source = new PGLiteEngine();
      await source.connect({});
      await source.initSchema();
      await source.putPage('docs/spec', { type: 'note', title: 'Spec', compiled_truth: 'body', timeline: '', frontmatter: {} });
      const srcPage = (await source.getPage('docs/spec'))!;
      await source.upsertFile({
        source_id: 'default', page_slug: 'docs/spec', page_id: srcPage.id, filename: 'good.png',
        storage_path: 'docs/spec/good.png', mime_type: 'image/png', size_bytes: 128, content_hash: 'sha256:good', metadata: { ok: true },
      });
      await source.upsertFile({
        source_id: 'default', page_slug: 'docs/spec', page_id: srcPage.id, filename: 'blocked.bin',
        storage_path: 'docs/spec/blocked.bin', mime_type: 'application/octet-stream', size_bytes: 256, content_hash: 'sha256:bad', metadata: {},
      });

      // Pre-initialize target with a CHECK constraint refusing blocked.bin
      target = new PGLiteEngine();
      await target.connect({ database_path: targetDbPath });
      await target.initSchema();
      await target.executeRaw("ALTER TABLE files ADD CONSTRAINT reject_blocked_file CHECK (filename <> 'blocked.bin')");
      await target.disconnect();
      target = null;

      const logs: string[] = [];
      const errs: string[] = [];
      const warns: string[] = [];
      console.log = (...a: unknown[]) => logs.push(a.join(' '));
      console.error = (...a: unknown[]) => errs.push(a.join(' '));
      console.warn = (...a: unknown[]) => warns.push(a.join(' '));
      try {
        await runMigrateEngine(source, ['--to', 'pglite', '--path', targetDbPath]);
      } finally {
        console.log = originalLog;
        console.error = originalError;
        console.warn = originalWarn;
      }

      expect(currentExitCode()).toBe(1);
      expect(errs.join('\n')).toContain('1 file row(s) FAILED to copy:');
      expect(errs.join('\n')).not.toContain('open-loop row(s) FAILED to copy');
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(logs.join('\n')).toMatch(/files\s+1 \(1 FAILED\)/);
      expect(warns.join('\n')).toContain('WARN files: 1 (source had 2)');

      // Drop constraint and resume without --force
      target = new PGLiteEngine();
      await target.connect({ database_path: targetDbPath });
      await target.executeRaw('ALTER TABLE files DROP CONSTRAINT reject_blocked_file');
      await target.disconnect();
      target = null;

      _resetCliExitVerdictForTests();
      const resumeLogs: string[] = [];
      console.log = (...a: unknown[]) => resumeLogs.push(a.join(' '));
      try {
        await runMigrateEngine(source, ['--to', 'pglite', '--path', targetDbPath]);
      } finally {
        console.log = originalLog;
      }

      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      expect(resumeLogs.join('\n')).toMatch(/files\s+2/);
      expect(resumeLogs.join('\n')).toContain('ok  files: 2 (matches source)');

      target = new PGLiteEngine();
      await target.connect({ database_path: targetDbPath });
      const tgtPage = (await target.getPage('docs/spec'))!;
      const copied = await target.executeRaw<{ filename: string; page_id: number | null }>('SELECT filename, page_id FROM files ORDER BY id');
      expect(copied).toEqual([
        { filename: 'good.png', page_id: tgtPage.id },
        { filename: 'blocked.bin', page_id: tgtPage.id },
      ]);
    } finally {
      console.log = originalLog;
      console.error = originalError;
      console.warn = originalWarn;
      if (source) await source.disconnect();
      if (target) await target.disconnect();
      _resetCliExitVerdictForTests();
      process.exitCode = prevExitCode ?? 0;
      if (prevGbrainHome !== undefined) process.env.GBRAIN_HOME = prevGbrainHome; else delete process.env.GBRAIN_HOME;
      if (prevDatabaseUrl !== undefined) process.env.DATABASE_URL = prevDatabaseUrl;
      if (prevGbrainDatabaseUrl !== undefined) process.env.GBRAIN_DATABASE_URL = prevGbrainDatabaseUrl;
      rmSync(gbrainHome, { recursive: true, force: true });
      rmSync(join(targetDbPath, '..'), { recursive: true, force: true });
    }
  }, 60000);
});

describe('copyMigrationFacts — convergence and schema tolerance (#4350)', () => {
  test('re-copy converges the target to source truth and an older source schema (missing columns) still copies', async () => {
    let source: PGLiteEngine | null = null;
    let target: PGLiteEngine | null = null;
    try {
      source = new PGLiteEngine();
      await source.connect({});
      await source.initSchema();
      target = new PGLiteEngine();
      await target.connect({});
      await target.initSchema();

      // Simulate a source brain whose schema predates newer fact columns:
      // the copy must intersect on the columns both sides actually have.
      await source.executeRaw('ALTER TABLE facts DROP COLUMN event_type');

      await source.insertFact({ fact: 'alpha', source: 'cli:think' }, { source_id: 'default' });
      await source.insertFact({ fact: 'beta', source: 'cli:think' }, { source_id: 'default' });

      // A stale row on the target (e.g. left by a prior partial run whose
      // source has since changed) must not survive the re-copy.
      await target.insertFact({ fact: 'stale leftover', source: 'cli:think' }, { source_id: 'default' });

      const first = await copyMigrationFacts(source, target);
      expect(first.copied).toBe(2);
      expect(first.failed.length).toBe(0);

      const factsOnTarget = async () => (await target!.executeRaw<{ fact: string }>(
        'SELECT fact FROM facts ORDER BY id',
      )).map(r => r.fact);
      expect(await factsOnTarget()).toEqual(['alpha', 'beta']);

      // Idempotent: running the copy again converges to the same state.
      const second = await copyMigrationFacts(source, target);
      expect(second.copied).toBe(2);
      expect(await factsOnTarget()).toEqual(['alpha', 'beta']);
    } finally {
      if (source) await source.disconnect();
      if (target) await target.disconnect();
    }
  }, 60000);
});

describe('copyMigrationConfig — copy-all with an explicit engine-local denylist (#4350)', () => {
  test('every row copies except denylisted keys, which are reported as skipped', async () => {
    const sourceRows = [
      { key: 'embedding_columns', value: '{}' },
      { key: 'engine', value: 'pglite' },
      { key: 'search.mode', value: 'balanced' },
      { key: 'search_embedding_column', value: 'embedding_voyage' },
      { key: 'sync.repo_path', value: '/tmp/vault' },
      { key: 'version', value: '99' },
    ];
    const source = {
      executeRaw: async () => sourceRows,
    } as unknown as BrainEngine;
    const writes: Array<[string, string]> = [];
    const target = {
      setConfig: async (key: string, value: string) => { writes.push([key, value]); },
    } as unknown as BrainEngine;

    const result = await copyMigrationConfig(source, target);
    expect(result.copied).toBe(2);
    expect([...result.skipped].sort()).toEqual(['embedding_columns', 'engine', 'search_embedding_column', 'version']);
    expect(writes).toEqual([
      ['search.mode', 'balanced'],
      ['sync.repo_path', '/tmp/vault'],
    ]);
    // Every skipped key must come from the exported denylist — nothing is
    // dropped that isn't explicitly declared engine-local.
    for (const key of result.skipped) {
      expect(MIGRATE_CONFIG_ENGINE_LOCAL_KEYS.has(key)).toBe(true);
    }
  });
});

describe("what waits for the user's yes still waits after the move", () => {
  useTwoBrains();
  afterEach(() => { __setEmbedTransportForTests(null); resetGateway(); });

  test('a page he said no to is not embedded on the target, and every embedding budget row arrives as it was', async () => {
    const model = 'openai:text-embedding-3-large', dims = (await readContentChunksEmbeddingDim(from)).dims!;
    const sent: string[] = [];
    configureGateway({ embedding_model: model, embedding_dimensions: dims, env: { ...process.env, OPENAI_API_KEY: 'sk-test-fake' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
      sent.push(...values);
      return { embeddings: values.map(() => new Array(dims).fill(0.001)), usage: { tokens: values.length * 4 } };
    }) as never);
    await from.setConfig('pricing.overrides', JSON.stringify({ [model]: 500 }));
    for (const [slug, lines] of [['chats/work', 800], ['chats/journal', 120], ['chats/capped', 20]] as const) {
      const text = Array.from({ length: lines }, (_, i) => `In ${slug} alice-example told bob-example about item number ${i}.`).join(' ');
      await importFromContent(from, slug, `---\ntype: note\ntitle: ${slug}\ntranscript_archive:\n  embedding_hold: archive_backfill\n---\n\n${text}`, { noEmbed: true });
      await holdPageEmbedding(from, (await from.getPage(slug))!.id, 'archive_backfill');
    }
    await from.executeRaw("UPDATE page_embedding_budget b SET state = 'capped', reason = 'cap_reached', spent_usd = 1.25, cap_usd = 2, unpriced_calls = 3 FROM pages p WHERE p.id = b.page_id AND p.slug = 'chats/capped'");
    const stale = (engine: BrainEngine) => runEmbedCore(engine, { stale: true, quiet: true });
    const rows = (engine: BrainEngine) => engine.executeRaw('SELECT p.slug, b.state, b.reason, b.embedding_signature, b.spent_usd, b.reserved_usd, b.reserved_at, b.unpriced_calls, b.cap_usd, b.updated_at::text AS updated_at FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id ORDER BY 1');
    await stale(from);
    await runEmbedCore(from, { slugs: ['chats/work'], quiet: true, approvedPageCapUsd: 100 });
    await stale(from);
    const before = await rows(from);
    expect(before).toMatchObject([{ slug: 'chats/capped', state: 'capped' }, { slug: 'chats/journal', state: 'held' }, { slug: 'chats/work', state: 'open' }]);

    await migrate();
    sent.length = 0;
    const arrived = await onTarget(async target => {
      const found = await rows(target);
      await stale(target);
      await stale(target);
      return found;
    });
    expect(sent.map(text => text.slice(0, 16))).toEqual([]);
    expect(arrived).toEqual(before);
  }, 180_000);
});
