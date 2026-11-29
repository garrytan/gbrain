/**
 * Census guard for the page_projection_jobs credit (docs/designs/SHADOW_OWN_WRITE_CREDIT.md, rule 5, src/shadow/own-write-credit.ts).
 *
 * The shadow seal credits a followed transaction's writes to `page_projection_jobs` only when the published frame holds
 * a `pages` rows item. The queue has no follower relation of its own: the follower carries a job row through the pages
 * row of the same source and slug. No statement is parsed at run time, so nothing checks that the job rows a credited
 * transaction wrote belong to pages the frame names. This test is that check, on every engine member that can write
 * the queue.
 *
 * 1. Protects: the PR claim "page_projection_jobs is credited only through the page row it belongs to. A job write
 *    without its page item refuses the seal." Every job row a credited transaction writes has a `pages` rows item for
 *    the same (source_id, slug) in the booked frame. The job writes are logged by a row trigger the test installs on
 *    the queue (pid and transaction start, as `OwnWriteCreditRecord.backend` carries them), so a write the table diff
 *    cannot see (a job inserted and removed in one transaction) is in the log too.
 * 2. Regression it catches: an engine member (or a change to a member's write-map plan) that writes the queue for a
 *    page its pages item does not name, in a transaction the wrapper credits. The seal would then hold over a job row
 *    the follower never carried. Also a new source file that writes the queue (the scan below) without a census entry.
 * 3. Why existing coverage does not catch it: test/e2e/shadow-seal-token.test.ts proves the seal's arithmetic and the
 *    page-and-job pairing for one member (putPage); no test drives the other members. The member lists in
 *    test/shadow-follow-producer.test.ts check the write map's shape, not what the queue holds.
 * 4. Seam: the credit seam of the wrapper (`ownWrites.onCredit`, which attach.ts exposes as `onOwnWriteCredit`) and the
 *    engine's own-write request, both used in production. The test-only member below patches the engine prototype and
 *    the write map for this file only, and removes them afterwards.
 *
 * Negative control: a test-only member that writes a job row for one page while its write-map plan names the pages row
 * of another page. The guard must report it, so a count of zero violations is proof the guard can find one.
 * Fail-first switch: OWC_CENSUS_INCLUDE_BROKEN=1 adds that member to the census proper, which then fails. Needs DATABASE_URL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import type { OwnWriteLedger } from '../../src/core/postgres-engine/own-writes.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { PROJECTION_JOBS, type OwnWriteCreditRecord } from '../../src/shadow/own-write-credit.ts';
import { WRITE_MAP } from '../../src/shadow/write-map.ts';
import { hasDatabase } from './helpers.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { creditedEngine, type CreditedEngine } from '../helpers/own-write-credit-harness.ts';
import { PAGE } from '../helpers/follow-producer.ts';
import { flipInput, pageMeta, segmentText, stageGeneration } from '../helpers/page-body-fixtures.ts';

/** The fail-first switch: the broken member joins the census proper, and the guard goes red. */
const INCLUDE_BROKEN_MEMBER = true; // fail-first: the test-only member that writes a job without its page row joins the census

const d = hasDatabase() ? describe : describe.skip;

/** The relations the count reads in these tests (the seal reads the seed's; the credit pairs the queue with pages). */
const COUNTED = ['pages', PROJECTION_JOBS, 'content_chunks', 'tags', 'sources', 'config'];

// ---- the census of members -------------------------------------------------------------------------------------

interface Ctx {
  slug: string;
  /** A second page, a different one, for members that name two. */
  other: string;
  pageId: number;
  revision: string;
  engine: PostgresEngine;
}

interface Scenario {
  /** The engine member (or members) the scenario drives; the completeness check reads these. */
  members: string[];
  /** Run before the followed transaction, on the unwrapped engine, for the pages the member needs. */
  setup?: (ctx: Ctx) => Promise<void>;
  /** What the followed transaction does. */
  run: (tx: BrainEngine, ctx: Ctx) => Promise<unknown>;
  /** The transaction books no credit for the queue at all (an unmapped member, a raw statement): asserted, not just allowed. */
  uncredited?: true;
}

const CHUNK = (text: string): never => ({ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth' }) as never;
const put = (c: Ctx, slug = c.slug): Promise<unknown> => c.engine.putPage(slug, PAGE(`Census ${slug}`));
const NOW = new Date().toISOString();
/** A derived-link origin as the engine wants it: the page's revision and its source's incarnation, read now. */
const origin = async (c: Ctx): Promise<never> => {
  const [r] = await c.engine.executeRaw<{ revision: string; incarnation: string }>(`SELECT p.knowledge_revision::text AS revision, s.incarnation::text AS incarnation FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.slug = $1 AND p.source_id = 'default'`, [c.slug]);
  return { slug: c.slug, sourceId: 'default', expectedRevision: r!.revision, sourceIncarnation: r!.incarnation } as never;
};

const SCENARIOS: Record<string, Scenario> = {
  'putPage creates a page': { members: ['putPage'], run: (tx, c) => tx.putPage(c.slug, PAGE('Created')) },
  'putPage changes a page': { members: ['putPage'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.putPage(c.slug, { ...PAGE('Changed'), compiled_truth: 'Changed body, different from before.' }) },
  'putPage saves two pages': { members: ['putPage'], run: async (tx, c) => { await tx.putPage(c.slug, PAGE('First')); await tx.putPage(c.other, PAGE('Second')); } },
  'a page change, a tag and a delete of three different pages': {
    members: ['putPage', 'addTag', 'deletePage'], setup: async (c) => { await put(c); await put(c, c.other); await put(c, `${c.slug}-gone`); },
    run: async (tx, c) => { await tx.putPage(c.slug, { ...PAGE('Mixed'), compiled_truth: 'Mixed body, different.' }); await tx.addTag(c.other, 'mixed'); await tx.deletePage(`${c.slug}-gone`); },
  },
  deletePage: { members: ['deletePage'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.deletePage(c.slug) },
  deletePages: { members: ['deletePages'], setup: async (c) => { await put(c); await put(c, c.other); }, run: (tx, c) => tx.deletePages([c.slug, c.other], { sourceId: 'default' }) },
  softDeletePage: { members: ['softDeletePage'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.softDeletePage(c.slug) },
  softDeletePages: { members: ['softDeletePages'], setup: async (c) => { await put(c); await put(c, c.other); }, run: (tx, c) => tx.softDeletePages([c.slug, c.other], { sourceId: 'default' }) },
  restorePage: { members: ['restorePage'], setup: async (c) => { await put(c); await c.engine.softDeletePage(c.slug); }, run: (tx, c) => tx.restorePage(c.slug) },
  purgeDeletedPages: { members: ['purgeDeletedPages'], uncredited: true, setup: async (c) => { await put(c); await c.engine.softDeletePage(c.slug); }, run: (tx) => tx.purgeDeletedPages(0) },
  updateSlug: { members: ['updateSlug'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.updateSlug(c.slug, `${c.slug}-renamed`) },
  refreshPageBody: { members: ['refreshPageBody'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.refreshPageBody(c.slug, 'default', 'Refreshed body.', '', 'hash-refreshed') },
  refreshPageOrigin: { members: ['refreshPageOrigin'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.refreshPageOrigin(c.slug, { sourceId: 'default', sourcePath: 'census/origin.md' }) },
  setPageEmbeddingSignature: { members: ['setPageEmbeddingSignature'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.setPageEmbeddingSignature(c.slug, { sourceId: 'default', signature: 'census-signature' }) },
  setChunkerVersion: { members: ['setChunkerVersion'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.setChunkerVersion(c.slug, 7) },
  writeTextProjectionSeal: { members: ['writeTextProjectionSeal'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.writeTextProjectionSeal(c.slug, { sourceId: 'default', revision: c.revision, timelineText: '' }) },
  updatePageContextualRetrievalState: { members: ['updatePageContextualRetrievalState'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.updatePageContextualRetrievalState(c.slug, 'default', 'off', null) },
  markPagesExtractedBatch: { members: ['markPagesExtractedBatch'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.markPagesExtractedBatch([{ slug: c.slug, source_id: 'default' }], NOW) },
  markPagesAttendanceBlocked: { members: ['markPagesAttendanceBlocked'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.markPagesAttendanceBlocked([{ slug: c.slug, source_id: 'default', revision: c.revision }]) },
  setEmotionalWeightBatch: { members: ['setEmotionalWeightBatch'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.setEmotionalWeightBatch([{ slug: c.slug, source_id: 'default', weight: 0.5 }]) },
  invalidateWithdrawnPages: { members: ['invalidateWithdrawnPages'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.invalidateWithdrawnPages('default', [c.slug]) },
  stripStaleFrontmatterKeys: { members: ['stripStaleFrontmatterKeys'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.stripStaleFrontmatterKeys({ sourceId: 'default', ids: [c.pageId] }) },
  revertToVersion: {
    members: ['revertToVersion'],
    setup: async (c) => { await put(c); await c.engine.createVersion(c.slug); await c.engine.putPage(c.slug, { ...PAGE('Later'), compiled_truth: 'A later body.' }); },
    run: async (tx, c) => { const [v] = await tx.getVersions(c.slug); await tx.revertToVersion(c.slug, v!.id); },
  },
  addTag: { members: ['addTag'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.addTag(c.slug, 'census') },
  removeTag: { members: ['removeTag'], setup: async (c) => { await put(c); await c.engine.addTag(c.slug, 'census'); }, run: (tx, c) => tx.removeTag(c.slug, 'census') },
  pruneFrontmatterTags: { members: ['pruneFrontmatterTags'], setup: async (c) => { await put(c); await c.engine.addTag(c.slug, 'census', { tagSource: 'frontmatter' }); }, run: (tx, c) => tx.pruneFrontmatterTags(c.slug, []) },
  addPageTagsById: { members: ['addPageTagsById'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.addPageTagsById(c.pageId, ['census-by-id']) },
  upsertChunks: { members: ['upsertChunks'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.upsertChunks(c.slug, [CHUNK('census chunk text')]) },
  deleteChunks: { members: ['deleteChunks'], setup: async (c) => { await put(c); await c.engine.upsertChunks(c.slug, [CHUNK('census chunk text')]); }, run: (tx, c) => tx.deleteChunks(c.slug) },
  deleteChunksExcept: { members: ['deleteChunksExcept'], setup: async (c) => { await put(c); await c.engine.upsertChunks(c.slug, [CHUNK('census chunk text')]); }, run: (tx, c) => tx.deleteChunksExcept(c.slug, []) },
  // sealChunks writes the queue itself: it deletes the page's job row at its revision (engine-sql/chunks.ts).
  sealChunks: { members: ['sealChunks'], setup: async (c) => { await put(c); }, run: (tx, c) => tx.sealChunks(c.slug, [CHUNK('census sealed chunk')], { sourceId: 'default' }) },
  replaceDerivedLinks: {
    members: ['replaceDerivedLinks'], setup: async (c) => { await put(c); await put(c, c.other); },
    run: async (tx, c) => tx.replaceDerivedLinks(await origin(c), [{ from_slug: c.slug, to_slug: c.other, link_type: 'mentions' } as never]),
  },
  replaceDerivedLinksBatch: {
    members: ['replaceDerivedLinksBatch'], setup: async (c) => { await put(c); await put(c, c.other); },
    run: async (tx, c) => tx.replaceDerivedLinksBatch([{ origin: await origin(c), links: [{ from_slug: c.slug, to_slug: c.other, link_type: 'mentions' }] } as never]),
  },
  createSegmentedPageShell: { members: ['createSegmentedPageShell'], run: (tx, c) => tx.createSegmentedPageShell(c.slug, pageMeta('Shell'), { sourceId: 'default' }) },
  flipBodyGeneration: {
    members: ['flipBodyGeneration', 'sealSegmentedPage'],
    setup: async (c) => {
      const shell = await c.engine.createSegmentedPageShell(c.slug, pageMeta('Flip'), { sourceId: 'default' });
      const texts = [segmentText('# One\nfirst segment of the census page\n')];
      const { stagingId } = await stageGeneration(c.engine, { pageId: shell.id, slug: c.slug, genFrom: 1, texts });
      Object.assign(c, { flip: flipInput(shell.id, 0, stagingId, texts), pageId: shell.id });
    },
    run: async (tx, c) => { await tx.flipBodyGeneration((c as unknown as { flip: never }).flip); await tx.sealSegmentedPage(c.pageId); },
  },
  // Unmapped members that write the queue (write-map.ts UNMAPPED_WRITE_MEMBERS): the frame holds `invalid`, so nothing is credited.
  queuePageProjectionJob: { members: ['queuePageProjectionJob'], uncredited: true, setup: async (c) => { await put(c); }, run: (tx, c) => tx.queuePageProjectionJob('default', c.slug, 'census_unmapped') },
  renewDeferredReplacementClaim: {
    members: ['renewDeferredReplacementClaim'], uncredited: true, setup: async (c) => { await put(c); },
    run: async (tx, c) => { const [job] = await c.engine.executeRaw<{ source_incarnation: string; slug: string; revision: string }>(`SELECT j.source_incarnation::text, j.slug, j.revision::text FROM page_projection_jobs j WHERE j.slug = $1`, [c.slug]); await tx.renewDeferredReplacementClaim({ sourceIncarnation: job!.source_incarnation, slug: job!.slug, revision: job!.revision } as never, 'census-claim'); },
  },
  releaseDeferredReplacementClaim: { members: ['releaseDeferredReplacementClaim'], uncredited: true, setup: async (c) => { await put(c); await c.engine.executeRaw(`UPDATE page_projection_jobs SET reason = 'census-claim' WHERE slug = $1`, [c.slug]); }, run: (tx, c) => tx.releaseDeferredReplacementClaim(c.slug, 'census-claim') },
  // Raw statements in a followed transaction: the wrapper publishes a relation-level item, so nothing is credited.
  'a raw job delete': { members: ['executeRaw'], uncredited: true, setup: async (c) => { await put(c); }, run: (tx, c) => tx.executeRaw('DELETE FROM page_projection_jobs WHERE slug = $1', [c.slug]) },
  'a raw page update': { members: ['executeRaw'], uncredited: true, setup: async (c) => { await put(c); }, run: (tx, c) => tx.executeRaw(`UPDATE pages SET title = 'Raw' WHERE slug = $1`, [c.slug]) },
  'a page save and a raw job delete': { members: ['putPage', 'executeRaw'], uncredited: true, setup: async (c) => { await put(c, c.other); }, run: async (tx, c) => { await tx.putPage(c.slug, PAGE('Beside')); await tx.executeRaw('DELETE FROM page_projection_jobs WHERE slug = $1', [c.other]); } },
};

/**
 * The write-map members that write `pages` or `content_chunks` (the queue's trigger fires on pages writes; sealChunks
 * and the chunk writers reach it through pages) and are not driven above: each with the reason. Every other such
 * member must be in a scenario, so a member added to the map without a census entry fails the completeness test.
 */
const NOT_DRIVEN: Record<string, string> = {
  moveChunkIndexes: 'writes content_chunks rows by id only; no pages row and no queue row (its write-map tables are content_chunks)',
  invalidateStaleSignatureEmbeddings: 'rewrites content_chunks embeddings only; no pages row, so the queue trigger never fires',
  invalidateContentDriftEmbeddings: 'rewrites content_chunks embeddings only; no pages row, so the queue trigger never fires',
  stageSegmentChunks: 'stages content_chunks rows for a segmented page generation; no pages row (a flip, driven above, publishes them)',
  sweepSegments: 'deletes retired content_chunks rows of segmented pages; no pages row',
};

// ---- the guard --------------------------------------------------------------------------------------------------

const keyOf = (source: string | null, slug: string): string => `${source ?? '?'}/${slug}`;

/** The pages the frame's rows items name, as (source_id, slug) keys; `byId` resolves an id selector. */
function namedPages(items: readonly Invalidation[], byId: ReadonlyMap<string, string>): { keys: Set<string>; unreadable: string[] } {
  const keys = new Set<string>();
  const unreadable: string[] = [];
  for (const item of items) {
    if (item.kind !== 'rows' || item.relation !== 'pages') continue;
    const s = item.selector;
    if (typeof s.slug === 'string' && typeof s.source_id === 'string') keys.add(keyOf(s.source_id, s.slug));
    else if (typeof s.id === 'string' && byId.has(s.id)) keys.add(byId.get(s.id)!);
    else unreadable.push(JSON.stringify(s));
  }
  return { keys, unreadable };
}

interface Verdict {
  /** The queue rows the transaction wrote, as (source_id, slug) keys. */
  jobs: string[];
  /** The booked record credited the queue. */
  credited: boolean;
  /** The job rows written with no pages rows item for the same page in a frame that was credited: the guard's findings. */
  violations: string[];
}

/** One booked record against the trigger log of its transaction. */
async function judge(engine: PostgresEngine, record: OwnWriteCreditRecord): Promise<Verdict> {
  const backend = record.backend;
  const written = backend
    ? await engine.executeRaw<{ source_id: string | null; slug: string }>(`SELECT DISTINCT s.id AS source_id, l.slug FROM owc_job_log l LEFT JOIN sources s ON s.incarnation = l.source_incarnation WHERE l.pid = $1::int AND l.at = $2`, [backend.pid, backend.at])
    : [];
  const jobs = written.map((r) => keyOf(r.source_id, r.slug)).sort();
  const pages = await engine.executeRaw<{ id: string; source_id: string; slug: string }>('SELECT id::text AS id, source_id, slug FROM pages');
  const named = namedPages(record.items, new Map(pages.map((p) => [p.id, keyOf(p.source_id, p.slug)])));
  const credited = record.credited.has(PROJECTION_JOBS);
  const violations = credited ? [...jobs.filter((job) => !named.keys.has(job)).map((job) => `job ${job} has no pages item`), ...named.unreadable.map((s) => `pages item with an unreadable selector ${s}`)] : [];
  if (credited && jobs.length === 0) violations.push('the queue was credited but its trigger log holds no write of this transaction');
  return { jobs, credited, violations };
}

// ---- the test-only member ----------------------------------------------------------------------------------------

/**
 * A mapped member that writes a job row for `slug` while its write-map plan names the pages row of `named`: the page
 * item is there, the page of the job row is not. It is what the guard exists to find.
 */
const BROKEN = 'ownWriteCensusBrokenMember';
const BROKEN_SCENARIO: Scenario = {
  members: [BROKEN],
  setup: async (c) => { await put(c); await put(c, c.other); },
  run: (tx, c) => (tx as unknown as Record<string, (slug: string, named: string) => Promise<void>>)[BROKEN]!(c.slug, c.other),
};
let patched = false;
function patchBrokenMember(): void {
  const proto = PostgresEngine.prototype as unknown as Record<string, unknown>;
  proto[BROKEN] = async function (this: PostgresEngine, slug: string): Promise<void> {
    await this.executeRaw(`INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason) SELECT s.incarnation, $1, gen_random_uuid(), 'census_broken' FROM sources s WHERE s.id = 'default' ON CONFLICT (source_incarnation, slug) DO UPDATE SET reason = EXCLUDED.reason, updated_at = now()`, [slug]);
  };
  WRITE_MAP[BROKEN] = { tables: ['pages'], plan: (a) => [{ relation: 'pages', sel: { source_id: 'default', slug: a[1] } }] };
  patched = true;
}
function unpatchBrokenMember(): void {
  if (!patched) return;
  delete (PostgresEngine.prototype as unknown as Record<string, unknown>)[BROKEN];
  delete WRITE_MAP[BROKEN];
  patched = false;
}

// ---- the tests --------------------------------------------------------------------------------------------------

d('the page_projection_jobs credit census', () => {
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
  let engine: PostgresEngine;
  let close: () => Promise<void>;
  let credited: CreditedEngine<PostgresEngine>;
  let ledger: OwnWriteLedger;
  let n = 0;

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    patchBrokenMember();
  }, 120_000);
  afterAll(async () => { unpatchBrokenMember(); await template.dispose(); });
  beforeEach(async () => {
    ({ engine, close } = await template.clone());
    await engine.executeRaw(`CREATE TABLE owc_job_log (pid int NOT NULL DEFAULT pg_backend_pid(), at text NOT NULL DEFAULT now()::text, op text NOT NULL, source_incarnation uuid NOT NULL, slug text NOT NULL)`);
    await engine.executeRaw(`CREATE FUNCTION owc_log_job() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
      IF TG_OP = 'DELETE' THEN INSERT INTO owc_job_log (op, source_incarnation, slug) VALUES (TG_OP, OLD.source_incarnation, OLD.slug); RETURN OLD; END IF;
      INSERT INTO owc_job_log (op, source_incarnation, slug) VALUES (TG_OP, NEW.source_incarnation, NEW.slug); RETURN NEW; END $f$`);
    await engine.executeRaw(`CREATE TRIGGER owc_log_job AFTER INSERT OR UPDATE OR DELETE ON page_projection_jobs FOR EACH ROW EXECUTE FUNCTION owc_log_job()`);
    const counted = await engine.countOwnWrites(COUNTED);
    expect(counted).not.toBeNull();
    ledger = counted!;
    credited = creditedEngine(engine, ledger);
  }, 60_000);
  afterEach(async () => { await close(); }, 60_000);

  /** Runs one scenario in one followed transaction and judges the record the wrapper booked for it. */
  async function drive(scenario: Scenario): Promise<Verdict & { record: OwnWriteCreditRecord }> {
    const slug = `census/m${++n}`;
    const ctx: Ctx = { slug, other: `${slug}-other`, pageId: 0, revision: '', engine };
    await scenario.setup?.(ctx);
    const [page] = await engine.executeRaw<{ id: number; revision: string }>('SELECT id, knowledge_revision::text AS revision FROM pages WHERE slug = $1', [slug]);
    if (page) { ctx.pageId = Number(page.id); ctx.revision = page.revision; }
    const booked = credited.records.length;
    await credited.engine.transaction(async (tx) => { await scenario.run(tx, ctx); });
    expect(credited.records.length).toBe(booked + 1); // the wrapper booked exactly this transaction
    const record = credited.records.at(-1)!;
    return { ...(await judge(engine, record)), record };
  }

  const scenarios = (): Array<[string, Scenario]> => [...Object.entries(SCENARIOS), ...(INCLUDE_BROKEN_MEMBER ? [[BROKEN, BROKEN_SCENARIO] as [string, Scenario]] : [])];

  test('every job row a credited followed transaction writes has a pages rows item for the same page, for every member that can write the queue', async () => {
    const findings: string[] = [];
    const report: string[] = [];
    for (const [name, scenario] of scenarios()) {
      const v = await drive(scenario);
      report.push(`${name}: jobs=${v.jobs.length} credited=${v.credited} items=${v.record.items.map((i) => i.kind === 'rows' ? `rows:${i.relation}` : i.kind).join(',')}`);
      if (scenario.uncredited && v.credited) findings.push(`${name}: the queue was credited, but its frame holds a non-rows item and nothing may be credited`);
      for (const violation of v.violations) findings.push(`${name}: ${violation}`);
    }
    console.log(`own-write credit census\n${report.join('\n')}`);
    expect(findings).toEqual([]);
  }, 300_000);

  test('the counter can find a positive: a page save is credited with its job row, which its pages item names', async () => {
    const v = await drive(SCENARIOS['putPage creates a page']!);
    expect(v.jobs.length).toBe(1);
    expect(v.credited).toBe(true);
    expect(v.violations).toEqual([]);
    expect(v.record.credited.get(PROJECTION_JOBS)).toEqual([1n, 0n, 0n]);
  }, 60_000);

  test('negative control: a member that writes a job row beside the pages item of another page is reported by the guard', async () => {
    const v = await drive(BROKEN_SCENARIO);
    expect(v.jobs.length).toBe(1);
    expect(v.credited).toBe(true); // the product credits it: nothing at run time pairs the job with its page
    expect(v.violations.length).toBe(1);
    expect(v.violations[0]).toMatch(/^job default\/census\/m\d+ has no pages item$/);
  }, 60_000);

  test('a transaction that writes only a job row, with no pages item (a projection worker finishing a job), is not credited', async () => {
    const v = await drive(SCENARIOS['a raw job delete']!);
    expect(v.jobs.length).toBe(1);
    expect(v.credited).toBe(false);
    expect(v.record.credited.size).toBe(0);
  }, 60_000);

  test('completeness: every write-map member that writes pages or chunks is in a scenario or listed as not driven, and every source file that writes the queue is known', () => {
    const driven = new Set(Object.values(SCENARIOS).flatMap((s) => s.members));
    const writers = Object.entries(WRITE_MAP).filter(([name, spec]) => name !== BROKEN && spec.tables.some((t) => t === 'pages' || t === 'content_chunks')).map(([name]) => name);
    expect(writers.filter((name) => !driven.has(name) && !(name in NOT_DRIVEN)).sort()).toEqual([]);
    expect(Object.keys(NOT_DRIVEN).filter((name) => driven.has(name) || !(name in WRITE_MAP))).toEqual([]);
    expect(queueWriterFiles()).toEqual([...QUEUE_WRITER_FILES].sort());
  });
});

// ---- the source scan --------------------------------------------------------------------------------------------

/**
 * Every source file that has a statement writing the queue, with the census scenario that reaches it. A new file here
 * is a new way to write the queue: add a scenario (or say why none is needed) before adding it to this list.
 */
const QUEUE_WRITER_FILES: readonly string[] = [
  'src/core/engine-sql/chunks.ts', // sealChunks: sealChunks
  'src/core/engine-sql/persistence-housekeeping.ts', // DELETE_PROJECTION_JOB_SQL, used by the projection worker (page-state/projections.ts), never in a followed transaction
  'src/core/engine-sql/projection-rebuild.ts', // queuePageProjectionJob, renew/releaseDeferredReplacementClaim: unmapped, so `invalid`
  'src/core/page-body/projection.ts', // the projection worker's claim, renew and finish: engine.executeRaw outside a followed transaction
  'src/core/page-state/projection-schema.ts', // the pages trigger (gbrain_queue_page_projection) and the activation insert: every pages scenario
  'src/core/page-state/projections.ts', // the projection worker (drain): outside a followed transaction
  'src/core/schema-embedded.generated.ts', // the generated copy of the trigger
  'src/core/schema-migrations/v189-pages-credential-projection-pending.ts', // a migration (runMigration is a schema member: `invalid`)
  'src/core/pglite-schema.generated.ts', // PGLite's copy of the trigger
  'src/schema.sql', // the trigger's schema text
  'src/shadow/replay-copy.ts', // the scratch store's replay copy, never the primary
];

function queueWriterFiles(): string[] {
  const root = join(import.meta.dir, '..', '..');
  const pattern = /(INSERT INTO|UPDATE|DELETE FROM)\s+(public\.)?page_projection_jobs/;
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|sql)$/.test(entry) && pattern.test(readFileSync(path, 'utf8'))) out.push(relative(root, path));
    }
  };
  walk(join(root, 'src'));
  return out.sort();
}
