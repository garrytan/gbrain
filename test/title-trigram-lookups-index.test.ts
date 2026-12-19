/**
 * Name lookups that miss every exact arm fall back to trigram or LIKE matching on page titles. idx_pages_trgm indexes
 * `title`; written on `lower(title)` (or as a bare `similarity(...) >` threshold) such a predicate has no index, so the
 * statement scores every page of the source. pg_trgm folds case itself and, in a multibyte database, ILIKE lowers both
 * sides, so the predicates on `title` match the same rows and plan through the index. One fixture, six statements:
 * the retrieval reflex's surname arm (every turn), resolveStrictEntityReference's same-name arm and
 * entityReferenceCandidates (remember on a name no page carries), resolveEntitySlug's fuzzy fallback (facts, recall,
 * think, relational recall), the people duplicate check's near-name hint, and the prep-page title arm of the job
 * proposals' meeting-prep check.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { readReflexPages, type ReflexPageMatch } from '../src/core/engine-sql/reflex-reads.ts';
import { entityReferenceCandidates, resolveEntitySlug, resolveStrictEntityReference } from '../src/core/entities/resolve.ts';
import { duplicateCheck } from '../src/core/people/candidates.ts';
import { proposeJobs } from '../src/core/onboard/propose.ts';
import { escapeLikePattern } from '../src/core/search/sql-ranking.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

setDefaultTimeout(180_000);

const SRC = 'default';
const NOW = new Date();
const day = (offset: number) => new Date(NOW.getTime() + offset * 86_400_000).toISOString();
type Sent = { sql: string; params: unknown[] };
const surnameMatch = (token: string, slugSuffix = token): ReflexPageMatch => ({
  kind: 'names', titlesLc: [token], exactSlugs: [token], slugSuffixes: [`%/${slugSuffix}`],
  surnamePatterns: [`% ${escapeLikePattern(token)}`],
});

async function seed(engine: BrainEngine): Promise<void> {
  // 60,000 person pages with bodies of about 1 KB: a page row is the width of a real one, so reading the whole source
  // costs what it costs in a real brain. The filler skips the per-row page triggers (their side tables play no part in
  // these reads); the named pages below are written with them.
  await engine.executeRaw('ALTER TABLE pages DISABLE TRIGGER USER');
  try {
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth)
      SELECT '${SRC}', 'people/filler-' || i, 'person', 'Filler ' || md5(i::text),
        (SELECT string_agg(md5(i::text || '-' || g), ' ') FROM generate_series(1, 30) g) FROM generate_series(1, 60000) i`);
  } finally {
    await engine.executeRaw('ALTER TABLE pages ENABLE TRIGGER USER');
  }
  for (const [slug, type, title] of [
    ['people/ronan-galewright', 'person', 'Ronan Galewright'], ['people/mira-galewright', 'person', 'Mira GALEWRIGHT'],
    ['companies/acme-galewright', 'company', 'Acme Galewright'], ['people/galewrighter', 'person', 'Ann Galewrighter'],
    ['people/ann-under-score', 'person', 'Ann Under_Score'], ['people/ann-underxscore', 'person', 'Ann UnderXScore'],
    ['people/j-fairweather', 'person', 'Jonathan Fairweather'],
  ]) await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ($1, $2, $3, $4, 'x')`, [SRC, slug, type, title]);
  // A recurring meeting with an occurrence tomorrow: the job proposals look for a prep page titled after it.
  for (const [slug, offset] of [['meetings/sync-1', -6], ['meetings/sync-2', 1]] as const) {
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
      VALUES ($1, $2, 'meeting', 'Weekly Velmor Sync', 'x', jsonb_build_object('start', $3::text))`, [SRC, slug, day(offset)]);
  }
  await engine.executeRaw('ANALYZE pages');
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

function suite(kind: 'pglite' | 'postgres') {
  describe(`title trigram lookups (${kind})`, () => {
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

    /** The statements of `sent` whose text matches, each planned (plain EXPLAIN, default settings). */
    const plans = async (sent: Sent[], pick: RegExp) => {
      const picked = sent.filter(s => pick.test(s.sql));
      expect(picked.length).toBeGreaterThan(0);
      return Promise.all(picked.map(async s =>
        (await engine.executeRaw<Record<string, string>>(`EXPLAIN ${s.sql}`, s.params)).map(r => r['QUERY PLAN']).join('\n')));
    };
    const expectIndexed = (plan: string) => {
      expect(plan).toContain('idx_pages_trgm');
      expect(plan).not.toContain('Seq Scan on pages');
    };

    describe('plans', () => {
      test('retrieval reflex surname arm', async () => {
        const sent: Sent[] = [];
        await readReflexPages((async (sql: string, params: unknown[]) => { sent.push({ sql, params }); return []; }) as never,
          { sourceIds: [SRC], privacy: 'none' }, surnameMatch('galewright'));
        for (const plan of await plans(sent, /LIKE ANY/)) expectIndexed(plan);
      });

      test('strict same-name reference and reference candidates (remember on a new name)', async () => {
        const { spy, sent } = recording(engine);
        expect((await resolveStrictEntityReference(spy, SRC, 'Zarnel Quistobb', { sameName: true })).slug).toBeNull();
        expect(await entityReferenceCandidates(spy, SRC, 'Zarnel Quistobb')).toEqual([]);
        const picked = await plans(sent, /similarity\(p\.slug, \$3\)/);
        expect(picked.length).toBe(2);
        for (const plan of picked) expectIndexed(plan);
      });

      test('fuzzy fallback of resolveEntitySlug', async () => {
        const { spy, sent } = recording(engine);
        await resolveEntitySlug(spy, SRC, 'Zarnel Quistobb');
        for (const plan of await plans(sent, /AS score/)) expectIndexed(plan);
      });

      test('people duplicate check near-name hint', async () => {
        const { spy, sent } = recording(engine);
        await duplicateCheck(spy, { source_id: SRC, key: 'people/zarnel-quistobb', name: 'Zarnel Quistobb', kind: 'first_name_only' });
        for (const plan of await plans(sent, /similarity\(lower\(p\.title\), lower\(\$2\)\) > 0\.6/)) expectIndexed(plan);
      });

      test('prep-page title arm of the job proposals meeting-prep check', async () => {
        const { spy, sent } = recording(engine);
        expect((await proposeJobs(spy, { now: NOW })).jobs.find(j => j.signal === 'meeting_prep')?.count).toBe(1);
        // Only the title arm is asserted: the statement's other arm (prep pages linked to the meetings) is not a title read.
        for (const plan of await plans(sent, /FROM pages q/)) expect(plan).toContain('idx_pages_trgm');
      });
    });

    describe('answers', () => {
      test('the surname arm matches any case, person pages only, whole token at the end, LIKE metacharacters literally', async () => {
        const read = (match: ReflexPageMatch) => readReflexPages(((sql: string, params: unknown[]) => engine.executeRaw(sql, params)) as never,
          { sourceIds: [SRC], privacy: 'none' }, match);
        expect((await read(surnameMatch('galewright'))).map(r => r.slug)).toEqual(['people/ronan-galewright', 'people/mira-galewright']);
        expect((await read(surnameMatch('under_score', 'no-such-slug'))).map(r => r.slug)).toEqual(['people/ann-under-score']);
      });

      test('a title whose slug differs still resolves by name; a near miss is a candidate, not an answer', async () => {
        expect(await resolveEntitySlug(engine, SRC, 'jonathan FAIRWEATHER')).toBe('people/j-fairweather');
        expect(await resolveStrictEntityReference(engine, SRC, 'Jonathan Fairweather', { sameName: true }))
          .toEqual({ slug: 'people/j-fairweather', arm: 'same_name' });
        expect(await entityReferenceCandidates(engine, SRC, 'Jonathan Fairweathers')).toEqual(['people/j-fairweather']);
        expect(await duplicateCheck(engine, { source_id: SRC, key: 'people/jonathon-fairweather', name: 'Jonathon Fairweather', kind: 'first_name_only' }))
          .toEqual({ status: 'new', pages: [], near: 'people/j-fairweather' });
      });

      test('a prep page titled after the meeting, in any case, still takes the meeting off the prep job', async () => {
        const prepJob = async () => (await proposeJobs(engine, { now: NOW })).jobs.find(j => j.signal === 'meeting_prep');
        expect((await prepJob())?.count).toBe(1);
        await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ($1, 'notes/velmor-prep', 'note', 'PREP: WEEKLY VELMOR SYNC agenda', 'x')`, [SRC]);
        try {
          expect(await prepJob()).toBeUndefined();
        } finally {
          await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1 AND slug = 'notes/velmor-prep'`, [SRC]);
        }
      });
    });
  });
}

suite('pglite');
if (process.env.DATABASE_URL) suite('postgres');
