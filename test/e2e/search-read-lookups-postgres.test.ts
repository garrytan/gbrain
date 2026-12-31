/**
 * #15024 on real Postgres: the date and salience reads of a search look each page up by its unique key. With a scope of
 * many sources, `p.source_id = ANY(...)` beside `p.slug = u.slug` made the planner read the trigram index on slug for
 * every page. The collapse read unpacks each stored body once.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { pageCollapseFacts } from '../../src/core/engine-sql/search-reads.ts';
import { readEffectiveDates, readSalienceScores } from '../../src/core/search/read-enrichment.ts';

(hasDatabase() ? describe : describe.skip)('search reads look pages up once (Postgres)', () => {
  let engine: PostgresEngine;
  const sourceIds = Array.from({ length: 600 }, (_, i) => `lookup-${i}`);
  const refs = Array.from({ length: 20 }, (_, i) => ({ slug: `documents/notes/example-${i * 701 + 1}`, source_id: `lookup-${(i * 701 + 1) % 600}` }));

  beforeAll(async () => {
    engine = await setupDB() as PostgresEngine;
    await engine.executeRaw("INSERT INTO sources (id, name) SELECT 'lookup-' || g, 'lookup-' || g FROM generate_series(0, 599) g");
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, effective_date)
      SELECT 'lookup-' || g % 600, 'documents/notes/example-' || g, 'note', 'Example ' || g, 'About widget-co ' || g, '', '{}'::jsonb, timestamptz '2026-01-01' + g * interval '1 minute'
      FROM generate_series(1, 20000) g`);
    await engine.executeRaw('VACUUM (ANALYZE) pages');
  }, 120_000);
  afterAll(teardownDB);

  /** Runs `read` and returns its answer with the plan of every statement it sent. */
  const planned = async <T>(read: (query: PostgresEngine['executeRaw']) => Promise<T>): Promise<{ answer: T; plans: string }> => {
    const plans: string[] = [];
    const answer = await read((async (sql: string, params?: unknown[]) => {
      plans.push(JSON.stringify(await engine.executeRaw(`EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`, params)));
      return engine.executeRaw(sql, params);
    }) as PostgresEngine['executeRaw']);
    return { answer, plans: plans.join('\n') };
  };

  for (const [name, read] of [['dates', readEffectiveDates], ['salience', readSalienceScores]] as const) {
    test(`${name}: many sources in scope, one unique-key lookup per page`, async () => {
      const { answer, plans } = await planned(query => read(query, [...refs, { slug: 'documents/notes/missing', source_id: 'lookup-1' }], { sourceIds, excludePrivate: true }) as Promise<Map<string, unknown>>);
      expect([...answer.keys()].sort()).toEqual(refs.map(r => `${r.source_id}::${r.slug}`).sort());
      expect(plans).toContain('pages_source_slug_key');
      expect(plans).not.toContain('idx_pages_slug_trgm');
    });
    test(`${name}: a page outside the scope stays out`, async () => {
      expect((await read(engine.executeRaw.bind(engine), refs, { sourceIds: [refs[0]!.source_id] })).size).toBe(1);
    });
  }

  test('collapse facts read the stored body once', async () => {
    const ids = (await engine.executeRaw<{ id: number }>('SELECT id FROM pages ORDER BY id LIMIT 5')).map(row => Number(row.id));
    const { plans } = await planned(async query => pageCollapseFacts({ executeRaw: query } as never, ids, ids));
    // Where a node only passes the finished text on, the plan prints it in its own parentheses.
    expect(plans.match(/(?:\w\(|")btrim\(COALESCE\(\\"left\\"/g)?.length).toBe(1);
  });
});
