/**
 * readLinkContextMatches (worldLinkContexts in eligibility/fence-overlay.ts, behind entity, backlinks, links, graph paths
 * and relational recall for remote callers) matches each ask to its stored link rows. Asked for the outbound links of a
 * page whose links share a context, the statement probed `links` by from_page_id alone and matched the other end as a
 * filter, so N asks read about N x N link rows: `entity` on a page with 2,027 outbound links spent 2 s in this one
 * statement. The ask's two pages are now resolved first and `links` is probed by both endpoints and the type.
 *
 * Both engines check the answer and the rows the `links` scans return, from EXPLAIN ANALYZE of the statement as sent.
 *
 * Regression that fails it on the base branch: the hub's asks read every link of the hub once per ask.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { readLinkContextMatches, type LinkContextAsk } from '../src/core/engine-sql/link-reads.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const PAGES = 3000;
const LINKS_PER_PAGE = 5;
const HUB_LINKS = 300;
const SHARED = 'The probe group met to plan the quarterly review.';
const REV = "'00000000-0000-4000-8000-000000000001'::uuid";

type PlanNode = { 'Relation Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; Plans?: PlanNode[] };
const planNodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(planNodes)];
/** Every row any scan of `links` returned, over all its loops. */
const linkRowsRead = (plan: PlanNode) => planNodes(plan)
  .filter(n => n['Relation Name'] === 'links')
  .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);

const hubAsks = (): LinkContextAsk[] => Array.from({ length: HUB_LINKS }, (_, k) => ({
  i: k, fromSourceId: 'default', fromSlug: 'probe/hub', toSourceId: 'default', toSlug: `probe/p-${k + 1}`, linkType: 'mentions', context: SHARED,
}));

async function explain(engine: BrainEngine, asks: readonly LinkContextAsk[]): Promise<PlanNode> {
  let statement: { text: string; params: unknown[] } | undefined;
  await readLinkContextMatches({ executeRaw: async (text: string, params: unknown[]) => { statement = { text, params }; return []; } } as never, asks);
  const rows = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> | string }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement!.text}`, statement!.params);
  const raw = rows[0]!['QUERY PLAN'];
  return (typeof raw === 'string' ? JSON.parse(raw) : raw)[0]!.Plan;
}

for (const kind of testBackends()) {
  describe(`link-context matches probe links by both endpoints (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
        SELECT 'probe/p-' || i, 'default', 'note', 'p' || i, 'x', ${REV}, ${REV}, 99 FROM generate_series(1, ${PAGES}) i
        UNION ALL SELECT 'probe/hub', 'default', 'note', 'hub', 'x', ${REV}, ${REV}, 99`);
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
        SELECT f.id, t.id, 'mentions', 'p-' || i || ' mentions p-' || (1 + (i + k) % ${PAGES}), 'markdown'
          FROM generate_series(1, ${PAGES}) i CROSS JOIN generate_series(1, ${LINKS_PER_PAGE}) k
          JOIN pages f ON f.slug = 'probe/p-' || i JOIN pages t ON t.slug = 'probe/p-' || (1 + (i + k) % ${PAGES})`);
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
        SELECT h.id, t.id, 'mentions', '${SHARED}', 'markdown' FROM pages h, generate_series(1, ${HUB_LINKS}) k
          JOIN pages t ON t.slug = 'probe/p-' || k WHERE h.slug = 'probe/hub'`);
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE links');
    }, 180_000);

    afterAll(async () => { await close?.(); }, 60_000);

    test('each of a page\'s outbound links that share a context is matched to its own row', async () => {
      const [hub] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'probe/hub'`);
      const found = await engine.readLinkContextMatches(hubAsks());
      expect(found.map(m => m.i).sort((a, b) => a - b)).toEqual(Array.from({ length: HUB_LINKS }, (_, k) => k));
      expect(new Set(found.map(m => `${m.link_source}|${m.context}|${m.page_id}`))).toEqual(new Set([`markdown|${SHARED}|${Number(hub!.id)}`]));
    }, 60_000);

    test('the links scans return one row per ask, not every link of the page per ask', async () => {
      const read = linkRowsRead(await explain(engine, hubAsks()));
      expect(read).toBeGreaterThanOrEqual(HUB_LINKS);
      expect(read).toBeLessThanOrEqual(2 * HUB_LINKS);
    }, 60_000);

    test('a truncated context still matches, and a wrong type or a missing page matches nothing', async () => {
      const asks = hubAsks().slice(0, 20);
      const cut = asks.map(a => ({ ...a, context: SHARED.slice(0, 20) + '…' }));
      expect((await engine.readLinkContextMatches(cut)).length).toBe(20);
      expect(await engine.readLinkContextMatches(asks.map(a => ({ ...a, linkType: 'works_at' })))).toEqual([]);
      expect(await engine.readLinkContextMatches(asks.map(a => ({ ...a, toSlug: `${a.toSlug}-missing` })))).toEqual([]);
    }, 60_000);
  });
}
