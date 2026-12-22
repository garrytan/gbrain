/**
 * #13556: a rebuild of a page's search text that was queued without a new page revision (a fence row's tier changed)
 * happens whatever updates the page's row first, and a page that lost one before gets it back without a provider call.
 *
 * 1. Protects: the job survives an update of the page's row, a second change made while a rebuild is prepared, an import
 *    prepared before the change, an unchanged import and `gbrain embed`; while it waits, search answers from the chunks the
 *    page has, a page narrowed by a folder rule or made private and a purged fact are hidden at once; the scan for lost
 *    rebuilds queues exactly the pages whose marked passages are out of date, in windows, and continues after a stop.
 * 2. Fails when: a queued page keeps its seal, an install does not re-read the fence rows, or the scan re-embeds, misses
 *    or repeats pages.
 * 3. Real seams: setRowTier, importFromContent, purge_fact, the drain, searchKeyword. PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runEmbedCore } from '../src/commands/embed.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import { importFromContent } from '../src/core/import-file.ts';
import type { PreparedContentImport } from '../src/core/persistence/prepared-import.ts';
import { chunkFenceMarker } from '../src/core/eligibility/fence-overlay.ts';
import { LOST_REBUILD, LOST_REBUILD_SCAN_KEY, queueLostRebuilds, readLostRebuildScan, RESCAN_AFTER_MS } from '../src/core/page-state/lost-rebuilds.ts';
import { drainProjections, installPageProjection, preparePageProjection, previewProjectionDrain, queuePageProjection, readProjectionSnapshot } from '../src/core/page-state/projections.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { waitFor } from './helpers/wait-for.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-queued-rebuild-'));
afterAll(() => { resetGateway(); rmSync(home, { recursive: true, force: true }); });

const BICYCLE = 'Keeps a synthetic blue bicycle';
const KITE = 'Paints a synthetic red kite';
/** Long enough to be a passage of its own, apart from the facts. */
const WEATHER = Array.from({ length: 120 }, (_, i) => `An ordinary synthetic sentence number ${i} about weather over a made-up valley.`).join(' ');
const pageText = (extra = '') => `---\ntype: note\ntitle: Sample\n---\n\n${WEATHER}${extra}

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | ${BICYCLE} | fact | 1.0 | world | high | 2026-01-01 |  | test |  |
| 2 | ${KITE} | fact | 1.0 | world | high | 2026-01-01 |  | test |  |
<!--- gbrain:facts:end -->
`;

for (const backend of testBackends()) describe(`queued rebuilds (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let seq = 0;
  beforeAll(() => withEnv({ GBRAIN_HOME: home }, async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    await registerLocalWriter(engine, 'cli');
  }), 180_000);
  afterAll(async () => { await close?.(); });

  const page = async (extra = '') => {
    const slug = `notes/sample-${++seq}`;
    await importFromContent(engine, slug, pageText(extra), { noEmbed: true });
    const ids: number[] = [];
    for (const [i, fact] of [BICYCLE, KITE].entries()) {
      const { id } = await engine.insertFact({ fact, kind: 'fact', entity_slug: slug, source: 'test', visibility: 'world' } as never, { source_id: 'default' });
      await engine.executeRaw('UPDATE facts SET source_markdown_slug=$2,row_num=$3 WHERE id=$1', [id, slug, i + 1]);
      ids.push(Number(id));
    }
    return { slug, ids };
  };
  const lower = (id: number) => setRowTier(engine, { table: 'facts', id, sourceId: 'default', tier: 'external_untrusted' });
  const touch = (slug: string) => engine.executeRaw('UPDATE pages SET updated_at=now() WHERE slug=$1', [slug]);
  const jobs = async (slug: string) => (await engine.executeRaw<{ reason: string }>('SELECT reason FROM page_projection_jobs WHERE slug=$1', [slug])).map(row => row.reason);
  const sealed = async (slug: string) => (await engine.executeRaw<{ sealed: boolean }>('SELECT text_projection_revision IS NOT DISTINCT FROM knowledge_revision AS sealed FROM pages WHERE slug=$1', [slug]))[0]!.sealed;
  /** The claims in the page's marked chunks, and those in its other chunks. */
  const claims = async (slug: string) => {
    const texts = (await engine.executeRaw<{ chunk_text: string }>('SELECT c.chunk_text FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.slug=$1', [slug])).map(row => row.chunk_text);
    const holding = (marked: boolean) => [BICYCLE, KITE].filter(claim => texts.some(text => (chunkFenceMarker(text) !== null) === marked && text.includes(claim)));
    return { marked: holding(true), plain: holding(false) };
  };
  /** The state an older version left: the tier changed, the job is gone and the page still counts as current. */
  const loseRebuild = async (slug: string) => {
    await engine.executeRaw('UPDATE pages SET text_projection_revision=knowledge_revision WHERE slug=$1', [slug]);
    expect(await jobs(slug)).toEqual([]);
  };
  /** What the search tool gives this machine's owner, or a remote token of the source, from this page. */
  const found = async (query: string, slug: string, remote = false): Promise<string[]> => {
    const auth = remote ? { token: '', clientId: 'reader-example', scopes: ['read'], sourceId: 'default', allowedSources: ['default'] } : undefined;
    const hits = await operations.find(op => op.name === 'search')!.handler({ engine, sourceId: 'default', remote, dryRun: false, ...(auth ? { auth, transport: 'http', takesHoldersAllowList: ['world'] } : {}),
      config: { engine: engine.kind, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext, { query, limit: 100, match: 'keyword' });
    return (Array.isArray(hits) ? hits : (hits as { results: unknown[] }).results as never).filter((hit: { slug: string }) => hit.slug === slug).map((hit: { chunk_text: string }) => hit.chunk_text);
  };
  const vectors = (slug: string) => engine.executeRaw<{ chunk_text: string; id: number }>('SELECT c.chunk_text, c.id FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.slug=$1 AND c.embedding IS NOT NULL', [slug]);

  test('an update of the page row before the rebuild does not lose it, and search answers meanwhile', async () => {
    const { slug, ids } = await page();
    expect(await claims(slug)).toEqual({ marked: [], plain: [BICYCLE, KITE] });
    await lower(ids[0]!);
    await touch(slug);
    expect(await jobs(slug)).toEqual(['trust_tier_changed']);
    expect(await sealed(slug)).toBe(false);
    expect(await found('synthetic weather', slug)).not.toEqual([]);
    expect((await previewProjectionDrain(engine, 500)).rows.map(row => row.slug)).toContain(slug);
    expect((await drainProjections(engine)).failed).toEqual([]);
    expect(await claims(slug)).toEqual({ marked: [BICYCLE], plain: [KITE] });
    expect([await jobs(slug), await sealed(slug)]).toEqual([[], true]);
  }, 60_000);

  test('a second change made while a rebuild is prepared is not settled by it', async () => {
    const { slug, ids } = await page();
    await lower(ids[0]!);
    const prepared = (await readProjectionSnapshot(engine, slug, 'default', { allowUnsealed: true }))!;
    const projection = await preparePageProjection(prepared);
    await lower(ids[1]!);
    await expect(installPageProjection(engine, prepared, projection.chunks, { seal: true, preserveEmbeddings: true })).rejects.toMatchObject({ changed: ['fence_overlay'] });
    expect(await jobs(slug)).toEqual(['trust_tier_changed']);
    await drainProjections(engine);
    expect(await claims(slug)).toEqual({ marked: [BICYCLE, KITE], plain: [] });
  }, 60_000);

  test('an import prepared before the change publishes the rows as they are when it commits', async () => {
    const { slug, ids } = await page();
    let ready: PreparedContentImport | undefined;
    await importFromContent(engine, slug, pageText(' One more sentence.'), { noEmbed: true, prepare: async value => { ready = value; return value.result; } });
    await lower(ids[0]!);
    await engine.transaction(async tx => { await tx.lockPageKeys([{ sourceId: 'default', slug }]); await ready!.validate(tx); await ready!.apply(tx); });
    await drainProjections(engine);
    expect(await claims(slug)).toEqual({ marked: [BICYCLE], plain: [KITE] });
  }, 60_000);

  test('an unchanged import rebuilds a page whose rebuild is due without writing the page', async () => {
    const { slug, ids } = await page();
    await lower(ids[0]!);
    const revision = async () => (await engine.executeRaw<{ r: string }>('SELECT knowledge_revision::text AS r FROM pages WHERE slug=$1', [slug]))[0]!.r;
    const before = await revision();
    expect(await importFromContent(engine, slug, pageText(), { noEmbed: true })).toMatchObject({ status: 'skipped' });
    expect(await revision()).toBe(before);
    expect(await claims(slug)).toEqual({ marked: [BICYCLE], plain: [KITE] });
    expect([await jobs(slug), await sealed(slug)]).toEqual([[], true]);
  }, 60_000);

  test('a page queued for another reason, and a second queueing, keep the page unsealed until the rebuild', async () => {
    const { slug } = await page();
    await queuePageProjection(engine, 'default', slug, 'safe_chunk_reseal');
    await queuePageProjection(engine, 'default', slug, 'trust_tier_changed');
    await touch(slug);
    expect([await jobs(slug), await sealed(slug)]).toEqual([['trust_tier_changed'], false]);
    await drainProjections(engine);
    expect([await jobs(slug), await sealed(slug)]).toEqual([[], true]);
  }, 60_000);

  test('a page no queued rebuild can build keeps its seal', async () => {
    const image = `media/image-${++seq}`, code = `code/sample-${seq}`;
    await engine.putPage(image, { type: 'image', page_kind: 'image', title: 'Image', compiled_truth: 'A synthetic picture.' } as never);
    await engine.putPage(code, { type: 'code', page_kind: 'code', title: 'Code', compiled_truth: 'export const a = 1;' } as never);
    for (const slug of [image, code]) {
      await engine.executeRaw('UPDATE pages SET text_projection_revision=knowledge_revision WHERE slug=$1', [slug]);
      await queuePageProjection(engine, 'default', slug, 'trust_tier_changed');
      expect(await sealed(slug)).toBe(true);
    }
    await engine.executeRaw('DELETE FROM page_projection_jobs WHERE slug=ANY($1::text[])', [[image, code]]);
  }, 60_000);

  test('while a rebuild is due, a page narrowed by a folder rule or made private and a purged fact are hidden at once', async () => {
    const remote = true;
    const narrowed = await page(), hidden = await page(), purged = await page();
    for (const { slug, ids } of [narrowed, hidden, purged]) {
      await lower(ids[0]!);
      expect(await found('synthetic bicycle', slug, remote)).not.toEqual([]);
    }
    // A folder rule reaches the page as a column only: the revision, and so the served index, stays.
    await proposeRevision(engine, 'default', [{ id: 'narrowed', prefix: narrowed.slug, readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' });
    expect(await jobs(narrowed.slug)).toEqual(['trust_tier_changed']);
    expect(await found('synthetic bicycle', narrowed.slug, remote)).toEqual([]);
    await engine.executeRaw(`UPDATE pages SET frontmatter=frontmatter||'{"visibility":"private"}'::jsonb WHERE slug=$1`, [hidden.slug]);
    expect(await found('synthetic bicycle', hidden.slug, remote)).toEqual([]);
    expect(await found('synthetic weather', hidden.slug, remote)).toEqual([]);

    // The purge's own rebuild fails, so what search answers here is what the committed purge left.
    const ctx = { engine, sourceId: 'default', remote: false, dryRun: false, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    await engine.executeRaw(`CREATE FUNCTION refuse_chunk_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no rebuild yet'; END $$`);
    await engine.executeRaw('CREATE TRIGGER refuse_chunk_insert BEFORE INSERT ON content_chunks FOR EACH ROW EXECUTE FUNCTION refuse_chunk_insert()');
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const purge = operations.find(op => op.name === 'purge_fact')!;
        const dry = await purge.handler(ctx, { id: purged.ids[0]!, dry_run: true }) as Record<string, unknown>;
        await purge.handler(ctx, { id: purged.ids[0]!, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
      });
      expect(await sealed(purged.slug)).toBe(false);
      for (const scope of [false, true]) expect((await found('synthetic blue bicycle', purged.slug, scope)).filter(text => text.includes('bicycle'))).toEqual([]);
    } finally {
      await engine.executeRaw('DROP TRIGGER refuse_chunk_insert ON content_chunks');
      await engine.executeRaw('DROP FUNCTION refuse_chunk_insert()');
    }
    await drainProjections(engine);
    expect(await claims(purged.slug)).toEqual({ marked: [], plain: [KITE] });
  }, 120_000);

  test('the scan queues exactly the pages that lost a rebuild, keeps standing vectors, and runs twice', async () => {
    await engine.unsetConfig(LOST_REBUILD_SCAN_KEY);
    await drainProjections(engine);
    await engine.unsetConfig(LOST_REBUILD_SCAN_KEY);
    const lost = await page(), raised = await page(), current = await page(), untouched = await page();
    for (const { slug, ids } of [lost, raised, current]) await lower(ids[0]!);
    await loseRebuild(lost.slug);
    await drainProjections(engine);
    await engine.unsetConfig(LOST_REBUILD_SCAN_KEY);
    // `lost` was found and rebuilt by the drain's own scan: lose it again, and leave `raised` marked although its row no longer is.
    expect(await claims(lost.slug)).toEqual({ marked: [BICYCLE], plain: [KITE] });
    await lower(lost.ids[1]!);
    await loseRebuild(lost.slug);
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(`UPDATE facts SET trust_tier='user_confirmed' WHERE id=$1`, [raised.ids[0]!])));
    await engine.executeRaw('UPDATE pages SET text_projection_revision=knowledge_revision WHERE slug=$1', [raised.slug]);
    await engine.executeRaw(`UPDATE content_chunks c SET embedding=(SELECT ('['||string_agg('0.1',',')||']')::vector FROM generate_series(1,(SELECT atttypmod FROM pg_attribute WHERE attrelid='content_chunks'::regclass AND attname='embedding'))),
      embedded_text_hash=md5(c.chunk_text) FROM pages p WHERE p.id=c.page_id AND p.slug=$1`, [lost.slug]);
    await engine.executeRaw('UPDATE pages SET contextual_retrieval_mode=NULL WHERE slug=$1', [lost.slug]);
    const standing = (await vectors(lost.slug)).filter(row => !row.chunk_text.includes('gbrain:facts')).map(row => row.id);

    const clock = { t: Date.now() };
    const first = await queueLostRebuilds(engine, { now: () => clock.t });
    expect(first).toEqual({ queued: 2, done: true });
    expect([await jobs(lost.slug), await jobs(raised.slug), await jobs(current.slug), await jobs(untouched.slug)]).toEqual([[LOST_REBUILD], [LOST_REBUILD], [], []]);
    await touch(lost.slug);
    expect((await drainProjections(engine)).rebuilt).toBe(2);
    expect([await claims(lost.slug), await claims(raised.slug)]).toEqual([{ marked: [BICYCLE, KITE], plain: [] }, { marked: [], plain: [BICYCLE, KITE] }]);
    expect(standing.length).toBeGreaterThan(0);
    expect((await vectors(lost.slug)).map(row => row.id)).toEqual(expect.arrayContaining(standing));

    // A process of the older version loses one more behind the first scan: the second, a day later, finds it, and is the last.
    await lower(untouched.ids[0]!);
    await loseRebuild(untouched.slug);
    expect(await queueLostRebuilds(engine, { now: () => clock.t + RESCAN_AFTER_MS - 1 })).toEqual({ queued: 0, done: true });
    expect(await queueLostRebuilds(engine, { now: () => clock.t + RESCAN_AFTER_MS })).toEqual({ queued: 1, done: true });
    expect(await jobs(untouched.slug)).toEqual([LOST_REBUILD]);
    expect(await readLostRebuildScan(engine)).toMatchObject({ scans: 2, queued: 3 });
    await drainProjections(engine);
  }, 120_000);

  test('a stopped scan continues where it was and visits no page twice', async () => {
    const pages = [await page(), await page(), await page()];
    for (const { slug, ids } of pages) { await lower(ids[0]!); await loseRebuild(slug); }
    await engine.unsetConfig(LOST_REBUILD_SCAN_KEY);
    let queued = 0, runs = 0, last = 0;
    for (;;) {
      let checks = 0;
      const run = await queueLostRebuilds(engine, { stop: () => checks++ > 1 });
      queued += run.queued;
      runs++;
      if (run.done) break;
      const { after } = await readLostRebuildScan(engine);
      expect(after).toBeGreaterThan(last);
      last = after;
    }
    expect(runs).toBeGreaterThan(2);
    expect(queued).toBe(pages.length);
    for (const { slug } of pages) expect(await jobs(slug)).toEqual([LOST_REBUILD]);
    await drainProjections(engine);
  }, 120_000);

  test('gbrain embed on a page whose rebuild is due rebuilds it first, and it or a later stale run embeds only the passages that changed', async () => {
    let texts: string[] = [];
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: { OPENAI_API_KEY: 'sk-test' } });
    __setEmbedTransportForTests((async (opts: { values: string[] }) => {
      texts.push(...opts.values);
      return { embeddings: opts.values.map(() => new Array(LEGACY_EMBEDDING_CONFIG.embedding_dimensions).fill(0.01)) };
    }) as never);
    try {
      for (const mode of ['slug', 'stale'] as const) {
        const { slug, ids } = await page('\n\n```ts\nexport function synthetic(): number { return 1; }\n```\n');
        const run = (dryRun = false) => runEmbedCore(engine, { ...(mode === 'slug' ? { slug } : { stale: true }), sourceId: 'default', quiet: true, dryRun });
        const stored = () => engine.executeRaw<{ id: number; chunk_source: string; embedded: boolean }>('SELECT c.id, c.chunk_source, c.embedding IS NOT NULL AS embedded FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.slug=$1 ORDER BY c.chunk_index', [slug]);
        await run();
        const before = await stored();
        expect(before.every(chunk => chunk.embedded)).toBe(true);
        expect(before.some(chunk => chunk.chunk_source === 'fenced_code')).toBe(true);
        await lower(ids[0]!);
        await touch(slug);
        texts = [];
        if (mode === 'slug') expect((await run(true)).would_embed).toBe(0);
        else await drainProjections(engine);
        await run();
        const after = await stored();
        expect([mode, await claims(slug), await jobs(slug), await sealed(slug)]).toEqual([mode, { marked: [BICYCLE], plain: [KITE] }, [], true]);
        expect(after.every(chunk => chunk.embedded)).toBe(true);
        expect(after.some(chunk => chunk.chunk_source === 'fenced_code')).toBe(true);
        expect(texts.length).toBeLessThanOrEqual(2);
        expect(texts.every(text => text.includes('synthetic blue bicycle') || text.includes('synthetic red kite'))).toBe(true);
        const kept = new Set(after.map(chunk => chunk.id));
        expect(before.filter(chunk => !kept.has(chunk.id)).length).toBeLessThanOrEqual(1);
      }
    } finally { __setEmbedTransportForTests(null); configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} }); }
  }, 120_000);

  test('the process that handles writes gives a managed brain its lost rebuilds back without a command', async () => {
    await managedBrain(async ({ engine: managed, ctx }) => {
      const slug = 'notes/managed-example';
      await operations.find(op => op.name === 'put_page')!.handler(ctx, { slug, content: pageText(), request_id: randomUUID() });
      const [row] = await managed.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_markdown_slug=$1 AND row_num=1', [slug]);
      await disposePersistenceConsumer(managed);
      await setRowTier(managed, { table: 'facts', id: Number(row!.id), sourceId: 'default', tier: 'external_untrusted' });
      await managed.executeRaw('UPDATE pages SET text_projection_revision=knowledge_revision WHERE slug=$1', [slug]);
      expect(await managed.executeRaw('SELECT 1 FROM page_projection_jobs WHERE slug=$1', [slug])).toEqual([]);
      // The brain as the upgrade finds it: not scanned yet.
      await managed.unsetConfig(LOST_REBUILD_SCAN_KEY);
      startPersistenceConsumer(managed, ctx.config);
      const marked = () => managed.executeRaw<{ chunk_text: string }>('SELECT c.chunk_text FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.slug=$1', [slug])
        .then(rows => rows.filter(chunk => chunkFenceMarker(chunk.chunk_text) && chunk.chunk_text.includes(BICYCLE)).length === 1);
      await waitFor(marked, { timeoutMs: 30_000, label: 'the lost rebuild' });
      expect(await managed.executeRaw('SELECT 1 FROM pages WHERE slug=$1 AND text_projection_revision=knowledge_revision', [slug])).toHaveLength(1);
      await disposePersistenceConsumer(managed);
    }, backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {});
  }, 180_000);
});
