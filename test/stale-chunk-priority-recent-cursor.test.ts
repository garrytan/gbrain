/**
 * `gbrain embed --stale --priority recent` pages through stale chunks on `(updated_at DESC, page_id, chunk_index)` and
 * takes each batch's cursor from the last row it got, as commands/embed.ts does here. `updated_at`
 * has microseconds and a JS Date has milliseconds, so the listing must hand the timestamp back at full precision: a
 * truncated cursor is earlier than the last row, and every remaining chunk stamped in that millisecond is skipped.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PAGES = 10;
const CHUNKS_PER_PAGE = 3;

async function walk(engine: BrainEngine, sourceId?: string): Promise<number> {
  const seen = new Set<string>();
  let afterPageId = 0, afterChunkIndex = -1, afterUpdatedAt: string | null = null;
  for (let batches = 0; batches < 100; batches++) {
    const batch = await engine.listStaleChunks({ batchSize: 8, orderBy: 'updated_desc', afterPageId, afterChunkIndex, afterUpdatedAt, ...(sourceId && { sourceId }) });
    if (batch.length === 0) return seen.size;
    for (const row of batch) seen.add(`${row.page_id}:${row.chunk_index}`);
    const last = batch[batch.length - 1]!;
    afterPageId = last.page_id;
    afterChunkIndex = last.chunk_index;
    const row = last as unknown as { updated_at?: string | Date | null; updated_at_iso?: string };
    const u = row.updated_at_iso ?? row.updated_at;
    afterUpdatedAt = u instanceof Date ? u.toISOString() : typeof u === 'string' ? u : null;
  }
  throw new Error('the listing did not end');
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: stale-chunk listing, most recent first`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, updated_at)
        SELECT 'default', 'notes/n-' || g, 'note', 'Note ' || g, 'Harbor ledger.', '', '{}'::jsonb, timestamptz '2026-03-04 05:06:07.891234+00'
          FROM generate_series(1, $1::int) g`, [PAGES]);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text)
        SELECT p.id, i, 'Harbor ledger.' FROM pages p, generate_series(0, $1::int - 1) i`, [CHUNKS_PER_PAGE]);
    }, 120_000);
    afterAll(async () => { await close(); });

    for (const sourceId of [undefined, 'default']) {
      test(`every stale chunk is listed when pages share a microsecond timestamp (${sourceId ? 'one source' : 'all sources'})`, async () => {
        expect(await walk(engine, sourceId)).toBe(PAGES * CHUNKS_PER_PAGE);
      }, 60_000);
    }
  });
}
