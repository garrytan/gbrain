/**
 * #14127 — `gbrain stats` / `get_stats` counted pages, chunks, links, tags and
 * timeline entries of archived sources, while `stats --by source` and every
 * read leave them out. The unscoped total counts what the user can read, and
 * `archived_page_count` reports the pages in archived sources separately.
 * Asking for an archived source by name still shows its pages.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { formatResult } from '../src/cli/main.ts';

const ARCH = 'archsrc14127';
const LIVE = 'livesrc14127';

async function seed(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO sources (id, name) VALUES ('${ARCH}', '${ARCH}'), ('${LIVE}', '${LIVE}')
     ON CONFLICT (id) DO NOTHING`,
  );
  const put = async (sourceId: string, slug: string, type: string) =>
    engine.putPage(slug, { title: slug, type, compiled_truth: `# ${slug}\n\ncontent of ${slug}\n` }, { sourceId });
  await put(ARCH, 'notes/arch-a', 'note');
  await put(ARCH, 'notes/arch-b', 'note');
  await put(ARCH, 'people/arch-person', 'person');
  await put(LIVE, 'notes/live-a', 'note');
  await put(LIVE, 'notes/live-b', 'note');
  const id = async (slug: string, src: string) => {
    const rows = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = '${slug}' AND source_id = '${src}'`,
    );
    return rows[0].id;
  };
  const archA = await id('notes/arch-a', ARCH);
  const archB = await id('notes/arch-b', ARCH);
  const liveA = await id('notes/live-a', LIVE);
  const liveB = await id('notes/live-b', LIVE);
  await engine.executeRaw(
    `INSERT INTO content_chunks (page_id, chunk_index, chunk_text) VALUES
       (${archA}, 0, 'arch chunk'), (${liveA}, 0, 'live chunk')`,
  );
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type) VALUES
       (${archA}, ${archB}, 'wikilink'), (${liveA}, ${liveB}, 'wikilink')`,
  );
  await engine.executeRaw(
    `INSERT INTO tags (page_id, tag) VALUES (${archA}, 'arch-tag'), (${liveA}, 'live-tag')
     ON CONFLICT DO NOTHING`,
  );
  await engine.executeRaw(
    `INSERT INTO timeline_entries (page_id, date, summary) VALUES
       (${archA}, '2026-08-01', 'arch event'), (${liveA}, '2026-08-02', 'live event')`,
  );
  await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() WHERE id = '${ARCH}'`);
}

function statsAssertions(getEngine: () => BrainEngine) {
  test('unscoped stats count only readable pages and report archived pages separately', async () => {
    const stats = await getEngine().getStats();
    expect(stats.page_count).toBe(2);
    expect(stats.archived_page_count).toBe(3);
    expect(stats.chunk_count).toBe(1);
    expect(stats.embedded_count).toBe(0);
    expect(stats.link_count).toBe(1);
    expect(stats.tag_count).toBe(1);
    expect(stats.timeline_entry_count).toBe(1);
    expect(stats.pages_by_type).toEqual({ note: 2 });
  });

  test('an explicitly named archived source still shows its own pages', async () => {
    const arch = await getEngine().getStats({ sourceId: ARCH });
    expect(arch.page_count).toBe(3);
    expect(arch.pages_by_type).toEqual({ note: 2, person: 1 });
    const live = await getEngine().getStats({ sourceId: LIVE });
    expect(live.page_count).toBe(2);
    expect(live.archived_page_count).toBe(0);
  });

  test('the CLI prints the archived line only when the engine returns the field', () => {
    const base = {
      page_count: 2, chunk_count: 1, embedded_count: 0, link_count: 1, tag_count: 1, timeline_entry_count: 1, pages_by_type: {},
    };
    const updated = formatResult('get_stats', { ...base, archived_page_count: 3 });
    expect(updated).toContain('Archived:  3 pages in archived sources');
    const older = formatResult('get_stats', base);
    expect(older).not.toContain('Archived:');
    expect(older).not.toContain('undefined');
  });
}

describe('#14127 archived sources in getStats (PGLite)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    await seed(engine);
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  statsAssertions(() => engine);
});

const DATABASE_URL = process.env.DATABASE_URL;
describe.skipIf(!DATABASE_URL)('#14127 archived sources in getStats (REAL Postgres parity)', () => {
  let engine: BrainEngine;

  beforeAll(async () => {
    const { PostgresEngine } = await import('../src/core/postgres-engine.ts');
    const { assertSafeE2eDatabaseUrl } = await import('./helpers/db-guard.ts');
    assertSafeE2eDatabaseUrl(DATABASE_URL!);
    const pg = new PostgresEngine();
    await pg.connect({ database_url: DATABASE_URL! });
    await pg.initSchema();
    engine = pg;
    await seed(engine);
  }, 120_000);

  afterAll(async () => {
    if (!engine) return;
    await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ('${ARCH}', '${LIVE}')`);
    await engine.executeRaw(`DELETE FROM sources WHERE id IN ('${ARCH}', '${LIVE}')`);
    await (engine as { disconnect(): Promise<void> }).disconnect();
  });

  statsAssertions(() => engine);
});
