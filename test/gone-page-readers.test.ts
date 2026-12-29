/**
 * Which facts keep the readers of a page that goes for good, and what finding them costs.
 *
 * 1. Protects: deleting a page stays quick on a brain with many facts, also when the database has no statistics about its tables,
 *    and it narrows exactly the facts the rule names: every fact the page judges, whichever way the fact names it, except one
 *    whose claim was taken back. What another connection saves meanwhile widens no such fact and ends none.
 * 2. Fails when: the rows the statements go through grow with the facts times the judged facts or the records, a fact the rule
 *    names keeps or gets a wider label, another fact changes or ends, an input is not recorded, or a database setting stays changed.
 * 3. Real seams: PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { withdrawnFactHiddenSql } from '../src/core/eligibility/sql.ts';
import { isRenamedKeySql, NAME_KEY_PAGE_DIRS, nameKeyPagesSql } from '../src/core/entities/basename-dirs.ts';
import { keepFactReadersWithoutPages, openToEveryReaderSql } from '../src/core/facts/gone-page-readers.ts';
import { factProvenanceSlugSql } from '../src/core/facts/provenance-slug-sql.ts';
import { writtenUnderAnotherPageSql } from '../src/core/facts/rename-records-sql.ts';
import { unbackedEntitySql, withdrawalCoversRowSql } from '../src/core/facts/withdrawal-schema.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

type Tx = Pick<BrainEngine, 'executeRaw'>;
type Row = Record<string, unknown>;
const ROLLED_BACK = new Error('rolled back');
/** Runs `work` in a transaction that leaves nothing behind. */
const discarded = async (engine: BrainEngine, work: (tx: Tx) => Promise<void>) => {
  await engine.transaction(async tx => { await work(tx); throw ROLLED_BACK; }).catch(error => { if (error !== ROLLED_BACK) throw error; });
};

interface PlanNode { 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; 'Rows Removed by Join Filter'?: number; 'Rows Removed by Index Recheck'?: number; Plans?: PlanNode[] }
const rowsOf = (node: PlanNode): number => node['Actual Loops'] * (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Join Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0))
  + (node.Plans ?? []).reduce((sum, child) => sum + rowsOf(child), 0);
/** `tx`, adding up the rows that every step of every statement goes through, those a join or filter looks at and drops included. */
const counting = (tx: Tx) => {
  const seen = { rows: 0 };
  const executeRaw = async (sql: string, params?: unknown[]) => {
    await tx.executeRaw('SAVEPOINT counted');
    const [plan] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${sql}`, params);
    await tx.executeRaw('ROLLBACK TO SAVEPOINT counted');
    const read = plan!['QUERY PLAN'], [root] = (typeof read === 'string' ? JSON.parse(read) : read) as { Plan: PlanNode }[];
    seen.rows += rowsOf(root!.Plan);
    return tx.executeRaw(sql, params);
  };
  return { seen, tx: { executeRaw } as Tx };
};

const FACTS = 6000, RECORDS = 1500, ON_PAGE = 400;
/** A source with many facts and records, and a private page that `ON_PAGE` of the facts came from. No statistics are gathered. */
const manyFacts = async (tx: Tx) => {
  await tx.executeRaw("INSERT INTO sources (id, name) VALUES ('large', 'large')");
  await tx.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter) SELECT 'large', 'notes/n' || n, 'note', 'n', 'x', '{}' FROM generate_series(1, 300) n");
  const [page] = await tx.executeRaw<{ id: number }>("INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter) VALUES ('large', 'notes/closed', 'note', 'n', 'x', '{\"visibility\":\"private\"}') RETURNING id");
  await tx.executeRaw(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, visibility, source, source_session)
    SELECT 'large', 'notes/n' || (n % 300), CASE WHEN n % 3 = 0 THEN 'notes/n' || (n % 300) END, 'made up claim ' || n, 'world', 'mcp:put_page', 'put_page:' || CASE WHEN n <= ${ON_PAGE} THEN 'notes/closed' ELSE 'notes/n' || (n % 300) END
    FROM generate_series(1, ${FACTS}) n`);
  for (const table of ['fact_withdrawals', 'fact_purges']) await tx.executeRaw(`INSERT INTO ${table} (source_id, visibility, subject, fact_hash) SELECT 'large', 'private', 'notes/n' || (n % 300), gbrain_fact_fingerprint('another claim ' || n) FROM generate_series(1, ${RECORDS}) n`);
  await tx.executeRaw("INSERT INTO slug_rename_history (source_id, old_slug, new_slug) SELECT 'large', 'notes/old' || n, 'notes/n' || (n % 300) FROM generate_series(1, 1000) n");
  return Number(page!.id);
};

/** The rule as one statement over every pair of page and fact: the facts that change (`narrowed`), and each judged fact with its page. It is slow, and so easy to read. */
const nameKey = (slug: string) => `(CASE WHEN split_part(${slug}, '/', 1) = ANY(ARRAY[${NAME_KEY_PAGE_DIRS.map(dir => `'${dir}'`).join(',')}]) AND split_part(${slug}, '/', 3) = '' THEN split_part(${slug}, '/', 2) END)`;
const STILL_BARE = `COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages b WHERE b.source_id = f.source_id AND b.slug = f.entity_slug AND b.deleted_at IS NULL AND b.id <> ALL($1::bigint[])), false)`;
const RULE = `WITH gone AS MATERIALIZED (SELECT p.id, p.source_id, p.slug FROM pages p WHERE p.id = ANY($1::bigint[]) AND NOT ${openToEveryReaderSql('p')}),
  judged AS MATERIALIZED (SELECT f.id AS fact, p.id AS page FROM gone p JOIN facts f ON
      EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.derived_table = 'facts' AND d.derived_id = f.id::text AND d.input_table = 'pages' AND d.input_id IN (p.id::text, p.source_id || ':' || p.slug))
      OR f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR f.entity_slug IN (p.slug, ${nameKey('p.slug')}) OR ${factProvenanceSlugSql('f')} = p.slug
        OR (${isRenamedKeySql('f.entity_slug')} AND p.slug = ANY(${nameKeyPagesSql('f.entity_slug')}))
        OR EXISTS (SELECT 1 FROM (SELECT a.alias_slug FROM slug_aliases a WHERE a.source_id = p.source_id AND a.canonical_slug = p.slug
            UNION SELECT r.old_slug FROM slug_rename_history r WHERE r.source_id = p.source_id AND r.new_slug = p.slug) earlier(name) WHERE ${factProvenanceSlugSql('f')} = earlier.name AND NOT ${writtenUnderAnotherPageSql('earlier.name')}))),
  narrowed AS (SELECT f.id FROM facts f WHERE f.id IN (SELECT fact FROM judged) AND f.visibility = 'world' AND ${withdrawnFactHiddenSql('f')}
    AND NOT EXISTS (SELECT 1 FROM fact_purges p WHERE p.source_id = f.source_id AND p.fact_hash = gbrain_fact_fingerprint(f.fact) AND p.visibility = 'private' AND (p.subject = '*' OR p.subject = f.entity_slug OR ${unbackedEntitySql('f')}))
    AND NOT (f.expired_at IS NULL AND EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = 'private' AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact)) AND ${withdrawalCoversRowSql('w', 'f', STILL_BARE)})))
  SELECT (SELECT array_agg(id::text ORDER BY id) FROM narrowed) AS narrowed, (SELECT array_agg(DISTINCT fact || ' from ' || page) FROM judged) AS judged`;

const dice = (seed: number) => {
  let state = seed;
  const roll = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
  return { chance: (p: number) => roll() < p, below: (n: number) => Math.floor(roll() * n), pick: <T>(from: readonly T[]): T => from[Math.floor(roll() * from.length)]! };
};
const SLUGS = ['people/alice-example', 'people/bob', 'products/c', 'products/c-plus', 'notes/plan', 'notes/plan.md', 'companies/acme-example', 'alice-example', 'c', 'people/claude-guide', 'claude-guide', 'people/alice-example/deep', 'notes/x'];
const NAMES = [...SLUGS, 'bob', 'c--plus--plus', 'c--sharp', 'claude-guide.md', 'plan.md', 'acme-example', 'nobody', null];
const SOURCES = ['made-a', 'made-b'];
/** Made-up pages, renames, facts, inputs and records whose names meet in every way the rule knows. */
const madeUp = async (tx: Tx, { chance, below, pick }: ReturnType<typeof dice>) => {
  const day = () => new Date(Date.UTC(2026, 0, 1 + below(12))).toISOString(), claim = () => `made up claim ${below(40)}`;
  for (const id of SOURCES) await tx.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
  const pages: { id: number; key: string }[] = [], facts: { id: string; source: string }[] = [];
  for (const source of SOURCES) for (const slug of SLUGS) if (chance(0.7)) {
    const [row] = await tx.executeRaw<{ id: number }>('INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter, created_at, deleted_at) VALUES ($1, $2, $3, $2, $4, $5::text::jsonb, $6, $7) RETURNING id',
      [source, slug, pick(['note', 'person', 'concept']), 'x', JSON.stringify(chance(0.6) ? { visibility: 'private' } : {}), day(), chance(0.3) ? day() : null]);
    pages.push({ id: Number(row!.id), key: `${source}:${slug}` });
  }
  for (let i = 0; i < 25; i++) {
    const old = pick(SLUGS), now = pick(SLUGS);
    if (old !== now) await tx.executeRaw(chance(0.5) ? "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes, created_at) VALUES ($1, $2, $3, 'rename', $4) ON CONFLICT DO NOTHING"
      : 'INSERT INTO slug_rename_history (source_id, old_slug, new_slug, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [pick(SOURCES), old, now, day()]);
  }
  for (let i = 0; i < 160; i++) {
    const source = pick(SOURCES), from = pick(SLUGS), origin = below(4);
    const [row] = await tx.executeRaw<{ id: string }>( // gbrain-allow-direct-insert: made-up facts whose columns name pages in every way the rule reads
      'INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, visibility, source, source_session, context, created_at, expired_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id::text AS id',
      [source, pick(NAMES), chance(0.3) ? pick(SLUGS) : null, claim(), chance(0.8) ? 'world' : 'private', pick(['mcp:put_page', 'sync:import', 'cli']), origin === 0 ? `put_page:${from}` : origin === 1 ? `sync:${from}.md` : null, origin === 2 ? `${from} — line` : null, day(), chance(0.2) ? day() : null]);
    facts.push({ id: row!.id, source });
  }
  for (let i = 0; i < 60; i++) {
    const fact = pick(facts), page = pick(pages);
    await tx.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', $2, $3) ON CONFLICT DO NOTHING", [chance(0.05) ? 'no-number' : fact.id, chance(0.5) ? String(page.id) : page.key, fact.source]);
  }
  for (let i = 0; i < 16; i++) await tx.executeRaw(`INSERT INTO ${pick(['fact_withdrawals', 'fact_purges'])} (source_id, visibility, subject, fact_hash) VALUES ($1, $2, $3, gbrain_fact_fingerprint($4)) ON CONFLICT DO NOTHING`,
    [pick(SOURCES), pick(['private', 'world']), chance(0.3) ? '*' : pick(NAMES) ?? '*', claim()]);
  return pages.map(page => page.id);
};

for (const backend of testBackends()) describe(`facts of a page that goes for good (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>, databaseUrl = '';
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close, databaseUrl } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({ engine: 'pglite' } as never); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
  }, 240_000);
  afterAll(async () => { await close?.(); });

  test('finding them goes through each fact and record a few times, not once per judged fact, without table statistics', () => discarded(engine, async tx => {
    const page = await manyFacts(tx), { tx: counted, seen } = counting(tx);
    expect(await keepFactReadersWithoutPages(counted, { ids: [page] })).toBe(true);
    const [left] = await tx.executeRaw<{ narrowed: number }>("SELECT count(*)::int AS narrowed FROM facts WHERE source_id = 'large' AND visibility = 'private'");
    expect(left!.narrowed).toBe(ON_PAGE);
    expect(seen.rows).toBeLessThan(15 * (FACTS + 2 * RECORDS));
  }), 120_000);

  test('it leaves the same facts and inputs as the rule read one page and fact at a time, on made-up brains', async () => {
    let narrowed = 0, judged = 0;
    for (let seed = 1; seed <= 12; seed++) await discarded(engine, async tx => {
      const random = dice(seed * 7919), pages = await madeUp(tx, random);
      const facts = async () => new Map((await tx.executeRaw<Row>('SELECT id::text AS id, visibility, expired_at FROM facts ORDER BY id')).map(row => [row.id as string, JSON.stringify([row.visibility, row.expired_at])]));
      const settings = async () => (await tx.executeRaw<Row>("SELECT current_setting('jit') AS jit, current_setting('plan_cache_mode') AS plans, COALESCE(current_setting('gbrain.write_sources', true), '') AS sources"))[0];
      const before = await facts(), held = await settings();
      for (let call = 0; call < 4; call++) {
        const ids = [...new Set(Array.from({ length: random.pick([1, 1, 3, 12]) }, () => random.pick(pages)))];
        await tx.executeRaw('SAVEPOINT called');
        await tx.executeRaw('SET LOCAL jit = off'); // compiling the rule takes seconds, running it none
        const [rule] = await tx.executeRaw<{ narrowed: string[] | null; judged: string[] | null }>(RULE, [ids]);
        await tx.executeRaw('ROLLBACK TO SAVEPOINT called');
        await keepFactReadersWithoutPages(tx, { ids });
        const after = await facts(), changed = [...after].filter(([id, row]) => before.get(id) !== row).map(([id]) => id);
        expect(changed).toEqual(rule!.narrowed ?? []);
        const [recorded] = await tx.executeRaw<{ missing: string[] | null }>(`SELECT array_agg(pair) AS missing FROM unnest($1::text[]) AS pair
          WHERE NOT EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.derived_table = 'facts' AND d.derived_id = split_part(pair, ' from ', 1) AND d.input_table = 'pages' AND d.input_id = split_part(pair, ' from ', 2))`, [rule!.judged ?? []]);
        expect(recorded!.missing).toBeNull();
        expect(await settings()).toEqual(held!);
        await tx.executeRaw('ROLLBACK TO SAVEPOINT called');
        narrowed += changed.length; judged += rule!.judged?.length ?? 0;
      }
    });
    expect(narrowed).toBeGreaterThan(200);
    expect(judged).toBeGreaterThan(narrowed);
  }, 240_000);

  if (backend === 'postgres') describe('while another connection saves', () => {
    let other: PostgresEngine;
    beforeAll(async () => { other = new PostgresEngine(); await other.connect({ database_url: databaseUrl, poolSize: 1 } as never); }, 60_000);
    afterAll(async () => { await other?.disconnect(); });
    /** A source with a private page, and a `world` fact that came from it and is about the bare name of the live page `alice-example`. */
    const scene = async () => {
      const source = `meanwhile-${crypto.randomUUID().slice(0, 8)}`;
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [source]);
      const page = async (slug: string, visibility: string) => Number((await engine.executeRaw<{ id: number }>("INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter) VALUES ($1, $2, 'note', $2, 'x', jsonb_build_object('visibility', $3::text)) RETURNING id", [source, slug, visibility]))[0]!.id);
      const fact = async (by: BrainEngine, claim: string, visibility: string) => (await by.executeRaw<{ id: string }>( // gbrain-allow-direct-insert: a fact another connection saves at a chosen moment
        "INSERT INTO facts (source_id, entity_slug, fact, visibility, source, source_session) VALUES ($1, 'alice-example', $2, $3, 'mcp:put_page', 'put_page:notes/closed') RETURNING id::text AS id", [source, claim, visibility]))[0]!.id;
      const read = async (id: string) => (await engine.executeRaw<{ visibility: string; active: boolean }>('SELECT visibility, expired_at IS NULL AS active FROM facts WHERE id = $1::bigint', [id]))[0];
      const closed = await page('notes/closed', 'private');
      return { source, closed, about: await page('alice-example', 'world'), first: await fact(engine, 'the first claim', 'world'), fact, read };
    };
    /** Deletes page `id` for good, with `meanwhile` run once just before the first statement that matches `at`. */
    const deletePage = (id: number, at: RegExp, meanwhile: () => Promise<void>) => engine.transaction(async tx => {
      let due = true;
      await keepFactReadersWithoutPages({ executeRaw: async (sql: string, params?: unknown[]) => { if (due && at.test(sql)) { due = false; await meanwhile(); } return tx.executeRaw(sql, params); } } as Tx, { ids: [id] });
      expect(due).toBe(false);
      await tx.executeRaw('DELETE FROM pages WHERE id = $1', [id]);
    });

    test('a fact saved while the others are being locked cannot be opened to everyone behind the delete', async () => {
      const again = await scene();
      let late = '';
      await engine.transaction(async tx => {
        let step = 0;
        await keepFactReadersWithoutPages({ executeRaw: async (sql: string, params?: unknown[]) => {
          if (step === 0 && /FOR UPDATE OF f/.test(sql)) { step = 1; late = await again.fact(other, 'a claim saved late', 'private'); }
          else if (step === 1 && /INSERT INTO derivation_inputs/.test(sql)) { step = 2; expect(await other.executeRaw(`WITH soon AS MATERIALIZED (SELECT set_config('lock_timeout', '500ms', false)) UPDATE facts SET visibility = 'world' FROM soon WHERE id = $1::bigint`, [late]).then(() => 'opened', (error: { code?: string }) => error.code)).toBe('55P03'); }
          return tx.executeRaw(sql, params);
        } } as Tx, { ids: [again.closed] });
        expect(step).toBe(2);
        await tx.executeRaw('DELETE FROM pages WHERE id = $1', [again.closed]);
      });
      expect(await again.read(late)).toEqual({ visibility: 'private', active: true });
    }, 60_000);

    test('a page deleted just before the facts change ends none of them', async () => {
      const { source, closed, about, first, read } = await scene();
      await engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', 'people/other', gbrain_fact_fingerprint('the first claim'))", [source]);
      await deletePage(closed, /UPDATE facts SET/, async () => { await other.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [about]); });
      expect(await read(first)).toEqual({ visibility: 'world', active: true });
    }, 60_000);
  });
});
