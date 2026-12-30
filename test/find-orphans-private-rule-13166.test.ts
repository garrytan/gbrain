/**
 * #13166: a remote find_orphans reads the pages its caller may read once, and matches links against that list.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the time of a remote find_orphans on an ordinary brain (every page compared with every link froze a PGLite
 *    server for 38 s at 5,000 pages), and its rows, which stay those of the private-page rule applied to the candidate,
 *    both ends of each link and the link's origin.
 * 2. Fails when: a join of the statement compares pages and links pair by pair again, or a private, unreadable, deleted
 *    or out-of-scope page is listed, or hides an orphan, for the owner, a guest or a member.
 * 3. Existing coverage: test/engine-parity/links.test.ts runs the local read; nothing ran the remote one over private pages or read its plan.
 * 4. Seam: none. PGLite always, Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { unscopedExecutor } from '../src/core/engine-sql/brands.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { rederiveHiddenSql } from '../src/core/eligibility/sql.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { findOrphanPages } from '../src/core/engine-sql/links.ts';
import { QUARANTINE_FILTER_FRAGMENT } from '../src/core/quarantine.ts';
import { type CallerAccess, privateLinkOriginFilterForCaller, privatePagesFilterForCaller, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PAGES = 2500, PEOPLE = 200;
const SOURCES = ['default', 'team', 'vault'];
const CALLERS: Record<string, Partial<CallerAccess>> = {
  'a guest': {},
  'the owner': { identity: ['member:owner-example'], owner: true, ownerReads: true },
  'a member named on some pages': { identity: ['member:alice-example'] },
  'a member named on none': { identity: ['member:bob-example'] },
  'the owner with private pages open': { identity: ['member:owner-example'], owner: true, ownerReads: true, privateReadableSources: ['default', 'vault'] },
};
const SCOPES = [['default'], ['default', 'team'], ['team'], SOURCES];
type Plan = { 'Rows Removed by Join Filter'?: number; 'Rows Removed by Filter'?: number; 'Actual Loops'?: number; Plans?: Plan[] };
const comparedAndDropped = (n: Plan): number =>
  (n['Rows Removed by Join Filter'] ?? 0) * (n['Actual Loops'] ?? 1) + (n.Plans ?? []).reduce((sum, p) => sum + comparedAndDropped(p), 0);

/** The statement a remote find_orphans sent before #13166: the rule on the candidate, on each link's other end and on its origin. */
function statementBefore(mode: 'inbound' | 'islanded'): string {
  const linked = (own: string, other: string) => `AND NOT EXISTS (SELECT 1 FROM links l JOIN pages o ON o.id = l.${other} WHERE l.${own} = p.id
    AND o.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'o')} AND o.source_id = ANY($1::text[])
    AND (l.origin_page_id IS NULL OR EXISTS (SELECT 1 FROM pages lo WHERE lo.id = l.origin_page_id AND lo.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'lo')} AND lo.source_id = ANY($1::text[])))
    AND ${privatePagesFilterForCaller('o')} AND ${privateLinkOriginFilterForCaller('l')})`;
  return `SELECT p.slug, COALESCE(p.title, p.slug) AS title, p.frontmatter->>'domain' AS domain, p.type, (NOT ${QUARANTINE_FILTER_FRAGMENT}) AS quarantined, p.source_id
    FROM pages p WHERE p.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'p')} AND ${privatePagesFilterForCaller('p')} AND p.source_id = ANY($1::text[])
    ${linked('to_page_id', 'from_page_id')} ${mode === 'islanded' ? linked('from_page_id', 'to_page_id') : ''} ORDER BY p.slug`;
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`${backend}: remote find_orphans`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    const insert = (slug: string, source: string, type: string, frontmatter: Record<string, unknown>, deleted = false) => engine.executeRaw(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, deleted_at) VALUES ($1, $2, $3, $2, 'Body.', '', $4::text::jsonb, CASE WHEN $5 THEN now() END)`,
      [source, slug, type, JSON.stringify(frontmatter), deleted]);
    const remote = (sourceIds: string[], mode: 'inbound' | 'islanded') => ({ sourceIds, mode, excludePrivate: true, scopeInbound: true });

    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('team', 'team', '{}'), ('vault', 'vault', '{}')`);
      const kinds: Array<[string, Record<string, unknown>, boolean?]> = [
        ['note', {}], ['note', {}], ['note', {}], ['note', { visibility: 'private' }], ['note', { readable_by: ['member:alice-example'] }],
        ['note', { readable_by: 'member:' }], ['atom', { visibility: 'world', source_slug: 'mixed/p-3' }], ['atom', { visibility: 'world', source_slug: 'mixed/p-0' }],
        ['note', { derived_from: ['mixed/p-4'] }], ['note', {}, true], ['note', { quarantine: { reason: 'example' } }],
      ];
      for (let i = 0; i < 132; i++) await insert(`mixed/p-${i}`, SOURCES[Math.floor(i / 11) % 3]!, ...(kinds[i % kinds.length] as [string, Record<string, unknown>, boolean]));
      await engine.executeRaw(`WITH n AS (SELECT id, row_number() OVER (ORDER BY id) AS n FROM pages WHERE slug LIKE 'mixed/%')
        INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id)
        SELECT f.id, t.id, 'mentions', '', 'markdown', o.id FROM generate_series(1, 200) k
          JOIN n f ON f.n = 1 + (k * k * 37 + k) % 132 JOIN n t ON t.n = 1 + (k * k * 5 + k * 53) % 132 LEFT JOIN n o ON k % 3 = 0 AND o.n = 1 + (k * 17) % 132 ON CONFLICT DO NOTHING`);
    }, 180_000);
    afterAll(async () => { await close?.(); });

    for (const [caller, access] of Object.entries(CALLERS)) {
      test(`${caller}: lists exactly the readable pages no readable page links`, async () => {
        const links = await engine.executeRaw<{ f: number; t: number; o: number | null }>('SELECT from_page_id AS f, to_page_id AS t, origin_page_id AS o FROM links');
        for (const scope of SCOPES) {
          const { readable, inbound, islanded } = await withCallerAccess({ hidePrivate: true, ...access }, async () => ({
            readable: await engine.executeRaw<{ id: number; key: string }>(
              `SELECT p.id, p.source_id || ':' || p.slug AS key FROM pages p WHERE p.deleted_at IS NULL AND p.source_id = ANY($1::text[]) AND ${privatePagesFilterForCaller('p')}`, [scope]),
            inbound: await engine.findOrphanPages(remote(scope, 'inbound')),
            islanded: await engine.findOrphanPages(remote(scope, 'islanded')),
          }));
          const ids = new Set(readable.map(p => p.id));
          const seen = links.filter(l => ids.has(l.f) && ids.has(l.t) && (l.o === null || ids.has(l.o)));
          const to = new Set(seen.map(l => l.t)), from = new Set(seen.map(l => l.f));
          const keys = (rows: Array<{ slug: string; source_id?: string }>) => rows.map(r => `${r.source_id}:${r.slug}`).sort();
          expect(keys(inbound)).toEqual(readable.filter(p => !to.has(p.id)).map(p => p.key).sort());
          expect(keys(islanded)).toEqual(readable.filter(p => !to.has(p.id) && !from.has(p.id)).map(p => p.key).sort());
          if (scope === SOURCES) { expect(islanded.length).toBeGreaterThan(0); expect(inbound.length).toBeGreaterThan(islanded.length); expect(inbound.length).toBeLessThan(readable.length); }
        }
      }, 60_000);
    }

    for (const [caller, access] of Object.entries(CALLERS)) {
      test(`${caller}: gets the rows of the statement it replaces, in the same order`, async () => {
        for (const scope of SCOPES) for (const mode of ['inbound', 'islanded'] as const) {
          const [before, now] = await withCallerAccess({ hidePrivate: true, ...access }, async () => [
            await engine.executeRaw<Record<string, unknown>>(statementBefore(mode), [scope]), await engine.findOrphanPages(remote(scope, mode))]);
          expect(before.length, `${scope} ${mode}`).toBeGreaterThan(0);
          expect(now.map(r => ({ ...r })), `${scope} ${mode}`).toEqual(before.map(r => ({ ...r })) as never);
        }
      }, 120_000);
    }

    test('a private page is neither listed nor counted as a link, and an unreadable page only for the member it names', async () => {
      const listed = (access: Partial<CallerAccess>) => withCallerAccess({ hidePrivate: true, ...access }, async () => (await engine.findOrphanPages(remote(SOURCES, 'inbound'))).map(r => r.slug));
      for (const slug of ['private', 'for-alice', 'only-linked-by-private', 'only-linked-by-for-alice']) {
        await insert(`case/${slug}`, 'default', 'note', slug === 'private' ? { visibility: 'private' } : slug === 'for-alice' ? { readable_by: ['member:alice-example'] } : {});
      }
      for (const from of ['private', 'for-alice']) {
        await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
          SELECT f.id, t.id, 'mentions', '', 'markdown' FROM pages f, pages t WHERE f.slug = $1 AND t.slug = $2`, [`case/${from}`, `case/only-linked-by-${from}`]);
      }
      const cases = (slugs: string[]) => slugs.filter(s => s.startsWith('case/')).sort();
      expect(cases(await listed({}))).toEqual(['case/only-linked-by-for-alice', 'case/only-linked-by-private']);
      expect(cases(await listed({ identity: ['member:bob-example'] }))).toEqual(['case/only-linked-by-for-alice', 'case/only-linked-by-private']);
      expect(cases(await listed({ identity: ['member:alice-example'] }))).toEqual(['case/for-alice', 'case/only-linked-by-private']);
      expect(cases(await listed({ identity: ['member:owner-example'], owner: true, ownerReads: true, privateReadableSources: ['default'] }))).toEqual(['case/only-linked-by-for-alice', 'case/private']);
    }, 60_000);

    test('on 2,500 pages that name 3 of 200 people, no join compares pages and links pair by pair', async () => {
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter)
        SELECT 'default', 'plain/p-' || g, 'note', 'Page ' || g, 'The call covered the open invoice.', '', '{}'::jsonb FROM generate_series(1, ${PAGES}) g`);
      await engine.executeRaw(`WITH n AS (SELECT id, row_number() OVER (ORDER BY id) AS n FROM pages WHERE slug LIKE 'plain/%')
        INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
        SELECT f.id, t.id, 'mentions', '', 'markdown' FROM n f CROSS JOIN generate_series(0, 2) k JOIN n t ON t.n = 1 + (f.n * 7 + k * 31) % ${PEOPLE} WHERE f.id <> t.id`);
      await engine.executeRaw('ANALYZE pages'); await engine.executeRaw('ANALYZE links');
      const [{ links }] = await engine.executeRaw<{ links: number }>('SELECT count(*)::int AS links FROM links') as [{ links: number }];
      for (const access of [{}, { identity: ['member:alice-example'] }]) {
        for (const mode of ['islanded', 'inbound'] as const) {
          let sent: { text: string; params: unknown[] } | undefined;
          const record = unscopedExecutor({ run: async (f: Parameters<typeof renderFragment>[0]) => { sent = renderFragment(f) as typeof sent; return { rows: [], affectedRows: 0 }; } } as unknown as SqlExecutor, 'test: record the statement');
          await withCallerAccess({ hidePrivate: true, ...access }, () => findOrphanPages(record, remote(SOURCES, mode)));
          const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sent!.text}`, sent!.params);
          const plan = row!['QUERY PLAN'];
          const [{ Plan }] = (typeof plan === 'string' ? JSON.parse(plan) : plan) as [{ Plan: Plan }];
          expect(comparedAndDropped(Plan)).toBeLessThan((PAGES * links) / 100);
        }
      }
    }, 180_000);
  });
}
