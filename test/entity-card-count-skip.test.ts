import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';

const SLUG = 'people/count-skip-test';
const COUNT_SQL = /SELECT COUNT\(\*\) AS n\s+FROM facts\s+WHERE source_id = \$1 AND entity_slug = ANY/;

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' });
  await engine.initSchema();
  await engine.putPage(SLUG, {
    type: 'person', title: 'Count Skip Test Person',
    compiled_truth: '# Count Skip Test Person\n\nSynthetic entity-card count fixture.',
  }, { sourceId: 'default' });
}, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await engine.executeRaw('DELETE FROM facts'); });

function spying(inner: BrainEngine): { engine: BrainEngine; countQueries: string[] } {
  const countQueries: string[] = [];
  const engine = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'executeRaw') {
        return (sql: string, ...rest: unknown[]) => {
          if (COUNT_SQL.test(sql)) countQueries.push(sql);
          return (target.executeRaw as (sql: string, ...rest: unknown[]) => Promise<unknown>)(sql, ...rest);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { engine, countQueries };
}

async function addWorldFacts(slug: string, n: number): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source, confidence, created_at)
     SELECT 'default', $1, 'count fact ' || gs::text, 'fact', 'world', 'medium', NOW(), 'count-skip-seed', 1.0, NOW()
       FROM generate_series(1, $2::int) gs`,
    [slug, n],
  );
}

async function addLapsedFact(slug: string): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, valid_from, valid_until, source, confidence, created_at)
     VALUES ('default', $1, 'ttl lapsed count fact', 'fact', 'world', 'medium', NOW() - interval '2 days', NOW() - interval '1 day', 'count-skip-seed', 1.0, NOW())`,
    [slug],
  );
}

test('under the fetch cap the card derives active_fact_count from the payload without a COUNT query', async () => {
  await addWorldFacts(SLUG, 3);
  const { engine: spied, countQueries } = spying(engine);
  const result = await buildEntityCard(spied, 'default', SLUG, { remote: false });
  expect(result.found).toBe(true);
  expect(result.card?.active_fact_count).toBe(3);
  expect(result.card?.recent_facts).toHaveLength(3);
  expect(countQueries).toHaveLength(0);
}, 60_000);

test('99 facts stay under the cap, while 100 and 101 facts retain the exact COUNT path and count', async () => {
  await addWorldFacts(SLUG, 99);
  let spy = spying(engine);
  let result = await buildEntityCard(spy.engine, 'default', SLUG, { remote: false });
  expect(result.card?.active_fact_count).toBe(99);
  expect(spy.countQueries).toHaveLength(0);

  await addWorldFacts(SLUG, 1);
  spy = spying(engine);
  result = await buildEntityCard(spy.engine, 'default', SLUG, { remote: false });
  expect(result.card?.active_fact_count).toBe(100);
  expect(spy.countQueries).toHaveLength(1);

  await addWorldFacts(SLUG, 1);
  spy = spying(engine);
  result = await buildEntityCard(spy.engine, 'default', SLUG, { remote: false });
  expect(result.card?.active_fact_count).toBe(101);
  expect(result.card?.recent_facts).toHaveLength(5);
  expect(spy.countQueries).toHaveLength(1);
}, 60_000);

test('a TTL-lapsed fact is neither shown nor counted, under the cap or on the exact COUNT path', async () => {
  await addWorldFacts(SLUG, 2);
  await addLapsedFact(SLUG);
  let spy = spying(engine);
  let result = await buildEntityCard(spy.engine, 'default', SLUG, { remote: false });
  expect(result.card?.active_fact_count).toBe(2);
  expect(result.card?.recent_facts?.map(f => f.fact)).toEqual(['count fact 2', 'count fact 1']);
  expect(spy.countQueries).toHaveLength(0);

  await addWorldFacts(SLUG, 98); // 100 active + 1 lapsed: the per-slug payload list hits the cap.
  spy = spying(engine);
  result = await buildEntityCard(spy.engine, 'default', SLUG, { remote: false });
  expect(result.card?.active_fact_count).toBe(100);
  expect(spy.countQueries).toHaveLength(1);
}, 60_000);

test('more than 100 facts combined across sibling keys (each under 100) retain the exact COUNT path', async () => {
  const basename = 'count-skip-diverged';
  await engine.putPage('people/count-skip-diverged', {
    type: 'person', title: 'Count Skip Diverged Person',
    compiled_truth: '# Count Skip Diverged Person\n\nSynthetic sibling count fixture.',
  }, { sourceId: 'default' });
  await addWorldFacts('people/count-skip-diverged', 60);
  await addWorldFacts(basename, 60);
  const spy = spying(engine);
  const result = await buildEntityCard(spy.engine, 'default', 'people/count-skip-diverged', { remote: false });
  expect(result.card?.active_fact_count).toBe(120);
  expect(spy.countQueries).toHaveLength(1);
}, 60_000);
