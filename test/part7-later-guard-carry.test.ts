import { expect, test } from 'bun:test';
import { makeEngineWithFake, withPinnedSqlEnvironment } from './helpers/postgres-engine-sql-cases.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = 'src-a';
const SLUG = 'conversations/c1';
const WINDOW_KEY = `(f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha')`;
const RELINKED = `f.entity_slug IS NOT NULL AND (COALESCE(f.context, '') LIKE '%entity relinked from %'
  OR COALESCE(f.context, '') LIKE '%entity promoted from candidate %')
  AND COALESCE(f.context, '') NOT LIKE '%owner relinked from speaker_owner%'
  AND COALESCE(f.context, '') NOT LIKE '%owner entity moved%'`;

const QUERY = (eligible: string, facts: string, expiry: string, retiring: string) => `SELECT f.fact, f.entity_slug, f.context, (${eligible} AND ${RELINKED}
        AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)) AS carried
      FROM facts f
      WHERE f.source_id = $1 AND f.source_markdown_slug = $2${facts}
        AND f.source LIKE 'cli:extract-conversation-facts%'${expiry}
      ORDER BY (CASE WHEN ${retiring} THEN 0 ELSE 1 END), f.id DESC`;
const FACTS = ' AND f.fact = ANY($3::text[])';
const EXPIRED = ' AND f.expired_at IS NOT NULL';
const REPLACE = (n: number) => `(f.expired_at IS NULL AND ((f.source_window IS NOT NULL AND ${WINDOW_KEY} = ANY($${n}::text[]))))`;
const LIVE = (n: number) => `(f.expired_at IS NULL AND ((f.source_window IS NULL OR NOT (${WINDOW_KEY} = ANY($${n}::text[])))))`;
const BOTH = (replace: number, live: number) => `(f.expired_at IS NULL AND ((f.source_window IS NOT NULL AND ${WINDOW_KEY} = ANY($${replace}::text[])) OR (f.source_window IS NULL OR NOT (${WINDOW_KEY} = ANY($${live}::text[])))))`;

const scopes: Array<[string, any]> = [
  ['undefined', undefined], ['all', { kind: 'all' }], ['none', { kind: 'none' }],
  ['both', { kind: 'windows', replace: ['r:1:x'], live: ['l:2:y'] }],
  ['replace', { kind: 'windows', replace: ['r:1:x'], live: null }],
  ['live-nonempty', { kind: 'windows', replace: [], live: ['l:2:y'] }],
  ['live-empty', { kind: 'windows', replace: [], live: [] }],
  ['empty-null', { kind: 'windows', replace: [], live: null }],
];

function expected(scope: string, facts: readonly string[]) {
  const offset = facts.length ? 1 : 0;
  const factFilter = facts.length ? FACTS : '';
  const params: unknown[] = facts.length ? [SRC, SLUG, facts] : [SRC, SLUG];
  if (scope === 'undefined') return { text: QUERY('TRUE', factFilter, EXPIRED, 'FALSE'), params };
  if (scope === 'all') return { text: QUERY('TRUE', factFilter, '', 'f.expired_at IS NULL'), params };
  if (scope === 'none') return { text: QUERY('f.expired_at IS NOT NULL', factFilter, '', 'FALSE'), params };
  if (scope === 'empty-null') return { text: QUERY('(f.expired_at IS NOT NULL OR FALSE)', factFilter, '', 'FALSE'), params };
  if (scope === 'replace') {
    const r = REPLACE(3 + offset); params.push(['r:1:x']);
    return { text: QUERY(`(f.expired_at IS NOT NULL OR ${r})`, factFilter, '', r), params };
  }
  if (scope === 'live-nonempty' || scope === 'live-empty') {
    const l = LIVE(3 + offset); params.push(scope === 'live-empty' ? [] : ['l:2:y']);
    return { text: QUERY(`(f.expired_at IS NOT NULL OR ${l})`, factFilter, '', l), params };
  }
  const b = BOTH(3 + offset, 4 + offset); params.push(['r:1:x'], ['l:2:y']);
  return { text: QUERY(`(f.expired_at IS NOT NULL OR ${b})`, factFilter, '', b), params };
}

async function statement(scope: any, facts: readonly string[] | null) {
  return withPinnedSqlEnvironment(undefined, async () => {
    const { engine, fake } = makeEngineWithFake([[/./, []]]);
    await engine.listClearedRelinkedFacts(SRC, SLUG, facts === null ? undefined : { facts, activeScope: scope });
    return fake.statements().map(({ text, params }) => ({ text, params }));
  });
}

test('carry preserves canonical SQL and binds for all 17 optional query shapes', async () => {
  for (const [name, scope] of scopes) for (const facts of [[], ['candidate-a']]) {
    expect(await statement(scope, facts)).toEqual([expected(name, facts)]);
  }
  expect(await statement(undefined, null)).toEqual([expected('undefined', [])]);
});

test('carry contains only finite static SQL variants', () => {
  const source = readFileSync(resolve(import.meta.dir, '../src/core/engine-sql/facts-conversation.ts'), 'utf8');
  for (const dynamic of ['${carryEligibleSql}', '${retiringActiveSql}', '${factsFilter}', '${expiryFilter}', 'activeParts.join']) expect(source).not.toContain(dynamic);
  expect(source).toContain('const CARRY_QUERIES =');
});
