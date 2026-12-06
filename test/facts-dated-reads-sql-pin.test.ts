/**
 * `listEntityDatedFacts` and `listMentionedEntityDatedFacts` (engine-sql/facts-recall.ts) send Postgres the two statements per
 * read that `readEntityDatedFacts` (GST-4534) and `readMentionedEntityDatedFacts` (GST-5166) sent through `executeRaw` before the
 * reads became typed members: the active branch, then the ended branch, each with the pool read policy, the read's own filter,
 * the window tiers and the limit.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: for every shape of each read (plain, allowed dimensions, target windows, both; one phrase, several phrases) under
 *    a local and a remote scope, the member's recorded statements equal the ones the caller built before the move (the two
 *    builders are copied below from the previous search/fact-relevance.ts). Statements are compared with whitespace runs collapsed and each `$n` replaced by
 *    its bound value, because the old text numbered placeholders by hand (the dimension placeholder used twice, the window
 *    arrays numbered after the pool's although the window CTE comes first) and the member numbers them in text order. The one
 *    other difference is the page-extraction source list, which the old text wrote as `NOT IN ('a', 'b')` and the member binds
 *    as `<> ALL($n::text[])`; the expectation below rewrites the old list into the bound form.
 *  - Regression: a member that reorders a clause, drops the dim_status or valid_from filter, changes the phrase gate, binds the
 *    limit or a window bound differently, or widens the ended predicate changes what Postgres answers while a small parity
 *    fixture still passes.
 *  - Why existing coverage misses it: test/engine-parity/entity-dated-facts.test.ts and mentioned-entity-dated-facts.test.ts
 *    compare answers on a small fixture, and the sql-text goldens cover the W1 domains only.
 *  - Seam: the fake postgres.js driver (test/helpers/fake-postgres-sql.ts) records text and params; no database runs.
 */
import { describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';
import { CONVERSATION_SLOT_SQL } from '../src/core/chronicle/ontology.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { poolWhere, type FactPoolFilters, type FactPoolScope } from '../src/core/engine-sql/facts-trust.ts';
import { withdrawalCoversFactSql } from '../src/core/access/member-facts.ts';
import { factsFtsDocument, getFtsLanguage } from '../src/core/fts-language.ts';
import { escapeLikePattern } from '../src/core/cjk.ts';
import { addDays } from '../src/core/temporal-grammar.ts';
import { PAGE_EXTRACTION_SOURCE_LIST, contextHeadSql } from '../src/core/facts/gone-page-facts.ts';

function recordingEngine() {
  const fake = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  return { engine, statements: () => fake.statements().map(s => ({ text: s.text, params: s.params as unknown[] })) };
}

const scopeA = { sourceId: 's1', worldOnly: false, excludePrivate: false } as FactPoolScope;
const scopeB = { sourceIds: ['s1', 's2'], worldOnly: true, excludePrivate: true, minTrust: 'user_confirmed', suppressFlagged: true } as FactPoolScope;

const COLS = 'f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash';

/** ENDED_FACT_SQL as the caller had it (the previous search/fact-relevance.ts). */
const OLD_ENDED_FACT_SQL = `(f.superseded_by IS NOT NULL OR (f.expired_at IS NULL AND f.valid_until <= now()))
  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility
    AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v2(f.fact), gbrain_fact_fingerprint_v1(f.fact)) AND ${withdrawalCoversFactSql('w', 'f')})
  AND (f.source_markdown_slug IS NULL OR (f.dimension IS NOT NULL AND NOT ${CONVERSATION_SLOT_SQL})
    OR EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug))
  AND (f.source_markdown_slug IS NOT NULL OR f.source NOT IN (${PAGE_EXTRACTION_SOURCE_LIST.map(s => `'${s}'`).join(', ')})
    OR EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = ${contextHeadSql('f')}))`;

const ENDED_EXTRA = ` AND ${OLD_ENDED_FACT_SQL} AND NOT (f.dimension IS NOT NULL AND ${CONVERSATION_SLOT_SQL} AND (f.expired_at IS NOT NULL OR f.superseded_by IS NOT NULL))`;

type Window = { start: string; end: string };
type Stmt = { text: string; params: unknown[] };
type Pred = { where: string; params: unknown[] };

/** The shell both old readers shared, around each one's own filter (`own` writes its text and pushes its params after the pool's). */
function oldStatements(scope: FactPoolScope, limit: number, windows: readonly Window[] | null,
  own: (pred: Pred, params: unknown[], next: { n: number }, useFts: boolean) => string): Stmt[] {
  const poolPredicate = (filters: FactPoolFilters | undefined): Pred => { const { text, params } = renderFragment(poolWhere(scope, filters)); return { where: text, params }; };
  const build = (pred: Pred, extra: string, useFts: boolean): Stmt => {
    const params: unknown[] = [...pred.params];
    const next = { n: pred.params.length + 1 };
    const ownSql = own(pred, params, next, useFts);
    const baseWhere = `${pred.where}${extra} AND COALESCE(f.dim_status, 'active') = 'active'\n         ${ownSql}`;
    if (!windows) {
      params.push(limit);
      return { text: `SELECT ${COLS} FROM facts f WHERE ${baseWhere} ORDER BY f.valid_from DESC, f.id DESC LIMIT $${next.n}`, params };
    }
    const wStartsParam = next.n++;
    const wEndsParam = next.n++;
    params.push(windows.map(w => `${w.start}T00:00:00Z`), windows.map(w => `${addDays(w.end, 1)}T00:00:00Z`));
    params.push(limit);
    const limParam = `$${next.n}`;
    return {
      text: `WITH w(idx, s, e) AS (
         SELECT idx, s, e FROM unnest($${wStartsParam}::timestamptz[], $${wEndsParam}::timestamptz[]) WITH ORDINALITY AS t(s, e, idx)
       ), matched AS (
         SELECT ${COLS},
           COALESCE((SELECT MAX(CASE WHEN f.valid_from >= w.s AND f.valid_from < w.e THEN 2 WHEN f.valid_from < w.s AND (f.valid_until IS NULL OR f.valid_until > w.s) THEN 1 ELSE 0 END) FROM w), 0) AS _wtier,
           COALESCE(
             (SELECT MIN(w.idx) FROM w WHERE f.valid_from >= w.s AND f.valid_from < w.e),
             (SELECT MIN(w.idx) FROM w WHERE f.valid_from < w.s AND (f.valid_until IS NULL OR f.valid_until > w.s)),
             0
           ) AS _widx
         FROM facts f
         WHERE ${baseWhere}
       ), ranked AS (
         SELECT f.*,
           ROW_NUMBER() OVER (PARTITION BY f._widx ORDER BY f._wtier DESC, f.valid_from DESC, f.id DESC) AS _wrank
         FROM matched f
       )
       SELECT ${COLS} FROM ranked f
       ORDER BY (CASE WHEN f._wtier > 0 THEN 1 ELSE 0 END) DESC,
         CASE WHEN f._wtier > 0 THEN f._wrank ELSE 0 END ASC,
         f._wtier DESC, f.valid_from DESC, f.id DESC
       LIMIT ${limParam}`,
      params,
    };
  };
  return [build(poolPredicate(undefined), '', true), build(poolPredicate({ includeExpired: true }), ENDED_EXTRA, false)];
}

/** readEntityDatedFacts as it built its two statements before the move. */
function entityStatements(scope: FactPoolScope, sourceId: string, slugs: readonly string[],
  opts: { allowedDimensions?: readonly string[]; limit: number; targetWindows?: readonly Window[] }): Stmt[] {
  const dims = opts.allowedDimensions?.length ? [...opts.allowedDimensions] : null;
  const windows = opts.targetWindows?.length ? [...opts.targetWindows] : null;
  return oldStatements(scope, opts.limit, windows, (pred, params, next) => {
    params.push(sourceId, [...slugs]);
    next.n += 2;
    let dimSql = '';
    if (dims) {
      params.push(dims);
      const dimParam = next.n++;
      dimSql = ` AND (f.dimension IS NULL OR f.dimension = ANY($${dimParam}::text[]) OR split_part(f.dimension, ':', 1) = ANY($${dimParam}::text[]))`;
    }
    return `AND f.source_id = $${pred.params.length + 1} AND f.entity_slug = ANY($${pred.params.length + 2}::text[])
         AND f.valid_from IS NOT NULL${dimSql}`;
  });
}

/** readMentionedEntityDatedFacts as it built its two statements before the move. */
function mentionStatements(scope: FactPoolScope, sourceId: string, excludeSlugs: readonly string[], phrases: readonly string[],
  opts: { limit: number; targetWindows?: readonly Window[] }): Stmt[] {
  const cleanPhrases = [...new Set(phrases.map(p => p.trim()).filter(p => p.length >= 2))].slice(0, 4);
  const windows = opts.targetWindows?.length ? [...opts.targetWindows] : null;
  const doc = factsFtsDocument('f');
  const lang = getFtsLanguage();
  return oldStatements(scope, opts.limit, windows, (pred, params, next, useFts) => {
    params.push(sourceId, [...excludeSlugs]);
    next.n += 2;
    const phraseClauses: string[] = [];
    for (const phrase of cleanPhrases) {
      const likeParam = next.n++;
      const likeWords = phrase.split(/[\s_-]+/).filter(Boolean).map(escapeLikePattern);
      params.push(`%${likeWords.join('%')}%`);
      if (useFts) {
        const ftsParam = next.n++;
        params.push(phrase);
        phraseClauses.push(`((NULLIF(plainto_tsquery('${lang}'::regconfig, $${ftsParam})::text, '') IS NULL OR ${doc} @@ plainto_tsquery('${lang}'::regconfig, $${ftsParam})) AND f.fact ILIKE $${likeParam} ESCAPE '\\')`);
      } else {
        phraseClauses.push(`f.fact ILIKE $${likeParam} ESCAPE '\\'`);
      }
    }
    return `AND f.source_id = $${pred.params.length + 1}
         AND (f.entity_slug IS NULL OR NOT (f.entity_slug = ANY($${pred.params.length + 2}::text[])))
         AND f.valid_from IS NOT NULL
         AND (${phraseClauses.join(' OR ')})`;
  });
}

/** The statement with its whitespace runs collapsed and each `$n` replaced by its bound value, so two layouts and numberings of one statement compare equal. */
const bound = (s: Stmt) => s.text.replace(/\s+/g, ' ').replace(/\$(\d+)/g, (_, n: string) => JSON.stringify(s.params[Number(n) - 1]));
/** The same, with the old `NOT IN ('a', 'b')` source list written the way the member binds it. */
const boundOld = (s: Stmt) => bound(s).replace(/f\.source NOT IN \(([^)]*)\)/, (_, list: string) =>
  `f.source <> ALL(${JSON.stringify(list.split(', ').map(x => x.slice(1, -1)))}::text[])`);

const SLUGS = ['alice-example', 'people/alice-example'];
const WINDOWS = [{ start: '2021-01-01', end: '2021-12-31' }, { start: '2023-06-01', end: '2023-06-30' }];
const SCOPES = [['local scope', scopeA], ['remote scope, trust floor, two sources', scopeB]] as const;

describe('listEntityDatedFacts sends the statements readEntityDatedFacts sent', () => {
  const shapes: Array<{ name: string; opts: Parameters<typeof entityStatements>[3] }> = [
    { name: 'plain', opts: { limit: 200 } },
    { name: 'a limit', opts: { limit: 7 } },
    { name: 'allowed dimensions', opts: { limit: 200, allowedDimensions: ['employer', 'lead'] } },
    { name: 'target windows', opts: { limit: 200, targetWindows: WINDOWS } },
    { name: 'allowed dimensions and target windows', opts: { limit: 40, allowedDimensions: ['role'], targetWindows: WINDOWS } },
  ];
  for (const [scopeName, scope] of SCOPES) {
    for (const shape of shapes) {
      test(`${scopeName}, ${shape.name}: the active branch, then the ended branch`, async () => {
        const { engine, statements } = recordingEngine();
        await engine.listEntityDatedFacts({
          scope, sourceId: 's1', slugs: SLUGS, limit: shape.opts.limit,
          dimensions: shape.opts.allowedDimensions?.length ? [...shape.opts.allowedDimensions] : undefined,
          windows: shape.opts.targetWindows?.length ? [...shape.opts.targetWindows] : undefined,
        });
        const sent = statements();
        expect(sent.length).toBe(2);
        expect(sent.map(bound)).toEqual(entityStatements(scope, 's1', SLUGS, shape.opts).map(boundOld));
        for (const s of sent) expect(s.params.at(-1)).toBe(shape.opts.limit);
      });
    }
  }

  test('empty allowed dimensions and windows read as none', async () => {
    const { engine, statements } = recordingEngine();
    await engine.listEntityDatedFacts({ scope: scopeA, sourceId: 's1', slugs: SLUGS, dimensions: [], windows: [], limit: 200 });
    expect(statements().map(bound)).toEqual(entityStatements(scopeA, 's1', SLUGS, { limit: 200 }).map(boundOld));
  });
});

describe('listMentionedEntityDatedFacts sends the statements readMentionedEntityDatedFacts sent', () => {
  const PHRASES = ['Project Alpha', 'alpha_launch-plan', '50%'];
  const shapes: Array<{ name: string; phrases: string[]; opts: Parameters<typeof mentionStatements>[4] }> = [
    { name: 'one phrase', phrases: ['Project Alpha'], opts: { limit: 120 } },
    { name: 'three phrases, one with separators and one with a wildcard', phrases: PHRASES, opts: { limit: 120 } },
    { name: 'target windows', phrases: ['Project Alpha'], opts: { limit: 120, targetWindows: WINDOWS } },
    { name: 'three phrases, windows and a limit', phrases: PHRASES, opts: { limit: 9, targetWindows: WINDOWS } },
  ];
  for (const [scopeName, scope] of SCOPES) {
    for (const shape of shapes) {
      test(`${scopeName}, ${shape.name}: the active branch, then the ended branch`, async () => {
        const { engine, statements } = recordingEngine();
        await engine.listMentionedEntityDatedFacts({
          scope, sourceId: 's1', excludeSlugs: ['project-alpha', 'people/project-alpha'], phrases: shape.phrases, limit: shape.opts.limit,
          windows: shape.opts.targetWindows?.length ? [...shape.opts.targetWindows] : undefined,
        });
        const sent = statements();
        expect(sent.length).toBe(2);
        expect(sent.map(bound)).toEqual(
          mentionStatements(scope, 's1', ['project-alpha', 'people/project-alpha'], shape.phrases, shape.opts).map(boundOld));
        for (const s of sent) expect(s.params.at(-1)).toBe(shape.opts.limit);
      });
    }
  }
});

describe('the ended-fact predicate', () => {
  test('lists the page-extraction sources the old text wrote out, and the member binds them as one array', async () => {
    const { engine, statements } = recordingEngine();
    await engine.listEntityDatedFacts({ scope: scopeA, sourceId: 's1', slugs: SLUGS, limit: 5 });
    const [, ended] = statements();
    expect(ended!.params).toContainEqual([...PAGE_EXTRACTION_SOURCE_LIST]);
    expect(ended!.text).toContain('f.source <> ALL($');
    expect(OLD_ENDED_FACT_SQL).toContain(`f.source NOT IN (${PAGE_EXTRACTION_SOURCE_LIST.map(s => `'${s}'`).join(', ')})`);
  });
});
