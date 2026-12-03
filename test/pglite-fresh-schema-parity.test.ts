import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { getPGLiteFreshSchema, isEmptyPublicSchema, tryApplyFreshPgliteSchema } from '../src/core/pglite-fresh-schema.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { schemaVersionAtConnect, schemaVersionSeen } from '../src/core/migrate-pending.ts';
import { resetFtsLanguageCache } from '../src/core/fts-language.ts';
import { pgliteCatalogQuery } from './helpers/schema-catalog.ts';
import { diffCatalogSnapshots, snapshotCatalog } from './helpers/schema-diff.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { refreshProjectionStatistics } from '../src/core/search/projection-statistics.ts';
import { withEnv } from './helpers/with-env.ts';
import { withColdPglite } from './helpers/with-snapshot.ts';

const seededTables = ['config', 'git_canonical_brain', 'op_checkpoints', 'page_generation_clock',
  'persistence_brain', 'shared_skill_state', 'sources', 'trust_policy_state'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;

const openEngines = new Set<PGLiteEngine>();
let makeEngine!: () => PGLiteEngine;

beforeAll(() => {
  makeEngine = () => {
    const engine = new PGLiteEngine();
    openEngines.add(engine);
    return engine;
  };
});

afterAll(async () => {
  for (const engine of openEngines) await engine.disconnect();
  openEngines.clear();
});

async function withEngine<T>(run: (engine: PGLiteEngine) => Promise<T>) {
  return withColdPglite(async () => {
    const engine = makeEngine();
    try {
      await engine.connect({});
      return await run(engine);
    } finally {
      openEngines.delete(engine);
      await engine.disconnect();
    }
  });
}

async function seeds(engine: PGLiteEngine) {
  const query = pgliteCatalogQuery(engine);
  const tables = await query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  const records = await query(tables.map(({ tablename: t }) =>
    `SELECT '${t}' AS name, to_jsonb(t) AS data FROM public."${t}" t`).join(' UNION ALL ') + ' ORDER BY name, data');
  expect([...new Set(records.map(r => r.name))]).toEqual(seededTables);
  const identity: Record<string, string> = {};
  for (const { name, data } of records) {
    const row = data as Record<string, unknown>;
    const mask = (field: string, pattern: RegExp) => {
      expect(typeof row[field] === 'string' && pattern.test(row[field] as string)).toBe(true);
      if (pattern === uuid || pattern === sha) identity[`${name}.${field}`] = row[field] as string;
      row[field] = '<dynamic>';
    };
    const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
    if (name === 'shared_skill_state') { mask('token_secret', sha); mask('serving_epoch', uuid); }
    if (name === 'sources') { mask('incarnation', uuid); mask('created_at', timestamp); }
    if (name === 'persistence_brain') { mask('brain_id', uuid); mask('writer_version_cutoff', timestamp); }
    if (name === 'trust_policy_state') mask('bumped_at', timestamp);
    if (name === 'config' && row.key === 'trust.backfill_completed_at') mask('value', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    if (name === 'op_checkpoints') {
      mask('updated_at', timestamp);
      const keys = row.completed_keys as { cutoff: string }[];
      expect(keys).toHaveLength(1);
      expect(keys[0].cutoff).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?[+-]\d\d(?::\d\d)?$/);
      keys[0].cutoff = '<dynamic>';
    }
  }
  return { records, identity };
}

async function capture(engine: PGLiteEngine, dims: number) {
  const q = pgliteCatalogQuery(engine);
  const columns = await q(`SELECT c.relname, a.attname, a.attnum, a.attidentity, a.attgenerated, a.attisdropped,
    a.attstorage, a.attoptions, format_type(a.atttypid,a.atttypmod) AS type, pg_get_expr(d.adbin,d.adrelid) AS expression
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND a.attnum>0 ORDER BY c.relname,a.attnum`);
  expect(Object.fromEntries(columns.filter(c => /^(?:halfvec|vector)\(/.test(String(c.type)))
    .map(c => [`${c.relname}.${c.attname}`, c.type]))).toEqual({
    'content_chunks.embedding': `vector(${dims})`, 'content_chunks.embedding_image': 'vector(1024)',
    'content_chunks.embedding_multimodal': 'vector(1024)', 'facts.embedding': `halfvec(${dims})`,
    'query_cache.embedding': `halfvec(${dims})`, 'takes.embedding': `vector(${dims})`,
  });
  const catalog = await snapshotCatalog(q);
  const indexNames = new Set(catalog.indexes.map(i => i.name));
  for (const name of ['idx_chunks_embedding', 'idx_takes_embedding_hnsw']) expect(indexNames.has(name)).toBe(dims <= 2000);
  for (const name of ['idx_facts_embedding_hnsw', 'idx_query_cache_embedding_hnsw']) expect(indexNames.has(name)).toBe(dims <= 4000);
  const sequences = await q(`SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='S' ORDER BY relname`);
  const analyzed = (await q(`SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND reltuples >= 0 ORDER BY relname`)).map(r => String(r.relname));
  return { catalog, analyzed, extra: {
    columns, tables: await q(`SELECT relname, reloptions, relacl::text FROM pg_class
      WHERE relnamespace='public'::regnamespace AND relkind='r' ORDER BY relname`),
    triggers: await q(`SELECT c.relname,tgname,tgenabled,pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid=tgrelid
      WHERE c.relnamespace='public'::regnamespace AND NOT tgisinternal ORDER BY c.relname,tgname`),
    statsExt: await q(`SELECT stxname, pg_get_statisticsobjdef(oid) AS def FROM pg_statistic_ext
      WHERE stxnamespace='public'::regnamespace ORDER BY stxname`),
    relkinds: await q(`SELECT relkind, count(*)::int AS count FROM pg_class
      WHERE relnamespace='public'::regnamespace GROUP BY relkind ORDER BY relkind`),
    rules: await q(`SELECT c.relname, r.rulename, pg_get_ruledef(r.oid) AS def FROM pg_rewrite r
      JOIN pg_class c ON c.oid=r.ev_class WHERE c.relnamespace='public'::regnamespace AND c.relkind <> 'v' ORDER BY c.relname, r.rulename`),
    proacl: await q(`SELECT proname, pg_get_function_identity_arguments(oid) AS args, proacl::text FROM pg_proc
      WHERE pronamespace='public'::regnamespace AND proacl IS NOT NULL ORDER BY proname, args`),
    sequenceState: await q(sequences.map(({ relname }) => `SELECT '${relname}' AS name, last_value, is_called FROM public."${relname}"`).join(' UNION ALL ') + ' ORDER BY name'),
    seeds: (await seeds(engine)).records,
  }};
}

for (const [dims, language] of [[1536, 'english'], [1024, 'english'], [3072, 'english'], [4096, 'english'], [1536, 'portuguese']] as const) {
  test(`full catalog and seed parity: ${dims}d, ${language}`, () => withEnv({ GBRAIN_FTS_LANGUAGE: language, GBRAIN_MIGRATE_VERBOSE: undefined }, async () => {
    resetFtsLanguageCache();
    try {
      const boot = (legacy: boolean) => withEnv({ GBRAIN_PGLITE_NO_FRESH_SNAPSHOT: legacy ? '1' : undefined }, () => withEngine(async engine => {
        const writes = spyOn(engine, 'setConfig');
        try {
          await engine.initSchema({ embedding: { dimensions: dims, model: 'test:parity' } });
          expect(writes.mock.calls.filter(([key]) => key === 'version').length > 0).toBe(legacy);
        } finally { writes.mockRestore(); }
        expect(schemaVersionAtConnect(engine)).toBe(1);
        expect(schemaVersionSeen(engine)).toBe(LATEST_SCHEMA_VERSION);
        return capture(engine, dims);
      }));
      const cold = await boot(true), fast = await boot(false);
      expect(diffCatalogSnapshots(cold.catalog, fast.catalog, { compareOrdinals: true })).toEqual([]);
      expect(fast.extra).toEqual(cold.extra);
      const fastAnalyzed = new Set(fast.analyzed);
      for (const relname of cold.analyzed) expect(fastAnalyzed.has(relname), `missing ANALYZE parity for ${relname}`).toBe(true);
    } finally { resetFtsLanguageCache(); }
  }), 60_000);
}

test('two independent installs generate distinct secrets and identities; model text is opaque', () => withEnv({
  GBRAIN_PGLITE_NO_FRESH_SNAPSHOT: undefined, GBRAIN_MIGRATE_VERBOSE: undefined,
}, async () => {
  const model = "vendor:o'reilly$2026$&__EMBEDDING_DIMS__";
  const boot = () => withEngine(async engine => {
    await engine.initSchema({ embedding: { dimensions: 1024, model } });
    expect(await engine.getConfig('embedding_model')).toBe(model);
    return (await seeds(engine)).identity;
  });
  const a = await boot(), b = await boot();
  expect(Object.keys(a).sort()).toEqual(['persistence_brain.brain_id', 'shared_skill_state.serving_epoch', 'shared_skill_state.token_secret', 'sources.incarnation']);
  for (const key of Object.keys(a)) expect(a[key] !== b[key]).toBe(true);
}));

test('generated SQL contains no captured UUID or secret; invalid runtime parameters are refused', () => {
  // test-reads-source-ok[generated-artifact]: scans generated SQL snapshot artifact for leaked UUID or hex secret literals
  const sql = readFileSync(new URL('../src/core/pglite-fresh-schema.generated.ts', import.meta.url), 'utf8');
  expect(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32,}/.test(sql)).toBe(false);
  for (const dims of [0, -1, 1.5, Infinity, NaN]) expect(() => getPGLiteFreshSchema(dims, '')).toThrow('Invalid embedding dimensions');
  expect(() => getPGLiteFreshSchema(1, '', "english'")).toThrow('Invalid FTS language');
});

test('one failed snapshot statement rolls back the entire public schema and does not stamp the engine', () => withEnv({
  GBRAIN_PGLITE_NO_FRESH_SNAPSHOT: undefined, GBRAIN_MIGRATE_VERBOSE: undefined,
}, () => withEngine(async engine => {
  let calls = 0;
  const inject = { query: engine.db.query.bind(engine.db), exec: async (sql: string) => {
    calls++;
    const pos = sql.indexOf('INSERT INTO public.config');
    expect(pos).toBeGreaterThan(sql.indexOf('CREATE TABLE public."takes"'));
    return engine.db.exec(sql.slice(0, pos) + 'SELECT 1/0;\n' + sql.slice(pos));
  } };
  await expect(tryApplyFreshPgliteSchema(inject, engine, 1536, 'test:atomic', LATEST_SCHEMA_VERSION)).rejects.toThrow('division by zero');
  expect(calls).toBe(1);
  expect(await isEmptyPublicSchema(engine.db)).toBe(true);
  expect(schemaVersionAtConnect(engine)).toBeUndefined();
})));

test('unrelated relations, functions or types decline the snapshot, as does a stale snapshot', () => withEnv({
  GBRAIN_PGLITE_NO_FRESH_SNAPSHOT: undefined, GBRAIN_MIGRATE_VERBOSE: undefined,
}, () => withEngine(async engine => {
  const attempt = (version = LATEST_SCHEMA_VERSION) => tryApplyFreshPgliteSchema(engine.db, engine, 1024, 'test:fallback', version);
  expect(await isEmptyPublicSchema(engine.db)).toBe(true);
  expect(await attempt(LATEST_SCHEMA_VERSION + 1)).toBe(false);
  expect(await tryApplyFreshPgliteSchema(engine.db, engine, 8192, 'test:legacy-halfvec', LATEST_SCHEMA_VERSION)).toBe(false);
  for (const [create, drop] of [
    ['CREATE SEQUENCE custom_seq', 'DROP SEQUENCE custom_seq'],
    ["CREATE FUNCTION custom_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'", 'DROP FUNCTION custom_fn()'],
    ["CREATE TYPE custom_enum AS ENUM ('one')", 'DROP TYPE custom_enum'],
  ]) {
    await engine.db.exec(create);
    expect(await attempt()).toBe(false);
    await engine.db.exec(drop);
  }
  await engine.db.exec('CREATE TABLE unrelated (n int); INSERT INTO unrelated VALUES (42)');
  expect(await attempt()).toBe(false);
  const writes = spyOn(engine, 'setConfig');
  try {
    await engine.initSchema();
    expect(writes.mock.calls.some(([key]) => key === 'version')).toBe(true);
  } finally { writes.mockRestore(); }
  expect(await engine.executeRaw('SELECT n FROM unrelated')).toEqual([{ n: 42 }]);
})));

test('fresh schema supports page writes, keyword retrieval and remembering a fact', () => withEngine(async engine => {
  await engine.initSchema();
  const slug = 'notes/example', text = 'a searchable amber notebook';
  await engine.putPage(slug, { type: 'note', title: 'Amber notebook', compiled_truth: text });
  await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth', token_count: 4 }]);
  expect((await engine.searchKeyword('amber notebook')).map(r => r.slug)).toContain(slug);
  expect((await engine.insertFact({ fact: 'The notebook is amber', kind: 'fact', entity_slug: slug, source: 'test' },
    { source_id: 'default' })).status).toBe('inserted');
  expect((await engine.getPage(slug))?.compiled_truth).toBe(text);
  expect(await refreshProjectionStatistics(engine)).toBe(true);
  const pgStats = await engine.db.query<{ c: number }>("SELECT count(*)::int AS c FROM pg_stats WHERE schemaname = 'public' AND tablename = 'pages'");
  expect(pgStats.rows[0]?.c ?? 0).toBeGreaterThan(0);
}));
