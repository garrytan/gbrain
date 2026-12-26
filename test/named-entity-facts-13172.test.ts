/**
 * #13172 (this read reported by @AnobleSCM, measured again by @andreineacsu): a search that names someone reads that
 * entity's newest saved facts. The read policy ran on every fact of the entity before the newest were picked, which took
 * seconds for someone with thousands of facts. It now runs from the newest fact on, until the read has enough.
 *
 * Pinned on both engines: every kind of caller gets the same facts in the same order as the statement it replaced, and the
 * policy is checked on the newest facts only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { grantedPrivateFactSql } from '../src/core/access/member-facts.ts';
import { projectionEligibleSql } from '../src/core/eligibility/sql.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { AUDIT_ROW_SOURCES } from '../src/core/facts/audit-sources.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { noteSchemaVersion } from '../src/core/migrate-pending.ts';
import { buildQuarantineMarker, QUARANTINE_KEY } from '../src/core/quarantine.ts';
import { entitySavedFacts, SAVED_FACTS_COLLAPSE_WINDOW } from '../src/core/search/entity-facts.ts';
import { cutoffFactLifecycleSql } from '../src/core/search/fact-relevance.ts';
import { appliesRemoteReadPolicy, privateFactFilterForReader, withCallerAccess, worldOnlyFacts, type CallerAccess } from '../src/core/search/private-visibility.ts';
import { explainPrepared, planNodes } from './helpers/explain-prepared.ts';
import { testBackends } from './helpers/test-backends.ts';

const POLICY = 'named13172-policy';
const SCALE = 'named13172-scale';
const SOURCES = [POLICY, SCALE];
const ENTITY = 'people/alice-example';
const PAGES = [ENTITY, 'notes/open', 'notes/private', 'notes/restricted', 'notes/deleted', 'notes/quarantined', 'notes/rederive', 'memory/members/alice-example', null];
const HIDDEN_NEWEST = 7;

type Opts = Parameters<typeof entitySavedFacts>[2];
const entity = (source_id: string) => ({ pages: [{ slug: ENTITY, source_id }], tokens: [0, 1] as [number, number] });

for (const backend of testBackends()) describe(`a search that names someone reads the newest saved facts first #13172 (${backend})`, () => {
  let engine: BrainEngine;
  const scaleFacts = backend === 'postgres' ? 6_000 : 1_500;

  /** The statement before #13172, with its parameters: every condition in one WHERE. */
  async function flat(opts: Opts, params: readonly unknown[]): Promise<number[]> {
    const visibility = appliesRemoteReadPolicy(opts.remote) ? `${worldOnlyFacts(opts.remote) ? `AND (f.visibility = 'world' OR ${grantedPrivateFactSql('f')})` : ''} AND ${privateFactFilterForReader('f')}` : '';
    const cutoff = '$4::text::timestamptz';
    const lifecycle = opts.beforeDate ? cutoffFactLifecycleSql(cutoff, { inclusive: opts.beforeDateInclusive, includeValidUntil: true }) : 'f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())';
    const rows = await engine.executeRaw<{ id: number | string }>(`SELECT f.id FROM facts f
      WHERE f.source_id = $1 AND f.entity_slug = ANY($2::text[]) AND ${lifecycle} AND f.source != ALL($3::text[]) ${visibility} AND ${projectionEligibleSql('facts', 'f', { floor: opts.minTrust })}
      ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > ${opts.beforeDate ? `LEAST(now(), ${cutoff})` : 'now()'} THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC LIMIT ${SAVED_FACTS_COLLAPSE_WINDOW}`, [...params]);
    return rows.map(r => Number(r.id));
  }

  /** The statement `entitySavedFacts` sends for the entity's own facts, and the rows it returned. */
  async function sentBy(sourceId: string, opts: Opts) {
    const sent: Array<{ sql: string; params: readonly unknown[]; rows: Array<{ id: number | string; fact: string }> }> = [];
    const watched = new Proxy(engine, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'executeRaw') return async (sql: string, params: readonly unknown[] = [], o?: never) => {
          const rows = await target.executeRaw<{ id: number | string; fact: string }>(sql, [...params], o);
          if (sql.includes('fact_fingerprint') && Array.isArray(params[1]) && params[1].includes(ENTITY)) sent.push({ sql, params, rows });
          return rows;
        };
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const returned = await entitySavedFacts(watched, entity(sourceId), opts);
    expect(sent.length).toBeGreaterThan(0);
    return { ...sent[0]!, returned };
  }

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    noteSchemaVersion(engine, LATEST_VERSION);
    const marker = JSON.stringify({ [QUARANTINE_KEY]: buildQuarantineMarker('junk_pattern', 'test-marker') });
    for (const s of SOURCES) {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [s]);
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter, deleted_at) VALUES
        ($1, '${ENTITY}', 'person', 'Alice Example', 'body', '{}', NULL),
        ($1, 'notes/open', 'note', 'Open', 'body', '{}', NULL),
        ($1, 'notes/private', 'note', 'Private', 'body', '{"visibility":"private"}', NULL),
        ($1, 'notes/restricted', 'note', 'Restricted', 'body', '{"readable_by":["member:bob-example"]}', NULL),
        ($1, 'notes/deleted', 'note', 'Deleted', 'body', '{}', now()),
        ($1, 'notes/quarantined', 'note', 'Quarantined', 'body', $2::text::jsonb, NULL),
        ($1, 'notes/rederive', 'note', 'Rederive', 'body', '{}', NULL),
        ($1, 'memory/members/alice-example', 'note', 'Memory of alice-example', 'body', '{"readable_by":["member:alice-example"]}', NULL)`, [s, marker]);
    }
    // Hidden kinds are the newest of each round. Some facts are ended, expired, dated ahead or undated.
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, visibility, fact, kind, source, trust_tier, valid_from, valid_until, expired_at, created_at)
      SELECT $1, $2, slug, vis, 'Roadmap item ' || COALESCE(slug, 'unfiled') || ' ' || vis || ' ' || copy, 'fact', CASE WHEN n % 11 = 0 THEN $3 ELSE 'notes' END, CASE WHEN n % 3 = 0 THEN 'user_confirmed' ELSE 'agent_written' END,
             CASE WHEN n % 7 = 0 THEN NULL WHEN n % 19 = 0 THEN now() + interval '30 days' ELSE now() - (n % 40) * interval '1 day' END, CASE WHEN n % 13 = 0 THEN now() - interval '1 day' END,
             CASE WHEN n % 17 = 0 THEN now() - interval '2 days' END, now() - n * interval '7 hours'
        FROM (SELECT row_number() OVER (ORDER BY copy, page DESC, vis) AS n, slug, vis, copy
                FROM generate_series(1, 9) copy CROSS JOIN unnest($4::text[]) WITH ORDINALITY AS p(slug, page) CROSS JOIN unnest(ARRAY['world','private']) vis) q`,
    [POLICY, ENTITY, AUDIT_ROW_SOURCES[0], PAGES]);
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, visibility, fact, kind, source, valid_from, created_at)
      SELECT $1, $2, $2, 'world', 'Roadmap item number ' || n, 'fact', 'notes', now() - n * interval '1 minute', now() FROM generate_series(1, $3::int) n`, [SCALE, ENTITY, scaleFacts]);
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
      SELECT source_id, visibility, CASE WHEN id % 2 = 0 THEN '*' ELSE entity_slug END, gbrain_fact_fingerprint(fact) FROM facts
       WHERE source_id = $1 AND fact ~ '(notes/open|${ENTITY}) .* [12]$' OR source_id = $2 AND fact ~ 'number [1-${HIDDEN_NEWEST}]$' ON CONFLICT DO NOTHING`, [POLICY, SCALE]);
    await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) SELECT 'pages', id::text, source_id, 'page purge' FROM pages WHERE source_id = ANY($1::text[]) AND slug = 'notes/rederive'`, [SOURCES]);
    await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) SELECT 'facts', id::text, source_id, 'page purge' FROM facts WHERE source_id = $1 AND fact LIKE '%notes/open % 3'`, [POLICY]);
    for (const t of ['pages', 'facts', 'fact_withdrawals', 'needs_rederive']) await engine.executeRaw(`ANALYZE ${t}`);
  }, 240_000);

  afterAll(async () => {
    if (backend !== 'postgres') return void await engine?.disconnect();
    const { teardownDB } = await import('./e2e/helpers.ts');
    try {
      for (const t of ['needs_rederive', 'fact_withdrawals', 'facts', 'pages']) await engine.executeRaw(`DELETE FROM ${t} WHERE source_id = ANY($1::text[])`, [SOURCES]);
      await engine.executeRaw('DELETE FROM sources WHERE id = ANY($1::text[])', [SOURCES]);
    } finally {
      await teardownDB();
    }
  });

  test('every caller gets the same facts in the same order as before', async () => {
    const member = { identity: ['member:alice-example'], restricted: true };
    const callers: Array<[string, Partial<CallerAccess> | null, boolean]> = [
      ['trusted local', null, false],
      ['remote, no private access', { identity: [], restricted: true }, true],
      ['remote member', member, true],
      ['remote with private access', { ...member, privateFactSources: [POLICY], privateReadableSources: [POLICY], hidePrivate: false }, true],
      ['owner', { identity: ['member:owner-example'], restricted: true, owner: true, lineage: true, hidePrivate: false }, false],
    ];
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    const seen = new Map<string, string[]>();
    for (const [caller, access, remote] of callers) for (const minTrust of [undefined, 'user_confirmed'] as const) for (const cut of [{}, { beforeDate: day(5) }, { beforeDate: day(20), beforeDateInclusive: true }]) {
      const opts: Opts = { remote, excludePrivate: remote, ...(minTrust ? { minTrust } : {}), ...cut };
      const check = async () => {
        const { params, rows, returned } = await sentBy(POLICY, opts);
        expect(rows.map(r => Number(r.id)), `${caller}, ${JSON.stringify(opts)}`).toEqual(await flat(opts, params));
        if (!minTrust && !opts.beforeDate) seen.set(caller, [...rows, ...returned].map(r => r.fact));
      };
      await withEngineScope(engine, () => access ? withCallerAccess(access, check) : check());
    }
    const has = (caller: string, part: RegExp) => seen.get(caller)!.some(f => part.test(f));
    expect(has('remote, no private access', / world \d$/)).toBe(true);
    expect(has('remote, no private access', / private \d$|notes\/(private|restricted) /)).toBe(false);
    expect(has('trusted local', / private \d$/)).toBe(true);
    for (const caller of seen.keys()) expect(has(caller, /notes\/(quarantined|rederive) |notes\/open .* [123]$|item people\/alice-example .* [12]$/)).toBe(false);
  }, 240_000);

  test('the policy is checked on the newest facts only, past those it hides', async () => {
    await withEngineScope(engine, () => withCallerAccess({ identity: [], restricted: true }, async () => {
      for (const cut of [{}, { beforeDate: new Date(Date.now() + 60_000).toISOString() }]) {
        const { sql, params, rows, returned } = await sentBy(SCALE, { remote: true, excludePrivate: true, ...cut });
        expect(rows).toHaveLength(SAVED_FACTS_COLLAPSE_WINDOW);
        expect(returned[0]!.fact).toBe(`Roadmap item number ${HIDDEN_NEWEST + 1}`);
        for (const mode of ['force_custom_plan', 'force_generic_plan'] as const) {
          const checks = planNodes(await explainPrepared(engine, sql, params, mode)).filter(n => n['Relation Name'] === 'pages').map(n => n['Actual Loops'] ?? 0);
          expect(Math.max(0, ...checks), mode).toBeGreaterThanOrEqual(SAVED_FACTS_COLLAPSE_WINDOW);
          expect(Math.max(0, ...checks), mode).toBeLessThanOrEqual(4 * SAVED_FACTS_COLLAPSE_WINDOW);
        }
      }
    }));
  }, 120_000);
});
