/**
 * PostgresEngine.getStats() unscoped fast path.
 *
 * When no source is archived, the general archived-source query degenerates to
 * plain counts over the live tables, so getStats() reads content_chunks once
 * (chunk + embedded counts in one pass), counts links/tags/timeline directly,
 * and derives page_count by summing the GROUP BY type counts. Scoped calls and
 * brains with an archived source keep the original statements unchanged.
 *
 * The fake-handle tests pin branch selection, response shape, page_count
 * derivation and cancellation without a database. The real-Postgres tests
 * (DATABASE_URL) pin exact parity with the original SQL on seeded rows,
 * including a soft-deleted page, an unembedded chunk and archived-source
 * fallback.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainStats } from '../src/core/types.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { makeFakeSql, type RecordedStatement } from './helpers/fake-postgres-sql.ts';

const FAST_AGGREGATE = { chunk_count: '7', embedded_count: '3', link_count: '11', tag_count: '5', timeline_entry_count: '2' };
const LEGACY_AGGREGATE = {
  page_count: '9', archived_page_count: '4', chunk_count: '70', embedded_count: '30',
  link_count: '110', tag_count: '50', timeline_entry_count: '20',
};

type FakeKind = 'registry' | 'guard' | 'jitOff' | 'fastAggregate' | 'legacyAggregate' | 'types' | 'other';
const classify = (stmt: RecordedStatement): FakeKind =>
  /search_embedding_column/.test(stmt.text) ? 'registry'
  : /has_archived/.test(stmt.text) ? 'guard'
  : /set_config\('jit'/.test(stmt.text) ? 'jitOff'
  : /GROUP BY type/.test(stmt.text) ? 'types'
  : /as archived_page_count/i.test(stmt.text) ? 'legacyAggregate'
  : /as chunk_count/i.test(stmt.text) ? 'fastAggregate'
  : 'other';

function fakeEngine(opts: {
  archived?: boolean;
  fastAggregate?: typeof FAST_AGGREGATE;
  legacyAggregate?: typeof LEGACY_AGGREGATE;
  types?: { type: string; count: number }[];
  onStatement?: (kind: FakeKind, stmt: RecordedStatement) => void;
} = {}) {
  const fake = makeFakeSql(stmt => {
    const kind = classify(stmt);
    opts.onStatement?.(kind, stmt);
    switch (kind) {
      case 'guard': return [{ has_archived: opts.archived ?? false }];
      case 'fastAggregate': return [opts.fastAggregate ?? FAST_AGGREGATE];
      case 'legacyAggregate': return [opts.legacyAggregate ?? LEGACY_AGGREGATE];
      case 'types': return opts.types ?? [];
      default: return [];
    }
  });
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  return { engine, statements: () => fake.statements(), kinds: () => fake.statements().map(classify) };
}

describe('getStats unscoped fast path (fake SQL handle)', () => {
  test('no archived source: guard then one-pass chunk counts then types; page_count is derived from types', async () => {
    const { engine, statements, kinds } = fakeEngine({
      archived: false,
      fastAggregate: { chunk_count: '7', embedded_count: '3', link_count: '11', tag_count: '5', timeline_entry_count: '2' },
      legacyAggregate: { ...LEGACY_AGGREGATE, page_count: '999', archived_page_count: '999' },
      types: [{ type: 'note', count: 4 }, { type: 'person', count: 2 }, { type: 'company', count: 1 }],
    });
    const stats = await engine.getStats();
    expect(kinds()).toEqual(['registry', 'guard', 'jitOff', 'fastAggregate', 'types']);
    expect(stats).toEqual({
      page_count: 7,
      archived_page_count: 0,
      chunk_count: 7,
      embedded_count: 3,
      link_count: 11,
      tag_count: 5,
      timeline_entry_count: 2,
      pages_by_type: { note: 4, person: 2, company: 1 },
    });
    const fast = statements().find(s => classify(s) === 'fastAggregate')!;
    expect(fast.text).toContain('cc."embedding" IS NOT NULL');
    expect(fast.text).not.toContain('archived');
    expect(fast.text).not.toContain('page_count');
    const types = statements().find(s => classify(s) === 'types')!;
    expect(types.text).not.toContain('sources');
  });

  test('empty brain / zero rows: all counters zero and pages_by_type {}', async () => {
    const { engine, kinds } = fakeEngine({
      archived: false,
      fastAggregate: { chunk_count: '0', embedded_count: '0', link_count: '0', tag_count: '0', timeline_entry_count: '0' },
      types: [],
    });
    const stats = await engine.getStats();
    expect(kinds()).toEqual(['registry', 'guard', 'jitOff', 'fastAggregate', 'types']);
    expect(stats).toEqual({
      page_count: 0,
      archived_page_count: 0,
      chunk_count: 0,
      embedded_count: 0,
      link_count: 0,
      tag_count: 0,
      timeline_entry_count: 0,
      pages_by_type: {},
    });
  });

  test('page_count derivation sums every type row and ignores the legacy aggregate', async () => {
    const { engine, kinds } = fakeEngine({
      archived: false,
      types: [{ type: 'meeting', count: 6 }, { type: 'note', count: 3 }, { type: 'person', count: 1 }],
    });
    const stats = await engine.getStats();
    expect(kinds()).not.toContain('legacyAggregate');
    expect(stats.page_count).toBe(10);
    expect(stats.pages_by_type).toEqual({ meeting: 6, note: 3, person: 1 });
  });

  test('an archived source falls back to the original two statements', async () => {
    const { engine, statements, kinds } = fakeEngine({
      archived: true,
      types: [{ type: 'note', count: 3 }],
    });
    const stats = await engine.getStats();
    expect(kinds()).toEqual(['registry', 'guard', 'legacyAggregate', 'types']);
    expect(stats).toEqual({
      page_count: 9,
      archived_page_count: 4,
      chunk_count: 70,
      embedded_count: 30,
      link_count: 110,
      tag_count: 50,
      timeline_entry_count: 20,
      pages_by_type: { note: 3 },
    });
    const legacy = statements().find(s => classify(s) === 'legacyAggregate')!;
    expect(legacy.text).toContain('EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived)');
  });

  test('scoped calls skip the guard and use the original statements verbatim', async () => {
    for (const opts of [{ sourceId: 'alpha' }, { sourceIds: ['alpha', 'beta'] }, { sourceIds: [] }]) {
      const { engine, kinds } = fakeEngine({ archived: true, types: [{ type: 'note', count: 3 }] });
      const stats = await engine.getStats(opts);
      expect(kinds()).toEqual(['registry', 'legacyAggregate', 'types']);
      // Legacy page_count wins over the type sum (scope keeps archived pages).
      expect(stats.page_count).toBe(9);
      expect(stats.archived_page_count).toBe(4);
      expect(stats.chunk_count).toBe(70);
      expect(stats.pages_by_type).toEqual({ note: 3 });
    }
  });

  test('a request cancelled while the guard is awaited sends neither fast statement', async () => {
    const controller = new AbortController();
    const { engine, kinds } = fakeEngine({
      onStatement: kind => { if (kind === 'guard') controller.abort(new Error('client went away')); },
    });
    const error = await withRequestSignal(controller.signal, () => engine.getStats()).then(() => null, (e: unknown) => e as Error);
    expect(error?.name).toBe('AbortError');
    expect(kinds()).toEqual(['registry', 'guard']);
  });
});

// ---------------------------------------------------------------------------
// Real Postgres: exact parity with the pre-fast-path SQL.
// ---------------------------------------------------------------------------

const DATABASE_URL = process.env.DATABASE_URL;
const PREFIX = 'gsfast_';
const LIVE_A = `${PREFIX}live_a`;
const LIVE_B = `${PREFIX}live_b`;
const ARCH = `${PREFIX}arch`;

type LegacyStats = BrainStats;

/** The exact statements getStats() ran before the fast path, as the oracle. */
async function legacyStats(engine: PostgresEngine, scope: string[] | null): Promise<LegacyStats> {
  const sql = engine.sql;
  const [stats] = await sql<Array<Record<string, string | number>>>`
    SELECT
      (SELECT count(*) FROM pages p WHERE p.deleted_at IS NULL
         AND (${scope}::text[] IS NOT NULL OR NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived))
         AND (${scope}::text[] IS NULL OR p.source_id = ANY(${scope}))) as page_count,
      (SELECT count(*) FROM pages p WHERE p.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived)
         AND (${scope}::text[] IS NULL OR p.source_id = ANY(${scope}))) as archived_page_count,
      (SELECT count(*) FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
        WHERE (${scope}::text[] IS NOT NULL OR NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived))
          AND (${scope}::text[] IS NULL OR p.source_id = ANY(${scope}))) as chunk_count,
      (SELECT count(*) FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
        WHERE (${scope}::text[] IS NOT NULL OR NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived))
          AND cc.embedding IS NOT NULL
          AND (${scope}::text[] IS NULL OR p.source_id = ANY(${scope}))) as embedded_count,
      (SELECT count(*) FROM links l
        WHERE (${scope}::text[] IS NOT NULL
           OR (NOT EXISTS (SELECT 1 FROM pages pf JOIN sources sf ON sf.id = pf.source_id
                            WHERE pf.id = l.from_page_id AND sf.archived)
               AND NOT EXISTS (SELECT 1 FROM pages pt JOIN sources st ON st.id = pt.source_id
                                WHERE pt.id = l.to_page_id AND st.archived)))
          AND (${scope}::text[] IS NULL
           OR (EXISTS (SELECT 1 FROM pages pf WHERE pf.id = l.from_page_id AND pf.source_id = ANY(${scope}))
               AND EXISTS (SELECT 1 FROM pages pt WHERE pt.id = l.to_page_id AND pt.source_id = ANY(${scope}))))) as link_count,
      (SELECT count(DISTINCT t.tag) FROM tags t JOIN pages p ON p.id = t.page_id
        WHERE (${scope}::text[] IS NOT NULL OR NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived))
          AND (${scope}::text[] IS NULL OR p.source_id = ANY(${scope}))) as tag_count,
      (SELECT count(*) FROM timeline_entries te JOIN pages p ON p.id = te.page_id
        WHERE (${scope}::text[] IS NOT NULL OR NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived))
          AND (${scope}::text[] IS NULL OR p.source_id = ANY(${scope}))) as timeline_entry_count
  `;
  const types = await sql<{ type: string; count: number }[]>`
    SELECT type, count(*)::int as count FROM pages p WHERE p.deleted_at IS NULL
      AND (${scope}::text[] IS NOT NULL OR NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived))
      AND (${scope}::text[] IS NULL OR p.source_id = ANY(${scope}))
    GROUP BY type ORDER BY count DESC
  `;
  const pages_by_type: Record<string, number> = {};
  for (const t of types) pages_by_type[t.type] = Number(t.count);
  return {
    page_count: Number(stats.page_count),
    archived_page_count: Number(stats.archived_page_count),
    chunk_count: Number(stats.chunk_count),
    embedded_count: Number(stats.embedded_count),
    link_count: Number(stats.link_count),
    tag_count: Number(stats.tag_count),
    timeline_entry_count: Number(stats.timeline_entry_count),
    pages_by_type,
  };
}

describe.skipIf(!DATABASE_URL)('getStats fast path parity (REAL Postgres)', () => {
  let engine: PostgresEngine;
  let otherArchived: string[] = [];

  const raw = async <T>(text: string, params?: unknown[]) => engine.executeRaw<T>(text, params as never);

  async function cleanupSources(): Promise<void> {
    await raw(`DELETE FROM sources WHERE id LIKE '${PREFIX}%'`);
  }

  beforeAll(async () => {
    const { assertSafeE2eDatabaseUrl } = await import('./helpers/db-guard.ts');
    assertSafeE2eDatabaseUrl(DATABASE_URL!);
    engine = new PostgresEngine();
    await engine.connect({ database_url: DATABASE_URL! });

    await cleanupSources();
    // The fast path requires zero archived sources. Park any unrelated ones
    // while this file runs, then restore them in afterAll.
    otherArchived = (await raw<{ id: string }>(`SELECT id FROM sources WHERE archived ORDER BY id`)).map(r => r.id);
    if (otherArchived.length) await raw(`UPDATE sources SET archived = false WHERE id = ANY($1::text[])`, [otherArchived]);

    await raw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, false), ($2, $2, false), ($3, $3, false)`, [LIVE_A, LIVE_B, ARCH]);
    await raw(
      `INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES
         ($1, 'notes/null-embed', 'note', 'null embed', NULL),
         ($1, 'notes/embedded', 'note', 'embedded', NULL),
         ($1, 'people/person', 'person', 'person', NULL),
         ($1, 'notes/soft-deleted', 'note', 'soft deleted', now()),
         ($2, 'meetings/meeting', 'meeting', 'meeting', NULL),
         ($3, 'notes/archived-note', 'note', 'archived note', NULL)`,
      [LIVE_A, LIVE_B, ARCH],
    );
    const rows = await raw<{ id: number; slug: string; source_id: string }>(`SELECT id, slug, source_id FROM pages WHERE source_id LIKE '${PREFIX}%'`);
    const id = (slug: string) => rows.find(r => r.slug === slug)!.id;

    const colId = await (engine as unknown as { activeEmbeddingColId(o: { fallbackToLegacy: boolean }): Promise<string> }).activeEmbeddingColId({ fallbackToLegacy: true });
    const col = colId.replace(/"/g, '');
    const ids = ['notes/null-embed', 'notes/embedded', 'people/person', 'notes/soft-deleted', 'meetings/meeting', 'notes/archived-note'].map(id);
    await raw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text) VALUES
         ($1, 0, 'unembedded chunk (null vector)'),
         ($2, 0, 'embedded chunk'),
         ($2, 1, 'second embedded chunk'),
         ($3, 0, 'person chunk'),
         ($4, 0, 'chunk on soft-deleted page'),
         ($5, 0, 'meeting chunk'),
         ($6, 0, 'archived chunk')`,
      ids,
    );
    // Mark two chunks embedded (one on a soft-deleted page: chunks are raw
    // storage counts even when their page is hidden from page_count/types).
    await raw(
      `UPDATE content_chunks SET ${colId} = array_fill(0.01::real, ARRAY[
         (SELECT atttypmod FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = $1)
       ])::vector
       WHERE chunk_text IN ('embedded chunk', 'chunk on soft-deleted page', 'archived chunk')`,
      [col],
    );
    const linkRows = [
      [id('notes/embedded'), id('notes/null-embed')],
      [id('meetings/meeting'), id('notes/embedded')],
      [id('notes/archived-note'), id('notes/embedded')],
    ];
    await raw(
      `INSERT INTO links (from_page_id, to_page_id, link_type) VALUES ($1, $2, 'wikilink'), ($3, $4, 'wikilink'), ($5, $6, 'wikilink')`,
      linkRows.flat(),
    );
    await raw(
      `INSERT INTO tags (page_id, tag) VALUES ($1, 'alpha'), ($2, 'alpha'), ($3, 'beta'), ($4, 'archived-tag')`,
      [id('notes/embedded'), id('people/person'), id('meetings/meeting'), id('notes/archived-note')],
    );
    await raw(
      `INSERT INTO timeline_entries (page_id, date, summary) VALUES ($1, '2026-08-01', 'live event'), ($2, '2026-08-02', 'archived event')`,
      [id('notes/embedded'), id('notes/archived-note')],
    );
  }, 120_000);

  afterAll(async () => {
    if (!engine) return;
    try {
      await cleanupSources();
      if (otherArchived.length) await raw(`UPDATE sources SET archived = true WHERE id = ANY($1::text[])`, [otherArchived]);
    } finally {
      await engine.disconnect();
    }
  });

  test('no archived source: fast path equals the pre-change SQL exactly, including edge rows', async () => {
    const fast = await engine.getStats();
    const legacy = await legacyStats(engine, null);
    expect(fast).toEqual(legacy);
    // Explicit shape checks against our seeded rows (other rows may exist in a shared test DB).
    expect(fast.archived_page_count).toBe(0);
    expect(Object.values(fast.pages_by_type).reduce((a, b) => a + b, 0)).toBe(fast.page_count);
  });

  test('archived source present: fallback equals the pre-change SQL and reports archived pages', async () => {
    await raw(`UPDATE sources SET archived = true WHERE id = $1`, [ARCH]);
    try {
      const stats = await engine.getStats();
      const legacy = await legacyStats(engine, null);
      expect(stats).toEqual(legacy);
      expect(stats.archived_page_count).toBeGreaterThanOrEqual(1);
    } finally {
      await raw(`UPDATE sources SET archived = false WHERE id = $1`, [ARCH]);
    }
    // Back to zero archived sources: fast path again.
    expect(await engine.getStats()).toEqual(await legacyStats(engine, null));
  });

  test('scoped calls remain exact and never derive page_count from type counts', async () => {
    for (const scope of [ARCH, LIVE_A, LIVE_B]) {
      expect(await engine.getStats({ sourceId: scope })).toEqual(await legacyStats(engine, [scope]));
    }
    expect(await engine.getStats({ sourceIds: [LIVE_A, LIVE_B] })).toEqual(await legacyStats(engine, [LIVE_A, LIVE_B]));
  });
});
