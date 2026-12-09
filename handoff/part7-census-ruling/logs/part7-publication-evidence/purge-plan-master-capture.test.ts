import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { planFactPurge } from '../src/core/facts/purge.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

test('capture master purge plan statements', async () => {
  const fake = makeFakeSql(stmt => {
    if (stmt.text.startsWith('SELECT DISTINCT k.id,k.page_id FROM takes')) return [{ id: 1, page_id: 9 }];
    if (stmt.text.startsWith('SELECT s.id::text AS id FROM page_body_stagings')) return [{ id: '00000000-0000-0000-0000-0000000000aa' }];
    return undefined;
  });
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  await planFactPurge(engine, { id: 7, source_id: 'src-a', visibility: 'world', fact: 'Acme "raised" a Seed', entity_slug: 'acmename', source_markdown_slug: 'notes/a', fact_hash: 'abcdef0123456789', embedding: '[1,0]', embedding_model: 'm' } as never, false);
  console.log(JSON.stringify(fake.statements().map(s => ({ text: s.text, params: s.params, lane: s.lane })), null, 2));
  expect(fake.statements()).toHaveLength(12);
});
