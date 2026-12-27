/**
 * #12339: `gbrain propose` looks up the pages it cites by (source_id, slug), which pages_source_slug_key serves. A key
 * joined from the two has no index, so every recurring meeting read the links of every page. The prep check also split
 * its joined keys at commas and so missed a meeting whose slug has one.
 *
 * Runs on PGLite always and real Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { proposeJobs } from '../src/core/onboard/propose.ts';
import { answerProposal, proposeStatus } from '../src/core/onboard/propose-accept.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const NOW = new Date();
const day = (offset: number) => new Date(NOW.getTime() + offset * 86_400_000).toISOString();
const NEXT = 'meetings/sync,next';

for (const backend of testBackends()) {
  describe(`${backend}: propose looks up the pages it cites by source and slug (#12339)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<unknown>;
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth)
        SELECT 'default', 'notes/filler-' || i, 'note', 'Filler ' || i, repeat('text ', 100) FROM generate_series(1, 5000) i`);
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type)
        SELECT f.id, t.id, 'mentions' FROM pages f JOIN pages t ON t.slug = 'notes/filler-' || (substr(f.slug, 14)::int % 5000 + 1)`);
      for (const [slug, offset] of [['meetings/sync-last', -6], [NEXT, 1]] as const) {
        await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
          VALUES ('default', $1, 'meeting', 'Weekly example sync', 'x', jsonb_build_object('start', $2::text))`, [slug, day(offset)]);
      }
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE links');
    }, 180_000);
    afterAll(async () => { await close?.(); });

    const prepJob = async (from: BrainEngine) => (await proposeJobs(from, { now: NOW, examples: true })).jobs.find(job => job.signal === 'meeting_prep');
    const measured = async (from: BrainEngine) => (await proposeStatus(from, NOW)).jobs.find(job => job.signal === 'meeting_prep')!.measured;

    /** The plan of the one statement matching `pick` that `call` sends. */
    async function planOf(pick: RegExp, call: (spy: BrainEngine) => Promise<unknown>): Promise<string> {
      const sent: { sql: string; params: unknown[] }[] = [];
      await call(new Proxy(engine, {
        get(target, key) {
          const value = Reflect.get(target, key, target) as unknown;
          if (typeof value !== 'function') return value;
          if (key !== 'executeRaw') return value.bind(target);
          return (sql: string, params: unknown[] = [], ...rest: unknown[]) => { sent.push({ sql, params }); return value.call(target, sql, params, ...rest); };
        },
      }));
      const picked = sent.filter(({ sql }) => pick.test(sql));
      expect(picked).toHaveLength(1);
      const rows = await engine.executeRaw<Record<string, string>>(`EXPLAIN ${picked[0]!.sql}`, picked[0]!.params);
      return rows.map(row => row['QUERY PLAN']).join('\n');
    }

    test('the prep check, the examples and the progress of an accepted job find their pages through the index', async () => {
      await answerProposal(engine, { signal: 'meeting_prep', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() - 60_000) });
      const prep = await planOf(/FROM links k JOIN pages f/, prepJob);
      expect(prep).toContain('pages_source_slug_key');
      expect(prep).toContain('idx_links_to');
      const examples = await planOf(/SELECT p\.source_id, p\.slug, p\.title FROM pages p/, prepJob);
      expect(examples).toContain('pages_source_slug_key');
      expect(examples).not.toContain('Seq Scan on pages');
      expect(await planOf(/SELECT DISTINCT ON \(t\.source_id, t\.slug\)/, measured)).toContain('pages_source_slug_key');
    }, 60_000);

    test('a page that links to a meeting is its prep page, also when the slug has a comma', async () => {
      const job = await prepJob(engine);
      expect(job).toMatchObject({ count: 1, examples: [{ slug: NEXT }] });
      await answerProposal(engine, { signal: 'meeting_prep', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() - 60_000) });
      expect(await measured(engine)).toMatchObject({ status: 'measured', done: 0, of: 1 });
      await engine.executeRaw(`WITH draft AS (INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/agenda', 'note', 'Agenda', 'x') RETURNING id)
        INSERT INTO links (from_page_id, to_page_id, link_type) SELECT draft.id, p.id, 'mentions' FROM draft, pages p WHERE p.slug = $1`, [NEXT]);
      expect(await prepJob(engine)).toBeUndefined();
      expect(await measured(engine)).toMatchObject({ status: 'measured', done: 1, of: 1 });
    }, 60_000);
  });
}
