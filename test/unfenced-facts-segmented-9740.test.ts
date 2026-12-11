/**
 * #9740: extract_facts fence step materializes segmented pages via wholeBodySnapshot() in
 * planPageFence, fenceDatabaseOnlyPage, unmanaged fenceFilePage, and auditUnadoptableFacts,
 * while respecting the 24 MiB ceiling.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PAGE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { auditUnadoptableFacts, fenceUnfencedFacts, planUnfencedFacts } from '../src/core/facts/unfenced-facts.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { fenceTrustMarker } from '../src/core/eligibility/fence-overlay.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const CLAIM = 'Alice Example relocated to Porto';

for (const backend of testBackends()) describe(`unfenced-facts segmented pages (${backend}, #9740)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let workDir: string;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'gbrain-unfenced-seg-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }, 180_000);

  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await close?.();
    rmSync(workDir, { recursive: true, force: true });
  }, 180_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw('DELETE FROM pages');
    _resetWriteThroughCacheForTest();
  });

  test('database-only segmented page fences cleanly and respects 24 MiB ceiling (including auditUnadoptableFacts)', async () => {
    const dbOnlyDir = join(workDir, `dbonly-${backend}-${Date.now()}`);
    mkdirSync(join(dbOnlyDir, 'people'), { recursive: true });
    writeFileSync(join(dbOnlyDir, 'people/alice-example.md'), '---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n\nSegmented bio.', 'utf-8');
    writeFileSync(join(dbOnlyDir, 'people/giant-example.md'), '---\ntitle: Giant Example\ntype: person\n---\n# Giant Example\n\nOversized bio.', 'utf-8');
    await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [dbOnlyDir]);
    await engine.setConfig('sync.write_through', 'false');
    _resetWriteThroughCacheForTest();
    await createSegmentedPage(engine, {
      slug: 'people/alice-example',
      truth: '# Alice Example\n\nSegmented bio.',
      meta: { type: 'person', title: 'Alice Example', source_path: 'people/alice-example.md' },
    });
    const big = await createSegmentedPage(engine, {
      slug: 'people/giant-example',
      truth: '# Giant Example\n\nOversized bio.',
      meta: { type: 'person', title: 'Giant Example', source_path: 'people/giant-example.md' },
    });
    await engine.executeRaw('UPDATE pages SET body_bytes = $1 WHERE id = $2', [PAGE_MAX_BYTES + 1024, big.id]);

    await engine.insertFact({ fact: CLAIM, kind: 'fact', entity_slug: 'people/alice-example', source: 'mcp:remember', visibility: 'world' }, { source_id: 'default' });
    await engine.insertFact({ fact: 'Giant Example speaks Esperanto', kind: 'fact', entity_slug: 'people/giant-example', source: 'mcp:remember', visibility: 'world' }, { source_id: 'default' });

    const plan = await planUnfencedFacts(engine, { sourceId: 'default' });
    const audited = await auditUnadoptableFacts(engine, plan);
    expect(audited.complete).toBe(true);

    const outcome = await fenceUnfencedFacts(engine, plan);
    expect(outcome.fenced).toBe(1);
    expect(outcome.fenced_slugs).toEqual(['people/alice-example']);
    expect(outcome.failed_pages.some(f => f.includes('people/giant-example') && f.includes('page_body_segmented'))).toBe(true);
    expect(outcome.write_errors).toBe(0);

    const [row] = await engine.executeRaw<{ row_num: number | null }>('SELECT row_num FROM facts WHERE entity_slug = $1', ['people/alice-example']);
    expect(row?.row_num).toBe(1);

    // Second run changes nothing for alice-example.
    const plan2 = await planUnfencedFacts(engine, { sourceId: 'default' });
    expect(plan2.groups.has('default\0people/alice-example')).toBe(false);
  }, 60_000);

  test('unmanaged file-backed segmented page fences DB + disk file when fresh and reports drift when file differs', async () => {
    const repoDir = join(workDir, `unmanaged-${backend}-${Date.now()}`);
    mkdirSync(join(repoDir, 'people'), { recursive: true });
    const truth = '# Alice Example\n\nSegmented file bio.';
    const fileContent = `---\ntitle: Alice Example\ntype: person\n---\n${truth}\n`;
    const filePath = join(repoDir, 'people/alice-example.md');
    writeFileSync(filePath, fileContent, 'utf-8');

    await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [repoDir]);
    await engine.setConfig('sync.write_through', 'true');
    _resetWriteThroughCacheForTest();
    const seg = await createSegmentedPage(engine, {
      slug: 'people/alice-example',
      truth,
      meta: {
        type: 'person', title: 'Alice Example (DB)', page_kind: 'code',
        frontmatter: { private: true, owner_tag: 'db-preserved' },
        source_path: 'people/alice-example.md',
        source_kind: 'git', source_uri: 'https://example.com/alice', ingested_via: 'sync-importer',
        content_author: 'alice-author',
      },
    });
    const fixedIngestedAt = '2025-01-15T12:00:00.000Z';
    await setRowTier(engine, { table: 'pages', id: seg.id, sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' });
    await engine.executeRaw(
      "UPDATE pages SET ingested_at = $2::timestamptz, content_author = 'alice-author', page_kind = 'code' WHERE id = $1",
      [seg.id, fixedIngestedAt],
    );
    const inserted = await engine.insertFact({ fact: CLAIM, kind: 'fact', entity_slug: 'people/alice-example', source: 'mcp:remember', visibility: 'world' }, { source_id: 'default' });
    await setRowTier(engine, { table: 'facts', id: Number(inserted.id), sourceId: 'default', tier: 'external_untrusted' });

    const plan = await planUnfencedFacts(engine, { sourceId: 'default' });
    const outcome = await fenceUnfencedFacts(engine, plan);
    expect(outcome.fenced).toBe(1);
    expect(outcome.failed_pages).toEqual([]);
    expect(readFileSync(filePath, 'utf-8')).toContain(CLAIM);
    // DB-side privacy/frontmatter, title, ingest provenance, and page_kind must be preserved;
    // content_author must NOT be re-declared on maintenance-modified text (GST-4056).
    const after = await engine.getPage('people/alice-example', { sourceId: 'default' });
    expect(after?.title).toBe('Alice Example (DB)');
    expect(after?.frontmatter?.private).toBe(true);
    expect(after?.frontmatter?.owner_tag).toBe('db-preserved');
    const [metaAfter] = await engine.executeRaw<{ page_kind: string; content_author: string | null; content_author_hash: string | null; source_kind: string | null; source_uri: string | null; ingested_via: string | null; ingested_iso: string }>(
      `SELECT page_kind, content_author, content_author_hash, source_kind, source_uri, ingested_via, to_char(ingested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ingested_iso FROM pages WHERE id = $1`,
      [seg.id],
    );
    expect(metaAfter).toEqual({
      page_kind: 'code',
      content_author: null,
      content_author_hash: null,
      source_kind: 'git',
      source_uri: 'https://example.com/alice',
      ingested_via: 'sync-importer',
      ingested_iso: fixedIngestedAt,
    });
    // Newly fenced external_untrusted fact must be demoted in chunks (never elevated to page's user_confirmed tier).
    const chunks = await engine.getChunks('people/alice-example', { sourceId: 'default' });
    const claimChunk = chunks.find(c => c.chunk_text.includes(CLAIM));
    expect(claimChunk).toBeDefined();
    expect(claimChunk!.chunk_text.startsWith(fenceTrustMarker('external_untrusted'))).toBe(true);

    // Introduce file drift -> second unfenced fact reports drift instead of overwriting disk.
    writeFileSync(filePath, readFileSync(filePath, 'utf-8') + '\nLocal unindexed edit.\n', 'utf-8');
    await engine.insertFact({ fact: 'Alice Example cycles daily', kind: 'fact', entity_slug: 'people/alice-example', source: 'mcp:remember', visibility: 'world' }, { source_id: 'default' });
    const plan2 = await planUnfencedFacts(engine, { sourceId: 'default' });
    const outcome2 = await fenceUnfencedFacts(engine, plan2);
    expect(outcome2.fenced).toBe(0);
    expect(outcome2.failed_pages.length).toBe(1);
    expect(outcome2.failed_pages[0]).toContain('people/alice-example');
  }, 60_000);
});

describe('managed segmented page fencing (#9740)', () => {
  test('managed brain fences unfenced fact on segmented entity page with 0 failed_pages', () => managedBrain(async ({ engine }) => {
    const plan = await planUnfencedFacts(engine, { sourceId: 'default' });
    const outcome = await fenceUnfencedFacts(engine, plan);
    expect(outcome.fenced).toBe(1);
    expect(outcome.failed_pages).toEqual([]);
    const [row] = await engine.executeRaw<{ row_num: number | null }>('SELECT row_num FROM facts WHERE entity_slug = $1', ['people/alice-example']);
    expect(row?.row_num).toBe(1);
  }, {
    setup: async ({ engine, root }) => {
      writeFileSync(join(root, '.gitignore'), '\n');
      durableGitRepo(root, ['.gitignore']);
      await createSegmentedPage(engine, {
        slug: 'people/alice-example',
        truth: '# Alice Example\n\nManaged segmented bio.\n',
        meta: { type: 'person', title: 'Alice Example' },
      });
      await engine.insertFact({ fact: CLAIM, kind: 'fact', entity_slug: 'people/alice-example', source: 'mcp:remember', visibility: 'world' }, { source_id: 'default' });
    },
  }), 120_000);
});
