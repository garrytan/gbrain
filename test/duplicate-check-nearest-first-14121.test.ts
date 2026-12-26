/**
 * #14121 (reported by @PropFunderBrett, measured again by @andreineacsu): the duplicate check of a save orders the entity's
 * facts first and applies the read policy to them in that order, until it has its k candidates. With the policy in the same
 * WHERE it ran on every fact of the entity, and saving to an entity with 11,000 facts took over 15 s or failed.
 *
 * Pinned on both engines: each arm returns the same facts in the same order as the policy applied to every fact in one flat
 * WHERE (the statement it replaced), a save decides the same for every kind of caller, and the policy stops at the limit.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine, FactRow } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { onOwnedMemoryPageSql } from '../src/core/access/member-facts.ts';
import { projectionEligibleSql } from '../src/core/eligibility/sql.ts';
import { findCandidateDuplicates } from '../src/core/engine-sql/facts.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { decideSingleFact, type SingleFactIntent } from '../src/core/facts/single-prepare.ts';
import { AUDIT_ROW_SOURCES } from '../src/core/facts/audit-sources.ts';
import { SUPERSESSION_THRESHOLDS_KEY } from '../src/core/facts/supersession-threshold.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { noteSchemaVersion } from '../src/core/migrate-pending.ts';
import { buildQuarantineMarker, QUARANTINE_KEY } from '../src/core/quarantine.ts';
import { withCallerAccess, type CallerAccess } from '../src/core/search/private-visibility.ts';
import { testBackends } from './helpers/test-backends.ts';

const MODEL = 'voyage:voyage-4';
/** One entity with facts of every kind the read policy decides about. */
const POLICY = 'dup14121-policy';
/** One entity with many facts. */
const SCALE = 'dup14121-scale';
const SOURCES = [POLICY, SCALE];
const ENTITY = 'people/alice-example';
const CLAIM = 'Quarterly roadmap milestone moved to week seven';
const PAGES = [ENTITY, 'notes/open', 'notes/private', 'notes/restricted', 'notes/deleted', 'notes/quarantined', 'notes/rederive', 'memory/members/alice-example', 'memory/scope', null];
/** Policy checks allowed for five candidates; the defect checks every fact of the entity. */
const MAX_POLICY_CHECKS = 40;

type Opts = NonNullable<Parameters<BrainEngine['findCandidateDuplicates']>[3]>;
interface PlanNode { 'Relation Name'?: string; 'Actual Loops'?: number; Plans?: PlanNode[] }
const nodesOf = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodesOf)];

for (const backend of testBackends()) describe(`the duplicate check applies the read policy nearest fact first #14121 (${backend})`, () => {
  let engine: BrainEngine;
  let dims = 0;
  const scaleFacts = backend === 'postgres' ? 6_000 : 1_500;
  /** The vector of the claim: the policy facts lie at growing distances from it, by their number. */
  const vector = (n: number) => Float32Array.from({ length: dims }, (_, i) => Math.sin((i + 1) * (1 + n / 100000)));

  /** The candidates as the statements before #14121 read them: every condition, the policy included, in one WHERE. */
  async function flat(on: BrainEngine, sourceId: string, entitySlug: string, factText: string, opts: Opts = {}): Promise<number[]> {
    const params: unknown[] = [sourceId, entitySlug];
    const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const where = [`f.source_id = $1 AND f.entity_slug = $2 AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())`, projectionEligibleSql('facts', 'f', undefined)];
    if (opts.embedding) where.push(`f.embedding IS NOT NULL AND f.embedding_model = ${bind(opts.embeddingModel)} AND f.embedded_text_hash = md5(f.fact) AND vector_dims(f.embedding) = ${opts.embedding.length}`);
    if (opts.embedding || opts.arm === 'keyword') where.push(`f.source != ALL(${bind([...AUDIT_ROW_SOURCES])}::text[])`);
    if (opts.attributedTo) where.push(`(f.attributed_to IS NULL OR f.attributed_to = ${bind(opts.attributedTo)})`);
    if (opts.onlyPage) where.push(`f.source_markdown_slug = ${bind(opts.onlyPage)}`);
    else if (opts.excludeMemberPages) where.push(`NOT ${onOwnedMemoryPageSql('f')}`);
    let from = 'facts f', order = 'f.created_at DESC, f.id DESC';
    if (opts.arm === 'keyword') {
      from = `facts f, (SELECT NULLIF(replace(plainto_tsquery('english', ${bind(factText)})::text, ' & ', ' | '), '')::tsquery AS q) q`;
      where.push(`to_tsvector('english', f.fact) @@ q.q`);
      order = `ts_rank_cd(to_tsvector('english', f.fact), q.q) DESC, ${order}`;
    } else if (opts.embedding) order = `f.embedding <=> ${bind(`[${opts.embedding.join(',')}]`)}::text::vector`;
    const rows = await on.executeRaw<{ id: number | string }>(`WITH candidates AS MATERIALIZED (SELECT f.id FROM ${from} WHERE ${where.join(' AND ')} ORDER BY ${order}) SELECT id FROM candidates LIMIT ${opts.k ?? 5}`, params);
    return rows.map(r => Number(r.id));
  }
  const ids = (rows: FactRow[]) => rows.map(r => Number(r.id));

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
    const [col] = await engine.executeRaw<{ type: string }>(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'facts'::regclass AND attname = 'embedding'`);
    dims = Number(/\((\d+)\)/.exec(col!.type)![1]);
    await engine.setConfig(SUPERSESSION_THRESHOLDS_KEY, JSON.stringify({ [`${MODEL}@${dims}`]: 0.95 }));
    for (const s of SOURCES) await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [s]);
    const marker = JSON.stringify({ [QUARANTINE_KEY]: buildQuarantineMarker('junk_pattern', 'test-marker') });
    for (const s of SOURCES) await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter, deleted_at) VALUES
      ($1, '${ENTITY}', 'person', 'Alice Example', 'body', '{}', NULL),
      ($1, 'notes/open', 'note', 'Open', 'body', '{}', NULL),
      ($1, 'notes/private', 'note', 'Private', 'body', '{"visibility":"private"}', NULL),
      ($1, 'notes/restricted', 'note', 'Restricted', 'body', '{"readable_by":["member:bob-example"]}', NULL),
      ($1, 'notes/deleted', 'note', 'Deleted', 'body', '{}', now()),
      ($1, 'notes/quarantined', 'note', 'Quarantined', 'body', $2::text::jsonb, NULL),
      ($1, 'notes/rederive', 'note', 'Rederive', 'body', '{}', NULL),
      ($1, 'memory/scope', 'note', 'Scope', 'body', '{}', NULL),
      ($1, 'memory/members/alice-example', 'note', 'Memory of alice-example', 'body', '{"readable_by":["member:alice-example"]}', NULL)`, [s, marker]);
    // The hidden kinds come first in each round, so facts nobody may use are the nearest and the newest ones.
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, visibility, fact, kind, source, attributed_to, valid_from, valid_until, created_at, embedding, embedding_model, embedded_text_hash)
      SELECT $1, $2, slug, vis, fact, 'fact', CASE WHEN n % 11 = 0 THEN $5 ELSE 'notes' END, CASE WHEN n % 5 = 0 THEN 'assistant' WHEN n % 5 = 1 THEN 'user' END, now(), CASE WHEN n % 13 = 0 THEN now() - interval '1 day' END,
             now() - n * interval '1 minute', (SELECT array_agg(sin(i * (1 + n / 100000.0))) FROM generate_series(1, $3::int) i)::real[]::${col!.type}, $4, CASE WHEN n % 17 = 0 THEN 'stale' ELSE md5(fact) END
        FROM (SELECT row_number() OVER (ORDER BY copy, page DESC, vis) AS n, slug, vis, 'Quarterly roadmap milestone ' || COALESCE(slug, 'unfiled') || ' ' || vis || ' ' || copy AS fact
                FROM generate_series(1, 6) copy CROSS JOIN unnest($6::text[]) WITH ORDINALITY AS p(slug, page) CROSS JOIN unnest(ARRAY['world','private']) vis) q`,
    [POLICY, ENTITY, dims, MODEL, AUDIT_ROW_SOURCES[0], PAGES]);
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, visibility, fact, kind, source, valid_from, created_at, embedding, embedding_model, embedded_text_hash)
      SELECT $1, $2, $2, 'private', fact, 'fact', 'notes', now(), now() - n * interval '1 minute', (SELECT array_agg(sin(i * (1 + n / 100000.0))) FROM generate_series(1, $3::int) i)::real[]::${col!.type}, $4, md5(fact)
        FROM (SELECT n, 'Quarterly roadmap milestone number ' || n AS fact FROM generate_series(1, $5::int) n) q`, [SCALE, ENTITY, dims, MODEL, scaleFacts]);
    // Forgotten claims whose rows stayed active, and pages and facts that wait to be derived again.
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
      SELECT source_id, visibility, CASE WHEN id % 2 = 0 THEN '*' ELSE entity_slug END, gbrain_fact_fingerprint(fact) FROM facts
       WHERE source_id = $1 AND (fact LIKE '%notes/open % 1' OR fact LIKE '%${ENTITY} % 2') OR source_id = $2 AND fact ~ 'number [1-7]$' ON CONFLICT DO NOTHING`, [POLICY, SCALE]);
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
      await engine.unsetConfig(SUPERSESSION_THRESHOLDS_KEY);
    } finally {
      await teardownDB();
    }
  });

  const arms = (): Array<[string, Opts]> => [
    ['nearest', { embedding: vector(0), embeddingModel: MODEL }], ['by words', { arm: 'keyword' }], ['by words, comparable', { arm: 'keyword', embedding: vector(0), embeddingModel: MODEL }], ['newest', {}],
  ];
  const scopes: Array<[string, Opts]> = [
    ['every page', {}], ['no member page', { excludeMemberPages: true }], ['one speaker', { attributedTo: 'user' }],
    ...PAGES.filter(p => p !== null).map((onlyPage): [string, Opts] => [`only ${onlyPage}`, { onlyPage }]),
  ];

  test('every arm returns the facts the policy admits, in the same order as before', async () => {
    const found = new Set<number>();
    let empty = 0;
    for (const [arm, armOpts] of arms()) for (const [scope, scopeOpts] of scopes) for (const k of [1, 5, 20]) {
      const opts = { ...armOpts, ...scopeOpts, k };
      const got = ids(await engine.findCandidateDuplicates(POLICY, ENTITY, CLAIM, opts));
      expect(got, `${arm}, ${scope}, k=${k}`).toEqual(await flat(engine, POLICY, ENTITY, CLAIM, opts));
      if (!got.length) empty++;
      for (const id of got) found.add(id);
    }
    const facts = (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE id = ANY($1::bigint[])', [[...found]])).map(r => r.fact);
    expect(facts.some(f => f.includes('notes/private private'))).toBe(true);
    expect(facts.some(f => f.includes('memory/members/alice-example'))).toBe(true);
    expect(facts.filter(f => /notes\/(deleted|quarantined|rederive) /.test(f) || /notes\/open .* [13]$/.test(f) || /people\/alice-example .* 2$/.test(f))).toEqual([]);
    expect(empty).toBeGreaterThan(0);
  }, 240_000);

  test('a save decides the same for the owner, a member and a remote reader with and without private access', async () => {
    const before = new Proxy(engine, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'findCandidateDuplicates') return async (s: string, e: string, f: string, o: Opts) => {
          const [order, rows] = [await flat(target, s, e, f, o), await target.findCandidateDuplicates(s, e, f, { ...o, k: 20 })];
          return order.map(id => rows.find(r => Number(r.id) === id)!);
        };
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const member = { identity: ['member:alice-example'], restricted: true };
    const callers: Array<[string, Partial<CallerAccess> | null, boolean]> = [
      ['trusted local', null, false],
      ['remote, no private access', { identity: [], restricted: true }, true],
      ['remote member', member, true],
      ['remote with private access', { ...member, privateFactSources: [POLICY], privateReadableSources: [POLICY], hidePrivate: false }, true],
      ['owner', { identity: ['member:owner-example'], restricted: true, owner: true, lineage: true, hidePrivate: false }, false],
    ];
    const outcomes = new Set<string>();
    for (const [caller, access, excludePrivate] of callers) for (const visibility of ['world', 'private'] as const) for (const page of [undefined, ENTITY, 'notes/private', 'notes/deleted', 'memory/members/alice-example']) for (const n of [0, 20, 60, 5000]) {
      const intent = { fact: CLAIM, kind: 'fact', visibility, entity_slug: ENTITY, page_slug: page, attributed_to: null, slot: null } as unknown as SingleFactIntent;
      const decide = async () => {
        const [now, was] = [await decideSingleFact(engine, POLICY, intent, vector(n), MODEL, null, { excludePrivate }), await decideSingleFact(before, POLICY, intent, vector(n), MODEL, null, { excludePrivate })];
        expect([now.status, now.candidate?.id], `${caller}, ${visibility}, ${page ?? 'any page'}, vector ${n}`).toEqual([was.status, was.candidate?.id]);
        outcomes.add(now.status);
      };
      await withEngineScope(engine, () => access ? withCallerAccess(access, decide) : decide());
    }
    expect([...outcomes].sort()).toEqual(['inserted', 'superseded']);
  }, 240_000);

  test('the policy is checked on the nearest facts only, past those it hides', async () => {
    for (const [arm, armOpts] of arms()) for (const mode of ['force_custom_plan', 'force_generic_plan']) {
      let sent: { text: string; params: unknown[] } | undefined;
      await findCandidateDuplicates({ run: async (f: Parameters<typeof renderFragment>[0]) => { sent = renderFragment(f); return { rows: [] }; } } as never, SCALE, ENTITY, CLAIM, { ...armOpts, k: 5 });
      const plan = await engine.transaction(async tx => {
        await tx.executeRaw(`SELECT set_config('plan_cache_mode', $1, true), set_config('jit', 'off', true)`, [mode]);
        const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sent!.text}`, sent!.params);
        const raw = row!['QUERY PLAN'];
        return ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan;
      });
      const checks = Math.max(0, ...nodesOf(plan).filter(n => n['Relation Name'] === 'pages').map(n => n['Actual Loops'] ?? 0));
      expect(checks, `${arm}, ${mode}`).toBeGreaterThanOrEqual(5);
      expect(checks, `${arm}, ${mode}`).toBeLessThanOrEqual(MAX_POLICY_CHECKS);
    }
  }, 120_000);
});
