/**
 * The entity anchored pages read under a page policy (engine-sql/entity-reads.ts readEntityAnchoredPages) is one
 * statement (multi-user lane L3, slice g3 round 2): the entity check and the anchored pages are read in one snapshot,
 * so a page whose readers change cannot pass the check and then be read.
 *
 * 1. Protects: with a policy (`caller`, `floor`) and an entity that exists, the read sends exactly one statement that
 *    names the entity check, the anchored read and the policy for both; with no policy the two plain statements stay;
 *    a missing or hidden entity answers no entity and no pages from the one statement.
 * 2. Fails on: a check statement followed by a read statement (the check-then-read gap), or a policy read that
 *    leaves either page set to the second statement.
 * 3. Seam: the recording fake of postgres.js answers canned rows; no database. The behaviour of the answer (hidden
 *    entity, hidden pages, the limit) is the parity file test/engine-parity/page-policy-reads.test.ts on every arm.
 */
import { describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { makeFakeSql, type RecordedStatement } from './helpers/fake-postgres-sql.ts';

async function statements(privacy: 'none' | 'caller' | 'floor', answer: (stmt: RecordedStatement) => unknown[] | undefined): Promise<{ texts: string[]; result: unknown }> {
  const fake = makeFakeSql(answer);
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  const result = await engine.readEntityAnchoredPages('default', 'people/alice-example', privacy);
  return { texts: fake.trace.flatMap(s => (s.kind === 'query' ? [s.text] : [])), result };
}

const JOINED = [
  { entity_id: 7, entity_title: 'Alice Example', page_id: 3, page_slug: 'notes/alice-meeting' },
  { entity_id: 7, entity_title: 'Alice Example', page_id: 2, page_slug: 'notes/alice-lunch' },
];
// What the plain statements answer when the entity exists (the first is the entity read).
const PLAIN = (stmt: RecordedStatement) => (/SELECT id, title FROM pages/.test(stmt.text) ? [{ id: 7, title: 'Alice Example' }] : [{ id: 3, slug: 'notes/alice-meeting' }]);

describe('the entity anchored pages read under a page policy', () => {
  for (const privacy of ['caller', 'floor'] as const) {
    test(`sends one statement for an entity that exists (${privacy})`, async () => {
      const { texts, result } = await statements(privacy, () => JOINED);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('WITH e AS');
      expect(texts[0]).toContain('LEFT JOIN a ON true');
      expect(result).toEqual({ entity: { id: 7, title: 'Alice Example' }, pages: [{ id: 3, slug: 'notes/alice-meeting' }, { id: 2, slug: 'notes/alice-lunch' }] });
    });
  }

  test('an entity with no anchored page answers the entity and no pages, and a missing or hidden entity answers neither, from one statement each', async () => {
    const alone = await statements('caller', () => [{ entity_id: 7, entity_title: 'Alice Example', page_id: null, page_slug: null }]);
    expect(alone.texts).toHaveLength(1);
    expect(alone.result).toEqual({ entity: { id: 7, title: 'Alice Example' }, pages: [] });
    const none = await statements('caller', () => undefined);
    expect(none.texts).toHaveLength(1);
    expect(none.result).toEqual({ entity: null, pages: [] });
  });

  test('with no policy the read keeps its two statements', async () => {
    const { texts, result } = await statements('none', PLAIN);
    expect(texts).toHaveLength(2);
    expect(result).toEqual({ entity: { id: 7, title: 'Alice Example' }, pages: [{ id: 3, slug: 'notes/alice-meeting' }] });
  });
});
