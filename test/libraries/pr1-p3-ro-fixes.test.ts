import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { budgetMcpRecallResult } from '../../src/mcp/recall-inline-budget.ts';
import { boundLibraryEvidenceBundle } from '../../src/core/libraries/render.ts';
import { ReadOnlyLibraryStorage } from '../../src/core/libraries/storage-ro.ts';
import { LocalStorage } from '../../src/core/storage/local.ts';
import { newspaperOcrAdapter } from '../../src/core/libraries/adapters/newspaper-ocr.ts';
import { wrapBuiltinAdapter } from '../../src/libraries/adapter-ipc.ts';
import { openLibraryCatalog, readCatalogState } from '../../src/libraries/catalog.ts';
const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'];
import { resolveLibraryDir } from '../../src/libraries/fs-guard.ts';
import { indexLibrary } from '../../src/libraries/indexer.ts';
import {
  attachLibraryHost,
  grantLibraryHost,
  indexLibraryHost,
} from '../../src/libraries/runtime.ts';
import { operations } from '../../src/core/operations.ts';
import { runLibrary } from '../../src/commands/library.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { LibraryEvidenceBundle, LibraryManifest, LibraryRecord } from '../../src/core/libraries/types.ts';
import { writeSyntheticNewspaperCorpus } from '../fixtures/libraries/synthetic-builders.ts';
import { CountingMockS3Storage } from '../fixtures/libraries/s3-mock-server.ts';
import { withEnv } from '../helpers/with-env.ts';

let sharedEngine: PGLiteEngine;
const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  const dbDir = mkTempDir('gbrain-p3ro-db-');
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({ engine: 'pglite', database_path: join(dbDir, 'pglite') });
  await sharedEngine.initSchema();
});

afterAll(async () => {
  await sharedEngine.disconnect();
  for (const d of tempDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('PR 1 p3-ro verified blockers (trust floor, indexer breakers, recall budget, bare until)', () => {
  test('1. Trust-floor gate: auth.minTrust, min_trust, and trust.read_policy=filter block untrusted libraries on search, query, and recall', async () => {
    const home = mkTempDir('gbrain-p3ro-trust-home-');
    const corpusDir = mkTempDir('gbrain-p3ro-trust-corpus-');
    const built = writeSyntheticNewspaperCorpus(corpusDir);
    const slug = built.manifest.library_slug;

    await withEnv({ GBRAIN_HOME: home }, async () => {
      await attachLibraryHost(sharedEngine, {
        librarySlug: slug,
        title: 'SF Call Trust Floor',
        backend: 'local',
        bucketUri: corpusDir,
        adapterId: 'newspaper-ocr-v1',
        visibilityScope: 'shared',
        gbrainHome: home,
      });
      await indexLibraryHost(sharedEngine, {
        librarySlug: slug,
        gbrainHome: home,
      });
      await sharedEngine.executeRaw("INSERT INTO access_members (id) VALUES ('alice-example') ON CONFLICT DO NOTHING");
      await grantLibraryHost(sharedEngine, slug, 'member:alice-example');

      const authTag = 'alice-example-auth';
      const baseAuth = {
        token: authTag,
        tokenName: authTag,
        clientId: 'alice-client',
        sourceId: 'default',
        allowedSources: ['default'],
        scopes: ['read'],
        member: { id: 'alice-example', groups: [] },
      };

      const makeCtx = (overrides: Partial<OperationContext> = {}): OperationContext => ({
        engine: sharedEngine,
        config: { engine: 'pglite' } as OperationContext['config'],
        logger: noopLogger,
        dryRun: false,
        sourceId: 'default',
        remote: true,
        transport: 'http',
        ...overrides,
        auth: {
          ...baseAuth,
          ...overrides.auth,
        } as OperationContext['auth'],
      });

      const searchOp = operations.find((o) => o.name === 'search')!;
      const queryOp = operations.find((o) => o.name === 'query')!;
      const recallOp = operations.find((o) => o.name === 'recall')!;
      const citeOp = operations.find((o) => o.name === 'library_cite')!;

      // Baseline: unfloored caller gets library_evidence on search and can reopen via library_cite
      const baselineMeta: Record<string, unknown> = {};
      await searchOp.handler(
        makeCtx({ emitResponseMeta: (k, v) => { baselineMeta[k] = v; } }),
        { query: 'refugees', libraries: [slug] },
      );
      const baseLb = (baselineMeta.retrieval as { library_evidence?: LibraryEvidenceBundle })?.library_evidence;
      expect(baseLb?.items?.length ?? 0).toBeGreaterThan(0);
      const baselineCitId = baseLb!.items[0]!.citation_id;
      const baselineCite = (await citeOp.handler(makeCtx(), { citation_id: baselineCitId })) as { verified?: boolean };
      expect(baselineCite.verified).toBe(true);

      // (a) Connection token floor (auth.minTrust='operator_curated'): ambient search/query/recall omit library_evidence
      for (const toolName of ['search', 'query', 'recall'] as const) {
        const res = await dispatchToolCall(
          sharedEngine,
          toolName,
          { query: 'refugees earthquake Golden Gate Park 1906' },
          {
            remote: true,
            transport: 'http',
            sourceId: 'default',
            auth: {
              ...baseAuth,
              minTrust: 'operator_curated',
            } as OperationContext['auth'],
          },
        );
        expect(res.isError).toBeUndefined();
        const text = (res.content ?? []).map((c) => ('text' in c ? c.text : '')).join('\n');
        expect(text).not.toContain('[gbrain-library-quote');
        expect(text).not.toContain(slug);
        const metaLib = (res._meta as { retrieval?: { library_evidence?: unknown } } | undefined)?.retrieval?.library_evidence;
        expect(metaLib).toBeUndefined();
      }

      // (b) Connection token floor + explicit libraries: fails closed with permission_denied
      for (const op of [searchOp, queryOp, recallOp]) {
        let caught: { code?: string } | null = null;
        try {
          await op.handler(
            makeCtx({
              auth: {
                ...baseAuth,
                minTrust: 'operator_curated',
              } as OperationContext['auth'],
            }),
            { query: 'refugees', libraries: [slug] },
          );
        } catch (err) {
          caught = err as { code?: string };
        }
        expect(caught?.code).toBe('permission_denied');
      }

      // (c) Caller min_trust='unknown' suppresses external_untrusted library evidence on search, query, and recall
      const minTrustSearchMeta: Record<string, unknown> = {};
      await searchOp.handler(
        makeCtx({ emitResponseMeta: (k, v) => { minTrustSearchMeta[k] = v; } }),
        { query: 'refugees', min_trust: 'unknown', include_libraries: true },
      );
      expect((minTrustSearchMeta.retrieval as { library_evidence?: unknown })?.library_evidence).toBeUndefined();

      const minTrustQueryMeta: Record<string, unknown> = {};
      await queryOp.handler(
        makeCtx({ emitResponseMeta: (k, v) => { minTrustQueryMeta[k] = v; } }),
        { query: 'refugees', min_trust: 'unknown', include_libraries: true },
      );
      expect((minTrustQueryMeta.retrieval as { library_evidence?: unknown })?.library_evidence).toBeUndefined();

      const minTrustRecall = (await recallOp.handler(
        makeCtx(),
        { query: 'refugees', min_trust: 'unknown', include_libraries: true },
      )) as { library_evidence?: unknown };
      expect(minTrustRecall.library_evidence).toBeUndefined();

      // (b2) Direct library_cite.handler with ctx.auth.minTrust fails closed with permission_denied
      let directCiteErr: { code?: string } | null = null;
      try {
        await citeOp.handler(
          makeCtx({
            auth: {
              ...baseAuth,
              minTrust: 'operator_curated',
            } as OperationContext['auth'],
          }),
          { citation_id: baselineCitId },
        );
      } catch (err) {
        directCiteErr = err as { code?: string };
      }
      expect(directCiteErr?.code).toBe('permission_denied');

      // (d) Brain trust.read_policy='filter' blocks external_untrusted libraries across search, recall, MCP library_cite, direct library_cite, and CLI library cite
      await sharedEngine.setConfig('trust.read_policy', 'filter');
      try {
        const filterSearchMeta: Record<string, unknown> = {};
        await searchOp.handler(
          makeCtx({ emitResponseMeta: (k, v) => { filterSearchMeta[k] = v; } }),
          { query: 'refugees', include_libraries: true },
        );
        expect((filterSearchMeta.retrieval as { library_evidence?: unknown })?.library_evidence).toBeUndefined();

        const filterRecall = (await recallOp.handler(
          makeCtx(),
          { query: 'refugees', include_libraries: true },
        )) as { library_evidence?: unknown };
        expect(filterRecall.library_evidence).toBeUndefined();

        const filterMcpCite = await dispatchToolCall(
          sharedEngine,
          'library_cite',
          { citation_id: baselineCitId },
          {
            remote: true,
            transport: 'http',
            sourceId: 'default',
            auth: baseAuth as OperationContext['auth'],
          },
        );
        expect(filterMcpCite.isError).toBe(true);
        const filterMcpText = (filterMcpCite.content ?? []).map((c) => ('text' in c ? c.text : '')).join('\n');
        expect(filterMcpText).toContain('permission_denied');
        expect(filterMcpText).not.toContain('[gbrain-library-quote');

        await expect(citeOp.handler(makeCtx(), { citation_id: baselineCitId })).rejects.toMatchObject({ code: 'permission_denied' });
        await expect(citeOp.handler(makeCtx(), { citation_id: 'cit:v1:nonexistent:0000000000000000:a:d#raw_bytes=0-1;slice=0000000000000000' })).rejects.toMatchObject({ code: 'permission_denied' });
        await expect(runLibrary(sharedEngine, ['cite', baselineCitId, '--json'])).rejects.toMatchObject({ code: 'permission_denied' });
      } finally {
        await sharedEngine.setConfig('trust.read_policy', 'label');
      }
    });
  });

  test('2. Indexer pre-loop checkBreakers and pre-manifest request cap increment consecutive_interrupts and trip exit-3 at count >= 3 without leaking stagingDb', async () => {
    // (a) Pre-loop maxIndexBytes breaker trips count 1 -> 2 -> 3 (library_stream_prefix_mismatch)
    const homeA = mkTempDir('gbrain-p3ro-idx-a-');
    const corpusA = mkTempDir('gbrain-p3ro-corpus-a-');
    const builtA = writeSyntheticNewspaperCorpus(corpusA);

    const libA: LibraryRecord = {
      library_id: 'lib_p3ro_size',
      library_slug: builtA.manifest.library_slug,
      title: 'Size Cap Lib',
      backend: 'local',
      endpoint: null,
      region: null,
      bucket: null,
      prefix: '',
      local_path: corpusA,
      credential_ref: null,
      adapter_id: 'newspaper-ocr-v1',
      manifest_path: null,
      status: 'attached',
      access_epoch: 1,
      disconnect_epoch: 0,
      active_snapshot_id: null,
      metadata_json: {},
      attached_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      disconnected_at: null,
    };

    const runSizeCap = () => indexLibrary({
      gbrainHome: homeA,
      library: libA,
      storage: new ReadOnlyLibraryStorage(new LocalStorage(corpusA), {}),
      adapter: wrapBuiltinAdapter(newspaperOcrAdapter),
      maxIndexBytes: 100, // SQLite staging DB header alone is >100 bytes
    });

    await expect(runSizeCap()).rejects.toMatchObject({ code: 'library_index_interrupted' });
    {
      const cat = openLibraryCatalog(resolveLibraryDir(homeA, libA.library_id));
      try {
        expect(readCatalogState(cat).consecutive_interrupts).toBe(1);
      } finally {
        cat.close();
      }
    }

    await expect(runSizeCap()).rejects.toMatchObject({ code: 'library_index_interrupted' });
    await expect(runSizeCap()).rejects.toMatchObject({ code: 'library_stream_prefix_mismatch' });

    // (b) Pre-manifest request cap (listWithMeta uses 1 request, manifest download needs +1 > maxRequests=1)
    const homeB = mkTempDir('gbrain-p3ro-idx-b-');
    const mockS3 = new CountingMockS3Storage();
    const manifestObj: LibraryManifest = {
      ...builtA.manifest,
      library_slug: 'idx-req-cap-lib',
    };
    mockS3.putObject('library.manifest.json', Buffer.from(JSON.stringify(manifestObj), 'utf8'));
    mockS3.putObject('issues/1906-04-18.jsonl', Buffer.from('{}\n', 'utf8'));

    const libB: LibraryRecord = {
      ...libA,
      library_id: 'lib_p3ro_req',
      library_slug: 'idx-req-cap-lib',
      backend: 's3',
      bucket: 'synthetic-archive-bucket',
      local_path: null,
    };

    const runReqCap = () => indexLibrary({
      gbrainHome: homeB,
      library: libB,
      storage: new ReadOnlyLibraryStorage(mockS3, { bucket: 'synthetic-archive-bucket' }),
      adapter: wrapBuiltinAdapter(newspaperOcrAdapter),
      maxRequests: 1,
    });

    await expect(runReqCap()).rejects.toMatchObject({ code: 'library_index_interrupted' });
    {
      const cat = openLibraryCatalog(resolveLibraryDir(homeB, libB.library_id));
      try {
        expect(readCatalogState(cat).consecutive_interrupts).toBe(1);
      } finally {
        cat.close();
      }
    }
    await expect(runReqCap()).rejects.toMatchObject({ code: 'library_index_interrupted' });
    await expect(runReqCap()).rejects.toMatchObject({ code: 'library_stream_prefix_mismatch' });
  });

  test('3. MCP recall inline budget strictly bounds library_evidence by UTF-8 JSON bytes and never wipes out personal facts', () => {
    const makeBundle = (libCount: number, itemsPerLib: number, excerptText: string, coverageCount: number): LibraryEvidenceBundle => {
      const items: LibraryEvidenceBundle['items'] = [];
      const groups: LibraryEvidenceBundle['groups'] = [];
      for (let l = 0; l < libCount; l++) {
        const slug = `archive-lib-${l}`;
        const groupId = `newspaper:${slug}`;
        groups.push({
          evidence_group: groupId,
          label: `Archive Library ${l}`,
          item_count: itemsPerLib,
          libraries: [slug],
        });
        for (let i = 0; i < itemsPerLib; i++) {
          const cit = `cit:v1:${slug}:snap_${'a'.repeat(24)}:1906-04-18.jsonl:raw_bytes:0:120:${'b'.repeat(16)}`;
          const canonicalDoc = `pub:${slug}:1906-04-18:${i}`;
          const pubName = `pub-${slug}`;
          const pin = {
            library_slug: slug,
            snapshot_id: `snap_${'a'.repeat(24)}`,
            object_sha256: 'c'.repeat(64),
            citation_id: cit,
            doc_canonical_key: canonicalDoc,
            publication_key: pubName,
            revision_id: `rev-${i}`,
            grant_epoch: 1,
          };
          items.push({
            citation_id: cit,
            library_slug: slug,
            library_title: `Archive Library ${l}`,
            snapshot_id: `snap_${'a'.repeat(24)}`,
            snapshot_status: 'active',
            evidence_group: groupId,
            evidence_group_label: `Archive Library ${l}`,
            evidence_kind: 'contemporary_reporting',
            text_origin: 'ocr',
            title: `Edition ${l} Article ${i} — Morning Report`,
            doc_date: '1906-04-18',
            excerpt: excerptText,
            quoted: 'library',
            ocr_status: 'complete',
            ocr_engine: 'alto-ocr-v4',
            ocr_confidence: 0.94,
            ocr_limitation_note: null,
            scan_ref: null,
            revision_id: `rev-${i}`,
            revision_timestamp: null,
            section_path: null,
            timestamp_start: null,
            timestamp_end: null,
            score: 10 - i,
            pin,
          });
        }
      }
      const coverage = Array.from({ length: coverageCount }, (_, idx) => ({
        library_slug: `archive-lib-${idx % libCount}`,
        state: 'missing_issue' as const,
        do_not_infer_silence: true as const,
        message: `Coverage gap notice #${idx}: edition missing from digitized holdings for 1906-04-${String((idx % 28) + 1).padStart(2, '0')}.`,
      }));
      return {
        groups,
        items,
        coverage,
        pins: items.map((it) => it.pin),
      };
    };

    const facts = Array.from({ length: 15 }, (_, i) => ({
      id: i + 1,
      fact: `Personal durable fact #${i + 1}: project milestone agreed on 2026-12-0${(i % 9) + 1}.`,
      source: 'default',
    }));

    // Case A: 5 libraries x 5 ASCII items at default 23 KB MCP cap
    const bundleAscii = makeBundle(5, 5, 'Refugees gathered at Golden Gate Park camp.', 10);
    const boundedCheck = boundLibraryEvidenceBundle(bundleAscii, 5750);
    expect(Buffer.byteLength(JSON.stringify(boundedCheck.bundle), 'utf8')).toBeLessThanOrEqual(5750);

    const cappedAscii = budgetMcpRecallResult(
      { facts, total: facts.length, library_evidence: bundleAscii },
      {},
      { remote: true, maxBytes: 23_000 },
    ) as { facts: unknown[]; library_evidence?: LibraryEvidenceBundle };
    expect(Buffer.byteLength(JSON.stringify(cappedAscii), 'utf8')).toBeLessThanOrEqual(23_000);
    expect(cappedAscii.facts.length).toBe(15);
    if (cappedAscii.library_evidence) {
      expect(Buffer.byteLength(JSON.stringify(cappedAscii.library_evidence), 'utf8')).toBeLessThanOrEqual(5750);
    }

    // Case B: 3 libraries x 5 CJK items + heavy coverage notices at 23 KB cap
    const bundleCjk = makeBundle(3, 5, '避難民は公園に集まり救援物資を受け取った記録がある。'.repeat(2), 40);
    const cappedCjk = budgetMcpRecallResult(
      { facts, total: facts.length, library_evidence: bundleCjk },
      {},
      { remote: true, maxBytes: 23_000 },
    ) as { facts: unknown[]; library_evidence?: LibraryEvidenceBundle };
    expect(Buffer.byteLength(JSON.stringify(cappedCjk), 'utf8')).toBeLessThanOrEqual(23_000);
    expect(cappedCjk.facts.length).toBe(15);
    if (cappedCjk.library_evidence) {
      expect(Buffer.byteLength(JSON.stringify(cappedCjk.library_evidence), 'utf8')).toBeLessThanOrEqual(5750);
    }

    // Case C: Tight budget (2,000 B) trims/drops library_evidence BEFORE popping personal facts
    const cappedTight = budgetMcpRecallResult(
      { facts: facts.slice(0, 5), total: 5, library_evidence: bundleCjk },
      {},
      { remote: true, maxBytes: 2_000 },
    ) as { facts: unknown[] };
    expect(Buffer.byteLength(JSON.stringify(cappedTight), 'utf8')).toBeLessThanOrEqual(2_000);
    expect(cappedTight.facts.length).toBeGreaterThanOrEqual(3);
  });

  test('4. Bare-date until: "YYYY-MM-DD" on search and query does not widen by +1 day or emit false next-day missing_issue', async () => {
    const home = mkTempDir('gbrain-p3ro-until-home-');
    const corpusDir = mkTempDir('gbrain-p3ro-until-corpus-');
    mkdirSync(corpusDir, { recursive: true });

    const line18 = JSON.stringify({
      doc_id: 'sf-until-1906-04-18-p1-c1',
      publication: 'SF Call',
      publication_key: 'sf-call',
      issue_date: '1906-04-18',
      page: 1,
      column: 1,
      headline: 'April 18 Report',
      text: 'Earthquake tremor felt at dawn in San Francisco.',
    });
    const line19 = JSON.stringify({
      doc_id: 'sf-until-1906-04-19-p1-c1',
      publication: 'SF Call',
      publication_key: 'sf-call',
      issue_date: '1906-04-19',
      page: 1,
      column: 1,
      headline: 'April 19 Report',
      text: 'Nextdayferryboat evacuation across Oakland mole.',
    });
    const blob = Buffer.from(`${line18}\n${line19}\n`, 'utf8');
    writeFileSync(join(corpusDir, 'issues.jsonl'), blob);

    const corpusCovDir = mkTempDir('gbrain-p3ro-until-cov-');
    mkdirSync(corpusCovDir, { recursive: true });
    const covBlob = Buffer.from(`${line18}\n`, 'utf8');
    writeFileSync(join(corpusCovDir, '1906-04-18.jsonl'), covBlob);
    const covHash = new Bun.CryptoHasher('sha256').update(covBlob).digest('hex');
    const covManifest: LibraryManifest = {
      schema_version: 1,
      library_slug: 'sf-until-boundary-cov',
      title: 'SF Until Boundary Coverage',
      adapter_id: 'newspaper-ocr-v1',
      adapter_version: '1.0.0',
      provenance_defaults: {
        text_origin: 'ocr',
        evidence_kind: 'contemporary_reporting',
        evidence_group: 'contemporary_newspaper',
        evidence_group_label: 'Contemporary newspaper reporting',
        license_note: 'Public-domain synthetic test fixture.',
      },
      coverage_declarations: {
        inventory_complete: true,
        date_bounds: { min_date: '1906-04-01', max_date: '1906-04-18' },
        known_missing_issues: [
          {
            date_from: '1906-04-19',
            date_to: '1906-04-19',
            reason: 'next-day issue outside 04-18 bound',
            nearest_available: ['1906-04-18'],
          },
        ],
        incomplete_ocr_issues: [],
        uncertain_items: [],
      },
      objects: [
        {
          key: ['1906-04-18', 'jsonl'].join('.'),
          size_bytes: covBlob.byteLength,
          content_sha256: covHash,
          framing: 'raw',
          media_type: 'application/x-ndjson',
        },
      ],
    };
    writeFileSync(join(corpusCovDir, 'library.manifest.json'), JSON.stringify(covManifest));

    await withEnv({ GBRAIN_HOME: home }, async () => {
      await attachLibraryHost(sharedEngine, {
        librarySlug: 'sf-until-leak',
        title: 'SF Until Leak',
        backend: 'local',
        bucketUri: corpusDir,
        adapterId: 'newspaper-ocr-v1',
        visibilityScope: 'private',
        gbrainHome: home,
      });
      await indexLibraryHost(sharedEngine, { librarySlug: 'sf-until-leak', gbrainHome: home });

      await attachLibraryHost(sharedEngine, {
        librarySlug: 'sf-until-boundary-cov',
        title: 'SF Until Boundary Coverage',
        backend: 'local',
        bucketUri: corpusCovDir,
        adapterId: 'newspaper-ocr-v1',
        visibilityScope: 'private',
        gbrainHome: home,
      });
      await indexLibraryHost(sharedEngine, { librarySlug: 'sf-until-boundary-cov', gbrainHome: home });

      const searchOp = operations.find((o) => o.name === 'search')!;
      const queryOp = operations.find((o) => o.name === 'query')!;

      const localCtx = (meta: Record<string, unknown>): OperationContext => ({
        engine: sharedEngine,
        config: { engine: 'pglite' } as OperationContext['config'],
        logger: noopLogger,
        dryRun: false,
        sourceId: 'default',
        remote: false,
        emitResponseMeta: (k, v) => { meta[k] = v; },
      });

      // (a) search & query with bare until="1906-04-18" must NOT return 1906-04-19's "Nextdayferryboat"
      for (const op of [searchOp, queryOp]) {
        const meta: Record<string, unknown> = {};
        await op.handler(
          localCtx(meta),
          { query: 'Nextdayferryboat', since: '1906-04-18', until: '1906-04-18', libraries: ['sf-until-leak'] },
        );
        const lb = (meta.retrieval as { library_evidence?: LibraryEvidenceBundle } | undefined)?.library_evidence;
        expect(lb?.items ?? []).toEqual([]);
      }

      // (b) bare until="1906-04-18" on complete 1906-04-01..1906-04-18 library must emit searched_no_match (NOT missing_issue for 1906-04-19)
      const covMeta: Record<string, unknown> = {};
      await searchOp.handler(
        localCtx(covMeta),
        { query: 'nonexistenttermxyz', since: '1906-04-01', until: '1906-04-18', libraries: ['sf-until-boundary-cov'] },
      );
      const covLb = (covMeta.retrieval as { library_evidence?: LibraryEvidenceBundle } | undefined)?.library_evidence;
      expect(covLb).toBeDefined();
      expect(covLb!.coverage.some((c) => c.state === 'missing_issue')).toBe(false);
      expect(covLb!.coverage.some((c) => c.state === 'unknown_inventory')).toBe(false);
      expect(covLb!.coverage.some((c) => c.state === 'searched_no_match' && c.do_not_infer_silence === false)).toBe(true);
    });
  });
});
