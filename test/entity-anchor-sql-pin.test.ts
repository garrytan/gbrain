/**
 * The typed entity-anchor title read (listPagesTitledIn, src/core/engine-sql/link-reads.ts) sends Postgres the
 * statement text and binds namedEntity (src/core/search/entity-anchor.ts) sent through `executeRaw` before it was a
 * member. A drift here changes a query plan or a result on Postgres alone, which PGLite parity cannot see.
 *
 * Protects: for each read scope, the member's recorded text and params equal the old raw statement byte for byte,
 * and equal what `executeRaw` itself records for that statement. Fails when the member reorders a clause, renumbers
 * a placeholder, drops a read-policy clause or binds a value differently. No database: the engine runs on the
 * recording fake.
 */
import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { pageReadFilter } from '../src/core/search/read-policy-sql.ts';
import type { PageReadScope } from '../src/core/types.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

function recordingEngine() {
  const fake = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  const last = () => {
    const s = fake.statements().at(-1)!;
    return { text: s.text, params: s.params };
  };
  return { engine, last };
}

/** namedEntity's statement before the member, as it built it. */
function oldStatement(queryLower: string, scope: PageReadScope) {
  const params: unknown[] = [queryLower];
  const filter = pageReadFilter('p', scope, params, true);
  const text = `WITH titled AS MATERIALIZED (SELECT id FROM pages WHERE title IS NOT NULL AND length(title) >= 3 AND strpos($1, lower(title)) > 0)
     SELECT p.id, p.slug, p.title, p.type, p.source_id FROM pages p
     WHERE p.id IN (SELECT id FROM titled) AND ${filter}
     ORDER BY p.source_id, p.slug LIMIT 50`;
  return { text, params };
}

const query = 'what does alice example say about acme labs';
const scopes: Array<[string, PageReadScope]> = [
  ['no scope', {}],
  ['source ids', { sourceIds: ['default', 'src-b'] }],
  ['source ids and private pages excluded', { sourceIds: ['default'], excludePrivate: true }],
  ['one source id', { sourceId: 'src-a' }],
  ['trust floor and flagged pages suppressed', { sourceIds: ['default'], minTrust: 'tool_observed', suppressFlagged: true }],
];

for (const [name, scope] of scopes) {
  test(`listPagesTitledIn sends namedEntity's old statement (${name})`, async () => {
    const { engine, last } = recordingEngine();
    await engine.listPagesTitledIn(query, scope);
    const sent = last();
    expect(sent).toEqual(oldStatement(query, scope));
    const old = oldStatement(query, scope);
    await engine.executeRaw(old.text, old.params);
    expect(sent).toEqual(last());
  });
}

test('listPagesTitledIn keeps the title match ahead of the read filter, in the old literal text', async () => {
  const { engine, last } = recordingEngine();
  await engine.listPagesTitledIn(query, { sourceIds: ['default'] });
  const sent = last();
  expect(sent.params).toEqual([query, ['default']]);
  expect(sent.text.startsWith(
    'WITH titled AS MATERIALIZED (SELECT id FROM pages WHERE title IS NOT NULL AND length(title) >= 3 AND strpos($1, lower(title)) > 0)\n     SELECT p.id, p.slug, p.title, p.type, p.source_id FROM pages p\n     WHERE p.id IN (SELECT id FROM titled) AND p.source_id = ANY($2::text[]) AND p.deleted_at IS NULL AND ',
  )).toBe(true);
  expect(sent.text.endsWith('\n     ORDER BY p.source_id, p.slug LIMIT 50')).toBe(true);
});
