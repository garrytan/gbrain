/**
 * RULE1 J42 exact-master publication SQL pin.
 *
 * This deliberately does not reuse the prerequisite BASE_SQL fixture: the caller always
 * supplies nonempty candidate facts, so it pins the actual all/none/window reads.
 */
import { describe, expect, test } from 'bun:test';
import { makeEngineWithFake, withPinnedSqlEnvironment } from './helpers/postgres-engine-sql-cases.ts';

const SRC = 'src-a';
const SLUG = 'conversations/c1';
const CANDIDATES = ['candidate-a'];
const RELINKED = `f.entity_slug IS NOT NULL AND (COALESCE(f.context, '') LIKE '%entity relinked from %'
  OR COALESCE(f.context, '') LIKE '%entity promoted from candidate %')
  AND COALESCE(f.context, '') NOT LIKE '%owner relinked from speaker_owner%'
  AND COALESCE(f.context, '') NOT LIKE '%owner entity moved%'`;
const WINDOW_KEY = `(f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha')`;
const RELINK_SQL = (carry: string, retiring: string) => `SELECT f.fact, f.entity_slug, f.context, (${carry} AND ${RELINKED}
        AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)) AS carried
      FROM facts f
      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.fact = ANY($3::text[])
        AND f.source LIKE 'cli:extract-conversation-facts%'
      ORDER BY (CASE WHEN ${retiring} THEN 0 ELSE 1 END), f.id DESC`;
const WINDOW_RETIRING = `(f.expired_at IS NULL AND ((f.source_window IS NOT NULL AND ${WINDOW_KEY} = ANY($4::text[])) OR (f.source_window IS NULL OR NOT (${WINDOW_KEY} = ANY($5::text[])))))`;
const WINDOW_CARRY = `(f.expired_at IS NOT NULL OR ${WINDOW_RETIRING})`;
const LIVE_EMPTY_RETIRING = `(f.expired_at IS NULL AND ((f.source_window IS NULL OR NOT (${WINDOW_KEY} = ANY($4::text[])))))`;
const LIVE_EMPTY_CARRY = `(f.expired_at IS NOT NULL OR ${LIVE_EMPTY_RETIRING})`;

async function recorded(run: (engine: any) => Promise<unknown>) {
  return withPinnedSqlEnvironment(undefined, async () => {
    const { engine, fake } = makeEngineWithFake([[/./, []]]);
    await run(engine);
    return fake.statements().map(s => ({ text: s.text, params: s.params }));
  });
}

describe('RULE1 J42 publication SQL remains exact-master', () => {
  test('carries only actual nonempty candidates through all, none, and window retirement scopes', async () => {
    const all = await recorded(e => e.listClearedRelinkedFacts(SRC, SLUG, { facts: CANDIDATES, activeScope: { kind: 'all' } }));
    const none = await recorded(e => e.listClearedRelinkedFacts(SRC, SLUG, { facts: CANDIDATES, activeScope: { kind: 'none' } }));
    const windows = await recorded(e => e.listClearedRelinkedFacts(SRC, SLUG, {
      facts: CANDIDATES, activeScope: { kind: 'windows', replace: ['a:1:x'], live: ['b:2:y'] },
    }));
    const liveEmpty = await recorded(e => e.listClearedRelinkedFacts(SRC, SLUG, {
      facts: CANDIDATES, activeScope: { kind: 'windows', replace: [], live: [] },
    }));
    const noWindowChange = await recorded(e => e.listClearedRelinkedFacts(SRC, SLUG, {
      facts: CANDIDATES, activeScope: { kind: 'windows', replace: [], live: null },
    }));
    expect(all).toEqual([{ text: RELINK_SQL('TRUE', 'f.expired_at IS NULL'), params: [SRC, SLUG, CANDIDATES] }]);
    expect(none).toEqual([{ text: RELINK_SQL('f.expired_at IS NOT NULL', 'FALSE'), params: [SRC, SLUG, CANDIDATES] }]);
    expect(windows).toEqual([{ text: RELINK_SQL(WINDOW_CARRY, WINDOW_RETIRING), params: [SRC, SLUG, CANDIDATES, ['a:1:x'], ['b:2:y']] }]);
    expect(liveEmpty).toEqual([{ text: RELINK_SQL(LIVE_EMPTY_CARRY, LIVE_EMPTY_RETIRING), params: [SRC, SLUG, CANDIDATES, []] }]);
    expect(noWindowChange).toEqual([{ text: RELINK_SQL('(f.expired_at IS NOT NULL OR FALSE)', 'FALSE'), params: [SRC, SLUG, CANDIDATES] }]);
  });
});
