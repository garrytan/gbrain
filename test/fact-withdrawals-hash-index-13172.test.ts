/**
 * #13172 (second cause, reported by @andreineacsu): the read policy looks a fact up among the withdrawn ones by
 * (source_id, visibility, fact_hash) and accepts several subjects, which the primary key, with `subject` before
 * `fact_hash`, cannot serve. Without idx_fact_withdrawals_hash each fact checked walks
 * every withdrawal of its source.
 *
 * The migration is found by name, so a renumber keeps these assertions valid. PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { withdrawnFactHiddenSql } from '../src/core/eligibility/sql.ts';
import { FACT_WITHDRAWALS_HASH_INDEX } from '../src/core/facts/withdrawal-schema.ts';
import { MIGRATIONS, runMigrations } from '../src/core/migrate.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const INDEX = FACT_WITHDRAWALS_HASH_INDEX.name;
const migration = MIGRATIONS.find(m => m.name === 'fact_withdrawals_hash_index')!;
const SOURCE = 'withdrawals-13172';
const FACTS = 200, WITHDRAWALS = 5_000;
/** Two index probes, one per fingerprint form, with room to spare; reading every withdrawal of the source takes dozens. */
const MAX_BLOCKS = 10;

interface PlanNode { 'Relation Name'?: string; 'Index Name'?: string; 'Index Cond'?: string; 'Actual Loops'?: number; 'Shared Hit Blocks'?: number; 'Shared Read Blocks'?: number; Plans?: PlanNode[] }
const nodesOf = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodesOf)];

test('the migration builds one index online and touches no row', () => {
  expect(MIGRATIONS.filter(m => m.name === migration.name)).toHaveLength(1);
  expect(migration).toMatchObject({ idempotent: true, transaction: false, sql: '' });
  expect(migration.version).toBeLessThanOrEqual(LATEST_SCHEMA_VERSION);
});

test('it stays unrecorded while another session builds the index', async () => {
  const engine = {
    kind: 'postgres',
    executeRaw: async (sql: string) => sql.includes('pg_stat_progress_create_index') ? [{ valid: false, building: true }] : [],
  } as unknown as BrainEngine;
  await expect(migration.handler!(engine)).rejects.toThrow(`${INDEX} is being built by another session`);
});

for (const backend of testBackends()) describe(`withdrawn-fact checks read only matching withdrawals #13172 (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const readable = `SELECT f.id, f.fact FROM facts f WHERE f.source_id = $1 AND f.expired_at IS NULL AND ${withdrawnFactHiddenSql('f')} ORDER BY f.id`;
  /** Blocks of fact_withdrawals and its indexes read per fact checked. */
  const blocksPerCheck = () => engine.transaction(async tx => {
    await tx.executeRaw('SET LOCAL plan_cache_mode = force_custom_plan');
    const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${readable}`, [SOURCE]);
    const raw = row!['QUERY PLAN'];
    const root = ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan;
    const reads = nodesOf(root).filter(n => n['Relation Name'] === 'fact_withdrawals');
    expect(Math.max(...reads.map(n => n['Actual Loops'] ?? 0))).toBeGreaterThanOrEqual(FACTS - 2);
    return reads.reduce((sum, n) => sum + (n['Shared Hit Blocks'] ?? 0) + (n['Shared Read Blocks'] ?? 0), 0) / FACTS;
  });
  const indexState = async () => (await engine.executeRaw<{ valid: boolean; oid: string }>('SELECT indisvalid AS valid, indexrelid::text AS oid FROM pg_index WHERE indexrelid = to_regclass($1)', [INDEX]))[0];

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SOURCE]);
    // Half the facts sit on a page; the others keep a bare name, which any entity's withdrawal reaches.
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) SELECT $1, 'people/person-example-' || g, 'person', 'Person Example ' || g, 'body' FROM generate_series(1, 20) g`, [SOURCE]);
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, visibility, fact, kind, source)
      SELECT $1, CASE WHEN g % 2 = 0 THEN 'people/person-example-' || (1 + g % 20) ELSE 'Person Example ' || g END, 'world', 'Milestone ' || g, 'fact', 'notes' FROM generate_series(1, $2::int) g`, [SOURCE, FACTS]);
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
      SELECT $1, 'world', CASE WHEN g % 2 = 0 THEN '*' ELSE 'people/person-example-' || (g % 20) END, md5('withdrawn ' || g) FROM generate_series(1, $2::int) g`, [SOURCE, WITHDRAWALS]);
    // Saved before they were withdrawn, so the insert guard left them active and only the read check hides them.
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES
      ($1, 'world', '*', gbrain_fact_fingerprint('Milestone 2')), ($1, 'world', 'people/person-example-9', gbrain_fact_fingerprint('Milestone 3')),
      ($1, 'world', 'people/person-example-9', gbrain_fact_fingerprint('Milestone 4')), ($1, 'private', '*', gbrain_fact_fingerprint('Milestone 6'))`, [SOURCE]);
    for (const t of ['facts', 'pages', 'fact_withdrawals']) await engine.executeRaw(`ANALYZE ${t}`);
  }, 180_000);

  afterAll(async () => { await close?.(); }, 60_000);

  test('a schema at the latest version has the index, and each check reads only the withdrawals that match', async () => {
    expect((await indexState())?.valid).toBe(true);
    expect(await blocksPerCheck()).toBeLessThan(MAX_BLOCKS);
    const rows = await engine.executeRaw<{ fact: string }>(readable, [SOURCE]);
    // Hidden: 2 by everyone's withdrawal, 3 because a bare name takes any entity's. 4 is another entity's, 6 another visibility's.
    expect(rows).toHaveLength(FACTS - 2);
    expect(rows.map(r => r.fact).filter(f => ['Milestone 2', 'Milestone 3', 'Milestone 4', 'Milestone 6'].includes(f))).toEqual(['Milestone 4', 'Milestone 6']);
  }, 60_000);

  test('an upgrade builds the index, returns the same facts and leaves a valid one alone', async () => {
    const before = await engine.executeRaw(readable, [SOURCE]);
    await engine.executeRaw(`DROP INDEX ${INDEX}`);
    expect(await blocksPerCheck()).toBeGreaterThan(MAX_BLOCKS * 3);
    expect(await engine.executeRaw(readable, [SOURCE])).toEqual(before);

    const latest = await engine.getConfig('version');
    await engine.setConfig('version', String(migration.version - 1));
    await runMigrations(engine);
    expect(await engine.getConfig('version')).toBe(latest);
    const built = await indexState();
    expect(built?.valid).toBe(true);
    expect(await blocksPerCheck()).toBeLessThan(MAX_BLOCKS);
    expect(await engine.executeRaw(readable, [SOURCE])).toEqual(before);

    await migration.handler!(engine);
    expect((await indexState())?.oid).toBe(built!.oid);
  }, 120_000);

  test('a claim withdrawn for thousands of entities is one probe for a lookup that names its entity', async () => {
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) SELECT $1, 'world', 'companies/company-example-' || g, 'shared-claim' FROM generate_series(1, 3000) g`, [SOURCE]);
    await engine.executeRaw('ANALYZE fact_withdrawals');
    const node = await engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL enable_seqscan = off');
      await tx.executeRaw('SET LOCAL enable_bitmapscan = off');
      const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT 1 FROM fact_withdrawals WHERE source_id = $1 AND visibility = 'world' AND fact_hash = 'shared-claim' AND subject = ANY(ARRAY['*', 'companies/company-example-7'])`, [SOURCE]);
      const raw = row!['QUERY PLAN'];
      return nodesOf(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan).find(n => n['Index Name'])!;
    });
    expect(node['Index Cond']).toContain('subject');
    expect((node['Shared Hit Blocks'] ?? 0) + (node['Shared Read Blocks'] ?? 0)).toBeLessThan(MAX_BLOCKS);
  }, 60_000);

  if (backend === 'postgres') test('an invalid index left by an interrupted build is replaced', async () => {
    await engine.executeRaw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${INDEX}'::regclass`);
    await migration.handler!(engine);
    expect((await indexState())?.valid).toBe(true);
  }, 60_000);

  if (backend === 'postgres') test('facts can be withdrawn while the index builds', async () => {
    await engine.executeRaw(`DROP INDEX ${INDEX}`);
    let release!: () => void, holding!: () => void;
    const released = new Promise<void>(r => { release = r; }), held = new Promise<void>(r => { holding = r; });
    // An open write makes a concurrent build wait for it, so the build is still running when the next write arrives.
    const writer = engine.transaction(async tx => {
      await tx.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'world', '*', 'open-write')`, [SOURCE]);
      holding();
      await released;
    });
    await held;
    let built = false;
    const build = migration.handler!(engine).then(() => { built = true; });
    try {
      let waiting = false;
      for (let i = 0; i < 250 && !waiting; i++) {
        waiting = (await engine.executeRaw(`SELECT 1 FROM pg_stat_activity WHERE query LIKE 'CREATE INDEX CONCURRENTLY%${INDEX}%' AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`)).length > 0;
        if (!waiting) await Bun.sleep(20);
      }
      expect(waiting).toBe(true);
      await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL lock_timeout = '2s'`);
        await tx.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'world', '*', 'during-build')`, [SOURCE]);
      });
      expect(built).toBe(false);
    } finally {
      release();
      await writer;
      await build;
    }
    expect((await indexState())?.valid).toBe(true);
  }, 60_000);
});
