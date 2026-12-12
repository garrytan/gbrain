/**
 * The typed fact-pool reads that `collectFactCandidates`, `matchUnbackedKey` and the word stems
 * (src/core/search/fact-relevance.ts) now call send Postgres the statements those callers built through
 * `executeRaw` before, with the bound values in the same places. A drift here changes a query plan or a result on
 * Postgres alone, which PGLite parity cannot see.
 *
 * Protects, for each read scope and filter set: the keyword arm (under its custom plan), the named entity's active
 * and ended facts, the unbacked-key read and the word stems. Each member's recorded statement, with every `$N`
 * replaced by the value bound there, equals the old caller's statement read the same way. The only allowed edits on
 * the old side are named in `EDITS` below (the row's `value` column moves after `value_hash`, the ended clause is
 * the engine's equivalent form, the unbacked keys sort in byte order). Fails when a member drops or reorders a
 * read-policy clause, binds a value differently or changes the ranking. No database: the engine runs on the
 * recording fake.
 */
import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { AUDIT_ROW_SOURCES } from '../src/core/facts/audit-sources.ts';
import { factsFtsDocument, getFtsLanguage } from '../src/core/fts-language.ts';
import { privateProvenanceFilterUnderPolicy } from '../src/core/search/private-visibility.ts';
import { factVisibilitySql } from '../src/core/access/member-facts.ts';
import { quarantinedProvenanceFilterFragment } from '../src/core/quarantine.ts';
import { projectionEligibleSql } from '../src/core/eligibility/sql.ts';
import { escapeLikePattern } from '../src/core/cjk.ts';
import { ENDED_FACT_SQL, type FactPoolFilters, type FactPoolScope } from '../src/core/search/fact-relevance.ts';
import { endedFactSql, FACT_POOL_COLUMNS, type RelevanceVector } from '../src/core/engine-sql/facts-trust.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

function recordingEngine() {
  const fake = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  return { engine, statements: () => fake.statements().map(s => ({ text: s.text, params: s.params })) };
}

/** A statement with each `$N` replaced by the value bound there, so two numberings of one statement compare equal. */
function bound(s: { text: string; params: unknown[] }): string {
  return s.text.replace(/\$(\d+)/g, (_, n: string) => {
    const i = Number(n) - 1;
    if (i >= s.params.length) throw new Error(`placeholder $${n} has no bound value`);
    return `<${JSON.stringify(s.params[i])}>`;
  });
}

// --- The old caller's statements, copied from fact-relevance.ts before the members (frozen; do not edit). ---
const OLD_COLS = 'f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash';

function oldPoolPredicate(scope: FactPoolScope, filters: FactPoolFilters | undefined): { where: string; params: unknown[] } {
  const params: unknown[] = [scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default'], [...AUDIT_ROW_SOURCES]];
  const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const clauses = [
    filters?.includeExpired ? 'f.source_id = ANY($1::text[])' : 'f.source_id = ANY($1::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL',
    filters?.includeExpired ? 'f.source != ALL($2::text[])' : '(f.valid_until IS NULL OR f.valid_until > now()) AND f.source != ALL($2::text[])',
    quarantinedProvenanceFilterFragment('f'),
    ...(scope.worldOnly ? [factVisibilitySql('f', ['world'])] : []),
    ...(scope.excludePrivate ? [privateProvenanceFilterUnderPolicy('f')] : []),
    projectionEligibleSql('facts', 'f', { floor: scope.minTrust, suppressFlagged: scope.suppressFlagged }),
  ];
  if (filters?.entities) {
    clauses.push(`(f.source_id, f.entity_slug) IN (SELECT * FROM unnest(${bind(filters.entities.map(e => e.sourceId))}::text[], ${bind(filters.entities.map(e => e.slug))}::text[]))`);
  }
  if (filters?.sessionId) clauses.push(`f.source_session = ${bind(filters.sessionId)}`);
  if (filters?.since) clauses.push(...(filters.includeUndated ? [] : ['f.valid_from IS NOT NULL']), `COALESCE(f.valid_from, f.created_at) >= ${bind(filters.since.toISOString())}::text::timestamptz`);
  if (filters?.grep?.trim()) clauses.push(`f.fact ILIKE ${bind(`%${escapeLikePattern(filters.grep.trim())}%`)} ESCAPE '\\'`);
  return { where: clauses.join(' AND '), params };
}

const comparableOld = (model: string, dims: string | null) =>
  `f.embedding IS NOT NULL AND f.embedding_model = ${model} AND f.embedded_text_hash = md5(f.fact)${dims ? ` AND vector_dims(f.embedding) = ${dims}` : ''}`;

function oldSim(n: number, vector: RelevanceVector | null): { sql: string; params: unknown[] } {
  if (!vector) return { sql: 'NULL::float8 AS similarity', params: [] };
  const cast = vector.type === 'halfvec' ? '::halfvec' : '::vector';
  return { sql: `CASE WHEN ${comparableOld(`$${n + 2}`, `$${n + 3}`)} THEN 1 - (f.embedding <=> $${n + 1}${cast}) END AS similarity`, params: [vector.literal, vector.model, vector.dims] };
}

function oldKeyword(scope: FactPoolScope, filters: FactPoolFilters | undefined, vector: RelevanceVector | null, terms: string, limit: number) {
  const { where, params } = oldPoolPredicate(scope, filters);
  const sim = oldSim(params.length, vector);
  const p = [...params, ...sim.params];
  const doc = factsFtsDocument('f');
  const tsq = `NULLIF(replace(plainto_tsquery('${getFtsLanguage()}'::regconfig, $${p.length + 1})::text, ' & ', ' | '), '')::tsquery`;
  return {
    text: `SELECT ${OLD_COLS}, ${sim.sql} FROM facts f WHERE ${where} AND ${doc} @@ ${tsq}
       ORDER BY (${doc} @@ plainto_tsquery('${getFtsLanguage()}'::regconfig, $${p.length + 1})) DESC, ts_rank_cd(${doc}, ${tsq}) DESC, COALESCE(f.valid_from, f.created_at) DESC, f.id DESC LIMIT $${p.length + 2}`,
    params: [...p, terms, limit],
  };
}

function oldEntity(scope: FactPoolScope, filters: FactPoolFilters | undefined, vector: RelevanceVector | null, named: { source_id: string; slug: string }, limit: number) {
  const { where, params } = oldPoolPredicate(scope, filters);
  const sim = oldSim(params.length, vector);
  const p = [...params, ...sim.params];
  const arm = (order: string, from: string) => `(SELECT ${OLD_COLS}, ${sim.sql} FROM facts f WHERE ${where}
       AND f.source_id = $${p.length + 1} AND f.entity_slug = $${p.length + 2} AND ${from} ORDER BY ${order} DESC, f.id DESC LIMIT $${p.length + 3})`;
  return {
    text: `SELECT * FROM (${arm('f.valid_from', 'f.valid_from <= now()')} UNION ALL ${arm('f.created_at', '(f.valid_from > now() OR f.valid_from IS NULL)')}) f
       ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC LIMIT $${p.length + 3}`,
    params: [...p, named.source_id, named.slug, limit],
  };
}

function oldEnded(scope: FactPoolScope, filters: FactPoolFilters | undefined, vector: RelevanceVector | null, named: { source_id: string; slug: string }, limit: number) {
  const n = oldPoolPredicate(scope, filters).params.length;
  const ended = oldPoolPredicate(scope, { ...filters, includeExpired: true });
  const sim = oldSim(n, vector);
  const e = [...ended.params, ...sim.params];
  return {
    text: `SELECT ${OLD_COLS}, ${sim.sql} FROM facts f WHERE ${ended.where} AND ${ENDED_FACT_SQL} AND f.source_id = $${e.length + 1} AND f.entity_slug = $${e.length + 2}
       ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC LIMIT $${e.length + 3}`,
    params: [...e, named.source_id, named.slug, limit],
  };
}

function oldUnbacked(scope: FactPoolScope, keys: string[], limit: number, filters?: FactPoolFilters, history?: boolean) {
  const includeEnded = history === true && !filters?.includeExpired;
  const { where, params } = oldPoolPredicate(scope, includeEnded ? { ...filters, includeExpired: true } : filters);
  const endedClause = includeEnded
    ? ` AND ((f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())) OR (${ENDED_FACT_SQL}))`
    : '';
  const n = params.length;
  return {
    text: `SELECT DISTINCT f.source_id, f.entity_slug FROM facts f WHERE ${where}${endedClause} AND f.entity_slug = ANY($${n + 1}::text[])
       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
     ORDER BY f.source_id, f.entity_slug LIMIT $${n + 2}`,
    params: [...params, [...keys], limit],
  };
}

function oldWordStems(words: string[]) {
  return { text: `SELECT w, tsvector_to_array(to_tsvector('${getFtsLanguage()}'::regconfig, w)) AS lexemes FROM unnest($1::text[]) AS w`, params: [words] };
}

// --- The named edits from the old text to the member's (each one is the same rows; see the module comment). ---
const endedNew = bound(renderFragment(endedFactSql()));
const EDITS: Record<string, (oldBound: string) => string> = {
  /** The member selects the pool columns, then `value` (the old caller had `value` before `value_hash`). */
  columns: s => s.split(OLD_COLS).join(`${FACT_POOL_COLUMNS}, f.value`),
  /** One NOT EXISTS over both fingerprints and `<> ALL` over the page-extraction sources: same rows as two NOT EXISTS and `NOT IN`. */
  ended: s => s.split(ENDED_FACT_SQL).join(endedNew),
  /** The unbacked keys sort in byte order (COLLATE "C"), as the Rust store does, not by the database collation. */
  collate: s => s
    .replace('SELECT DISTINCT f.source_id, f.entity_slug FROM', 'SELECT DISTINCT f.source_id COLLATE "C", f.entity_slug COLLATE "C" FROM')
    .replace('ORDER BY f.source_id, f.entity_slug LIMIT', 'ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C" LIMIT'),
  /** The word stems bind the FTS language instead of quoting it in the text. */
  language: s => s.replace(`to_tsvector('${getFtsLanguage()}'::regconfig, w)`, `to_tsvector(<${JSON.stringify(getFtsLanguage())}>::regconfig, w)`),
};

/** The old statement read with its values in place, after the named edits (the ENDED edit runs first: it holds no columns). */
function expected(old: { text: string; params: unknown[] }, edits: Array<keyof typeof EDITS>): string {
  let text = old.text;
  if (edits.includes('ended')) text = text.split(ENDED_FACT_SQL).join('\u0000ENDED\u0000');
  let s = bound({ text, params: old.params });
  for (const e of edits) if (e !== 'ended') s = EDITS[e](s);
  return s.split('\u0000ENDED\u0000').join(endedNew);
}

const scopes: Array<[string, FactPoolScope]> = [
  ['one source', { sourceId: 'src-a', worldOnly: false, excludePrivate: false }],
  ['source ids, world only, private pages excluded', { sourceIds: ['default', 'src-b'], worldOnly: true, excludePrivate: true }],
  ['trust floor and flagged suppressed', { sourceIds: ['default'], worldOnly: false, excludePrivate: true, minTrust: 'tool_observed', suppressFlagged: true }],
];
const filterSets: Array<[string, FactPoolFilters | undefined]> = [
  ['no filters', undefined],
  ['every filter', { entities: [{ sourceId: 'default', slug: 'people/alice-example' }], sessionId: 'sess-1', since: new Date('2026-01-02T03:04:05.000Z'), grep: '50%_off' }],
  ['undated since, expired included', { since: new Date('2026-01-02T03:04:05.000Z'), includeUndated: true, includeExpired: true }],
];
const vector: RelevanceVector = { literal: '[0.1,0.2,0.3]', type: 'halfvec', model: 'test-model', dims: 3 };
const named = { source_id: 'default', slug: 'people/alice-example' };

for (const [scopeName, scope] of scopes) {
  for (const [filterName, filters] of filterSets) {
    for (const vec of [null, vector]) {
      const tag = `${scopeName}; ${filterName}; ${vec ? 'cosine for all' : 'no vector'}`;

      test(`keyword arm sends the old statement under a custom plan (${tag})`, async () => {
        const { engine, statements } = recordingEngine();
        await engine.listFactsForRelevance({ arm: 'keyword', scope, filters, vector: vec, terms: 'bike rain', limit: 7 });
        const sent = statements();
        expect(sent).toHaveLength(2);
        expect(sent[0]).toEqual({ text: 'SET LOCAL plan_cache_mode = force_custom_plan', params: [] });
        expect(bound(sent[1])).toBe(expected(oldKeyword(scope, filters, vec, 'bike rain', 7), ['columns']));
      });

      test(`entity arm sends the old statement (${tag})`, async () => {
        const { engine, statements } = recordingEngine();
        await engine.listFactsForRelevance({ arm: 'entity', scope, filters, vector: vec, entity: { sourceId: named.source_id, slug: named.slug }, limit: 9 });
        const sent = statements();
        expect(sent).toHaveLength(1);
        expect(bound(sent[0])).toBe(expected(oldEntity(scope, filters, vec, named, 9), ['columns']));
      });

      test(`ended entity arm sends the old statement (${tag})`, async () => {
        const { engine, statements } = recordingEngine();
        await engine.listFactsForRelevance({ arm: 'entity_ended', scope, filters, vector: vec, entity: { sourceId: named.source_id, slug: named.slug }, limit: 9 });
        const sent = statements();
        expect(sent).toHaveLength(1);
        expect(bound(sent[0])).toBe(expected(oldEnded(scope, filters, vec, named, 9), ['ended', 'columns']));
      });
    }

    for (const history of [false, true]) {
      test(`unbacked-key read sends the old statement (${scopeName}; ${filterName}; history ${history})`, async () => {
        const { engine, statements } = recordingEngine();
        await engine.listPoolUnbackedKeys(scope, ['bike-chain', 'people/alice-example'], 5, filters, history);
        const sent = statements();
        expect(sent).toHaveLength(1);
        expect(bound(sent[0])).toBe(expected(oldUnbacked(scope, ['bike-chain', 'people/alice-example'], 5, filters, history), ['ended', 'collate']));
      });
    }
  }
}

test('word stems send the old statement', async () => {
  const { engine, statements } = recordingEngine();
  await engine.wordLexemes(['bike', 'rain']);
  const sent = statements();
  expect(sent).toHaveLength(1);
  expect(bound(sent[0])).toBe(expected(oldWordStems(['bike', 'rain']), ['language']));
});

test('an empty source list reads nothing instead of the default source', async () => {
  const { engine, statements } = recordingEngine();
  const scope: FactPoolScope = { sourceIds: [], worldOnly: false, excludePrivate: false };
  await engine.listPoolUnbackedKeys(scope, ['bike-chain'], 5);
  await engine.listFactsForRelevance({ arm: 'entity', scope, vector: null, entity: { sourceId: 'default', slug: 'bike-chain' }, limit: 5 });
  const sent = statements();
  expect(sent).toHaveLength(2);
  for (const s of sent) {
    expect(s.text).toContain(' WHERE FALSE');
    expect(s.text).not.toContain('f.source_id = ANY(');
  }
});
