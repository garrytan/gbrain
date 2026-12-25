/**
 * #13556 on a page stored in segments: a rebuild of its search text that was queued without a new page revision happens
 * whatever updates the page's row, and re-chunks only the passages that hold the changed facts row.
 *
 * 1. Protects: the job survives an update of the row and search answers meanwhile; the rebuild keeps the body generation,
 *    the revision and every other chunk with its vector; a write that keeps or staged the changed passage, a tag change, an
 *    append and a restore leave the page with current passages; a change made during a rebuild is not settled by it; the
 *    scan for lost rebuilds finds these pages.
 * 2. Fails when: a queued page keeps its seal, a build chunks only occurrences without chunks, or a write settles a rebuild
 *    it did not do.
 * 3. Real seams: setRowTier, importFromContent, the managed page operations, the drain. PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { chunkFenceMarker } from '../src/core/eligibility/fence-overlay.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { buildSegmentedProjection } from '../src/core/page-body/projection.ts';
import { LOST_REBUILD, LOST_REBUILD_SCAN_KEY, LOST_SEGMENTED_REBUILD_SCAN_KEY, queueLostRebuilds } from '../src/core/page-state/lost-rebuilds.ts';
import { drainProjections } from '../src/core/page-state/projections.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import type { PreparedContentImport } from '../src/core/persistence/prepared-import.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-queued-segmented-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const BICYCLE = 'Keeps a synthetic blue bicycle';
const KITE = 'Paints a synthetic red kite';
const FILLER = Array.from({ length: 20_000 }, (_, i) => `An ordinary synthetic sentence number ${i} about weather over a made-up valley.`).join('\n');
const pageText = (opening = 'A synthetic opening line.', kite = KITE) => `---\ntype: note\ntitle: Sample\n---\n\n${opening}\n\n${FILLER}

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | ${BICYCLE} | fact | 1.0 | world | high | 2026-01-01 |  | test |  |
| 2 | ${kite} | fact | 1.0 | world | high | 2026-01-01 |  | test |  |
<!--- gbrain:facts:end -->
`;

interface ChunkRow { id: number; chunk_text: string; embedded: boolean }
const chunksOf = (engine: BrainEngine, slug: string) => engine.executeRaw<ChunkRow>(`SELECT c.id, c.chunk_text, c.embedding IS NOT NULL AS embedded
  FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.slug=$1 ORDER BY c.id`, [slug]);
/** The claims in the page's marked chunks, and those in its other chunks. */
async function claimsOf(engine: BrainEngine, slug: string) {
  const texts = (await chunksOf(engine, slug)).map(row => row.chunk_text);
  const holding = (marked: boolean) => [BICYCLE, KITE].filter(claim => texts.some(text => (chunkFenceMarker(text) !== null) === marked && text.includes(claim)));
  return { marked: holding(true), plain: holding(false) };
}
const jobsOf = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ reason: string }>('SELECT reason FROM page_projection_jobs WHERE slug=$1', [slug])).map(row => row.reason);
const stateOf = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ storage: string; generation: number; revision: string; sealed: boolean }>(`SELECT body_storage AS storage,
  body_generation::int AS generation, knowledge_revision::text AS revision, text_projection_revision IS NOT DISTINCT FROM knowledge_revision AS sealed FROM pages WHERE slug=$1`, [slug]))[0]!;

for (const backend of testBackends()) describe(`queued rebuilds of a page in segments (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let seq = 0;
  beforeAll(() => withEnv({ GBRAIN_HOME: home }, async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    await registerLocalWriter(engine, 'cli');
    await engine.setConfig('pages.segmented_storage', 'on');
  }), 180_000);
  afterAll(async () => { await close?.(); });

  const page = async (ending = '') => {
    const slug = `notes/large-${++seq}`;
    await importFromContent(engine, slug, `${pageText()}\n${ending}\n`, { noEmbed: true });
    const ids: number[] = [];
    for (const [i, fact] of [BICYCLE, KITE].entries()) {
      const { id } = await engine.insertFact({ fact, kind: 'fact', entity_slug: slug, source: 'test', visibility: 'world' } as never, { source_id: 'default' });
      await engine.executeRaw('UPDATE facts SET source_markdown_slug=$2,row_num=$3 WHERE id=$1', [id, slug, i + 1]);
      ids.push(Number(id));
    }
    await drainProjections(engine);
    expect(await stateOf(engine, slug)).toMatchObject({ storage: 'segmented', sealed: true });
    expect(await claimsOf(engine, slug)).toEqual({ marked: [], plain: [BICYCLE, KITE] });
    return { slug, ids };
  };
  const lower = (id: number) => setRowTier(engine, { table: 'facts', id, sourceId: 'default', tier: 'external_untrusted' });
  const touch = (slug: string) => engine.executeRaw('UPDATE pages SET updated_at=now() WHERE slug=$1', [slug]);

  test('the rebuild survives an update of the page row and replaces only the passages of the changed row', async () => {
    const { slug, ids } = await page();
    await engine.executeRaw(`UPDATE content_chunks c SET embedding=(SELECT ('['||string_agg('0.1',',')||']')::vector FROM generate_series(1,(SELECT atttypmod FROM pg_attribute WHERE attrelid='content_chunks'::regclass AND attname='embedding')))
      FROM pages p WHERE p.id=c.page_id AND p.slug=$1`, [slug]);
    const before = await chunksOf(engine, slug), state = await stateOf(engine, slug);
    await lower(ids[0]!);
    await touch(slug);
    expect(await jobsOf(engine, slug)).toEqual(['trust_tier_changed']);
    expect((await stateOf(engine, slug)).sealed).toBe(false);
    expect((await engine.searchKeyword('synthetic bicycle', { sourceId: 'default', limit: 50 })).map(hit => hit.slug)).toContain(slug);
    expect((await drainProjections(engine)).failed).toEqual([]);
    expect(await claimsOf(engine, slug)).toEqual({ marked: [BICYCLE], plain: [KITE] });
    expect([await jobsOf(engine, slug), await stateOf(engine, slug)]).toEqual([[], state]);
    const after = new Map((await chunksOf(engine, slug)).map(row => [row.id, row.embedded]));
    const dropped = before.filter(row => !after.has(row.id));
    expect(before.length).toBeGreaterThan(100);
    expect(dropped.length).toBeLessThan(before.length / 5);
    expect(before.filter(row => after.has(row.id)).every(row => after.get(row.id))).toBe(true);
  }, 120_000);

  test('the rebuild keeps every code block that stands in the segment of the changed row', async () => {
    const { slug, ids } = await page(Array.from({ length: 60 }, (_, i) => `\`\`\`js\nconst made${i} = ${i};\n\`\`\``).join('\n\n'));
    const code = () => engine.executeRaw<{ chunk_text: string; language: string }>(`SELECT c.chunk_text, c.language FROM content_chunks c JOIN pages p ON p.id=c.page_id
      WHERE p.slug=$1 AND c.chunk_source='fenced_code' ORDER BY c.chunk_text`, [slug]);
    const before = await code();
    expect(before).toHaveLength(60);
    await lower(ids[0]!);
    expect((await drainProjections(engine)).failed).toEqual([]);
    expect(await claimsOf(engine, slug)).toEqual({ marked: [BICYCLE], plain: [KITE] });
    expect(await code()).toEqual(before);
  }, 120_000);

  test('a write that keeps the passage of the changed row leaves it current', async () => {
    const { slug, ids } = await page();
    await lower(ids[0]!);
    await importFromContent(engine, slug, pageText('Another synthetic opening line.'), { noEmbed: true });
    expect(await claimsOf(engine, slug)).toEqual({ marked: [BICYCLE], plain: [KITE] });
    expect([await jobsOf(engine, slug), (await stateOf(engine, slug)).sealed]).toEqual([[], true]);
  }, 120_000);

  test('a write whose passages were made before the change, and published after its rebuild, is rebuilt again', async () => {
    const { slug, ids } = await page();
    let ready: PreparedContentImport | undefined;
    await importFromContent(engine, slug, pageText(undefined, `${KITE} twice`), { noEmbed: true, prepare: async value => { ready = value; return value.result; } });
    await lower(ids[0]!);
    await drainProjections(engine);
    expect((await stateOf(engine, slug)).sealed).toBe(true);
    await engine.transaction(async tx => { await tx.lockPageKeys([{ sourceId: 'default', slug }]); await ready!.validate(tx); await ready!.apply(tx); });
    await drainProjections(engine);
    expect((await claimsOf(engine, slug)).marked).toEqual([BICYCLE]);
    expect((await claimsOf(engine, slug)).plain).toEqual([KITE]);
  }, 120_000);

  test('a change made during a rebuild is not settled by it', async () => {
    const { slug, ids } = await page();
    await lower(ids[0]!);
    let changed = false;
    installFaultHook(async name => { if (name === 'segmented:projection_staged' && !changed) { changed = true; await lower(ids[1]!); } });
    try { expect((await buildSegmentedProjection(engine, { sourceId: 'default', slug })).sealed).toBe(false); } finally { installFaultHook(undefined); }
    expect(changed).toBe(true);
    expect(await jobsOf(engine, slug)).toEqual(['trust_tier_changed']);
    await drainProjections(engine);
    expect(await claimsOf(engine, slug)).toEqual({ marked: [BICYCLE, KITE], plain: [] });
  }, 120_000);

  test('the scan queues a page in segments that lost its rebuild, and no current one', async () => {
    const lost = await page(), current = await page();
    for (const { ids } of [lost, current]) await lower(ids[0]!);
    await drainProjections(engine);
    await lower(lost.ids[1]!);
    await engine.executeRaw('UPDATE pages SET text_projection_revision=knowledge_revision WHERE slug=$1', [lost.slug]);
    expect(await jobsOf(engine, lost.slug)).toEqual([]);
    for (const key of [LOST_REBUILD_SCAN_KEY, LOST_SEGMENTED_REBUILD_SCAN_KEY]) await engine.unsetConfig(key);
    expect(await queueLostRebuilds(engine)).toEqual({ queued: 1, done: true });
    expect([await jobsOf(engine, lost.slug), await jobsOf(engine, current.slug)]).toEqual([[LOST_REBUILD], []]);
    await drainProjections(engine);
    expect(await claimsOf(engine, lost.slug)).toEqual({ marked: [BICYCLE, KITE], plain: [] });
  }, 180_000);

  test('a tag change, an append and a restore on a managed brain leave the changed row current', async () => {
    await managedBrain(async ({ engine: managed, ctx }) => {
      await managed.setConfig('pages.segmented_storage', 'on');
      ctx.writeWaitMs = 60_000; // a page this long can take longer than the default wait on a busy machine
      const run = (name: string, params: Record<string, unknown>) => operations.find(op => op.name === name)!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, unknown>>;
      const revision = async (slug: string) => (await stateOf(managed, slug)).revision;
      const steps: Record<string, (slug: string, change: () => Promise<unknown>) => Promise<unknown>> = {
        tag: async (slug, change) => { await change(); await run('add_tag', { slug, tag: 'synthetic' }); },
        append: async (slug, change) => { await change(); await run('append_page', { slug, text: '\nOne more synthetic line.\n' }); },
        restore: async (slug, change) => { await run('delete_page', { slug, expected_revision: await revision(slug) }); await change(); await run('restore_page', { slug, expected_revision: await revision(slug) }); },
      };
      for (const [name, step] of Object.entries(steps)) {
        const slug = `notes/managed-${name}`;
        await run('put_page', { slug, content: `${pageText()}\n## Later\n\n${FILLER}\n` });
        await waitFor(async () => (await stateOf(managed, slug)).sealed, { timeoutMs: 60_000, label: `${name}: the first projection` });
        expect((await stateOf(managed, slug)).storage).toBe('segmented');
        const [row] = await managed.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_markdown_slug=$1 AND row_num=1', [slug]);
        const other = await claimsOf(managed, slug);
        await step(slug, () => setRowTier(managed, { table: 'facts', id: Number(row!.id), sourceId: 'default', tier: 'external_untrusted' }));
        await drainProjections(managed);
        await waitFor(async () => (await stateOf(managed, slug)).sealed, { timeoutMs: 60_000, label: `${name}: the rebuild` });
        const texts = (await chunksOf(managed, slug)).filter(chunk => chunk.chunk_text.includes(BICYCLE)).map(chunk => chunkFenceMarker(chunk.chunk_text)?.tier);
        expect([name, other.marked.length + other.plain.length > 0, texts]).toEqual([name, true, ['external_untrusted']]);
      }
    }, backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {});
  }, 300_000);
});
