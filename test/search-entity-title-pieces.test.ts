/**
 * `namedEntity` asks the title index for the pieces of the query a title could
 * equal instead of testing every title in the brain. These tests hold it to
 * the answers of the statement it replaced, `strpos($1, lower(title)) > 0`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { isFactEntityPage } from '../src/core/entities/resolve.ts';
import { namedEntity, titlePieces } from '../src/core/search/entity-anchor.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { pageReadFilter } from '../src/core/search/read-policy-sql.ts';
import { containsTokenRun, isTitleMentionedInQuery, tokenizeTitle } from '../src/core/search/title-match.ts';
import type { PageReadScope } from '../src/core/types.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PARTS = ['Cat', 'dog', 'xcat', 'dogs', 'Category', 'the', 'of', 'a', 'ab', 'Acme', 'acme-example', 'Labs', 'É', 'e\u0301', 'ｆｏｏ', '½', '™', '…',
  '東京', '東京都', 'Привет', '😀', 'σ', ',', '-', '. ', "'", '"', '  ', '\u00a0', '\t', '%', '_', '\\', '{', '}'];

function generator(seed: number): (n: number) => number {
  let state = seed;
  return n => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return (state >> 8) % n; };
}
const phrase = (pick: (n: number) => number, words: number) =>
  Array.from({ length: words }, () => PARTS[pick(PARTS.length)]!).join(pick(4) ? ' ' : '');

test('every substring of a query that counts as a mentioned title is a piece', () => {
  const pick = generator(7);
  let mentioned = 0;
  for (let round = 0; round < 1_500; round++) {
    const query = phrase(pick, 2 + pick(9)).toLowerCase();
    const pieces = new Set(titlePieces(query));
    for (let from = 0; from < query.length; from++) {
      for (let to = from + 3; to <= query.length; to++) {
        const title = query.slice(from, to);
        if (!isTitleMentionedInQuery(query, title)) continue;
        mentioned++;
        if (!pieces.has(title)) throw new Error(`no piece for ${JSON.stringify({ query, title })}`);
      }
    }
  }
  expect(mentioned).toBeGreaterThan(10_000);
});

test('a query too long for pieces has none', () => {
  const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
  expect(titlePieces(words(40))!.length).toBeLessThanOrEqual(5_000);
  expect(titlePieces(words(400))).toBeNull();
});

/** The answer of the statement before the pieces, without its LIMIT 50. */
async function namedEntityByStrpos(engine: BrainEngine, query: string, scope: PageReadScope): Promise<string | null> {
  const params: unknown[] = [query.toLowerCase()];
  const filter = pageReadFilter('p', scope, params, true);
  const rows = await engine.executeRaw<{ slug: string; title: string; type: string | null; source_id: string }>(
    `SELECT p.slug, p.title, p.type, p.source_id FROM pages p
     WHERE p.title IS NOT NULL AND length(p.title) >= 3 AND strpos($1, lower(p.title)) > 0 AND ${filter} ORDER BY p.source_id, p.slug`, params);
  const matches = rows.filter(r => isFactEntityPage(r.slug, r.type) && isTitleMentionedInQuery(query, r.title));
  const outer = matches.filter(m => !matches.some(o => o !== m && o.title.length > m.title.length && containsTokenRun(tokenizeTitle(o.title), tokenizeTitle(m.title))));
  return outer.length === 1 ? `${outer[0]!.source_id}:${outer[0]!.slug}` : null;
}

for (const backend of testBackends()) describe(`namedEntity by title pieces (${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const titles: string[] = [];

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
    for (const [id, archived] of [['tp-a', false], ['tp-b', false], ['tp-archived', true]] as const) {
      await engine.executeRaw('INSERT INTO sources (id, name, archived) VALUES ($1, $1, $2)', [id, archived]);
    }
    const pick = generator(11);
    const seen = new Set<string>();
    while (titles.length < 400) {
      const title = phrase(pick, 1 + pick(3)) + (pick(6) === 0 ? ' ' : '');
      if (seen.has(title) || tokenizeTitle(title).length === 0) continue;
      seen.add(title);
      titles.push(title);
    }
    const rows = titles.map((title, i) => ({
      source_id: i % 11 === 0 ? 'tp-archived' : i % 2 ? 'tp-a' : 'tp-b',
      slug: `${i % 5 === 0 ? 'notes' : 'companies'}/tp-${i}`, title, type: i % 5 === 0 ? 'note' : 'company',
      frontmatter: i % 13 === 0 ? { visibility: 'private' } : i % 17 === 0 ? { quarantine: { reason: 'test' } } : i % 19 === 0 ? { readable_by: ['member:bob-example'] } : {},
      readers: i % 19 === 0 && i % 13 !== 0 && i % 17 !== 0 ? ['member:bob-example'] : null, deleted: i % 23 === 0,
    }));
    for (const r of rows) {
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, title, type, frontmatter, page_readers, compiled_truth, deleted_at)
         VALUES ($1, $2, $3, $4, $5::text::jsonb, $6::text[], 'body', CASE WHEN $7::boolean THEN now() END)`,
        [r.source_id, r.slug, r.title, r.type, JSON.stringify(r.frontmatter), r.readers, r.deleted]);
    }
  }, 120_000);

  afterAll(async () => { await close?.(); }, 60_000);

  const compare = async (queries: string[], scope: PageReadScope): Promise<number> => {
    let found = 0;
    for (const query of queries) {
      const now = await namedEntity(engine, query, scope);
      const before = await namedEntityByStrpos(engine, query, scope);
      expect({ query, entity: now && `${now.source_id}:${now.slug}` }).toEqual({ query, entity: before });
      if (before) found++;
    }
    return found;
  };

  test('answers as the statement that read every title did, for every reader', async () => {
    const pick = generator(23);
    const queries = [
      ...titles.map(t => `what is ${t} doing now?`),
      ...Array.from({ length: 300 }, () => phrase(pick, 1 + pick(7))),
    ].filter(q => q.length >= 3);
    const both = { sourceIds: ['tp-a', 'tp-b'] };
    const owner = await compare(queries, both);
    expect(owner).toBeGreaterThan(80);
    const guest = await compare(queries, { ...both, excludePrivate: true });
    expect(guest).toBeGreaterThan(0);
    await withCallerAccess({
      identity: ['member:alice-example'], owner: false, lineage: true, restricted: true, hidePrivate: true, ownerReadsRestricted: false, satisfiedRuleIds: [],
      audienceKindMembers: [], privateReadableSources: [], privateFactSources: [], audience: null, audienceIdentities: [], actor: null,
    }, () => compare(queries, { ...both, excludePrivate: true }));
  }, 180_000);

  test('a long query answers from the whole read', async () => {
    const padding = Array.from({ length: 120 }, (_, i) => `filler${i}`).join(' ');
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, title, type, compiled_truth) VALUES ('tp-a', 'companies/zeta-example', 'Zeta Example', 'company', 'body')`);
    expect(titlePieces(`${padding} zeta example ${padding}`)).toBeNull();
    expect((await namedEntity(engine, `${padding} Zeta Example ${padding}`, { sourceIds: ['tp-a'] }))?.slug).toBe('companies/zeta-example');
  });
});
