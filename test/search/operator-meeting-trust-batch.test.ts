/**
 * The operator-meeting check reads its timeline rows' trust in one statement.
 *
 * Protects: a search or query whose results hold several meeting pages with timelines asks for the trust of all their
 * timeline rows at once, and still refuses exactly the pages with a row below the owner's tier.
 * Fails when: the trust read is issued inside the per-page check, one round trip per meeting result.
 * Seams: none; the engine is wrapped only to count readRowTrustRows calls.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { prepareMarkdownChunks } from '../../src/core/markdown-chunks.ts';
import { loadOperatorMeetings } from '../../src/core/search/operator-meetings.ts';
import { asOwner } from '../helpers/owner-tier.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

const slug = (i: number) => `meetings/2026-08-${10 + i}-example-review`;

for (const backend of testBackends()) describe(`operator-meeting timeline trust reads (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let rows: Array<{ type: string; page_id: number; source_id: string; slug: string }> = [];

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    await engine.setConfig('embedding_disabled', 'true');
    await asOwner(engine, async tx => {
      for (let i = 0; i < 6; i++) {
        const page = { type: 'meeting', title: `Example review ${i}`, compiled_truth: `Agreed the example plan number ${i} and its owners.`, timeline: `Reviewed example ${i} with the team.`, frontmatter: {} };
        await tx.putPage(slug(i), page);
        await tx.addTimelineEntry(slug(i), { date: `2026-08-${10 + i}`, source: 'manual', summary: `reviewed example ${i}` });
        await tx.addTimelineEntry(slug(i), { date: `2026-08-${11 + i}`, source: 'manual', summary: `followed up on example ${i}` });
        const stored = (await tx.getPage(slug(i)))!;
        await installFixtureChunks(tx, slug(i), await prepareMarkdownChunks({ compiled_truth: stored.compiled_truth, timeline: stored.timeline ?? '' }));
      }
    });
    const pages = await engine.executeRaw<{ id: number; slug: string }>(`SELECT id, slug FROM pages WHERE type = 'meeting' ORDER BY slug`);
    rows = pages.map(p => ({ type: 'meeting', page_id: Number(p.id), source_id: 'default', slug: p.slug }));
  }, 240_000);

  afterAll(async () => { await close?.(); }, 60_000);

  async function load() {
    const reads: Array<{ table: string; ids: number }> = [];
    const counting = new Proxy(engine, {
      get(target, property) {
        if (property === 'readRowTrustRows') return (lookup: Parameters<BrainEngine['readRowTrustRows']>[0]) => {
          reads.push({ table: lookup.table, ids: lookup.ids.length });
          return target.readRowTrustRows(lookup);
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const set = await loadOperatorMeetings(counting, rows);
    return { slugs: rows.filter(r => set.ids.has(r.page_id)).map(r => r.slug), reads: reads.filter(r => r.table === 'timeline_entries') };
  }

  test('six meeting results with timelines cost one trust read', async () => {
    const { slugs, reads } = await load();
    expect(slugs).toEqual([0, 1, 2, 3, 4, 5].map(slug));
    expect(reads).toEqual([{ table: 'timeline_entries', ids: 12 }]);
  }, 120_000);

  test('a page with one timeline row below the owner tier is refused, the others are not', async () => {
    await engine.executeRaw(
      `UPDATE timeline_entries SET write_origin = '{"channel":"mcp"}'::jsonb
        WHERE id = (SELECT max(t.id) FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1)`, [slug(2)]);
    expect((await load()).slugs).toEqual([0, 1, 3, 4, 5].map(slug));
  }, 120_000);

  test('pages whose rows are all clean again are all accepted', async () => {
    await engine.executeRaw(
      `UPDATE timeline_entries t SET write_origin = (SELECT write_origin FROM timeline_entries WHERE write_origin->>'channel' <> 'mcp' LIMIT 1)
        WHERE t.write_origin->>'channel' = 'mcp'`);
    expect((await load()).slugs).toEqual([0, 1, 2, 3, 4, 5].map(slug));
  }, 120_000);
});
