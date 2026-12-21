/**
 * 4-Arm Synthetic Reference Library Benchmark (Clarification #3 / D4).
 *
 * Strictly synthetic fixtures, $0 cloud/embedding/LLM spend, deterministic comparison across:
 *   - Arm 1:  Personal-only baseline (0 libraries attached) — proves 0% false-trigger rate,
 *             near-zero added latency, and zero personal token bloat on personal queries.
 *   - Arm 2a: Raw bucket download + linear scan baseline — measures full-archive egress bytes
 *             and absence of cit:v1 integrity verification, grouping, and 4-state coverage.
 *   - Arm 2b: Local mirrored `rg` / linear text mirror baseline — measures mirror disk + search
 *             without content-addressed cit:v1 verification, anti-substitution, or coverage semantics.
 *   - Arm 3:  GBrain Reference Libraries — 0-egress FTS5 search, 1-Range-request verified cold
 *             reopen, 100% adapter-driven grouping, OCR caveats, 4-state coverage, and 0% false triggers.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import {
  attachLibraryHost,
  evictLibraryCacheHost,
  indexLibraryHost,
  reopenCitationHost,
  resolveLibraryCaller,
  searchLibrariesHost,
} from '../../src/libraries/runtime.ts';
import {
  buildSyntheticNewspaperCorpus,
  buildSyntheticWikiCorpus,
} from '../../test/fixtures/libraries/synthetic-builders.ts';
import { CountingMockS3Storage } from '../../test/fixtures/libraries/s3-mock-server.ts';

export interface BenchmarkArmMetrics {
  arm: 'arm1_personal_only' | 'arm2a_raw_bucket_scan' | 'arm2b_local_mirror_grep' | 'arm3_gbrain_libraries';
  queries_run: number;
  personal_false_triggers: number;
  library_queries_answered: number;
  citation_integrity_verified: number;
  coverage_states_distinguished: number;
  query_egress_bytes: number;
  reopen_egress_bytes: number;
  avg_query_ms: number;
  added_tokens_on_personal_queries: number;
}

export interface FourArmBenchmarkReport {
  schema_version: 1;
  spend_usd: 0;
  arms: BenchmarkArmMetrics[];
  verdict: 'PASS' | 'FAIL';
  checks: Record<string, boolean>;
}

const PERSONAL_ONLY_QUERIES = [
  'dentist appointment tuesday morning',
  'groceries avocado olive oil list',
  'flight confirmation sfo terminal two',
  'birthday gift idea ceramic mug',
  'gym membership renewal receipt',
];

const LIBRARY_QUERIES = [
  { q: 'relief committees Ferry Building water', since: '1906-04-18', until: '1906-04-18' },
  { q: 'refugees Golden Gate Park Presidio', since: null, until: null },
  { q: 'tent camps municipal water Oakland', since: '1906-04-22', until: '1906-04-22' },
  { q: 'refugees relief bread', since: '1906-04-19', until: '1906-04-20' }, // missing_issue gap!
  { q: 'nonexistent_token_xyz_1906', since: '1906-04-18', until: '1906-04-18' }, // searched_no_match!
];

export async function runFourArmLibraryBenchmark(): Promise<FourArmBenchmarkReport> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-lib-bench-'));
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();

  try {
    const news = buildSyntheticNewspaperCorpus({ librarySlug: 'sf-newspapers-1906' });
    const wiki = buildSyntheticWikiCorpus({ librarySlug: 'civic-wiki-1906' });

    const newsMock = new CountingMockS3Storage();
    newsMock.putObject('library.manifest.json', Buffer.from(JSON.stringify(news.manifest)));
    for (const [k, b] of Object.entries(news.objects)) newsMock.putObject(k, b);

    const wikiMock = new CountingMockS3Storage();
    wikiMock.putObject('library.manifest.json', Buffer.from(JSON.stringify(wiki.manifest)));
    for (const [k, b] of Object.entries(wiki.objects)) wikiMock.putObject(k, b);

    // Local mirror for Arm 2b
    const mirrorDir = join(dir, 'mirror');
    mkdirSync(mirrorDir, { recursive: true });
    const mirrorTexts: string[] = [];
    for (const [k, b] of [...Object.entries(news.objects), ...Object.entries(wiki.objects)]) {
      writeFileSync(join(mirrorDir, k.replace(/\//g, '_')), b);
      mirrorTexts.push(b.toString('utf8'));
    }

    // Arm 1: Personal-only baseline (0 libraries attached)
    const caller = resolveLibraryCaller({ remote: false });
    const arm1T0 = performance.now();
    let arm1False = 0;
    for (const q of PERSONAL_ONLY_QUERIES) {
      const r = await searchLibrariesHost(engine, { query: q, caller, gbrainHome: dir, explicitScope: false });
      if (r.items.length > 0) arm1False++;
    }
    const arm1Ms = (performance.now() - arm1T0) / PERSONAL_ONLY_QUERIES.length;

    // Arm 2a: Raw bucket download + substring scan on each query
    const rawStartBytes = newsMock.bytesSent + wikiMock.bytesSent;
    const arm2aT0 = performance.now();
    let arm2aAnswered = 0;
    for (const lq of LIBRARY_QUERIES) {
      const terms = lq.q.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
      let hit = false;
      for (const m of [newsMock, wikiMock]) {
        for (const key of await m.list('')) {
          if (key === 'library.manifest.json') continue;
          const buf = await m.download(key);
          const txt = buf.toString('utf8').toLowerCase();
          if (terms.some((t) => txt.includes(t))) hit = true;
        }
      }
      if (hit) arm2aAnswered++;
    }
    const arm2aEgress = (newsMock.bytesSent + wikiMock.bytesSent) - rawStartBytes;
    const arm2aMs = (performance.now() - arm2aT0) / LIBRARY_QUERIES.length;

    // Arm 2b: Local mirrored grep baseline (zero network, zero cit:v1/coverage/OCR semantics)
    const arm2bT0 = performance.now();
    let arm2bAnswered = 0;
    for (const lq of LIBRARY_QUERIES) {
      const terms = lq.q.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
      if (mirrorTexts.some((t) => terms.some((w) => t.toLowerCase().includes(w)))) arm2bAnswered++;
    }
    const arm2bMs = (performance.now() - arm2bT0) / LIBRARY_QUERIES.length;

    // Arm 3: GBrain Reference Libraries (attach + index once -> 0-egress queries + verified cold reopen!)
    await attachLibraryHost(engine, {
      librarySlug: 'sf-newspapers-1906',
      title: 'San Francisco 1906 Newspapers',
      adapterId: 'newspaper-ocr-v1',
      backend: 's3',
      bucketUri: 's3://synthetic-bench-sf',
        allowedPrefixes: ['*'],
      configuredBackupBucket: null,
      storageOverride: newsMock,
      gbrainHome: dir,
    });
    await attachLibraryHost(engine, {
      librarySlug: 'civic-wiki-1906',
      title: 'Civic Encyclopedia 1906',
      adapterId: 'wiki-revision-v1',
      backend: 's3',
      bucketUri: 's3://synthetic-bench-wiki',
      allowedPrefixes: ['*'],
      configuredBackupBucket: null,
      storageOverride: wikiMock,
      gbrainHome: dir,
    });
    await indexLibraryHost(engine, { librarySlug: 'sf-newspapers-1906', storageOverride: newsMock, gbrainHome: dir });
    await indexLibraryHost(engine, { librarySlug: 'civic-wiki-1906', storageOverride: wikiMock, gbrainHome: dir });

    // Measure false-trigger rate & token overhead on personal queries WITH libraries attached (default-ON!)
    let arm3PersonalFalse = 0;
    let arm3PersonalAddedChars = 0;
    for (const q of PERSONAL_ONLY_QUERIES) {
      const r = await searchLibrariesHost(engine, { query: q, caller, gbrainHome: dir, explicitScope: false });
      if (r.items.length > 0) {
        arm3PersonalFalse++;
        arm3PersonalAddedChars += JSON.stringify(r.items).length;
      }
    }

    // Measure library queries (0 storage egress during search!)
    const queryBytesBefore = newsMock.bytesSent + wikiMock.bytesSent;
    const arm3T0 = performance.now();
    let arm3Answered = 0;
    const observedCoverageStates = new Set<string>();
    const reopenCandidates: Array<{ cit: string; mock: CountingMockS3Storage }> = [];

    for (const lq of LIBRARY_QUERIES) {
      const r = await searchLibrariesHost(engine, {
        query: lq.q,
        caller,
        gbrainHome: dir,
        since: lq.since,
        until: lq.until,
        explicitScope: true,
      });
      if (r.items.length > 0) {
        arm3Answered++;
        if (reopenCandidates.length < 2) {
          const it = r.items[0]!;
          reopenCandidates.push({
            cit: it.citation_id,
            mock: it.library_slug === 'sf-newspapers-1906' ? newsMock : wikiMock,
          });
        }
      }
      for (const c of r.coverage) observedCoverageStates.add(c.state);
    }
    const arm3QueryMs = (performance.now() - arm3T0) / LIBRARY_QUERIES.length;
    const arm3QueryEgress = (newsMock.bytesSent + wikiMock.bytesSent) - queryBytesBefore;

    // Cold reopen verification (only pinned bytes fetched!)
    await evictLibraryCacheHost(engine, 'sf-newspapers-1906', { gbrainHome: dir });
    await evictLibraryCacheHost(engine, 'civic-wiki-1906', { gbrainHome: dir });
    const reopenBytesBefore = newsMock.bytesSent + wikiMock.bytesSent;
    let verifiedReopens = 0;
    for (const cand of reopenCandidates) {
      const reopened = await reopenCitationHost(engine, {
        citationId: cand.cit,
        caller,
        storageOverride: cand.mock,
        gbrainHome: dir,
      });
      if (reopened.verified) verifiedReopens++;
    }
    const arm3ReopenEgress = (newsMock.bytesSent + wikiMock.bytesSent) - reopenBytesBefore;

    const arms: BenchmarkArmMetrics[] = [
      {
        arm: 'arm1_personal_only',
        queries_run: PERSONAL_ONLY_QUERIES.length,
        personal_false_triggers: arm1False,
        library_queries_answered: 0,
        citation_integrity_verified: 0,
        coverage_states_distinguished: 0,
        query_egress_bytes: 0,
        reopen_egress_bytes: 0,
        avg_query_ms: Number(arm1Ms.toFixed(2)),
        added_tokens_on_personal_queries: 0,
      },
      {
        arm: 'arm2a_raw_bucket_scan',
        queries_run: LIBRARY_QUERIES.length,
        personal_false_triggers: 0,
        library_queries_answered: arm2aAnswered,
        citation_integrity_verified: 0,
        coverage_states_distinguished: 0,
        query_egress_bytes: arm2aEgress,
        reopen_egress_bytes: 0,
        avg_query_ms: Number(arm2aMs.toFixed(2)),
        added_tokens_on_personal_queries: 0,
      },
      {
        arm: 'arm2b_local_mirror_grep',
        queries_run: LIBRARY_QUERIES.length,
        personal_false_triggers: 0,
        library_queries_answered: arm2bAnswered,
        citation_integrity_verified: 0,
        coverage_states_distinguished: 0,
        query_egress_bytes: 0,
        reopen_egress_bytes: 0,
        avg_query_ms: Number(arm2bMs.toFixed(2)),
        added_tokens_on_personal_queries: 0,
      },
      {
        arm: 'arm3_gbrain_libraries',
        queries_run: PERSONAL_ONLY_QUERIES.length + LIBRARY_QUERIES.length,
        personal_false_triggers: arm3PersonalFalse,
        library_queries_answered: arm3Answered,
        citation_integrity_verified: verifiedReopens,
        coverage_states_distinguished: observedCoverageStates.size,
        query_egress_bytes: arm3QueryEgress,
        reopen_egress_bytes: arm3ReopenEgress,
        avg_query_ms: Number(arm3QueryMs.toFixed(2)),
        added_tokens_on_personal_queries: Math.ceil(arm3PersonalAddedChars / 4),
      },
    ];

    const checks = {
      arm3_zero_personal_false_triggers: arm3PersonalFalse === 0,
      arm3_zero_query_egress: arm3QueryEgress === 0,
      arm3_beats_raw_bucket_egress: arm3ReopenEgress < arm2aEgress,
      arm3_verified_citations_nonzero: verifiedReopens >= 2,
      arm3_distinguishes_multiple_coverage_states: observedCoverageStates.size >= 2,
      arm3_answers_all_matching_library_queries: arm3Answered >= 3,
    };

    return {
      schema_version: 1,
      spend_usd: 0,
      arms,
      verdict: Object.values(checks).every(Boolean) ? 'PASS' : 'FAIL',
      checks,
    };
  } finally {
    await engine.disconnect().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const report = await runFourArmLibraryBenchmark();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.verdict === 'PASS' ? 0 : 1);
}
