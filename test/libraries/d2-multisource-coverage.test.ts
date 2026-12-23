/**
 * Demo D2 & Clarification #2: Multi-source retrieval (personal + newspapers + wiki) on
 * CORE_OPS/STARTER_OPS visible MCP wire channel, date-window follow-up narrowing,
 * anti-substitution across snapshot refresh, all 4 coverage states + formal degraded
 * failure, cold HTTP 206 cit:v1 reopen, and recall max_chars parity.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { withEnv } from '../helpers/with-env.ts';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { CORE_OPS, STARTER_OPS } from '../../src/mcp/surface.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { leanRetrievalMeta } from '../../src/core/lean-meta.ts';
import { formatLibraryEvidenceBlock } from '../../src/core/libraries/render.ts';
import { boundRecallChars } from '../../src/core/ops/qm-memory.ts';
import {
  attachLibraryHost,
  evictLibraryCacheHost,
  indexLibraryHost,
  reopenCitationHost,
  resolveLibraryCaller,
  searchLibrariesHost,
} from '../../src/libraries/runtime.ts';
import { openLibraryCatalog, readCatalogState, snapshotDbPath } from '../../src/libraries/catalog.ts';
import { resolveLibraryDir } from '../../src/libraries/fs-guard.ts';
import {
  buildSyntheticNewspaperCorpus,
  buildSyntheticWikiCorpus,
} from '../fixtures/libraries/synthetic-builders.ts';
import { CountingMockS3Storage } from '../fixtures/libraries/s3-mock-server.ts';

let sharedEngine: PGLiteEngine;
const tempDirs: string[] = [];

beforeAll(async () => {
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({});
  await sharedEngine.initSchema();
});

afterAll(async () => {
  await sharedEngine.disconnect().catch(() => {});
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function freshBrain() {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-lib-d2-'));
  tempDirs.push(dir);
  return {
    engine: sharedEngine,
    dir,
    cleanup: async () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('D2: Multi-source grouped evidence, follow-up pinning, 4+1 coverage, cold HTTP 206 reopen', () => {
  test('STARTER_OPS exposes library_list and library_cite while CORE_OPS serves library_evidence on search/query/recall; leanRetrievalMeta preserves library_evidence', () => {
    expect(STARTER_OPS.has('library_list')).toBe(true);
    expect(STARTER_OPS.has('library_cite')).toBe(true);
    expect(CORE_OPS.has('search')).toBe(true);
    expect(CORE_OPS.has('query')).toBe(true);
    expect(CORE_OPS.has('recall')).toBe(true);

    const sampleBundle = { groups: [], items: [], coverage: [{ library_slug: 'x', state: 'missing_issue', message: 'gap', do_not_infer_silence: true }], pins: [] };
    const leaned = leanRetrievalMeta({ library_evidence: sampleBundle, timings: { total: 5 } });
    expect(leaned?.library_evidence).toEqual(sampleBundle);
  });

  test('multi-source query groups newspapers + wiki separately, narrows on April 19-20, and never silently substitutes pinned revision after refresh', async () => {
    const brain = await freshBrain();
    try {
      await withEnv({ GBRAIN_HOME: brain.dir }, async () => {
        // Seed a personal brain page
        await dispatchToolCall(
          brain.engine,
          'put_page',
          {
            slug: 'notes/earthquake-research',
            content: '---\ntype: note\ntitle: Earthquake Research Notes\n---\n# Earthquake Research Notes\n\nMy personal note comparing 1906 refugees in Golden Gate Park and relief committees.',
          },
          { remote: false, sourceId: 'default' },
        );

        const newsCorpus = buildSyntheticNewspaperCorpus({ librarySlug: 'sf-newspapers-1906' });
        const wikiCorpus = buildSyntheticWikiCorpus({ librarySlug: 'civic-wiki-1906' });
        const newsMock = new CountingMockS3Storage();
        newsMock.putObject('library.manifest.json', Buffer.from(JSON.stringify(newsCorpus.manifest)));
        for (const [k, b] of Object.entries(newsCorpus.objects)) newsMock.putObject(k, b);

        const wikiMock = new CountingMockS3Storage();
        wikiMock.putObject('library.manifest.json', Buffer.from(JSON.stringify(wikiCorpus.manifest)));
        for (const [k, b] of Object.entries(wikiCorpus.objects)) wikiMock.putObject(k, b);

        const newsLib = await attachLibraryHost(brain.engine, {
          librarySlug: 'sf-newspapers-1906',
          title: 'San Francisco 1906 Newspapers',
          adapterId: 'newspaper-ocr-v1',
          backend: 's3',
          bucketUri: 's3://synthetic-archive-sf',
        allowedPrefixes: ['*'],
          configuredBackupBucket: null,
          gbrainHome: brain.dir,
        });
        await attachLibraryHost(brain.engine, {
          librarySlug: 'civic-wiki-1906',
          title: 'Civic Encyclopedia 1906',
          adapterId: 'wiki-revision-v1',
          backend: 's3',
          bucketUri: 's3://synthetic-archive-wiki',
        allowedPrefixes: ['*'],
          configuredBackupBucket: null,
          gbrainHome: brain.dir,
        });
        await indexLibraryHost(brain.engine, { librarySlug: 'sf-newspapers-1906', storageOverride: newsMock, gbrainHome: brain.dir });
        await indexLibraryHost(brain.engine, { librarySlug: 'civic-wiki-1906', storageOverride: wikiMock, gbrainHome: brain.dir });

        // 1. Multi-source MCP query on CORE_OPS surface (simulates default Codex / Claude Code harness!)
        const mcpRes = await dispatchToolCall(
          brain.engine,
          'query',
          { query: 'refugees earthquake Golden Gate Park 1906' },
          { remote: true, transport: 'stdio', sourceId: 'default', allowedOps: CORE_OPS, surface: 'core', sessionId: 'sess-d2-1' },
        );
        expect(mcpRes.isError ?? false).toBe(false);
        const allText = mcpRes.content.map((c) => ('text' in c ? c.text : '')).join('\n');
        // Visible MCP content[] wire channel carries grouped library evidence even without _meta!
        expect(allText).toContain('[gbrain reference_library_evidence]');
        expect(allText).toContain('Contemporary newspaper reporting');
        expect(allText).toContain('Modern reference account');
        expect(allText).toContain('[gbrain-library-quote ');
        expect(allText).toContain('cit:v1:sf-newspapers-1906:');
        expect(allText).toContain('cit:v1:civic-wiki-1906:');

        // 2. Follow-up narrowing: "Actually, only April 19-20." -> declared missing_issue gap (never silent!)
        const caller = resolveLibraryCaller({ remote: false });
        const apr1920Gap = await searchLibrariesHost(brain.engine, {
          query: 'refugees relief',
          caller,
          gbrainHome: brain.dir,
          requestedSlugs: ['sf-newspapers-1906'],
          since: '1906-04-19',
          until: '1906-04-20',
          explicitScope: true,
        });
        expect(apr1920Gap.coverage.some((c) => c.state === 'missing_issue' && c.do_not_infer_silence === true)).toBe(true);

        // April 21 partial OCR window -> incomplete_ocr coverage notice + OCR caveat!
        const apr21 = await searchLibrariesHost(brain.engine, {
          query: 'water pipes Van Ness camp',
          caller,
          gbrainHome: brain.dir,
          requestedSlugs: ['sf-newspapers-1906'],
          since: '1906-04-21',
          until: '1906-04-21',
          explicitScope: true,
        });
        expect(apr21.coverage.some((c) => c.state === 'incomplete_ocr' && c.do_not_infer_silence === true)).toBe(true);

        // April 18 complete issue match
        const narrowed = await searchLibrariesHost(brain.engine, {
          query: 'relief committees Ferry Building water',
          caller,
          gbrainHome: brain.dir,
          requestedSlugs: ['sf-newspapers-1906'],
          since: '1906-04-18',
          until: '1906-04-18',
          explicitScope: true,
        });
        expect(narrowed.items.length).toBeGreaterThanOrEqual(1);
        for (const it of narrowed.items) {
          expect(it.doc_date).toBe('1906-04-18');
          expect(it.ocr_limitation_note).toBeTruthy();
        }

        // 3. Anti-substitution across refresh (Clarification #2):
        // Pin rev_2026_01, then refresh wiki with a newer higher-ranked rev_2026_02!
        const wikiInitial = await searchLibrariesHost(brain.engine, {
          query: 'refugees Golden Gate Park Presidio',
          caller,
          gbrainHome: brain.dir,
          requestedSlugs: ['civic-wiki-1906'],
          explicitScope: true,
        });
        expect(wikiInitial.items.length).toBeGreaterThanOrEqual(1);
        const originalPin = wikiInitial.items[0]!.pin;
        const originalCit = wikiInitial.items[0]!.citation_id;
        const originalRev = wikiInitial.items[0]!.revision_id;
        expect(originalRev).toBe('rev_2026_01');

        const wikiV2 = buildSyntheticWikiCorpus({ librarySlug: 'civic-wiki-1906', includeUpdatedRevision: true });
        const wikiMockV2 = new CountingMockS3Storage();
        wikiMockV2.putObject('library.manifest.json', Buffer.from(JSON.stringify(wikiV2.manifest)));
        for (const [k, b] of Object.entries(wikiV2.objects)) wikiMockV2.putObject(k, b);
        const refRes = await indexLibraryHost(brain.engine, {
          librarySlug: 'civic-wiki-1906',
          storageOverride: wikiMockV2,
          gbrainHome: brain.dir,
        });
        expect(refRes.status).toBe('indexed');

        // Follow-up carrying originalPin MUST still resolve rev_2026_01 (pinned_historical) — NEVER substitute rev_2026_02!
        const pinnedFollowup = await searchLibrariesHost(brain.engine, {
          query: 'refugees Golden Gate Park Presidio',
          caller,
          gbrainHome: brain.dir,
          requestedSlugs: ['civic-wiki-1906'],
          libraryPins: [originalPin],
          explicitScope: true,
        });
        expect(pinnedFollowup.items.length).toBe(1);
        expect(pinnedFollowup.items[0]!.citation_id).toBe(originalCit);
        expect(pinnedFollowup.items[0]!.revision_id).toBe('rev_2026_01');
        expect(pinnedFollowup.items[0]!.snapshot_status).toBe('pinned_historical');

        // 4b. unknown_inventory (date outside declared bounds)
        const oobRes = await searchLibrariesHost(brain.engine, {
          query: 'relief fire',
          caller,
          gbrainHome: brain.dir,
          requestedSlugs: ['sf-newspapers-1906'],
          since: '1905-01-01',
          until: '1905-01-31',
          explicitScope: true,
        });
        expect(oobRes.coverage.some((c) => c.state === 'unknown_inventory' && c.do_not_infer_silence === true)).toBe(true);

        // 4c. searched_no_match (in-bounds complete inventory on Apr 18, nonsense query)
        const noMatchRes = await searchLibrariesHost(brain.engine, {
          query: 'zxqvplmkjhgf_nonexistent_term_1906',
          caller,
          gbrainHome: brain.dir,
          requestedSlugs: ['sf-newspapers-1906'],
          since: '1906-04-18',
          until: '1906-04-18',
          explicitScope: true,
        });
        expect(noMatchRes.coverage.some((c) => c.state === 'searched_no_match')).toBe(true);

        // 5. Cold HTTP 206 cit:v1 reopen + non-206 refusal + corruption refusal + cache hit!
        const targetCit = narrowed.items[0]!.citation_id;
        await evictLibraryCacheHost(brain.engine, 'sf-newspapers-1906', { gbrainHome: brain.dir });
        const rangeCountBefore = newsMock.rangeCalls.length;

        // Cold reopen: exactly ONE HTTP 206 Range call, verified=true, fenced!
        const cold = await reopenCitationHost(brain.engine, {
          citationId: targetCit,
          caller,
          storageOverride: newsMock,
          gbrainHome: brain.dir,
        });
        expect(cold.verified).toBe(true);
        expect(cold.from_cache).toBe(false);
        expect(newsMock.rangeCalls.length - rangeCountBefore).toBe(1);
        expect(cold.excerpt).toContain('[gbrain-library-quote ');

        // Warm cache reopen: ZERO additional storage requests!
        const warm = await reopenCitationHost(brain.engine, {
          citationId: targetCit,
          caller,
          storageOverride: newsMock,
          gbrainHome: brain.dir,
        });
        expect(warm.from_cache).toBe(true);
        expect(warm.bytes_fetched).toBe(0);
        expect(newsMock.rangeCalls.length - rangeCountBefore).toBe(1);

        // Non-206 HTTP 200 full-body server response is refused!
        await evictLibraryCacheHost(brain.engine, 'sf-newspapers-1906', { gbrainHome: brain.dir });
        newsMock.forceStatus200OnRange = true;
        await expect(
          reopenCitationHost(brain.engine, {
            citationId: targetCit,
            caller,
            storageOverride: newsMock,
            gbrainHome: brain.dir,
          }),
        ).rejects.toThrow(/206/);
        newsMock.forceStatus200OnRange = false;

        // Upstream byte corruption fails closed with citation_snapshot_drifted!
        const objKey = 'issues/1906-04-18.jsonl';
        const origObj = newsMock.objects.get(objKey)!;
        const corrupted = Buffer.from(origObj.data);
        for (let i = 0; i < corrupted.byteLength; i++) corrupted[i] ^= 0xff; // corrupt entire object while keeping identical size & ETag
        newsMock.objects.set(objKey, { ...origObj, data: corrupted });
        await expect(
          reopenCitationHost(brain.engine, {
            citationId: targetCit,
            caller,
            storageOverride: newsMock,
            gbrainHome: brain.dir,
          }),
        ).rejects.toMatchObject({ code: 'citation_snapshot_drifted' });
        newsMock.objects.set(objKey, origObj);

        // 6. Formal degraded failure (missing snapshot DB file emits library_index_unavailable, NOT silent no-match!)
        const libDir = resolveLibraryDir(brain.dir, newsLib.library_id);
        const cdb = openLibraryCatalog(libDir, { readonly: true });
        const snapId = readCatalogState(cdb).active_snapshot_id!;
        cdb.close();
        unlinkSync(snapshotDbPath(libDir, snapId));
        const degRes = await searchLibrariesHost(brain.engine, {
          query: 'relief committees',
          caller,
          gbrainHome: brain.dir,
          requestedSlugs: ['sf-newspapers-1906'],
          explicitScope: true,
        });
        expect(degRes.degraded?.some((d) => d.reason === 'library_index_unavailable')).toBe(true);
        expect(formatLibraryEvidenceBlock(degRes)).toContain('[gbrain degraded: library_index_unavailable');

        // 7. recall max_chars strictly bounds library_evidence!
        const trimmed = boundRecallChars(
          {
            facts: [{ id: 1, fact: 'Personal fact about SF history.' }],
            total: 1,
            library_evidence: narrowed,
          },
          60,
        );
        expect(trimmed.truncated).toBe(true);
        expect(trimmed.library_evidence?.items.length).toBe(0);
      });
    } finally {
      await brain.cleanup();
    }
  });
});
