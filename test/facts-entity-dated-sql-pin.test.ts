/**
 * `listEntityDatedFacts` (engine-sql/facts-recall.ts) sends Postgres the two statements `readEntityDatedFacts`
 * (search/fact-relevance.ts) sent through `executeRaw` before the read became a typed member: the active branch, then the
 * ended branch, each with the pool read policy, the entity keys, the dimension filter, the window tiers and the limit.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: for every shape of the read (plain, allowed dimensions, target windows, both) under a local and a remote scope,
 *    the member's recorded statements equal the ones the caller built before the move (the builder is copied below from
 *    rust-engine/main 6c3983265b). The plain shape is equal byte for byte, text and params. The two shapes that number a
 *    placeholder differently are equal once each `$n` is replaced by its bound value: the old text used the dimension
 *    placeholder twice (the member binds it once per use) and numbered the window arrays after the pool's params although the
 *    window CTE comes first in the text.
 *  - Regression: a member that reorders a clause, drops the dim_status or valid_from filter, binds the limit or a window
 *    bound differently, or widens the ended predicate changes what Postgres answers while a small parity fixture still passes.
 *  - Why existing coverage misses it: test/engine-parity/entity-dated-facts.test.ts compares answers on a small fixture, and the
 *    sql-text goldens cover the W1 domains only.
 *  - Seam: the fake postgres.js driver (test/helpers/fake-postgres-sql.ts) records text and params; no database runs.
 */
import { describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';
import { CONVERSATION_SLOT_SQL } from '../src/core/chronicle/ontology.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { ENDED_FACT_SQL, poolWhere, type FactPoolFilters, type FactPoolScope } from '../src/core/engine-sql/facts-trust.ts';
import { addDays } from '../src/core/temporal-grammar.ts';
import { PAGE_EXTRACTION_SOURCE_LIST } from '../src/core/facts/gone-page-facts.ts';

function recordingEngine() {
  const fake = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  return { engine, statements: () => fake.statements().map(s => ({ text: s.text, params: s.params as unknown[] })) };
}

const scopeA = { sourceId: 's1', worldOnly: false, excludePrivate: false } as FactPoolScope;
const scopeB = { sourceIds: ['s1', 's2'], worldOnly: true, excludePrivate: true, minTrust: 'user_confirmed', suppressFlagged: true } as FactPoolScope;

const COLS = 'f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value_hash';

/** readEntityDatedFacts as it built its two statements before the move (rust-engine/main 6c3983265b, search/fact-relevance.ts). */
function callerStatements(scope: FactPoolScope, sourceId: string, slugs: readonly string[],
  opts: { allowedDimensions?: readonly string[]; limit?: number; targetWindows?: ReadonlyArray<{ start: string; end: string }> }) {
  const poolPredicate = (filters: FactPoolFilters | undefined) => { const { text, params } = renderFragment(poolWhere(scope, filters)); return { where: text, params }; };
  const limit = opts.limit ?? 200;
  const dims = opts.allowedDimensions?.length ? [...opts.allowedDimensions] : null;
  const windows = opts.targetWindows?.length ? [...opts.targetWindows] : null;
  const active = poolPredicate(undefined);
  const ended = poolPredicate({ includeExpired: true });
  const build = (pred: { where: string; params: unknown[] }, extra: string) => {
    const params: unknown[] = [...pred.params, sourceId, [...slugs]];
    let nextParam = pred.params.length + 3;
    let dimSql = '';
    if (dims) {
      params.push(dims);
      const dimParam = nextParam++;
      dimSql = ` AND (f.dimension IS NULL OR f.dimension = ANY($${dimParam}::text[]) OR split_part(f.dimension, ':', 1) = ANY($${dimParam}::text[]))`;
    }
    const baseWhere = `${pred.where}${extra} AND COALESCE(f.dim_status, 'active') = 'active'
         AND f.source_id = $${pred.params.length + 1} AND f.entity_slug = ANY($${pred.params.length + 2}::text[])
         AND f.valid_from IS NOT NULL${dimSql}`;
    if (!windows) {
      params.push(limit);
      return { text: `SELECT ${COLS} FROM facts f WHERE ${baseWhere} ORDER BY f.valid_from DESC, f.id DESC LIMIT $${nextParam}`, params };
    }
    const wStartsParam = nextParam++;
    const wEndsParam = nextParam++;
    params.push(windows.map(w => `${w.start}T00:00:00Z`), windows.map(w => `${addDays(w.end, 1)}T00:00:00Z`));
    params.push(limit);
    const limParam = `$${nextParam}`;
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
  return [
    build(active, ''),
    build(ended, ` AND ${ENDED_FACT_SQL} AND NOT (f.dimension IS NOT NULL AND ${CONVERSATION_SLOT_SQL} AND (f.expired_at IS NOT NULL OR f.superseded_by IS NOT NULL))`),
  ];
}

/** The statement with each `$n` replaced by its bound value, so two numberings of one statement compare equal. */
const bound = (s: { text: string; params: unknown[] }) => s.text.replace(/\$(\d+)/g, (_, n: string) => JSON.stringify(s.params[Number(n) - 1]));

const SLUGS = ['alice-example', 'people/alice-example'];
const WINDOWS = [{ start: '2021-01-01', end: '2021-12-31' }, { start: '2023-06-01', end: '2023-06-30' }];
const SHAPES: Array<{ name: string; opts: Parameters<typeof callerStatements>[3]; exact: boolean }> = [
  { name: 'plain', opts: {}, exact: true },
  { name: 'a limit', opts: { limit: 7 }, exact: true },
  { name: 'allowed dimensions', opts: { allowedDimensions: ['employer', 'lead'] }, exact: false },
  { name: 'target windows', opts: { targetWindows: WINDOWS }, exact: false },
  { name: 'allowed dimensions and target windows', opts: { allowedDimensions: ['role'], targetWindows: WINDOWS, limit: 40 }, exact: false },
];

describe('listEntityDatedFacts sends the statements readEntityDatedFacts sent', () => {
  for (const [scopeName, scope] of [['local scope', scopeA], ['remote scope, trust floor, two sources', scopeB]] as const) {
    for (const shape of SHAPES) {
      test(`${scopeName}, ${shape.name}: the active branch, then the ended branch`, async () => {
        const { engine, statements } = recordingEngine();
        await engine.listEntityDatedFacts({
          scope, sourceId: 's1', slugs: SLUGS, limit: shape.opts.limit ?? 200,
          dimensions: shape.opts.allowedDimensions?.length ? [...shape.opts.allowedDimensions] : undefined,
          windows: shape.opts.targetWindows?.length ? [...shape.opts.targetWindows] : undefined,
        });
        const expected = callerStatements(scope, 's1', SLUGS, shape.opts);
        const sent = statements();
        expect(sent.length).toBe(2);
        expect(sent.map(bound)).toEqual(expected.map(bound));
        if (shape.exact) expect(sent).toEqual(expected);
        // Each statement binds the source and the keys once, in the old order, and ends with the limit.
        for (const s of sent) expect(s.params.at(-1)).toBe(shape.opts.limit ?? 200);
      });
    }
  }

  test('ENDED_FACT_SQL lists the page-extraction sources as the caller built it (the list is written out in the constant)', () => {
    expect(ENDED_FACT_SQL).toContain(`f.source NOT IN (${PAGE_EXTRACTION_SOURCE_LIST.map(s => `'${s}'`).join(', ')})`);
  });

  test('empty allowed dimensions and windows read as none', async () => {
    const { engine, statements } = recordingEngine();
    await engine.listEntityDatedFacts({ scope: scopeA, sourceId: 's1', slugs: SLUGS, dimensions: [], windows: [], limit: 200 });
    expect(statements()).toEqual(callerStatements(scopeA, 's1', SLUGS, {}));
  });
});
