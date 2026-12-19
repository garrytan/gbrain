/**
 * `gbrain propose` (also the MCP propose tool, and the refresh after each Google sync while the first-session job is
 * armed) checks every recurring meeting for a prep page: one titled after it, or one that links to one of its meetings.
 * The linked-page arm named the meetings by a key built as `source_id || '/' || slug`, which matches no index, so the
 * planner walked the links of every page; the examples of `propose --examples` and the progress of an accepted
 * meeting-prep job read their cited pages the same way. By (source_id, slug), pages_source_slug_key finds the meetings
 * and idx_links_to their links. Same answers.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { proposeJobs } from '../src/core/onboard/propose.ts';
import { answerProposal, proposeStatus } from '../src/core/onboard/propose-accept.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

setDefaultTimeout(180_000);

const SRC = 'default';
const NOW = new Date();
const day = (offset: number) => new Date(NOW.getTime() + offset * 86_400_000).toISOString();
type Sent = { sql: string; params: unknown[] };

async function seed(engine: BrainEngine): Promise<void> {
  // 60,000 pages with bodies of about 1 KB and one link each, so walking every page's links costs what it costs in a
  // real brain. The filler skips the per-row triggers (their side tables play no part in these reads).
  await engine.executeRaw('ALTER TABLE pages DISABLE TRIGGER USER');
  await engine.executeRaw('ALTER TABLE links DISABLE TRIGGER USER');
  try {
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth)
      SELECT '${SRC}', 'notes/filler-' || i, 'note', 'Filler ' || md5(i::text),
        (SELECT string_agg(md5(i::text || '-' || g), ' ') FROM generate_series(1, 30) g) FROM generate_series(1, 60000) i`);
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type)
      SELECT p.id, n.id, 'mentions' FROM pages p JOIN pages n ON n.source_id = p.source_id AND n.slug = 'notes/filler-' || (substr(p.slug, 14)::int % 60000 + 1)
       WHERE p.slug LIKE 'notes/filler-%'`);
  } finally {
    await engine.executeRaw('ALTER TABLE links ENABLE TRIGGER USER');
    await engine.executeRaw('ALTER TABLE pages ENABLE TRIGGER USER');
  }
  // A recurring meeting with an occurrence tomorrow and no prep page yet.
  for (const [slug, offset] of [['meetings/sync-1', -6], ['meetings/sync-2', 1]] as const) {
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
      VALUES ($1, $2, 'meeting', 'Weekly Velmor Sync', 'x', jsonb_build_object('start', $3::text))`, [SRC, slug, day(offset)]);
  }
  await engine.executeRaw('ANALYZE pages');
  await engine.executeRaw('ANALYZE links');
}

/** The engine with executeRaw recorded: every statement a call sends, in order. */
function recording(engine: BrainEngine): { spy: BrainEngine; sent: Sent[] } {
  const sent: Sent[] = [];
  const spy = new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') return (sql: string, params?: unknown[], ...rest: unknown[]) => {
        sent.push({ sql, params: params ?? [] });
        return (target.executeRaw as (...a: unknown[]) => Promise<unknown>)(sql, params, ...rest);
      };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { spy, sent };
}

/** A note written now that links to the meeting tomorrow: a prep page. Returns its removal. */
async function linkedPrep(engine: BrainEngine): Promise<() => Promise<void>> {
  const [{ id }] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages (source_id, slug, type, title, compiled_truth)
    VALUES ($1, 'notes/agenda-draft', 'note', 'Agenda draft', 'x') RETURNING id`, [SRC]);
  await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type)
    SELECT $1, p.id, 'mentions' FROM pages p WHERE p.source_id = $2 AND p.slug = 'meetings/sync-2'`, [id, SRC]);
  return async () => { await engine.executeRaw(`DELETE FROM pages WHERE id = $1`, [id]); };
}

function suite(kind: 'pglite' | 'postgres') {
  describe(`propose cited pages (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'pglite') {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      } else {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!) as { engine: PostgresEngine; close: () => Promise<void> });
      }
      await seed(engine);
    });
    afterAll(async () => { await close?.(); });

    const prepJob = async (e: BrainEngine, examples = false) => (await proposeJobs(e, { now: NOW, examples })).jobs.find(j => j.signal === 'meeting_prep');
    /** The plan (plain EXPLAIN, default settings) of the one statement of `sent` whose text matches. */
    const planOf = async (sent: Sent[], pick: RegExp) => {
      const picked = sent.filter(s => pick.test(s.sql));
      expect(picked.length).toBe(1);
      return (await engine.executeRaw<Record<string, string>>(`EXPLAIN ${picked[0]!.sql}`, picked[0]!.params)).map(r => r['QUERY PLAN']).join('\n');
    };

    test('the meeting-prep check reaches linked pages from the meetings, through their keys', async () => {
      const { spy, sent } = recording(engine);
      expect((await prepJob(spy))?.count).toBe(1);
      const plan = await planOf(sent, /FROM links k JOIN pages f/);
      expect(plan).toContain('pages_source_slug_key');
      expect(plan).toContain('idx_links_to');
    });

    test('the examples read their cited pages by key', async () => {
      const { spy, sent } = recording(engine);
      expect((await prepJob(spy, true))?.examples?.map(x => x.slug)).toEqual(['meetings/sync-2']);
      const plan = await planOf(sent, /SELECT p\.source_id, p\.slug, p\.title FROM pages p/);
      expect(plan).toContain('pages_source_slug_key');
      expect(plan).not.toContain('Seq Scan on pages');
    });

    test('a page that links to the meeting is its prep page', async () => {
      const remove = await linkedPrep(engine);
      try {
        expect(await prepJob(engine)).toBeUndefined();
      } finally {
        await remove();
      }
      expect((await prepJob(engine))?.count).toBe(1);
    });

    // Accepting again keeps the first acceptance, so each test below can accept on its own.
    const accept = () => answerProposal(engine, { signal: 'meeting_prep', decision: 'accepted', by: 'cli', now: new Date(NOW.getTime() - 60_000) });
    const measured = async (e: BrainEngine) => (await proposeStatus(e, NOW)).jobs.find(j => j.signal === 'meeting_prep')!.measured;

    test('an accepted meeting-prep job measures its meetings through their keys', async () => {
      await accept();
      const { spy, sent } = recording(engine);
      await measured(spy);
      expect(await planOf(sent, /SELECT DISTINCT ON \(t\.source_id, t\.slug\)/)).toContain('pages_source_slug_key');
    });

    test('an accepted meeting-prep job counts a meeting once a page written before it links to it', async () => {
      await accept();
      expect(await measured(engine)).toMatchObject({ status: 'measured', done: 0, of: 1 });
      const remove = await linkedPrep(engine);
      try {
        expect(await measured(engine)).toMatchObject({ status: 'measured', done: 1, of: 1 });
      } finally {
        await remove();
      }
    });
  });
}

suite('pglite');
if (process.env.DATABASE_URL) suite('postgres');
