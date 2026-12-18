/**
 * #12286: the doctor `embeddings` backlog is what `gbrain embed --stale` can select.
 *
 * Protects: a chunk whose page is held for embedding approval (archive_backfill,
 * call_import, a large page's upgrade_backfill) or stopped at its per-page cap
 * leaves the stale queue (staleChunkWhere: NOT pageBudgetLimitedFilter), so
 * the paid catch-up drain the check recommends cannot embed it. Doctor
 * `partial_embedding` reports those chunks with their approve action.
 * Fails when: the check counts and ages held chunks as its backlog, so it
 * offers `gbrain embed --stale --catch-up` for chunks that run cannot select
 * (master: one held chunk aged three days, stale count 0, warns with a
 * backlog of 1), dates a fresh backlog by an older held chunk, or lets held
 * chunks carry a small eligible backlog over the 1% floor.
 * Seam: none. The real check on a real brain; the stale queue's own count is
 * read next to it.
 *
 * Runs on PGLite and, when DATABASE_URL is set, on real PostgreSQL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { holdPageEmbedding } from '../src/core/page-embedding-budget.ts';
import { EMBEDDING_BACKLOG_MAX_AGE_S, embeddingsEntry } from '../src/commands/doctor/checks/schema-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const HOUR = 3600;
const DAY = 24 * HOUR;
const MODEL = 'openai:text-embedding-3-large';

for (const kind of testBackends()) describe(`#12286 embeddings backlog leaves out held chunks (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let dims = 0;

  beforeAll(async () => {
    if (kind === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = pg.engine;
      close = pg.close;
    } else {
      const pgl = new PGLiteEngine();
      await pgl.connect({});
      await pgl.initSchema();
      engine = pgl;
      close = async () => { await pgl.disconnect(); };
    }
    const rows = await engine.executeRaw<{ dim: number }>(
      `SELECT atttypmod AS dim FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding' AND attnum > 0`);
    dims = Number(rows[0]?.dim);
  }, 120_000);

  afterAll(async () => { await close(); }, 60_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM page_embedding_budget');
    await engine.executeRaw('DELETE FROM content_chunks');
    await engine.executeRaw('DELETE FROM pages');
  });

  const doctor = async (): Promise<Check> =>
    (await embeddingsEntry.run({ engine, progress: { heartbeat() {} } } as unknown as DoctorContext) as Check[])[0]!;

  /** A page with `chunks` chunks and no vectors, pending for `waitedDays` days; returns the page id. */
  async function seedPending(slug: string, waitedDays: number, chunks = 1): Promise<number> {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `# ${slug}` });
    await installFixtureChunks(engine, slug, Array.from({ length: chunks }, (_, i) =>
      ({ chunk_index: i, chunk_text: `${slug} body ${i}`, chunk_source: 'compiled_truth' as const })));
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]);
    await engine.executeRaw(
      `UPDATE content_chunks SET embedding_pending_since = now() - make_interval(days => $2::int) WHERE page_id = $1`,
      [page!.id, waitedDays]);
    return page!.id;
  }

  /** A page with `chunks` embedded chunks. */
  async function seedEmbedded(slug: string, chunks: number): Promise<void> {
    const vector = () => { const v = new Float32Array(dims); v[0] = 1; return v; };
    const rows = Array.from({ length: chunks }, (_, i) => ({ chunk_index: i, chunk_text: `${slug} body ${i}`, chunk_source: 'compiled_truth' as const }));
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `# ${slug}` });
    await installFixtureChunks(engine, slug, rows.map(r => ({ ...r, model: MODEL })));
    await engine.upsertChunks(slug, rows.map(r => ({ ...r, embedding: vector(), model: MODEL })));
  }

  test('a held chunk is reported as held with no catch-up; a fresh unheld chunk is the whole backlog; lifting the hold restores the warning', async () => {
    const heldId = await seedPending('archive/held-alice-example', 3);
    await holdPageEmbedding(engine, heldId, 'archive_backfill');
    expect(await engine.countStaleChunks()).toBe(0);
    let check = await doctor();
    expect(check.details).toMatchObject({ backlog: 0, held: 1, oldest_pending_age_s: null, age_threshold_s: EMBEDDING_BACKLOG_MAX_AGE_S });
    expect(check.status).toBe('ok');
    expect(check.fix).toBeUndefined();
    expect(check.message).not.toContain('catch-up');
    expect(check.message).toContain('partial_embedding');

    await seedPending('notes/fresh-alice-example', 0);
    expect(await engine.countStaleChunks()).toBe(1);
    check = await doctor();
    expect(check.details).toMatchObject({ code: 'embedding_backlog', backlog: 1, held: 1 });
    expect((check.details as { oldest_pending_age_s: number }).oldest_pending_age_s).toBeLessThan(HOUR);
    expect(check.status).toBe('ok');
    expect(check.fix?.why).toStartWith('1 chunk(s) have no embedding');

    await engine.openPageEmbeddingHold(heldId);
    expect(await engine.countStaleChunks()).toBe(2);
    check = await doctor();
    expect(check.details).toMatchObject({ code: 'embedding_backlog', backlog: 2 });
    expect(check.details).not.toHaveProperty('held');
    expect((check.details as { oldest_pending_age_s: number }).oldest_pending_age_s).toBeGreaterThan(2 * DAY);
    expect(check.status).toBe('warn');
    expect(check.fix?.argv).toEqual(['gbrain', 'embed', '--stale', '--catch-up', '--yes']);
  }, 60_000);

  test('held chunks do not carry an old eligible backlog under the 1% floor into a warning', async () => {
    await seedEmbedded('notes/embedded-alice-example', 120);
    for (const slug of ['archive/held-a-alice-example', 'archive/held-b-alice-example', 'archive/held-c-alice-example']) {
      await holdPageEmbedding(engine, await seedPending(slug, 5), 'archive_backfill');
    }
    await seedPending('notes/old-alice-example', 2);
    expect(await engine.countStaleChunks()).toBe(1);
    const check = await doctor();
    expect(check.details).toMatchObject({ backlog: 1, held: 3 });
    expect((check.details as { oldest_pending_age_s: number }).oldest_pending_age_s).toBeGreaterThan(DAY);
    expect(check.status).toBe('ok');
  }, 60_000);

  test('a small page whose hold only applies to large pages stays in the backlog, as in the stale queue', async () => {
    const id = await seedPending('notes/small-upgrade-alice-example', 3);
    await holdPageEmbedding(engine, id, 'upgrade_backfill');
    expect(await engine.countStaleChunks()).toBe(1);
    const check = await doctor();
    expect(check.details).toMatchObject({ code: 'embedding_backlog', backlog: 1 });
    expect(check.details).not.toHaveProperty('held');
    expect(check.status).toBe('warn');
  }, 60_000);
});
