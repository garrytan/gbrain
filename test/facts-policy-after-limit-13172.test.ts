/**
 * #13172 (reported by @DaCal90): the ranked and time-ordered fact reads order on the fact's own columns first and apply
 * the caller's read policy to each fact in that order until LIMIT is met.
 *
 * With the policy in the same WHERE as ORDER BY ... LIMIT, Postgres estimates that its correlated probes keep almost no
 * fact, expects fewer rows than LIMIT, skips idx_facts_since and idx_facts_embedding_hnsw and checks the policy on every
 * fact in the window: over a second at 32k facts, past the prompt hook's 300 ms.
 *
 * Two properties are pinned on both engines: how many facts have the policy checked, read from EXPLAIN ANALYZE of the
 * statements the reads send, and that every read returns exactly the facts the policy admits, compared with the policy
 * applied to every fact in one flat WHERE.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine, FactRow, RecallFactReadOpts } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { factVisibilitySql } from '../src/core/access/member-facts.ts';
import { projectionEligibleSql } from '../src/core/eligibility/sql.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { listFactsKeyset, listFactsSince } from '../src/core/engine-sql/facts.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { noteSchemaVersion } from '../src/core/migrate-pending.ts';
import { buildQuarantineMarker, QUARANTINE_KEY } from '../src/core/quarantine.ts';
import { collectFactCandidates, type FactPoolScope } from '../src/core/search/fact-relevance.ts';
import { _resetHnswIterativeScanForTests, resolveHnswIterativeScan } from '../src/core/search/hnsw-iterative-scan.ts';
import { privateProvenanceFilterUnderPolicy, withCallerAccess, type CallerAccess } from '../src/core/search/private-visibility.ts';
import { testBackends } from './helpers/test-backends.ts';

const MODEL = 'voyage:voyage-4';
/** Time-ordered reads at the size the report fails at, all inside the hook's 90-day window. */
const SCALE = 'order13172-scale';
/** Embedded facts for the word and cosine arms. */
const RANKED = 'order13172-ranked';
/** A few facts of every kind the read policy decides about. */
const POLICY = 'order13172-policy';
const SOURCES = [SCALE, RANKED, POLICY];
const QUESTION = 'quarterly roadmap milestone';
/** Checks allowed for a read of at most 100 facts that skips some unreadable ones; the defect checks thousands. */
const MAX_POLICY_CHECKS = 400;
const DEPTH = { keyword: 50, cosine: 50, entity: 3 };

type Sent = { sql: string; params: unknown[] };
interface PlanNode { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Actual Loops'?: number; 'Shared Hit Blocks'?: number; 'Shared Read Blocks'?: number; Plans?: PlanNode[] }
const nodesOf = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodesOf)];

/** `engine` with every executeRaw (inside its transactions too) passed through `see`, with the handle it was sent on; `see` may answer in its place. */
function watched(engine: BrainEngine, see: (s: Sent, on: BrainEngine) => unknown[] | Promise<unknown[]> | undefined): BrainEngine {
  return new Proxy(engine, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === 'executeRaw') {
        return async (sql: string, params: unknown[] = [], ...rest: unknown[]) =>
          await (see({ sql, params }, target) ?? undefined) ?? await (value as (...a: unknown[]) => Promise<unknown[]>).call(target, sql, params, ...rest);
      }
      if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>, opts?: Parameters<BrainEngine['transaction']>[1]) => target.transaction(tx => fn(watched(tx, see)), opts);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** The one statement a time-ordered read sends. */
async function statementOf(read: (exec: never) => Promise<unknown>): Promise<Sent> {
  const seen: Sent[] = [];
  await read({ run: async (f: Parameters<typeof renderFragment>[0]) => { const { text, params } = renderFragment(f); seen.push({ sql: text, params: [...params] }); return { rows: [] }; } } as never);
  expect(seen.length).toBe(1);
  return seen[0]!;
}

for (const backend of testBackends()) describe(`fact reads check the read policy in order, up to their limit #13172 (${backend})`, () => {
  let engine: BrainEngine;
  let query: Float32Array;
  const scaleFacts = backend === 'postgres' ? 16_000 : 3_000;
  // On fewer facts Postgres may pick an exact read of their vectors, which is as good there.
  const rankedFacts = backend === 'postgres' ? 20_000 : 1_500;
  const since90d = () => new Date(Date.now() - 90 * 86_400_000);
  const remoteOpts: RecallFactReadOpts = { limit: 100, activeOnly: true, visibility: ['world'], excludePrivate: true, excludeAuditRows: true, fingerprint: true, eligibility: {} };
  const localOpts: RecallFactReadOpts = { ...remoteOpts, visibility: undefined, excludePrivate: false };

  const explain = async (tx: BrainEngine, { sql, params }: Sent) => {
    const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params, { jitOff: true });
    const raw = row!['QUERY PLAN'];
    const root = ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode; 'Execution Time': number }>)[0]!;
    const nodes = nodesOf(root.Plan);
    return {
      /** The most times one node over `pages` ran: how many facts had the policy checked. */
      checks: Math.max(0, ...nodes.filter(n => n['Relation Name'] === 'pages').map(n => n['Actual Loops'] ?? 0)),
      indexes: nodes.filter(n => n['Relation Name'] === 'facts').map(n => n['Index Name'] ?? n['Node Type']),
      buffers: (root.Plan['Shared Hit Blocks'] ?? 0) + (root.Plan['Shared Read Blocks'] ?? 0),
    };
  };
  const planned = (s: Sent) => engine.transaction(async tx => {
    await tx.executeRaw('SET LOCAL plan_cache_mode = force_custom_plan');
    return explain(tx, s);
  });
  /** The plan a connection settles on once it has run the statement a few times: prepared, without the parameter values. */
  const plannedGeneric = ({ sql, params }: Sent) => engine.transaction(async tx => {
    const text = (v: unknown) => `'${String(v).replaceAll("'", "''")}'`;
    const literal = (v: unknown) => v === null ? 'NULL' : typeof v === 'number' ? String(v) : v instanceof Date ? text(v.toISOString()) : Array.isArray(v) ? `ARRAY[${v.map(text).join(',')}]::text[]` : text(v);
    await tx.executeRaw(`SELECT set_config('plan_cache_mode', 'force_generic_plan', true), set_config('jit', 'off', true)`);
    await tx.executeRaw(`PREPARE order13172 AS ${sql}`);
    const plan = await explain(tx, { sql: `EXECUTE order13172(${params.map(literal).join(',')})`, params: [] });
    await tx.executeRaw('DEALLOCATE order13172');
    return plan;
  });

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
    // Keep autovacuum off the tens of thousands of rows this file inserts:
    // the row-level-security test takes an ACCESS EXCLUSIVE lock with
    // ALTER TABLE facts, and Postgres reports a deadlock instead of waiting
    // when an autovacuum worker holds the table (runs 51695874451, 51696235576).
    if (backend === 'postgres') await engine.executeRaw('ALTER TABLE facts SET (autovacuum_enabled = off, toast.autovacuum_enabled = off)');
    const [col] = await engine.executeRaw<{ dims: number; type: string }>(`SELECT a.atttypmod AS dims, t.typname AS type FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = 'facts'::regclass AND a.attname = 'embedding'`);
    const dims = Number(col!.dims);
    configureGateway({ embedding_model: MODEL, embedding_dimensions: dims, env: { VOYAGE_API_KEY: 'test' } });
    query = Float32Array.from({ length: dims }, (_, i) => Math.sin(i + 1));
    for (const id of SOURCES) await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [id]);
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
      SELECT s, 'people/person-example-' || g, 'person', 'Person Example ' || g, 'body', CASE WHEN g = 7 THEN '{"visibility":"private"}'::jsonb ELSE '{}'::jsonb END
        FROM unnest($1::text[]) s CROSS JOIN generate_series(1, 300) g`, [[SCALE, RANKED]]);
    // The newest facts are ones a remote caller may not read: private rows, and world rows of the private page 7.
    // One fact in 100 reaches the trust floor a filtering caller reads at.
    const facts = (embedding: string) => `INSERT INTO facts (source_id, source_markdown_slug, entity_slug, visibility, fact, kind, source, trust_tier, valid_from, created_at, embedding, embedding_model, embedded_text_hash)
      SELECT $1, slug, slug, CASE WHEN g % 10 = 0 THEN 'private' ELSE 'world' END, fact, 'fact', 'notes', CASE WHEN g % 100 = 1 THEN 'operator_curated' ELSE 'agent_written' END, at, at, ${embedding}
        FROM (SELECT g, 'people/person-example-' || CASE WHEN g <= 5 THEN 7 ELSE 1 + g % 300 END AS slug, 'Quarterly roadmap milestone ' || g AS fact, now() - g * interval '1 minute' AS at
                FROM generate_series(1, $2::int) g) q`;
    const insertFacts = (embedding: string, params: unknown[]) => engine.transaction(async tx => {
      await tx.executeRaw(`SELECT set_config('gbrain.write_trust_backfill', 'on', true)`);
      await tx.executeRaw(facts(embedding), params);
    });
    await insertFacts('NULL, NULL, NULL', [SCALE, scaleFacts]);
    // The vector index is built once over the loaded facts: inserting them one by one into it takes minutes.
    const [hnsw] = await engine.executeRaw<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_facts_embedding_hnsw'`);
    await engine.executeRaw('DROP INDEX idx_facts_embedding_hnsw');
    try {
      await insertFacts(`(SELECT array_agg(sin(i * (1 + g / 400.0))) FROM generate_series(1, $3::int) i)::real[]::${col!.type}, $4, md5(fact)`, [RANKED, rankedFacts, dims, MODEL]);
    } finally {
      await engine.executeRaw(hnsw!.indexdef);
    }

    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter, deleted_at) VALUES
      ($1, 'notes/open', 'note', 'Open', 'body', '{}', NULL),
      ($1, 'notes/private', 'note', 'Private', 'body', '{"visibility":"private"}', NULL),
      ($1, 'notes/restricted', 'note', 'Restricted', 'body', '{"readable_by":["member:bob-example"]}', NULL),
      ($1, 'notes/deleted', 'note', 'Deleted', 'body', '{}', now()),
      ($1, 'notes/quarantined', 'note', 'Quarantined', 'body', $2::text::jsonb, NULL),
      ($1, 'notes/rederive', 'note', 'Rederive', 'body', '{}', NULL),
      ($1, 'memory/members/alice-example', 'note', 'Memory of alice-example', 'body', '{"readable_by":["member:alice-example"]}', NULL)`,
    [POLICY, JSON.stringify({ [QUARANTINE_KEY]: buildQuarantineMarker('junk_pattern', 'test-marker') })]);
    await engine.transaction(async tx => {
      await tx.executeRaw(`SELECT set_config('gbrain.write_trust_backfill', 'on', true)`);
      await tx.executeRaw(`INSERT INTO facts (source_id, source_markdown_slug, entity_slug, visibility, fact, kind, source, trust_tier, valid_from, created_at, embedding, embedding_model, embedded_text_hash)
      SELECT $1, slug, CASE WHEN slug IS NULL THEN NULL ELSE 'notes/open' END, vis, fact, 'fact', 'notes', tier, at, at,
             (SELECT array_agg(sin(i * (1 + n / 50.0))) FROM generate_series(1, $2::int) i)::real[]::${col!.type}, $3, md5(fact)
        FROM (SELECT row_number() OVER () AS n, slug, vis, tier, 'Quarterly roadmap milestone ' || COALESCE(slug, 'unfiled') || ' ' || vis || ' ' || tier || ' ' || copy AS fact,
                     now() - (row_number() OVER () / 3) * interval '1 hour' AS at
                FROM generate_series(1, 2) copy
               CROSS JOIN unnest(ARRAY['notes/open','notes/private','notes/restricted','notes/deleted','notes/quarantined','notes/rederive','memory/members/alice-example', NULL]) slug
               CROSS JOIN unnest(ARRAY['world','private']) vis CROSS JOIN unnest(ARRAY['operator_curated','agent_written']) tier) q`, [POLICY, dims, MODEL]);
    });
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
      SELECT source_id, visibility, '*', gbrain_fact_fingerprint(fact) FROM facts WHERE source_id = $1 AND fact LIKE '%notes/open world operator_curated 2'`, [POLICY]);
    await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) SELECT 'pages', id::text, source_id, 'page purge' FROM pages WHERE source_id = $1 AND slug = 'notes/rederive'`, [POLICY]);
    await engine.executeRaw(`INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families)
      SELECT 'facts', id::text, source_id, md5(fact), trust_tier, 1, 'flag', ARRAY['override'] FROM facts WHERE source_id = $1 AND fact LIKE '%unfiled world agent_written 1'`, [POLICY]);
    for (const t of ['sources', 'pages', 'facts']) await engine.executeRaw(`ANALYZE ${t}`);
  }, 240_000);

  afterAll(async () => {
    resetGateway();
    _resetHnswIterativeScanForTests();
    if (backend !== 'postgres') return void await engine?.disconnect();
    const { teardownDB } = await import('./e2e/helpers.ts');
    try {
      for (const t of ['write_gate_receipts', 'needs_rederive', 'fact_withdrawals', 'facts', 'pages']) await engine.executeRaw(`DELETE FROM ${t} WHERE source_id = ANY($1::text[])`, [SOURCES]);
      await engine.executeRaw('DELETE FROM sources WHERE id = ANY($1::text[])', [SOURCES]);
      await engine.executeRaw('ALTER TABLE facts RESET (autovacuum_enabled, toast.autovacuum_enabled)');
    } finally {
      await teardownDB();
    }
  });

  test('prompt hook, context_pack, delta and list-style recall: the time indexes serve the order and the policy stops at the limit', async () => {
    const start = { createdAt: since90d().toISOString(), id: null };
    const reads: Array<[string, string, (exec: never) => Promise<unknown>]> = [
      ['newest first, remote', 'idx_facts_since', e => listFactsSince(e, SCALE, since90d(), remoteOpts)],
      ['newest first, local', 'idx_facts_since', e => listFactsSince(e, SCALE, since90d(), localOpts)],
      ['by event time, remote', 'idx_facts_since_event_time', e => listFactsSince(e, SCALE, new Date(0), { ...remoteOpts, eventTime: true, includeUndated: true })],
      ['oldest first, remote', 'idx_facts_since', e => listFactsKeyset(e, SCALE, start, { ...remoteOpts, limit: 51 })],
      ['oldest first, local', 'idx_facts_since', e => listFactsKeyset(e, SCALE, start, { ...localOpts, limit: 51 })],
    ];
    for (const [label, index, read] of reads) {
      const statement = await statementOf(read);
      for (const [kind, plan] of [['first run', await planned(statement)], ['cached plan', await plannedGeneric(statement)]] as const) {
        expect(plan.checks, `${label}, ${kind}: policy checks`).toBeGreaterThan(0);
        expect(plan.checks, `${label}, ${kind}: policy checks`).toBeLessThanOrEqual(MAX_POLICY_CHECKS);
        if (backend === 'postgres') {
          expect(plan.indexes, `${label}, ${kind}: index`).toContain(index);
          expect(plan.buffers, `${label}, ${kind}: buffers`).toBeLessThan(20_000);
        }
      }
    }
  }, 120_000);

  test('query and recall: the word and cosine arms check the policy best fact first, on the vector index', async () => {
    const scope: FactPoolScope = { sourceIds: [RANKED], worldOnly: true, excludePrivate: true };
    for (const [label, cosineDepth, opts] of [['query', 10, {}], ['recall', 100, { hnswIterativeScan: 'relaxed_order', cosineForAll: true }]] as const) {
      const sent: Sent[] = [], planModes: unknown[] = [];
      const see = (s: Sent, on: BrainEngine) => {
        sent.push(s);
        return s.sql.includes('arm_distance') ? on.executeRaw<{ mode: string }>(`SELECT current_setting('plan_cache_mode') AS mode`).then(([r]) => { planModes.push(r!.mode); return undefined as never; }) : undefined;
      };
      await collectFactCandidates(watched(engine, see), QUESTION, scope, query, { depth: { ...DEPTH, cosine: cosineDepth }, resolvedEntity: null, ...opts });
      const arms = sent.filter(s => /FROM facts f/.test(s.sql) && /\bLIMIT\b/.test(s.sql));
      const word = arms.filter(s => s.sql.includes('ts_rank_cd')), cosine = arms.filter(s => !s.sql.includes('ts_rank_cd'));
      expect([word.length, cosine.length], label).toEqual([1, 1]);
      expect(planModes, `${label}: cosine arm plans for its own parameters`).toEqual(['force_custom_plan']);
      expect((await planned(word[0]!)).checks, `${label}: word arm`).toBeLessThanOrEqual(MAX_POLICY_CHECKS);
      const plan = await engine.transaction(async tx => {
        await tx.executeRaw(`SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true), set_config('plan_cache_mode', 'force_custom_plan', true)`);
        return explain(tx, cosine[0]!);
      });
      expect(plan.checks, `${label}: cosine arm`).toBeLessThanOrEqual(MAX_POLICY_CHECKS);
      if (backend === 'postgres') expect(plan.indexes, `${label}: cosine arm index`).toContain('idx_facts_embedding_hnsw');
    }
  }, 120_000);

  test('a caller with a trust floor has the policy checked on the facts at or above it only', async () => {
    const eligibility = { floor: 'operator_curated' as const };
    const start = { createdAt: since90d().toISOString(), id: null };
    for (const [caller, opts] of [['remote', remoteOpts], ['local', localOpts]] as const) {
      const reads: Array<[string, (exec: never) => Promise<unknown>]> = [
        ['newest first', e => listFactsSince(e, SCALE, since90d(), { ...opts, eligibility })],
        ['by event time', e => listFactsSince(e, SCALE, new Date(0), { ...opts, eligibility, eventTime: true, includeUndated: true })],
        ['oldest first', e => listFactsKeyset(e, SCALE, start, { ...opts, eligibility, limit: 51 })],
      ];
      for (const [label, read] of reads) {
        const statement = await statementOf(read);
        for (const [kind, plan] of [['first run', await planned(statement)], ['cached plan', await plannedGeneric(statement)]] as const) {
          expect(plan.checks, `${label}, ${caller}, ${kind}: policy checks`).toBeGreaterThan(0);
          expect(plan.checks, `${label}, ${caller}, ${kind}: policy checks`).toBeLessThanOrEqual(MAX_POLICY_CHECKS);
          if (backend === 'postgres') expect(plan.buffers, `${label}, ${caller}, ${kind}: buffers`).toBeLessThan(20_000);
        }
      }
    }
    const sent: Sent[] = [];
    const scope: FactPoolScope = { sourceIds: [RANKED], worldOnly: true, excludePrivate: true, minTrust: 'operator_curated' };
    const { candidates } = await collectFactCandidates(watched(engine, s => { sent.push(s); return undefined; }), QUESTION, scope, query, { depth: { ...DEPTH, cosine: 10 }, resolvedEntity: null });
    expect(candidates.length).toBeGreaterThan(0);
    const arms = sent.filter(s => /FROM facts f/.test(s.sql) && /\bLIMIT\b/.test(s.sql));
    expect(arms.some(s => s.sql.includes('ts_rank_cd')) && arms.some(s => !s.sql.includes('ts_rank_cd'))).toBe(true);
    for (const arm of arms) {
      const plan = await engine.transaction(async tx => {
        await tx.executeRaw(`SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true), set_config('plan_cache_mode', 'force_custom_plan', true)`);
        return explain(tx, arm);
      });
      const label = arm.sql.includes('ts_rank_cd') ? 'word arm' : 'cosine arm';
      expect(plan.checks, `${label}: policy checks`).toBeGreaterThan(0);
      expect(plan.checks, `${label}: policy checks`).toBeLessThanOrEqual(MAX_POLICY_CHECKS);
    }
  }, 120_000);

  test('every read returns exactly the facts the policy admits, for every kind of caller', async () => {
    const member = { identity: ['member:alice-example'], restricted: true };
    const callers: Array<[string, Partial<CallerAccess> | null]> = [
      ['trusted local', null],
      ['no identity', { identity: [], restricted: true }],
      ['member', member],
      ['member with a private-facts grant', { ...member, privateFactSources: [POLICY] }],
      ['member with a private-pages grant', { ...member, privateReadableSources: [POLICY], hidePrivate: false }],
      ['member lineage read', { ...member, lineage: true }],
      ['owner', { identity: ['member:owner-example'], restricted: true, owner: true, lineage: true, hidePrivate: false }],
    ];
    const floor = { floor: 'operator_curated' as const }, suppressed = { suppressFlagged: true };
    const policies: Array<[boolean, boolean, { floor?: 'operator_curated'; suppressFlagged?: boolean }]> = [
      [true, true, {}], [true, true, floor], [true, true, suppressed], [true, false, {}], [false, true, {}], [false, false, {}], [false, false, suppressed],
    ];
    const seen = new Map<string, Set<string>>();
    for (const [caller, access] of callers) for (const [worldOnly, excludePrivate, eligibility] of policies) {
      const label = `${caller} worldOnly=${worldOnly} excludePrivate=${excludePrivate} ${JSON.stringify(eligibility)}`;
      const compare = async () => {
        const admitted = (await engine.executeRaw<{ id: number | string; fact: string }>(`SELECT f.id, f.fact FROM facts f WHERE f.source_id = $1 AND f.expired_at IS NULL
          ${worldOnly ? `AND ${factVisibilitySql('f', ['world'])}` : ''} ${excludePrivate ? `AND ${privateProvenanceFilterUnderPolicy('f')}` : ''} AND ${projectionEligibleSql('facts', 'f', eligibility)}
          ORDER BY f.created_at DESC, f.id DESC`, [POLICY]));
        seen.set(label, new Set(admitted.map(r => r.fact)));
        const ids = admitted.map(r => Number(r.id));
        const opts: RecallFactReadOpts = { limit: 100, activeOnly: true, excludePrivate, eligibility, ...(worldOnly ? { visibility: ['world'] } : {}) };
        const idsOf = (rows: FactRow[]) => rows.map(r => Number(r.id));
        expect(idsOf(await engine.listFactsSince(POLICY, new Date(0), opts)), `${label}: newest first`).toEqual(ids);
        expect(idsOf(await engine.listFactsSince(POLICY, new Date(0), { ...opts, eventTime: true })), `${label}: event time`).toEqual(ids);
        expect(idsOf(await engine.listFactsSince(POLICY, new Date(0), { ...opts, limit: 3, offset: 2 })), `${label}: page`).toEqual(ids.slice(2, 5));
        expect(idsOf(await engine.listFactsKeyset(POLICY, null, opts)), `${label}: oldest first`).toEqual([...ids].reverse());
        const scope: FactPoolScope = { sourceIds: [POLICY], worldOnly, excludePrivate, minTrust: eligibility.floor, suppressFlagged: eligibility.suppressFlagged };
        const pool = async (question: string, vector: Float32Array | null, mode?: 'off') =>
          (await collectFactCandidates(engine, question, scope, vector, { depth: { keyword: 100, cosine: 100, entity: 1 }, resolvedEntity: null, ...(mode ? { hnswIterativeScan: mode } : {}) })).candidates.map(c => c.id).sort((a, b) => a - b);
        const sorted = [...ids].sort((a, b) => a - b);
        expect(await pool(QUESTION, null), `${label}: word arm`).toEqual(sorted);
        // `zzz` matches no fact, so the pool is the cosine arm's alone.
        for (const id of await pool('zzz', query)) expect(sorted, `${label}: cosine arm`).toContain(id);
        if (worldOnly || excludePrivate) expect(await pool('zzz', query), `${label}: cosine arm`).toEqual(sorted);
      };
      await withEngineScope(engine, () => access ? withCallerAccess(access, compare) : compare());
    }
    const facts = (label: string) => [...seen.get(label)!];
    const memberSees = facts('member worldOnly=true excludePrivate=true {}');
    expect(memberSees.filter(f => /private (operator_curated|agent_written)/.test(f) && !f.includes('memory/members/alice-example'))).toEqual([]);
    expect(memberSees.filter(f => /notes\/(private|restricted|deleted|quarantined|rederive) /.test(f))).toEqual([]);
    expect(memberSees.some(f => f.includes('memory/members/alice-example private'))).toBe(true);
    expect(memberSees).toContain('Quarterly roadmap milestone notes/open world operator_curated 1');
    expect(memberSees).not.toContain('Quarterly roadmap milestone notes/open world operator_curated 2');
    expect(facts('no identity worldOnly=true excludePrivate=true {}').some(f => f.includes('memory/members/'))).toBe(false);
    expect(facts('member worldOnly=true excludePrivate=true {"floor":"operator_curated"}').filter(f => f.includes('agent_written'))).toEqual([]);
    const flagged = 'Quarterly roadmap milestone unfiled world agent_written 1';
    expect(facts('trusted local worldOnly=false excludePrivate=false {}')).toContain(flagged);
    expect(facts('trusted local worldOnly=false excludePrivate=false {"suppressFlagged":true}')).not.toContain(flagged);
    expect(facts('trusted local worldOnly=false excludePrivate=false {}').filter(f => /notes\/(deleted|quarantined|rederive) /.test(f))).toEqual([]);
  }, 240_000);

  test('a full index walk returns admitted facts only, past nearer facts the caller may not read', async () => {
    // The query is the vector of fact 3, a world row of a private page.
    const nearHidden = Float32Array.from({ length: query.length }, (_, i) => Math.sin((i + 1) * (1 + 3 / 400)));
    const sent: string[] = [];
    const { candidates } = await collectFactCandidates(watched(engine, s => { sent.push(s.sql); return undefined; }), 'zzz', { sourceIds: [RANKED], worldOnly: true, excludePrivate: true }, nearHidden,
      { depth: { ...DEPTH, cosine: 10 }, resolvedEntity: null });
    const admitted = new Set((await engine.executeRaw<{ id: number | string }>(`SELECT f.id FROM facts f WHERE f.source_id = $1 AND f.expired_at IS NULL
      AND ${factVisibilitySql('f', ['world'])} AND ${privateProvenanceFilterUnderPolicy('f')} AND ${projectionEligibleSql('facts', 'f', {})}`, [RANKED])).map(r => Number(r.id)));
    expect(sent.filter(sql => sql.includes('arm_distance')).length).toBe(1);
    expect(sent.filter(sql => /ORDER BY f\.embedding <=>/.test(sql))).toEqual([]);
    expect(candidates.length).toBe(10);
    expect(candidates.filter(c => !admitted.has(Number(c.id)))).toEqual([]);
    const [hidden] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM facts WHERE source_id = $1 AND fact = 'Quarterly roadmap milestone 3'`, [RANKED]);
    expect(admitted.has(Number(hidden!.id))).toBe(false);
  }, 60_000);

  if (backend === 'postgres') test('a request that ends cancels the nearest-facts read it was waiting on', async () => {
    const request = new AbortController();
    let release!: () => void, locked!: (pid: number) => void;
    const released = new Promise<void>(r => { release = r; }), holding = new Promise<number>(r => { locked = r; });
    const blocker = engine.transaction(async tx => {
      await tx.executeRaw('LOCK TABLE facts IN ACCESS EXCLUSIVE MODE');
      locked(Number((await tx.executeRaw<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0]!.pid));
      await released;
    });
    const holder = await holding;
    try {
      // `the` holds no content term, so only the cosine arm reads facts.
      const read = withRequestSignal(request.signal, () => collectFactCandidates(engine, 'the', { sourceIds: [RANKED], worldOnly: true, excludePrivate: true }, query, { depth: DEPTH, resolvedEntity: null }))
        .then(() => 'returned', (error: Error) => error.name);
      const waiters = async () => (await engine.executeRaw<{ pid: number }>(`SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT f.id, f.fact%'`, [holder])).map(r => Number(r.pid));
      let waiting: number[] = [];
      for (let i = 0; i < 250 && !waiting.length; i++) { await Bun.sleep(20); waiting = await waiters(); }
      expect(waiting.length).toBe(1);
      request.abort();
      let left = waiting;
      for (let i = 0; i < 250 && left.length; i++) { await Bun.sleep(20); left = (await waiters()).filter(pid => waiting.includes(pid)); }
      expect(left).toEqual([]);
      expect(await read).toBe('AbortError');
    } finally {
      release();
      await blocker;
    }
    // A live request reads normally, inside a caller's own transaction too.
    const pool = (e: BrainEngine) => withRequestSignal(new AbortController().signal, () => collectFactCandidates(e, 'zzz', { sourceIds: [RANKED], worldOnly: true, excludePrivate: true }, query, { depth: DEPTH, resolvedEntity: null }));
    expect((await pool(engine)).candidates.length).toBe(DEPTH.cosine);
    expect((await engine.transaction(pool)).candidates.length).toBe(DEPTH.cosine);
  }, 30_000);

  test('a walk that ends short of its limit falls back to the statement that checks every fact', async () => {
    const scope: FactPoolScope = { sourceIds: [RANKED], worldOnly: true, excludePrivate: true };
    let walks = 0;
    const cut = watched(engine, s => (s.sql.includes('arm_distance') ? (walks++, []) : undefined));
    const { candidates } = await collectFactCandidates(cut, 'zzz', scope, query, { depth: DEPTH, resolvedEntity: null });
    expect(walks).toBe(1);
    expect(candidates.length).toBe(DEPTH.cosine);
    const off = await collectFactCandidates(watched(engine, s => { expect(s.sql).not.toContain('arm_distance'); return undefined; }), 'zzz', scope, query, { depth: DEPTH, resolvedEntity: null, hnswIterativeScan: 'off' });
    expect(off.candidates.length).toBe(DEPTH.cosine);
  }, 60_000);

  test('a read that includes expired facts, which the vector index leaves out, runs one statement', async () => {
    const sent: string[] = [];
    await collectFactCandidates(watched(engine, s => { sent.push(s.sql); return undefined; }), 'zzz', { sourceIds: [POLICY], worldOnly: true, excludePrivate: true }, query, { depth: { ...DEPTH, cosine: 100 }, resolvedEntity: null, filters: { includeExpired: true } });
    expect(sent.filter(sql => sql.includes('<=>') && /\bLIMIT\b/.test(sql) && !sql.includes('ts_rank_cd')).length).toBe(1);
  }, 60_000);

  test('a facts read decides no scan mode for the engine', async () => {
    _resetHnswIterativeScanForTests();
    await collectFactCandidates(engine, QUESTION, { sourceIds: [RANKED], worldOnly: true, excludePrivate: true }, query, { depth: DEPTH, resolvedEntity: null });
    expect(resolveHnswIterativeScan(engine, { search: { hnsw_iterative_scan: 'off' } })).toBe('off');
    _resetHnswIterativeScanForTests();
  }, 60_000);

  if (backend === 'postgres') test('row-level security still bounds every read for a NOBYPASSRLS role, and hidden policy tables fail closed', async () => {
    const role = 'order13172_reader';
    const reads = async (tx: BrainEngine) => {
      const scope: FactPoolScope = { sourceIds: [RANKED], worldOnly: true, excludePrivate: true };
      const opts: RecallFactReadOpts = { limit: 100, activeOnly: true, visibility: ['world'], excludePrivate: true };
      return {
        since: (await tx.listFactsSince(RANKED, new Date(0), opts)).map(r => r.fact),
        keyset: (await tx.listFactsKeyset(RANKED, null, opts)).map(r => r.fact),
        pool: (await collectFactCandidates(tx, QUESTION, scope, query, { depth: DEPTH, resolvedEntity: null })).candidates.map(c => c.fact),
      };
    };
    await engine.transaction(async tx => {
      await tx.executeRaw(`CREATE ROLE ${role} NOLOGIN NOBYPASSRLS`);
      await tx.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await tx.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`);
      for (const { t } of await tx.executeRaw<{ t: string }>(`SELECT quote_ident(relname) AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity`)) {
        if (t !== 'facts') await tx.executeRaw(`CREATE POLICY order13172_all ON ${t} FOR SELECT TO ${role} USING (true)`);
      }
      await tx.executeRaw('ALTER TABLE facts ENABLE ROW LEVEL SECURITY');
      await tx.executeRaw(`CREATE POLICY order13172_even ON facts FOR SELECT TO ${role} USING (id % 2 = 0)`);
      const even = new Set((await tx.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_id = $1 AND id % 2 = 0', [RANKED])).map(r => r.fact));
      await tx.executeRaw(`SET LOCAL ROLE ${role}`);
      for (const [read, facts] of Object.entries(await reads(tx))) {
        expect(facts.length, read).toBeGreaterThan(0);
        expect(facts.filter(f => !even.has(f)), read).toEqual([]);
      }
      await tx.executeRaw('RESET ROLE');
      await tx.executeRaw('ALTER TABLE needs_rederive ENABLE ROW LEVEL SECURITY');
      await tx.executeRaw(`DROP POLICY IF EXISTS order13172_all ON needs_rederive`);
      await tx.executeRaw(`SET LOCAL ROLE ${role}`);
      expect(await reads(tx)).toEqual({ since: [], keyset: [], pool: [] });
      throw new Error('__ROLLBACK__');
    }).catch((error: unknown) => {
      if (!(error instanceof Error) || error.message !== '__ROLLBACK__') throw error;
    });
  }, 120_000);
});
