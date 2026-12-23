/**
 * Issue #12501: restore-time fact-purge replay must delete and rebuild affected
 * pages' content_chunks (regular inline pages AND >1 MiB segmented pages,
 * including deferred chunk retirement), redact matching committed
 * persistence_requests intents cleanly and idempotently, fail closed on carrying
 * pending/recovering requests, and fail closed if chunk rebuild or intent redaction
 * fails — on BOTH PGLite backup restore and Postgres beliefs replay-purges --apply.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import postgres from '#postgres';
import { replayPurgesCli } from '../src/commands/beliefs-replay-purges.ts';
import { beliefLedgerEntry } from '../src/commands/doctor/checks/belief-ledger.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import {
  __setPurgeReplayFaultForTests,
  purgeMirrorPath,
  readPendingPurgeReplays,
  readPurgeMirror,
  readRestorePurgeReplay,
  replayPurges,
  replayPurgesFromDatabase,
  replayPurgesInRestore,
} from '../src/core/belief/purge-mirror.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { hasStaleChunks, liveOccurrenceIds } from '../src/core/page-body/projection.ts';
import { rebuildPendingPageProjections } from '../src/core/page-state/projections.ts';
import { segmentedBodyContains } from '../src/core/page-body/segment-rewrite.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import {
  beliefBrain,
  beliefEngineCase,
  beliefPage,
  openFileBeliefBrain,
  withFileBeliefBrain,
  type BeliefBrain,
} from './helpers/belief-ledger.ts';
import { withoutOriginal } from './helpers/purge-restored.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

afterEach(() => {
  __setPurgeReplayFaultForTests(null);
});

const SOURCE = 'fact-replay-12501';
const SECRET_TOKEN = 'walrus-garnet';
const SECRET_CLAIM = `Alice Example keeps the spare key under the ${SECRET_TOKEN} pot`;
const KEPT_TOKEN = 'cobalt-heron';
const KEPT_CLAIM = `Alice Example maintains the ${KEPT_TOKEN} router`;

const SEG_SECRET_TOKEN = 'amber-badger';
const SEG_SECRET_CLAIM = `Large ledger holds the ${SEG_SECRET_TOKEN} passphrase`;
const SEG_KEPT_TOKEN = 'quartz-osprey';
const SEG_KEPT_CLAIM = `Large ledger tracks the ${SEG_KEPT_TOKEN} checklist`;

const purgeOp = operations.find(o => o.name === 'purge_fact')!;
const rememberOp = operations.find(o => o.name === 'remember')!;
const searchOp = operations.find(o => o.name === 'search')!;

async function collect<T>(run: (report: (value: T) => void) => Promise<void>): Promise<T> {
  let out: T | undefined;
  await run(value => { out = value; });
  return out as T;
}

async function purgeFactByClaim(b: BeliefBrain, claim: string): Promise<Record<string, any>> {
  const [row] = await b.engine.executeRaw<{ id: number }>(
    'SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL ORDER BY id LIMIT 1',
    [b.sourceId, claim],
  );
  if (!row) throw new Error(`Fact not found for purge: ${claim}`);
  const dry = await purgeOp.handler(b.ctx, { id: Number(row.id), dry_run: true }) as Record<string, any>;
  return await purgeOp.handler(b.ctx, {
    id: Number(row.id),
    confirm: dry.confirm_token,
    expected_revision: dry.expected_revision,
    request_id: randomUUID(),
  }) as Record<string, any>;
}

interface StoreHitCounts {
  facts: number;
  takes: number;
  pages: number;
  page_versions: number;
  content_chunks: number;
  persistence_requests: number;
  belief_events: number;
  page_segment_texts: number;
  page_segment_derivations: number;
}

async function countTokenAcrossStores(engine: BrainEngine, token: string): Promise<StoreHitCounts> {
  const needle = token.toLowerCase();
  const count = async (sql: string) =>
    Number((await engine.executeRaw<{ n: number }>(sql, [needle]))[0]?.n ?? 0);
  return {
    facts: await count('SELECT count(*)::int AS n FROM facts WHERE strpos(lower(fact), $1) > 0'),
    takes: await count('SELECT count(*)::int AS n FROM takes WHERE strpos(lower(claim), $1) > 0'),
    pages: await count("SELECT count(*)::int AS n FROM pages WHERE strpos(lower(COALESCE(compiled_truth, '') || COALESCE(timeline, '')), $1) > 0"),
    page_versions: await count("SELECT count(*)::int AS n FROM page_versions WHERE strpos(lower(COALESCE(compiled_truth, '') || COALESCE(timeline, '') || COALESCE(change_reason, '')), $1) > 0"),
    content_chunks: await count('SELECT count(*)::int AS n FROM content_chunks WHERE strpos(lower(chunk_text), $1) > 0'),
    persistence_requests: await count("SELECT count(*)::int AS n FROM persistence_requests WHERE strpos(lower(COALESCE(intent::text, '') || COALESCE(outcome::text, '') || COALESCE(error_detail::text, '') || COALESCE(error_message, '')), $1) > 0"),
    belief_events: await count("SELECT count(*)::int AS n FROM belief_events WHERE value IS NOT NULL AND strpos(lower(value::text), $1) > 0"),
    page_segment_texts: await count("SELECT count(*)::int AS n FROM page_segment_texts WHERE strpos(lower(convert_from(body, 'UTF8')), $1) > 0"),
    page_segment_derivations: await count("SELECT count(*)::int AS n FROM page_segment_derivations WHERE strpos(lower(COALESCE(output::text, '') || COALESCE(receipt::text, '')), $1) > 0"),
  };
}

function zeroCounts(): StoreHitCounts {
  return {
    facts: 0,
    takes: 0,
    pages: 0,
    page_versions: 0,
    content_chunks: 0,
    persistence_requests: 0,
    belief_events: 0,
    page_segment_texts: 0,
    page_segment_derivations: 0,
  };
}

/** Builds a >1 MiB Markdown page containing a facts fence with both the secret and kept claims. */
function largeSegmentedPage(secretClaim: string, keptClaim: string): string {
  const filler = ('Operational inventory entry for synthetic benchmark verification. ').repeat(24);
  const sections: string[] = [];
  for (let i = 0; i < 650; i++) {
    sections.push(`## Section ${i}\n\n${filler} (section-${i}).`);
  }
  return [
    '---',
    'type: note',
    'title: Large Ledger Example',
    '---',
    '',
    'Synthetic large page exceeding one mebibyte for segmented storage testing.',
    '',
    '<!--- gbrain:facts:begin -->',
    '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
    '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
    `| 1 | ${secretClaim} | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |`,
    `| 2 | ${keptClaim} | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |`,
    '<!--- gbrain:facts:end -->',
    '',
    ...sections,
    '',
  ].join('\n');
}

async function seedSegmentDerivation(engine: BrainEngine, sourceId: string, slug: string, claim: string, occurrenceId = 9001): Promise<void> {
  const [page] = await engine.executeRaw<{ id: number }>(
    'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
    [sourceId, slug],
  );
  if (!page) throw new Error(`page not found: ${slug}`);
  await engine.executeRaw(
    `INSERT INTO page_segment_derivations (page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, output, receipt)
     VALUES ($1, 'links', $2::bigint, 1, decode(repeat('ab', 32), 'hex'), decode(repeat('cd', 32), 'hex'), 'done', $3::text::jsonb, $4::text::jsonb)
     ON CONFLICT (page_id, pipeline, occurrence_id) DO UPDATE SET output = EXCLUDED.output, receipt = EXCLUDED.receipt`,
    [Number(page.id), occurrenceId, JSON.stringify({ excerpt: claim }), JSON.stringify({ note: claim })],
  );
}

async function searchSlugs(b: BeliefBrain, query: string): Promise<string[]> {
  const res = await searchOp.handler(b.ctx, { query, match: 'keyword', limit: 10 });
  const rows = Array.isArray(res) ? res : ((res as { results?: Array<{ slug: string }> }).results ?? []);
  return rows.map(r => r.slug);
}

async function pageSealState(engine: BrainEngine, sourceId: string, slug: string): Promise<{
  sealed: boolean;
  body_storage: string;
  chunkCount: number;
  staleChunks: boolean;
}> {
  const [page] = await engine.executeRaw<{
    id: number;
    body_storage: string;
    body_generation: number | string;
    sealed: boolean;
  }>(
    `SELECT id, body_storage, body_generation,
            (text_projection_revision IS NOT NULL AND text_projection_revision = knowledge_revision) AS sealed
       FROM pages WHERE source_id = $1 AND slug = $2`,
    [sourceId, slug],
  );
  if (!page) throw new Error(`Page not found: ${slug}`);
  const [chunks] = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM content_chunks WHERE page_id = $1',
    [Number(page.id)],
  );
  const staleChunks = page.body_storage === 'segmented'
    ? await hasStaleChunks(
      engine,
      Number(page.id),
      Number(page.body_generation),
      await liveOccurrenceIds(engine, Number(page.id), Number(page.body_generation)),
    )
    : false;
  return {
    sealed: page.sealed === true,
    body_storage: page.body_storage,
    chunkCount: Number(chunks?.n ?? 0),
    staleChunks,
  };
}

describe('issue #12501: fact-purge replay chunks & request intent redaction (PGLite backup restore)', () => {
  test('regular inline page: backup restore deletes & rebuilds content_chunks, redacts persistence_requests.intent, seals projection, and removes search hits', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'people/alice-example';
      let beforeCounts: StoreHitCounts = zeroCounts();
      let liveAfterPurge: StoreHitCounts = zeroCounts();

      await fb.open(async b => {
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, {
          fact: SECRET_CLAIM,
          entity: slug,
          provenance: 'chat',
          request_id: randomUUID(),
        });
        await rememberOp.handler(b.ctx, {
          fact: KEPT_CLAIM,
          entity: slug,
          provenance: 'chat',
          request_id: randomUUID(),
        });
        beforeCounts = await countTokenAcrossStores(b.engine, SECRET_TOKEN);
        expect(beforeCounts.facts).toBeGreaterThan(0);
        expect(beforeCounts.content_chunks).toBeGreaterThan(0);
        expect(beforeCounts.persistence_requests).toBeGreaterThan(0);
        expect(await searchSlugs(b, SECRET_TOKEN)).toContain(slug);
      });

      const archive = join(fb.home, 'before-purge.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      await fb.open(async b => {
        await purgeFactByClaim(b, SECRET_CLAIM);
        liveAfterPurge = await countTokenAcrossStores(b.engine, SECRET_TOKEN);
      });

      const into = join(fb.home, 'restored-inline');
      const restoredResult = await restorePgliteBackup({ archive, into });
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        const afterRestore = await countTokenAcrossStores(opened.brain.engine, SECRET_TOKEN);
        const keptChunks = Number((await opened.brain.engine.executeRaw<{ n: number }>(
          'SELECT count(*)::int AS n FROM content_chunks WHERE strpos(lower(chunk_text), $1) > 0',
          [KEPT_TOKEN],
        ))[0]?.n ?? 0);
        const seal = await pageSealState(opened.brain.engine, SOURCE, slug);
        const secretSearch = await searchSlugs(opened.brain, SECRET_TOKEN);
        const keptSearch = await searchSlugs(opened.brain, KEPT_TOKEN);
        resolve({
          liveAfterPurge,
          replayState: restoredResult.purge_replay.state,
          replays: restoredResult.purge_replay.replays.map(x => [x.scope, x.outcome]),
          afterRestore,
          keptChunks: keptChunks > 0,
          seal,
          secretSearch,
          keptSearch,
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      liveAfterPurge: zeroCounts(),
      replayState: 'complete',
      replays: [['fact', 'complete']],
      afterRestore: zeroCounts(),
      keptChunks: true,
      seal: { sealed: true, body_storage: 'inline', chunkCount: expect.any(Number), staleChunks: false },
      secretSearch: [],
      keptSearch: ['people/alice-example'],
    });
    expect((r.seal as { chunkCount: number }).chunkCount).toBeGreaterThan(0);
  }, 300_000);

  test('>1 MiB segmented page with deferred chunk retirement: backup restore retires stale chunks, rebuilds & seals projection, and redacts request intent', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'notes/large-ledger-example';
      const content = largeSegmentedPage(SEG_SECRET_CLAIM, SEG_KEPT_CLAIM);
      expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(1024 * 1024);

      await fb.open(async b => {
        await b.engine.setConfig('pages.segmented_storage', 'on');
        // Force deferred retirement during flipBodyGeneration so old chunks survive the flip unless rebuilt/retired.
        await b.engine.setConfig('pages.flip_retire_max_rows', '1');
        await b.put(slug, content);
        const sealBefore = await pageSealState(b.engine, SOURCE, slug);
        expect(sealBefore.body_storage).toBe('segmented');
        // Also record a committed persistence_request and a page_segment_derivations row carrying the secret claim.
        await rememberOp.handler(b.ctx, {
          fact: SEG_SECRET_CLAIM,
          entity: slug,
          provenance: 'chat',
          request_id: randomUUID(),
        });
        await seedSegmentDerivation(b.engine, SOURCE, slug, SEG_SECRET_CLAIM);
        const countsBefore = await countTokenAcrossStores(b.engine, SEG_SECRET_TOKEN);
        expect(countsBefore.content_chunks).toBeGreaterThan(0);
        expect(countsBefore.persistence_requests).toBeGreaterThan(0);
        expect(countsBefore.page_segment_derivations).toBeGreaterThan(0);
      });

      const archive = join(fb.home, 'before-seg-purge.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      await fb.open(async b => {
        await purgeFactByClaim(b, SEG_SECRET_CLAIM);
      });

      const into = join(fb.home, 'restored-segmented');
      const restoredResult = await restorePgliteBackup({ archive, into });
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        const afterRestore = await countTokenAcrossStores(opened.brain.engine, SEG_SECRET_TOKEN);
        const seal = await pageSealState(opened.brain.engine, SOURCE, slug);
        const [pageRow] = await opened.brain.engine.executeRaw<{ id: number }>(
          'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
          [SOURCE, slug],
        );
        const segHasSecret = await segmentedBodyContains(opened.brain.engine, Number(pageRow!.id), SOURCE, [SEG_SECRET_CLAIM]);
        const segHasKept = await segmentedBodyContains(opened.brain.engine, Number(pageRow!.id), SOURCE, [SEG_KEPT_CLAIM]);
        const secretSearch = await searchSlugs(opened.brain, SEG_SECRET_TOKEN);
        const keptSearch = await searchSlugs(opened.brain, SEG_KEPT_TOKEN);
        resolve({
          replayState: restoredResult.purge_replay.state,
          replays: restoredResult.purge_replay.replays.map(x => [x.scope, x.outcome]),
          afterRestore,
          seal: { sealed: seal.sealed, body_storage: seal.body_storage, hasChunks: seal.chunkCount > 0, staleChunks: seal.staleChunks },
          segHasSecret,
          segHasKept,
          secretSearch,
          keptSearch,
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      replayState: 'complete',
      replays: [['fact', 'complete']],
      afterRestore: zeroCounts(),
      seal: { sealed: true, body_storage: 'segmented', hasChunks: true, staleChunks: false },
      segHasSecret: false,
      segHasKept: true,
      secretSearch: [],
      keptSearch: ['notes/large-ledger-example'],
    });
  }, 300_000);

  test('inline fact-purge replay sweeps page_segment_derivations on a soft-deleted segmented page and deletes consolidated takes', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const inlineSlug = 'people/alice-example';
      const deletedSegSlug = 'notes/retired-large-example';
      const consolidatedClaim = 'Synthesized consolidated take referencing ' + SECRET_TOKEN;

      await fb.open(async b => {
        await b.engine.setConfig('pages.segmented_storage', 'on');
        await b.put(inlineSlug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: inlineSlug, provenance: 'chat', request_id: randomUUID() });
        await rememberOp.handler(b.ctx, { fact: KEPT_CLAIM, entity: inlineSlug, provenance: 'chat', request_id: randomUUID() });

        // Link a consolidated take to the purged fact via facts.consolidated_into (different claim wording).
        const [pageRow] = await b.engine.executeRaw<{ id: number }>(
          'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
          [SOURCE, inlineSlug],
        );
        const [takeRow] = await b.engine.executeRaw<{ id: number }>(
          `INSERT INTO takes (page_id, row_num, claim, kind, holder) VALUES ($1, 1, $2, 'take', 'alice-example') RETURNING id`,
          [Number(pageRow!.id), consolidatedClaim],
        );
        await b.engine.executeRaw(
          'UPDATE facts SET consolidated_into = $1 WHERE source_id = $2 AND fact = $3',
          [Number(takeRow!.id), SOURCE, SECRET_CLAIM],
        );

        // Create a segmented page, seed a carrying derivation row, then soft-delete the segmented page.
        await b.put(deletedSegSlug, largeSegmentedPage(KEPT_CLAIM, 'Another non-secret baseline entry.'));
        await seedSegmentDerivation(b.engine, SOURCE, deletedSegSlug, SECRET_CLAIM, 9101);
        await b.engine.executeRaw(
          'UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2',
          [SOURCE, deletedSegSlug],
        );

        const before = await countTokenAcrossStores(b.engine, SECRET_TOKEN);
        expect(before.page_segment_derivations).toBeGreaterThan(0);
        expect(before.takes).toBeGreaterThan(0);
      });

      const archive = join(fb.home, 'before-inline-deriv-consol.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      await fb.open(async b => {
        await purgeFactByClaim(b, SECRET_CLAIM);
      });

      const into = join(fb.home, 'restored-inline-deriv-consol');
      const restoredResult = await restorePgliteBackup({ archive, into });
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        const afterRestore = await countTokenAcrossStores(opened.brain.engine, SECRET_TOKEN);
        const [remainingSweep] = await opened.brain.engine.executeRaw<{ n: number }>(
          'SELECT count(*)::int AS n FROM page_segment_derivation_purges WHERE source_id = $1',
          [SOURCE],
        );
        resolve({
          replayState: restoredResult.purge_replay.state,
          afterRestore,
          remainingSweeps: Number(remainingSweep?.n ?? 0),
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      replayState: 'complete',
      afterRestore: zeroCounts(),
      remainingSweeps: 0,
    });
  }, 300_000);

  test('archived source in restored archive deletes chunks cleanly without failing on skipped projection rebuild', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'people/alice-example';
      await fb.open(async b => {
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
      });
      const archive = join(fb.home, 'before-archived-purge.gbrain-backup');
      await fb.open(async b => {
        await b.engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [SOURCE]);
      });
      await createPgliteBackup({ root: fb.home, output: archive });
      await fb.open(async b => {
        await b.engine.executeRaw('UPDATE sources SET archived = false WHERE id = $1', [SOURCE]);
        await purgeFactByClaim(b, SECRET_CLAIM);
      });

      const into = join(fb.home, 'restored-archived-source');
      const restoredResult = await restorePgliteBackup({ archive, into });
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        const afterRestore = await countTokenAcrossStores(opened.brain.engine, SECRET_TOKEN);
        resolve({ replayState: restoredResult.purge_replay.state, afterRestore });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({ replayState: 'complete', afterRestore: zeroCounts() });
  }, 300_000);

  test('holding-page fact-purge replay from purge-events.jsonl scrubs holding-page bodies, versions, and rebuilt chunks', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const entitySlug = 'people/alice-example';
      const holdingSlug = 'memory/unattributed';
      await fb.open(async b => {
        await b.put(holdingSlug, beliefPage({ prose: 'Holding page for unattributed entity facts.', facts: [SECRET_CLAIM, KEPT_CLAIM] }));
        await b.engine.executeRaw(
          'UPDATE facts SET entity_slug = $1, source_markdown_slug = $2 WHERE source_id = $3 AND fact = $4',
          [entitySlug, holdingSlug, SOURCE, SECRET_CLAIM],
        );
        const before = await countTokenAcrossStores(b.engine, SECRET_TOKEN);
        expect(before.facts).toBeGreaterThan(0);
        expect(before.content_chunks).toBeGreaterThan(0);
      });

      const archive = join(fb.home, 'before-holding-purge.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      await fb.open(async b => {
        await purgeFactByClaim(b, SECRET_CLAIM);
      });

      const into = join(fb.home, 'restored-holding-purge');
      const restoredResult = await restorePgliteBackup({ archive, into });
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        const afterRestore = await countTokenAcrossStores(opened.brain.engine, SECRET_TOKEN);
        const seal = await pageSealState(opened.brain.engine, SOURCE, holdingSlug);
        const keptSearch = await searchSlugs(opened.brain, KEPT_TOKEN);
        resolve({
          replayState: restoredResult.purge_replay.state,
          afterRestore,
          sealed: seal.sealed && seal.chunkCount > 0,
          keptSearch,
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      replayState: 'complete',
      afterRestore: zeroCounts(),
      sealed: true,
      keptSearch: [expect.stringContaining('unattributed')],
    });
  }, 300_000);

  test('fail closed on PGLite: incomplete request census stops restore and never publishes or reports complete', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'people/alice-example';
      await fb.open(async b => {
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
      });
      const archive = join(fb.home, 'fail-census.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });
      let purgeRequestId = '';
      await fb.open(async b => {
        const res = await purgeFactByClaim(b, SECRET_CLAIM);
        purgeRequestId = String(res.request_id);
      });

      const into = join(fb.home, 'restored-fail-census');
      __setPurgeReplayFaultForTests('incomplete_census');
      try {
        await restorePgliteBackup({ archive, into });
        resolve({ threw: null, published: existsSync(join(into, '.gbrain', 'brain.pglite')) });
      } catch (error) {
        resolve({
          threw: (error as { code?: string }).code ?? String(error),
          namesRequest: String((error as Error).message).includes(purgeRequestId),
          published: existsSync(join(into, '.gbrain', 'brain.pglite')),
        });
      }
    }));

    expect(r).toEqual({ threw: 'purge_replay_incomplete', namesRequest: true, published: false });
  }, 300_000);

  test('fail closed on PGLite: chunk rebuild failure stops restore and never publishes or reports complete', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'people/alice-example';
      await fb.open(async b => {
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
      });
      const archive = join(fb.home, 'fail-rebuild.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });
      await fb.open(async b => {
        await purgeFactByClaim(b, SECRET_CLAIM);
      });

      const into = join(fb.home, 'restored-fail-rebuild');
      __setPurgeReplayFaultForTests('chunk_rebuild_fail');
      try {
        await restorePgliteBackup({ archive, into });
        resolve({ threw: null, published: existsSync(join(into, '.gbrain', 'brain.pglite')) });
      } catch (error) {
        resolve({
          threw: (error as { code?: string }).code ?? String(error),
          published: existsSync(join(into, '.gbrain', 'brain.pglite')),
        });
      }
    }));

    expect(r).toEqual({ threw: 'purge_replay_incomplete', published: false });
  }, 300_000);

  test('secondary privacy stores, unconditional query_cache clear, and version carriers on PGLite backup restore', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'people/alice-example';
      await fb.open(async b => {
        await b.put(slug, beliefPage({
          prose: 'Alice Example is an engineer.',
          facts: [{ claim: 'Historical context note', context: `heard ${SECRET_CLAIM}` }],
        }));
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
        const [factRow] = await b.engine.executeRaw<{ id: number }>(
          'SELECT id FROM facts WHERE source_id = $1 AND fact = $2 ORDER BY id LIMIT 1',
          [SOURCE, SECRET_CLAIM],
        );
        const [pageRow] = await b.engine.executeRaw<{ id: number }>(
          'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
          [SOURCE, slug],
        );
        const [reqRow] = await b.engine.executeRaw<{ id: string; principal_kind: string; principal_id: string; source_incarnation: string }>(
          'SELECT id::text AS id, principal_kind, principal_id, source_incarnation::text AS source_incarnation FROM persistence_requests WHERE source_id = $1 ORDER BY sequence DESC LIMIT 1',
          [SOURCE],
        );
        const factId = Number(factRow!.id);
        const pageId = Number(pageRow!.id);
        await b.engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `INSERT INTO query_cache (id, query_text, source_id, results) VALUES ($1, $2, $3, $4::text::jsonb)`,
            [randomUUID(), SECRET_TOKEN, SOURCE, JSON.stringify([{ text: SECRET_CLAIM }])],
          );
          await tx.executeRaw(
            `INSERT INTO core_edit_notices (source_id, slug, page_id, base_text, actor) VALUES ($1, $2, $3, $4, 'example')`,
            [SOURCE, slug, pageId, SECRET_CLAIM],
          );
          const [gen] = await tx.executeRaw<{ id: number }>(
            `INSERT INTO derived_generations (source_id, kind, owner_key, state, operation_id, item_set_hash) VALUES ($1, 'example', 'fact:' || $2, 'superseded', 'op-12501', 'hash-12501') RETURNING id`,
            [SOURCE, slug],
          );
          await tx.executeRaw(
            `INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, preimage) VALUES ($1, $2, 'id-12501', 'published', $3::text::jsonb)`,
            [gen!.id, slug, JSON.stringify({ text: SECRET_CLAIM })],
          );
          await tx.executeRaw(
            `INSERT INTO decide_review_queue (kind, source_id, a_ref, b_ref, evidence) VALUES ('withdraw', $1, $2, '*', $3)`,
            [SOURCE, String(factId), SECRET_CLAIM],
          );
          await tx.executeRaw(
            `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector, fact_id, page_slug) VALUES ($1, 'loop-12501', 'decision_pending', $2, 'manual', $3, $4)`,
            [SOURCE, SECRET_CLAIM, factId, slug],
          );
          await tx.executeRaw(
            `INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id) VALUES ($1, $2, 'ch-12501', 'v1', 'run-12501', $3, 'belief', 'alice-example', 0.8, 'test-model')`,
            [SOURCE, slug, SECRET_CLAIM],
          );
          const [hold] = await tx.executeRaw<{ id: string }>(
            `INSERT INTO write_gate_holds (kind, source_id, slug, fingerprint, detector_version, tier, payload) VALUES ('fact', $1, $2, 'fp-12501', 1, 'high', $3::text::jsonb) RETURNING id::text AS id`,
            [SOURCE, slug, JSON.stringify({ fact: SECRET_CLAIM })],
          );
          await tx.executeRaw(
            `INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict) VALUES ('write_gate_holds', $1, $2, 'ch-12501', 'high', 1, 'flag')`,
            [hold!.id, SOURCE],
          );
          await tx.executeRaw(
            `INSERT INTO persistence_effects (request_id, kind, data, state, source_id) VALUES ($1::uuid, 'git', $2::text::jsonb, 'committed', $3) ON CONFLICT DO NOTHING`,
            [reqRow!.id, JSON.stringify({ slug, commit_line: `Remember ${SECRET_CLAIM}`, commit_trailers: [`gbrain-reason: ${SECRET_CLAIM}`] }), SOURCE],
          );
        }, TEST_WRITE_ATTRIBUTION));
      });

      const archive = join(fb.home, 'secondary-stores.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      await fb.open(async b => {
        await purgeFactByClaim(b, SECRET_CLAIM);
      });

      const into = join(fb.home, 'restored-secondary');
      const restoredResult = await restorePgliteBackup({ archive, into });
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        const count = async (sql: string, params: unknown[] = []) =>
          Number((await opened.brain.engine.executeRaw<{ n: number }>(sql, params))[0]?.n ?? 0);
        resolve({
          state: restoredResult.purge_replay.state,
          queryCache: await count('SELECT count(*)::int AS n FROM query_cache'),
          coreEditNotices: await count('SELECT count(*)::int AS n FROM core_edit_notices WHERE base_text IS NOT NULL'),
          genItems: await count("SELECT count(*)::int AS n FROM derived_generation_items WHERE strpos(lower(preimage::text), $1) > 0", [SECRET_TOKEN]),
          reviewQueue: await count("SELECT count(*)::int AS n FROM decide_review_queue WHERE source_id = $1", [SOURCE]),
          openLoops: await count("SELECT count(*)::int AS n FROM open_loops WHERE source_id = $1", [SOURCE]),
          takeProposals: await count("SELECT count(*)::int AS n FROM take_proposals WHERE source_id = $1", [SOURCE]),
          writeGateHolds: await count("SELECT count(*)::int AS n FROM write_gate_holds WHERE source_id = $1", [SOURCE]),
          writeGateReceipts: await count("SELECT count(*)::int AS n FROM write_gate_receipts WHERE source_id = $1", [SOURCE]),
          gitEffectsCarrying: await count("SELECT count(*)::int AS n FROM persistence_effects WHERE source_id = $1 AND strpos(lower(data::text), $2) > 0", [SOURCE, SECRET_TOKEN]),
          reqCarrying: await count("SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = $1 AND strpos(lower(COALESCE(intent::text, '')), $2) > 0", [SOURCE, SECRET_TOKEN]),
          versionCarriers: await count("SELECT count(*)::int AS n FROM belief_redactions WHERE source_id = $1", [SOURCE]),
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      state: 'complete',
      queryCache: 0,
      coreEditNotices: 0,
      genItems: 0,
      reviewQueue: 0,
      openLoops: 0,
      takeProposals: 0,
      writeGateHolds: 0,
      writeGateReceipts: 0,
      gitEffectsCarrying: 0,
      reqCarrying: 0,
      versionCarriers: expect.any(Number),
    });
    expect((r.versionCarriers as number)).toBeGreaterThan(0);
  }, 300_000);

  test('unbacked-entity copy on memory/unattributed is purged and tombstoned while another entity on the target page is preserved', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const targetSlug = 'people/alice-example';
      const otherEntity = 'people/bob-example';
      const unbackedName = 'alice-unbacked-example';
      const holdingSlug = 'memory/unattributed';
      await fb.open(async b => {
        await b.put(targetSlug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await b.put(otherEntity, beliefPage({ prose: 'Bob Example is an advisor.' }));
        await b.put(holdingSlug, beliefPage({ prose: 'Unattributed holding notes.', facts: [SECRET_CLAIM, KEPT_CLAIM] }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: targetSlug, provenance: 'chat', request_id: randomUUID() });
        await rememberOp.handler(b.ctx, { fact: KEPT_CLAIM, entity: targetSlug, provenance: 'chat', request_id: randomUUID() });
        // Tag memory/unattributed's fenced copy with an unbacked name key AND seed another entity's same-claim fact whose source_markdown_slug is people/alice-example.
        await b.engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
          await tx.executeRaw(
            `UPDATE facts SET entity_slug = $2 WHERE source_id = $1 AND source_markdown_slug = $3 AND fact = $4`,
            [SOURCE, unbackedName, holdingSlug, SECRET_CLAIM],
          );
          await tx.executeRaw(
            `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, source, visibility, confidence)
             VALUES ($1, $2, $3, $4, 'chat', 'world', 0.9)`,
            [SOURCE, otherEntity, targetSlug, SECRET_CLAIM],
          );
        }, TEST_WRITE_ATTRIBUTION));
      });

      const archive = join(fb.home, 'unbacked-holding.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      await fb.open(async b => {
        const [aliceRow] = await b.engine.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = $1 AND entity_slug = $2 AND fact = $3 LIMIT 1`,
          [SOURCE, targetSlug, SECRET_CLAIM],
        );
        expect(aliceRow).toBeDefined();
        const dry = await purgeOp.handler(b.ctx, { id: Number(aliceRow!.id), dry_run: true }) as { confirm_token: string; expected_revision: string };
        await purgeOp.handler(b.ctx, { id: Number(aliceRow!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, reason: 'purge alice claim' });
      });

      const into = join(fb.home, 'restored-unbacked-holding');
      const restoredResult = await restorePgliteBackup({ archive, into });
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        const [aliceFacts] = await opened.brain.engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM facts WHERE source_id = $1 AND entity_slug = $2 AND fact = $3`,
          [SOURCE, targetSlug, SECRET_CLAIM],
        );
        const [unbackedFacts] = await opened.brain.engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM facts WHERE source_id = $1 AND entity_slug = $2 AND fact = $3`,
          [SOURCE, unbackedName, SECRET_CLAIM],
        );
        const [otherEntityFacts] = await opened.brain.engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM facts WHERE source_id = $1 AND entity_slug = $2 AND fact = $3`,
          [SOURCE, otherEntity, SECRET_CLAIM],
        );
        const [holdingTombstone] = await opened.brain.engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM fact_purges WHERE source_id = $1 AND subject = $2`,
          [SOURCE, holdingSlug],
        );
        const [holdingChunks] = await opened.brain.engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM content_chunks c JOIN pages p ON p.id = c.page_id
           WHERE p.source_id = $1 AND p.slug = $2 AND strpos(lower(c.chunk_text), $3) > 0`,
          [SOURCE, holdingSlug, SECRET_TOKEN],
        );
        const holdingSeal = await pageSealState(opened.brain.engine, SOURCE, holdingSlug);
        resolve({
          state: restoredResult.purge_replay.state,
          aliceFacts: Number(aliceFacts?.n ?? 0),
          unbackedFacts: Number(unbackedFacts?.n ?? 0),
          otherEntityFacts: Number(otherEntityFacts?.n ?? 0),
          holdingTombstone: Number(holdingTombstone?.n ?? 0),
          holdingChunks: Number(holdingChunks?.n ?? 0),
          holdingSealed: holdingSeal.sealed,
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      state: 'complete',
      aliceFacts: 0,
      unbackedFacts: 0,
      otherEntityFacts: 1,
      holdingTombstone: 1,
      holdingChunks: 0,
      holdingSealed: true,
    });
  }, 300_000);

  test('uncovered (default) brain crash/fail retry resumes from durable config marker and seals page cleanly', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'people/alice-example';
      await fb.open(async b => {
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
        await rememberOp.handler(b.ctx, { fact: KEPT_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
      });

      const archive = join(fb.home, 'uncovered-retry.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      await fb.open(async b => {
        await purgeFactByClaim(b, SECRET_CLAIM);
      });

      const into = join(fb.home, 'restored-uncovered-retry');
      // Restore first with no mirror? No: simulate an uncovered brain by removing coverage events after extracting, or using replayPurges directly on a PGLite clone without coverage!
      await withoutOriginal(fb.home, () => restorePgliteBackup({ archive, into, purgeMirror: join(fb.home, 'nonexistent-mirror.jsonl') }));
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        // Turn this restored brain into an uncovered (default) brain with no coverage stream.
        await opened.brain.engine.executeRaw(`DELETE FROM belief_events WHERE source_id = $1 AND subject_kind = 'coverage'`, [SOURCE]);
        const lines = readPurgeMirror(purgeMirrorPath());
        const archivedAt = new Date(0).toISOString();

        __setPurgeReplayFaultForTests('chunk_rebuild_fail');
        let threw: string | null = null;
        try {
          await replayPurges(opened.brain.engine, { lines, archivedAt, apply: true });
        } catch (error) {
          threw = (error as { code?: string }).code ?? String(error);
        } finally {
          __setPurgeReplayFaultForTests(null);
        }

        // Delete any page_segment_derivation_purges and page_projection_jobs so retry relies ONLY on the durable config marker.
        await opened.brain.engine.executeRaw('DELETE FROM page_segment_derivation_purges');
        await opened.brain.engine.executeRaw('DELETE FROM page_projection_jobs');
        const pendingBeforeRetry = await readPendingPurgeReplays(opened.brain.engine);
        const doctorPendingRaw = await beliefLedgerEntry.run({ engine: opened.brain.engine, tier: 'fast', doFix: false, dryRun: false } as unknown as DoctorContext);
        const doctorWhilePending = Array.isArray(doctorPendingRaw) ? doctorPendingRaw[0]?.status : undefined;
        const sealBeforeRetry = await pageSealState(opened.brain.engine, SOURCE, slug);

        const retried = await replayPurges(opened.brain.engine, { lines, archivedAt, apply: true });
        const pendingAfterRetry = await readPendingPurgeReplays(opened.brain.engine);
        const doctorAfterRaw = await beliefLedgerEntry.run({ engine: opened.brain.engine, tier: 'fast', doFix: false, dryRun: false } as unknown as DoctorContext);
        const doctorAfterRetry = Array.isArray(doctorAfterRaw) ? doctorAfterRaw[0]?.status : undefined;
        const sealAfterRetry = await pageSealState(opened.brain.engine, SOURCE, slug);

        resolve({
          threw,
          pendingBeforeRetry: pendingBeforeRetry.map(p => p.source_id),
          doctorWhilePending,
          sealedBeforeRetry: sealBeforeRetry.sealed,
          retriedState: retried.state,
          pendingAfterRetry: pendingAfterRetry.map(p => p.source_id),
          doctorAfterRetry,
          sealedAfterRetry: sealAfterRetry.sealed && sealAfterRetry.chunkCount > 0,
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      threw: 'purge_replay_incomplete',
      pendingBeforeRetry: [SOURCE],
      doctorWhilePending: 'warn',
      sealedBeforeRetry: false,
      retriedState: 'complete',
      pendingAfterRetry: [],
      doctorAfterRetry: 'ok',
      sealedAfterRetry: true,
    });
  }, 300_000);

  test('archived unrelated stalled page_segment_derivation_purges row does not break a zero-replay restore', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'people/alice-example';
      const unrelatedSweepId = randomUUID();
      await fb.open(async b => {
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        // Seed an unrelated pre-existing stalled live derivation purge row in the archive before backup.
        await b.engine.executeRaw(
          `INSERT INTO page_segment_derivation_purges (request_id, source_id, page_ids, needles, patterns, phase, stalled_at, stalled_reason)
           VALUES ($1::uuid, $2, ARRAY[]::integer[], ARRAY['old-live-claim'], ARRAY['%old-live-claim%'], 'sweep', now(), 'paid_row_unreadable')`,
          [unrelatedSweepId, SOURCE],
        );
      });

      const archive = join(fb.home, 'archived-live-sweep.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      const into = join(fb.home, 'restored-archived-live-sweep');
      const restoredResult = await restorePgliteBackup({ archive, into });
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        const [sweepStillThere] = await opened.brain.engine.executeRaw<{ n: number }>(
          'SELECT count(*)::int AS n FROM page_segment_derivation_purges WHERE request_id = $1::uuid',
          [unrelatedSweepId],
        );
        const recorded = await readRestorePurgeReplay(opened.brain.engine);
        resolve({
          state: restoredResult.purge_replay.state,
          sweepStillThere: Number(sweepStillThere?.n ?? 0),
          recorded: recorded.map(x => x.purge_replay),
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      state: 'none',
      sweepStillThere: 1,
      recorded: ['none'],
    });
  }, 300_000);

  test('hash-only stores (write_gate_holds and take_proposals) are cleared even on partial replay when no facts/takes exist in archive', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'people/alice-example';
      let factHash = '';
      await fb.open(async b => {
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
        const [row] = await b.engine.executeRaw<{ fp: string }>(
          'SELECT gbrain_fact_fingerprint($1) AS fp',
          [SECRET_CLAIM],
        );
        factHash = row!.fp;
        await b.engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
          await tx.executeRaw(
            `INSERT INTO write_gate_holds (kind, source_id, slug, fingerprint, detector_version, tier, payload)
             VALUES ('fact', $1, $2, $3, 1, 'high', $4::text::jsonb)`,
            [SOURCE, slug, factHash, JSON.stringify({ fact: SECRET_CLAIM })],
          );
          await tx.executeRaw(
            `INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id)
             VALUES ($1, $2, 'ch-partial-12501', 'v1', 'run-partial-12501', $3, 'belief', 'alice-example', 0.8, 'test-model')`,
            [SOURCE, slug, SECRET_CLAIM],
          );
        }, TEST_WRITE_ATTRIBUTION));
      });

      const archive = join(fb.home, 'partial-hash-stores.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      await fb.open(async b => {
        await purgeFactByClaim(b, SECRET_CLAIM);
      });

      // Restore first with no mirror, delete the facts/takes row from the restored clone so replay has claims.length === 0 (partial), then replay from mirror.
      const into = join(fb.home, 'restored-partial-hash-stores');
      await withoutOriginal(fb.home, () => restorePgliteBackup({ archive, into, purgeMirror: join(fb.home, 'nonexistent-mirror.jsonl') }));
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        await opened.brain.engine.executeRaw('DELETE FROM facts WHERE source_id = $1 AND gbrain_fact_fingerprint(fact) = $2', [SOURCE, factHash]);
        const lines = readPurgeMirror(purgeMirrorPath());
        const replayed = await replayPurges(opened.brain.engine, { lines, archivedAt: new Date(0).toISOString(), apply: true });
        const [holds] = await opened.brain.engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM write_gate_holds WHERE source_id = $1', [SOURCE]);
        const [proposals] = await opened.brain.engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM take_proposals WHERE source_id = $1', [SOURCE]);
        resolve({
          state: replayed.state,
          holds: Number(holds?.n ?? 0),
          proposals: Number(proposals?.n ?? 0),
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      state: 'partial',
      holds: 0,
      proposals: 0,
    });
  }, 300_000);

  test('multi-source restore preserves unverified purge_replay state and doctor warning on source B when source A triggers deferred rebuilds', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const sourceB = 'fact-replay-12501-b';
      const slugA = 'people/alice-example';
      const slugB = 'people/bob-example';
      let incarnationB = '';
      await fb.open(async b => {
        await b.put(slugA, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slugA, provenance: 'chat', request_id: randomUUID() });
        await rememberOp.handler(b.ctx, { fact: KEPT_CLAIM, entity: slugA, provenance: 'chat', request_id: randomUUID() });
        // Register a second covered source B in the same brain.
        await b.engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceB, join(fb.home, 'content-b')]);
        const [srcRow] = await b.engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [sourceB]);
        incarnationB = srcRow!.incarnation;
        const { enableBeliefLedger } = await import('../src/core/belief/coverage.ts');
        await enableBeliefLedger(b.engine, sourceB);
      });

      const archive = join(fb.home, 'multi-source-unverified.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      const unverifiedReqId = randomUUID();
      await fb.open(async b => {
        await purgeFactByClaim(b, SECRET_CLAIM);
        const { appendPurgeIntent } = await import('../src/core/belief/purge-mirror.ts');
        appendPurgeIntent({
          request: unverifiedReqId,
          request_id: unverifiedReqId,
          source_id: sourceB,
          source_incarnation: incarnationB,
          scope: 'fact',
          purge_epoch: 1,
          facts: [{ fact_hash: 'deadbeef'.repeat(8), visibility: 'world', subject: slugB }],
          takes: [],
          lifetimes: [],
        });
      });

      const into = join(fb.home, 'restored-multi-source');
      const restoredResult = await restorePgliteBackup({ archive, into });
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        const recorded = await readRestorePurgeReplay(opened.brain.engine);
        const bySource = Object.fromEntries(recorded.map(x => [x.source_id, { state: x.purge_replay, replayCount: x.replays.length }]));
        const doctorRaw = await beliefLedgerEntry.run({ engine: opened.brain.engine, tier: 'fast', doFix: false, dryRun: false } as unknown as DoctorContext);
        const doctorCheck = Array.isArray(doctorRaw) ? doctorRaw[0] : undefined;
        resolve({
          overallState: restoredResult.purge_replay.state,
          sourceA: bySource[SOURCE],
          sourceB: bySource[sourceB],
          doctorStatus: doctorCheck?.status,
          doctorMentionsB: Boolean(doctorCheck?.message?.includes(sourceB)),
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      overallState: 'unverified',
      sourceA: { state: 'complete', replayCount: 1 },
      sourceB: { state: 'unverified', replayCount: 1 },
      doctorStatus: 'warn',
      doctorMentionsB: true,
    });
  }, 300_000);

  test('multi-subject fact replay writes take_purges for every subject even when memory/unattributed is first, and incremental census sweeps newly-unbacked claims after a bare-slug page purge', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const entitySlug = 'people/alice-example';
      const bareSlug = 'alice-bare-example';
      const holdingSlug = 'memory/unattributed';
      const bareClaim = 'Alice Bare keeps the emerald-ibis backup code in the attic';
      const bareToken = 'emerald-ibis';
      let entityHash = '';
      let bareHash = '';
      let bareContentHash = '';
      let secretId = 0, bareId = 0, takeId = 0, pageIds: Record<string, number> = {};
      let incarnation = '';
      await fb.open(async b => {
        await b.put(entitySlug, beliefPage({ prose: 'Alice Example is an engineer.', takes: [SECRET_CLAIM, KEPT_CLAIM] }));
        await b.put(bareSlug, beliefPage({ prose: 'Bare slug page for Alice.' }));
        await b.put(holdingSlug, beliefPage({ prose: 'Holding page.', facts: [bareClaim] }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: entitySlug, provenance: 'chat', request_id: randomUUID() });
        await rememberOp.handler(b.ctx, { fact: bareClaim, entity: bareSlug, provenance: 'chat', request_id: randomUUID() });
        await b.engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
          // Move the holding-page fact onto bareSlug as entity_slug (backed while bareSlug exists, becomes unbacked once bareSlug page is purged!).
          await tx.executeRaw(
            'UPDATE facts SET entity_slug = $2 WHERE source_id = $1 AND source_markdown_slug = $3 AND fact = $4',
            [SOURCE, bareSlug, holdingSlug, bareClaim],
          );
          await tx.executeRaw(
            'DELETE FROM facts WHERE source_id = $1 AND entity_slug = $2 AND source_markdown_slug = $2 AND fact = $3',
            [SOURCE, bareSlug, bareClaim],
          );
        }, TEST_WRITE_ATTRIBUTION));
        const [inc] = await b.engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [SOURCE]);
        incarnation = inc!.incarnation;
        const [eh] = await b.engine.executeRaw<{ fp: string }>('SELECT gbrain_fact_fingerprint($1) AS fp', [SECRET_CLAIM]);
        const [bh] = await b.engine.executeRaw<{ fp: string }>('SELECT gbrain_fact_fingerprint($1) AS fp', [bareClaim]);
        const [bp] = await b.engine.executeRaw<{ content_hash: string }>('SELECT content_hash FROM pages WHERE source_id = $1 AND slug = $2', [SOURCE, bareSlug]);
        entityHash = eh!.fp;
        bareHash = bh!.fp;
        bareContentHash = bp!.content_hash;
        const factId = async (claim: string) => Number((await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2', [SOURCE, claim]))[0]!.id);
        secretId = await factId(SECRET_CLAIM);
        bareId = await factId(bareClaim);
        pageIds = Object.fromEntries((await b.engine.executeRaw<{ id: number; slug: string }>('SELECT id, slug FROM pages WHERE source_id = $1', [SOURCE])).map(p => [p.slug, Number(p.id)]));
        takeId = Number((await b.engine.executeRaw<{ id: number }>('SELECT k.id FROM takes k JOIN pages p ON p.id = k.page_id WHERE p.source_id = $1 AND k.claim = $2', [SOURCE, SECRET_CLAIM]))[0]!.id);
      });

      const archive = join(fb.home, 'multi-subject-and-unbacked-census.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });

      const into = join(fb.home, 'restored-multi-subject');
      await withoutOriginal(fb.home, () => restorePgliteBackup({ archive, into, purgeMirror: join(fb.home, 'nonexistent-mirror.jsonl') }));
      const opened = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        const reqMulti = randomUUID();
        const reqPage = randomUUID();
        const reqFactAfterPage = randomUUID();
        const t1 = new Date(Date.now() + 1000).toISOString();
        const t2 = new Date(Date.now() + 2000).toISOString();
        const t3 = new Date(Date.now() + 3000).toISOString();
        const syntheticLines = [
          // 1. Multi-subject fact intent with memory/unattributed FIRST (simulating unordered purgeLinesFromDatabase heap order)
          {
            kind: 'intent' as const, request: reqMulti, request_id: reqMulti, source_id: SOURCE, source_incarnation: incarnation,
            scope: 'fact' as const, recorded_at: t1, purge_epoch: 1,
            facts: [
              { fact_hash: entityHash, visibility: 'world', subject: holdingSlug, page_id: pageIds[holdingSlug]! },
              { fact_hash: entityHash, visibility: 'world', subject: entitySlug, page_id: pageIds[entitySlug]! },
            ],
            takes: [entityHash], lifetimes: [], fact_ids: [secretId], take_ids: [takeId],
          },
          { kind: 'committed' as const, request: reqMulti, recorded_at: t1 },
          // 2. Page purge deleting bareSlug (flips holding-page fact from backed -> unbacked mid-restore!)
          {
            kind: 'intent' as const, request: reqPage, request_id: reqPage, source_id: SOURCE, source_incarnation: incarnation,
            scope: 'page' as const, slug: bareSlug, content_hashes: [bareContentHash], recorded_at: t2, purge_epoch: 2,
            facts: [], takes: [], lifetimes: [],
          },
          { kind: 'committed' as const, request: reqPage, recorded_at: t2 },
          // 3. Subsequent entity-scoped fact purge whose subject is people/alice-example; before reqPage ran, bareClaim on bareSlug was backed and matched 0 rows in replayRun!
          {
            kind: 'intent' as const, request: reqFactAfterPage, request_id: reqFactAfterPage, source_id: SOURCE, source_incarnation: incarnation,
            scope: 'fact' as const, recorded_at: t3, purge_epoch: 3,
            facts: [{ fact_hash: bareHash, visibility: 'world', subject: entitySlug }],
            takes: [], lifetimes: [], fact_ids: [bareId],
          },
          { kind: 'committed' as const, request: reqFactAfterPage, recorded_at: t3 },
        ];

        const replayed = await replayPurges(opened.brain.engine, { lines: syntheticLines, archivedAt: new Date(0).toISOString(), apply: true });
        const takeSubjects = (await opened.brain.engine.executeRaw<{ subject: string }>(
          'SELECT subject FROM take_purges WHERE source_id = $1 AND request_id = $2::uuid ORDER BY subject',
          [SOURCE, reqMulti],
        )).map(x => x.subject);
        const secretAfter = await countTokenAcrossStores(opened.brain.engine, SECRET_TOKEN);
        const bareAfter = await countTokenAcrossStores(opened.brain.engine, bareToken);
        resolve({
          state: replayed.state,
          takeSubjects,
          secretChunks: secretAfter.content_chunks,
          secretTakes: secretAfter.takes,
          bareFacts: bareAfter.facts,
          bareChunks: bareAfter.content_chunks,
          bareRequests: bareAfter.persistence_requests,
        });
      } finally {
        await opened.close();
      }
    }));

    expect(r).toEqual({
      state: 'complete',
      takeSubjects: ['memory/unattributed', 'people/alice-example'],
      secretChunks: 0,
      secretTakes: 0,
      bareFacts: 0,
      bareChunks: 0,
      bareRequests: 0,
    });
  }, 300_000);
});

/** The owner at a terminal, who says that the record lacks no later purge. */
const owner = { interactive: () => true, ask: async () => 'no later purge' };

for (const engineCase of testBackends().map(beliefEngineCase)) {
  if (engineCase.name !== 'postgres') continue;

  describe('issue #12501: fact-purge replay chunks & request intent redaction (Postgres beliefs replay-purges)', () => {
    test('regular inline page: dry run mutates nothing, --apply scrubs chunks & persistence_requests.intent, seals projection, and is idempotent', async () => {
      const r = await collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        const slug = 'people/alice-example';
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
        await rememberOp.handler(b.ctx, { fact: KEPT_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });

        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        const clones = [0, 1].map(() => `gbrain_test_12501_${randomUUID().replace(/-/g, '').slice(0, 16)}`);
        for (const clone of clones) await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const engines = clones.map(() => new PostgresEngine());
        try {
          await purgeFactByClaim(b, SECRET_CLAIM);
          for (const [i, clone] of clones.entries()) {
            url.pathname = `/${clone}`;
            await engines[i]!.connect({ database_url: url.toString(), poolSize: 2 });
          }
          const [viaMirror, viaDb] = engines;

          // Dry run must leave zero mutations
          const beforeDry = await countTokenAcrossStores(viaMirror!, SECRET_TOKEN);
          const dry = await replayPurgesCli(viaMirror!, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath()]);
          const afterDry = await countTokenAcrossStores(viaMirror!, SECRET_TOKEN);

          // Apply via purge mirror
          const applied = await replayPurgesCli(viaMirror!, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'], owner);
          const afterApply = await countTokenAcrossStores(viaMirror!, SECRET_TOKEN);
          const sealMirror = await pageSealState(viaMirror!, b.sourceId, slug);
          const mirrorBrain: BeliefBrain = { ...b, engine: viaMirror!, ctx: { ...b.ctx, engine: viaMirror! } };
          const secretSearch = await searchSlugs(mirrorBrain, SECRET_TOKEN);
          const keptSearch = await searchSlugs(mirrorBrain, KEPT_TOKEN);

          // Second --apply must be cleanly idempotent
          const secondApply = await replayPurgesCli(viaMirror!, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'], owner);
          const afterSecond = await countTokenAcrossStores(viaMirror!, SECRET_TOKEN);

          // Apply via pre-restore database
          const fromDb = await replayPurgesFromDatabase(viaDb!, b.engine, archivedAt);
          const afterDb = await countTokenAcrossStores(viaDb!, SECRET_TOKEN);
          const sealDb = await pageSealState(viaDb!, b.sourceId, slug);

          resolve({
            dryApplied: dry.value.applied,
            dryPreserved: JSON.stringify(beforeDry) === JSON.stringify(afterDry) && beforeDry.content_chunks > 0 && beforeDry.persistence_requests > 0,
            appliedState: applied.value.state,
            afterApply,
            sealMirror: { sealed: sealMirror.sealed, hasChunks: sealMirror.chunkCount > 0 },
            secretSearch,
            keptSearch,
            secondState: secondApply.value.state,
            afterSecond,
            fromDbState: fromDb.state,
            afterDb,
            sealDb: { sealed: sealDb.sealed, hasChunks: sealDb.chunkCount > 0 },
          });
        } finally {
          for (const e of engines) await e.disconnect().catch(() => undefined);
          for (const clone of clones) await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));

      expect(r).toEqual({
        dryApplied: false,
        dryPreserved: true,
        appliedState: 'complete',
        afterApply: zeroCounts(),
        sealMirror: { sealed: true, hasChunks: true },
        secretSearch: [],
        keptSearch: ['people/alice-example'],
        secondState: 'none',
        afterSecond: zeroCounts(),
        fromDbState: 'complete',
        afterDb: zeroCounts(),
        sealDb: { sealed: true, hasChunks: true },
      });
    }, 300_000);

    test('>1 MiB segmented page with deferred chunk retirement on Postgres: replay-purges --apply retires stale chunks, rebuilds & seals projection, and redacts request intent', async () => {
      const r = await collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        const slug = 'notes/large-ledger-example';
        await b.engine.setConfig('pages.segmented_storage', 'on');
        await b.engine.setConfig('pages.flip_retire_max_rows', '1');
        await b.put(slug, largeSegmentedPage(SEG_SECRET_CLAIM, SEG_KEPT_CLAIM));
        await rememberOp.handler(b.ctx, { fact: SEG_SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
        await seedSegmentDerivation(b.engine, b.sourceId, slug, SEG_SECRET_CLAIM);
        const beforeSeg = await countTokenAcrossStores(b.engine, SEG_SECRET_TOKEN);
        expect(beforeSeg.content_chunks).toBeGreaterThan(0);
        expect(beforeSeg.persistence_requests).toBeGreaterThan(0);
        expect(beforeSeg.page_segment_derivations).toBeGreaterThan(0);

        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        const clone = `gbrain_test_12501_seg_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const restored = new PostgresEngine();
        try {
          await purgeFactByClaim(b, SEG_SECRET_CLAIM);
          url.pathname = `/${clone}`;
          await restored.connect({ database_url: url.toString(), poolSize: 2 });

          const applied = await replayPurgesCli(restored, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'], owner);
          const afterApply = await countTokenAcrossStores(restored, SEG_SECRET_TOKEN);
          const seal = await pageSealState(restored, b.sourceId, slug);
          const restoredBrain: BeliefBrain = { ...b, engine: restored, ctx: { ...b.ctx, engine: restored } };
          const secretSearch = await searchSlugs(restoredBrain, SEG_SECRET_TOKEN);
          const keptSearch = await searchSlugs(restoredBrain, SEG_KEPT_TOKEN);
          resolve({
            state: applied.value.state,
            afterApply,
            seal: { sealed: seal.sealed, body_storage: seal.body_storage, hasChunks: seal.chunkCount > 0, staleChunks: seal.staleChunks },
            secretSearch,
            keptSearch,
          });
        } finally {
          await restored.disconnect().catch(() => undefined);
          await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));

      expect(r).toEqual({
        state: 'complete',
        afterApply: zeroCounts(),
        seal: { sealed: true, body_storage: 'segmented', hasChunks: true, staleChunks: false },
        secretSearch: [],
        keptSearch: ['notes/large-ledger-example'],
      });
    }, 300_000);

    test('fail closed on Postgres: incomplete request census aborts replay-purges --apply and rolls back completely', async () => {
      const r = await collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        const slug = 'people/alice-example';
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });

        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        const clone = `gbrain_test_12501_fc_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const restored = new PostgresEngine();
        try {
          await purgeFactByClaim(b, SECRET_CLAIM);
          url.pathname = `/${clone}`;
          await restored.connect({ database_url: url.toString(), poolSize: 2 });

          __setPurgeReplayFaultForTests('incomplete_census');
          let threw: string | null = null;
          try {
            await replayPurgesCli(restored, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'], owner);
          } catch (error) {
            threw = (error as { code?: string }).code ?? String(error);
          } finally {
            __setPurgeReplayFaultForTests(null);
          }
          const recorded = await readRestorePurgeReplay(restored);
          resolve({ threw, recordedCount: recorded.length });
        } finally {
          await restored.disconnect().catch(() => undefined);
          await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));

      expect(r).toEqual({ threw: 'purge_replay_incomplete', recordedCount: 0 });
    }, 300_000);

    test('fail closed & retry on Postgres: chunk rebuild failure keeps pending marker (doctor warns without poisoning belief_events), retrying while failing stays blocked, and retrying after recovery seals and restores doctor ok', async () => {
      const r = await collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        const slug = 'people/alice-example';
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
        await rememberOp.handler(b.ctx, { fact: KEPT_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });

        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        const clone = `gbrain_test_12501_rb_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const restored = new PostgresEngine();
        try {
          await purgeFactByClaim(b, SECRET_CLAIM);
          url.pathname = `/${clone}`;
          await restored.connect({ database_url: url.toString(), poolSize: 2 });

          __setPurgeReplayFaultForTests('chunk_rebuild_fail');
          let firstThrew: string | null = null;
          let secondThrew: string | null = null;
          let statesAfterFirst: string[] = [];
          let statesAfterSecond: string[] = [];
          let pendingAfterFirst: string[] = [];
          let doctorWhilePending: string | undefined;
          let doctorPendingHasMarker = false;
          let sealBeforeRecovery = false;
          try {
            try {
              await replayPurgesCli(restored, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'], owner);
            } catch (error) {
              firstThrew = (error as { code?: string }).code ?? String(error);
            }
            statesAfterFirst = (await readRestorePurgeReplay(restored)).map(x => x.purge_replay);
            pendingAfterFirst = (await readPendingPurgeReplays(restored)).map(x => x.source_id);
            const doctorPendingRaw = await beliefLedgerEntry.run({ engine: restored, tier: 'fast', doFix: false, dryRun: false } as unknown as DoctorContext);
            const doctorPendingCheck = Array.isArray(doctorPendingRaw) ? doctorPendingRaw[0] : undefined;
            doctorWhilePending = doctorPendingCheck?.status;
            doctorPendingHasMarker = Boolean((doctorPendingCheck?.details as { pending_purge_replays?: unknown[] } | undefined)?.pending_purge_replays?.length);
            sealBeforeRecovery = (await pageSealState(restored, b.sourceId, slug)).sealed;

            try {
              await replayPurgesCli(restored, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'], owner);
            } catch (error) {
              secondThrew = (error as { code?: string }).code ?? String(error);
            }
            statesAfterSecond = (await readRestorePurgeReplay(restored)).map(x => x.purge_replay);
          } finally {
            __setPurgeReplayFaultForTests(null);
          }

          await restored.executeRaw('DELETE FROM page_projection_jobs');
          const recovered = await replayPurgesCli(restored, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'], owner);
          const statesAfterRecovery = (await readRestorePurgeReplay(restored)).map(x => x.purge_replay);
          const pendingAfterRecovery = (await readPendingPurgeReplays(restored)).map(x => x.source_id);
          const doctorAfterRaw = await beliefLedgerEntry.run({ engine: restored, tier: 'fast', doFix: false, dryRun: false } as unknown as DoctorContext);
          const doctorAfterCheck = Array.isArray(doctorAfterRaw) ? doctorAfterRaw[0] : undefined;
          const doctorAfterDetails = doctorAfterCheck?.details as { pending_purge_replays?: unknown[]; sources?: Array<{ restores: unknown[] }> } | undefined;
          const doctorAfterUnsafeRestores = doctorAfterDetails?.sources?.[0]?.restores ?? null;
          const doctorAfterHasPending = Boolean(doctorAfterDetails?.pending_purge_replays?.length);
          const sealAfterRecovery = await pageSealState(restored, b.sourceId, slug);
          const afterRecovery = await countTokenAcrossStores(restored, SECRET_TOKEN);
          const [remainingSweeps] = await restored.executeRaw<{ n: number }>(
            'SELECT count(*)::int AS n FROM page_segment_derivation_purges WHERE source_id = $1',
            [b.sourceId],
          );
          resolve({
            firstThrew,
            statesAfterFirst,
            pendingMatchesSource: pendingAfterFirst.length === 1 && pendingAfterFirst[0] === b.sourceId,
            doctorWhilePending,
            doctorPendingHasMarker,
            sealBeforeRecovery,
            secondThrew,
            statesAfterSecond,
            recoveredState: recovered.value.state,
            statesAfterRecovery,
            pendingAfterRecovery,
            doctorAfterHasPending,
            doctorAfterUnsafeRestores,
            sealedAfterRecovery: sealAfterRecovery.sealed && sealAfterRecovery.chunkCount > 0,
            afterRecovery,
            remainingSweeps: Number(remainingSweeps?.n ?? 0),
          });
        } finally {
          await restored.disconnect().catch(() => undefined);
          await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));

      expect(r).toEqual({
        firstThrew: 'purge_replay_incomplete',
        statesAfterFirst: [],
        pendingMatchesSource: true,
        doctorWhilePending: 'warn',
        doctorPendingHasMarker: true,
        sealBeforeRecovery: false,
        secondThrew: 'purge_replay_incomplete',
        statesAfterSecond: [],
        recoveredState: 'complete',
        statesAfterRecovery: ['complete'],
        pendingAfterRecovery: [],
        doctorAfterHasPending: false,
        doctorAfterUnsafeRestores: [],
        sealedAfterRecovery: true,
        afterRecovery: zeroCounts(),
        remainingSweeps: 0,
      });
    }, 300_000);

    test('crash-safety on Postgres: Tx1 commit before rebuild never stamps coverage.restored complete, and retry finishes sealing and stamps complete', async () => {
      const r = await collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        const slug = 'people/alice-example';
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
        await rememberOp.handler(b.ctx, { fact: KEPT_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });

        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        const clone = `gbrain_test_12501_cr_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const restored = new PostgresEngine();
        try {
          await purgeFactByClaim(b, SECRET_CLAIM);
          url.pathname = `/${clone}`;
          await restored.connect({ database_url: url.toString(), poolSize: 2 });

          const lines = readPurgeMirror(purgeMirrorPath());
          await restored.transaction(async tx => {
            await replayPurgesInRestore(tx, {
              lines,
              archivedAt,
              restoreId: randomUUID(),
              allTimes: true,
              deferCoverageRestored: true,
            });
          });
          const recordedAfterCrash = await readRestorePurgeReplay(restored);
          const sealAfterCrash = await pageSealState(restored, b.sourceId, slug);

          const recovered = await replayPurges(restored, { lines, archivedAt, apply: true });
          const recordedAfterRecovery = await readRestorePurgeReplay(restored);
          const sealAfterRecovery = await pageSealState(restored, b.sourceId, slug);
          resolve({
            recordedAfterCrash: recordedAfterCrash.length,
            sealedAfterCrash: sealAfterCrash.sealed,
            recoveredState: recovered.state,
            recordedAfterRecovery: recordedAfterRecovery.map(x => x.purge_replay),
            sealedAfterRecovery: sealAfterRecovery.sealed && sealAfterRecovery.chunkCount > 0,
          });
        } finally {
          await restored.disconnect().catch(() => undefined);
          await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));

      expect(r).toEqual({
        recordedAfterCrash: 0,
        sealedAfterCrash: false,
        recoveredState: 'complete',
        recordedAfterRecovery: ['complete'],
        sealedAfterRecovery: true,
      });
    }, 300_000);

    test('fail closed on Postgres: carrying queued persistence_requests refuses with purge_blocked_pending_recovery while unrelated pending requests do not block', async () => {
      const r = await collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        const slug = 'people/alice-example';
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
        await rememberOp.handler(b.ctx, { fact: KEPT_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });

        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        const clone = `gbrain_test_12501_sp_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const restored = new PostgresEngine();
        try {
          await purgeFactByClaim(b, SECRET_CLAIM);
          url.pathname = `/${clone}`;
          await restored.connect({ database_url: url.toString(), poolSize: 2 });

          const [sample] = await restored.executeRaw<{ principal_kind: string; principal_id: string; source_incarnation: string }>(
            'SELECT principal_kind, principal_id, source_incarnation::text AS source_incarnation FROM persistence_requests WHERE source_id = $1 ORDER BY sequence DESC LIMIT 1',
            [b.sourceId],
          );
          const carryingPendingId = randomUUID();
          const unrelatedPendingId = randomUUID();
          await restored.transaction(async tx => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw(
              `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, state, intent, digest, authority, intent_bytes, terminal_reservation)
               VALUES ($1, $2, $3::uuid, 'remember', $4, $5::uuid, $6, 'queued', $7::text::jsonb, 'digest-carrying-12501', '{}'::jsonb, 64, 0),
                      ($1, $2, $8::uuid, 'remember', $4, $5::uuid, $6, 'queued', $9::text::jsonb, 'digest-unrelated-12501', '{}'::jsonb, 64, 0)`,
              [sample!.principal_kind, sample!.principal_id, carryingPendingId, b.sourceId, sample!.source_incarnation, slug, JSON.stringify({ fact: SECRET_CLAIM }), unrelatedPendingId, JSON.stringify({ fact: 'Unrelated benign pending note.' })],
            );
          });

          let blockedCode: string | null = null;
          try {
            await replayPurgesCli(restored, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'], owner);
          } catch (error) {
            blockedCode = (error as { code?: string }).code ?? String(error);
          }
          const recordedWhileBlocked = await readRestorePurgeReplay(restored);

          await restored.transaction(async tx => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw("UPDATE persistence_requests SET state = 'cancelled' WHERE request_id = $1::uuid", [carryingPendingId]);
          });
          const applied = await replayPurgesCli(restored, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'], owner);
          const afterApply = await countTokenAcrossStores(restored, SECRET_TOKEN);
          const [unrelatedRow] = await restored.executeRaw<{ state: string; has_intent: boolean }>(
            'SELECT state, intent IS NOT NULL AS has_intent FROM persistence_requests WHERE request_id = $1::uuid',
            [unrelatedPendingId],
          );
          resolve({
            blockedCode,
            recordedWhileBlocked: recordedWhileBlocked.length,
            appliedState: applied.value.state,
            afterApply,
            unrelatedPreserved: unrelatedRow?.state === 'queued' && unrelatedRow?.has_intent === true,
          });
        } finally {
          await restored.disconnect().catch(() => undefined);
          await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));

      expect(r).toEqual({
        blockedCode: 'purge_blocked_pending_recovery',
        recordedWhileBlocked: 0,
        appliedState: 'complete',
        afterApply: zeroCounts(),
        unrelatedPreserved: true,
      });
    }, 300_000);

    test('normal replay ignores unrelated unsealed inline pages without jobs, and retry recovers a stalled page_segment_derivation_purges sweep', async () => {
      const r = await collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        const slug = 'people/alice-example';
        const unrelatedSlug = 'notes/unrelated-unsealed-example';
        const deletedSegSlug = 'notes/stalled-seg-example';
        await b.engine.setConfig('pages.segmented_storage', 'on');
        await b.put(slug, beliefPage({ prose: 'Alice Example is an engineer.' }));
        await b.put(unrelatedSlug, beliefPage({ prose: 'Unrelated draft page without a projection job.' }));
        await rememberOp.handler(b.ctx, { fact: SECRET_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
        await rememberOp.handler(b.ctx, { fact: KEPT_CLAIM, entity: slug, provenance: 'chat', request_id: randomUUID() });
        await b.put(deletedSegSlug, largeSegmentedPage(KEPT_CLAIM, 'Synthetic segmented baseline content.'));
        await seedSegmentDerivation(b.engine, b.sourceId, deletedSegSlug, SECRET_CLAIM, 9202);
        await b.engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2', [b.sourceId, deletedSegSlug]);

        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        const cloneA = `gbrain_test_12501_unrel_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
        const cloneB = `gbrain_test_12501_stall_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
        await admin.unsafe(`CREATE DATABASE ${cloneA} TEMPLATE ${db}`);
        await admin.unsafe(`CREATE DATABASE ${cloneB} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const restoredA = new PostgresEngine();
        const restoredB = new PostgresEngine();
        try {
          await purgeFactByClaim(b, SECRET_CLAIM);
          const lines = readPurgeMirror(purgeMirrorPath());

          url.pathname = `/${cloneA}`;
          await restoredA.connect({ database_url: url.toString(), poolSize: 2 });
          await restoredA.executeRaw('UPDATE pages SET text_projection_revision = NULL WHERE source_id = $1 AND slug = $2', [b.sourceId, unrelatedSlug]);
          await restoredA.executeRaw('DELETE FROM page_projection_jobs WHERE slug = $1', [unrelatedSlug]);
          const freshApplied = await replayPurges(restoredA, { lines, archivedAt, apply: true });
          const unrelatedSeal = await pageSealState(restoredA, b.sourceId, unrelatedSlug);
          const freshAfter = await countTokenAcrossStores(restoredA, SECRET_TOKEN);

          url.pathname = `/${cloneB}`;
          await restoredB.connect({ database_url: url.toString(), poolSize: 2 });
          await restoredB.transaction(async tx => {
            await replayPurgesInRestore(tx, {
              lines,
              archivedAt,
              restoreId: randomUUID(),
              allTimes: true,
              deferCoverageRestored: true,
            });
          });
          await restoredB.executeRaw(
            "UPDATE page_segment_derivation_purges SET stalled_at = now(), stalled_reason = 'statement_timeout' WHERE source_id = $1",
            [b.sourceId],
          );
          const beforeRetry = await countTokenAcrossStores(restoredB, SECRET_TOKEN);
          expect(beforeRetry.page_segment_derivations).toBeGreaterThan(0);

          const retried = await replayPurges(restoredB, { lines, archivedAt, apply: true });
          const afterRetry = await countTokenAcrossStores(restoredB, SECRET_TOKEN);
          const [sweepsLeft] = await restoredB.executeRaw<{ n: number }>(
            'SELECT count(*)::int AS n FROM page_segment_derivation_purges WHERE source_id = $1',
            [b.sourceId],
          );
          const recordedAfterRetry = await readRestorePurgeReplay(restoredB);

          resolve({
            freshState: freshApplied.state,
            freshAfter,
            unrelatedUntouched: unrelatedSeal.sealed === false,
            retriedState: retried.state,
            afterRetry,
            sweepsLeft: Number(sweepsLeft?.n ?? 0),
            recordedAfterRetry: recordedAfterRetry.map(x => x.purge_replay),
          });
        } finally {
          await restoredA.disconnect().catch(() => undefined);
          await restoredB.disconnect().catch(() => undefined);
          await admin.unsafe(`DROP DATABASE IF EXISTS ${cloneA} WITH (FORCE)`);
          await admin.unsafe(`DROP DATABASE IF EXISTS ${cloneB} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));

      expect(r).toEqual({
        freshState: 'complete',
        freshAfter: zeroCounts(),
        unrelatedUntouched: true,
        retriedState: 'complete',
        afterRetry: zeroCounts(),
        sweepsLeft: 0,
        recordedAfterRetry: ['complete'],
      });
    }, 300_000);
  });
}
