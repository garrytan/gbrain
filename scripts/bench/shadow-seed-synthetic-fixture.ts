/**
 * Synthetic brain for scripts/bench/shadow-seed-synthetic.ts. Synthetic data only: every row is generated in SQL from
 * the seed number, so a profile and a seed always give the same brain. A fixture is a Postgres database made from this
 * checkout's schema (`initSchema`, embedding column vector(1536)), loaded with `session_replication_role = replica` (no
 * triggers fire), with each large table's secondary indexes dropped for the load and rebuilt after it.
 *
 * Shape (large = the plan's ~20M-row brain; small = one hundredth of it):
 *   pages            skewed body sizes (log-normal, median ~1.8 KB, tail to 60 KB), some soft-deleted, odd bytes in some text
 *   links            keyed by (from, to, type, source) so the natural key never collides
 *   timeline_entries one date and summary per row
 *   content_chunks   vector(1536), one random embedding each
 *   tags             about 1.5 per page
 *   belief_events    a gap table: the seed counts it and never copies it
 *   sources          a handful, 'default' holds most pages
 */
import { createHash } from 'node:crypto';
import postgres from '#postgres';
import { configureGateway } from '../../src/core/ai/gateway.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';

export type Sql = ReturnType<typeof postgres>;

export interface Profile {
  name: 'small' | 'large';
  pages: number;
  links: number;
  timeline: number;
  chunks: number;
  tags: number;
  belief: number;
  sources: number;
}

export const PROFILES: Record<Profile['name'], Profile> = {
  small: { name: 'small', pages: 7_400, links: 100_000, timeline: 20_000, chunks: 20_000, tags: 11_100, belief: 50_000, sources: 8 },
  large: { name: 'large', pages: 740_000, links: 10_000_000, timeline: 2_000_000, chunks: 2_000_000, tags: 1_110_000, belief: 5_000_000, sources: 8 },
};

export const EMBEDDING_DIMENSIONS = 1536;
/** Rows the seed copies (everything but the gap table). */
export const copiedRows = (p: Profile): number => p.pages + p.links + p.timeline + p.chunks + p.tags + p.sources;
export const totalRows = (p: Profile): number => copiedRows(p) + p.belief;

const POOL = 4096;
const LOAD_WORKERS = 8;
const WORDS = ['alpha', 'bravo', 'widget', 'market', 'founder', 'seed', 'round', 'product', 'launch', 'team', 'engineer', 'board', 'meeting', 'notes', 'strategy', 'revenue', 'growth', 'hiring', 'pricing', 'roadmap'];

/** The metadata row a finished fixture carries; a fixture without it is rebuilt. */
export interface FixtureMeta { profile: string; seed: number; rows: Record<string, number>; builtAt: string; version: number }
export const FIXTURE_VERSION = 1;

/** The slice of a profile each table needs: [table, row count, per-batch rows]. */
function loadPlan(p: Profile): Array<{ table: string; n: number; batch: number }> {
  return [
    { table: 'pages', n: p.pages, batch: 20_000 },
    { table: 'tags', n: p.tags, batch: 100_000 },
    { table: 'content_chunks', n: p.chunks, batch: 10_000 },
    { table: 'links', n: p.links, batch: 200_000 },
    { table: 'timeline_entries', n: p.timeline, batch: 100_000 },
    { table: 'belief_events', n: p.belief, batch: 200_000 },
  ];
}

/** A uniform number in [0, 1) from (row, salt) and the seed: deterministic and parallel-safe. */
const u = (id: string, salt: number, seed: number) => `((hashint8extended((${id})::bigint * 16 + ${salt}, ${seed}) & 2147483647)::float8 / 2147483648.0)`;

/** The body length of page `id`: log-normal, median about 1.8 KB, capped at 60 KB. */
const bodyLen = (id: string, seed: number) =>
  `least(60000, greatest(50, round(exp(7.5 + 1.76 * (${u(id, 1, seed)} + ${u(id, 2, seed)} + ${u(id, 3, seed)} - 1.5)))))::int`;

function insertSql(table: string, p: Profile, seed: number, lo: number, hi: number): string {
  const g = `FROM generate_series(${lo}, ${hi}) AS g(id)`;
  switch (table) {
    case 'pages': {
      const src = `(CASE WHEN ${u('g.id', 4, seed)} < 0.8 THEN 'default' ELSE 's' || (1 + (hashint8extended(g.id, ${seed}) & 63) % ${p.sources - 1})::int END)`;
      const types = `(ARRAY['person','company','concept','note','meeting','project'])[1 + (hashint8extended(g.id, ${seed + 1}) & 63) % 6]`;
      return `INSERT INTO pages (id, source_id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash, emotional_weight, created_at, updated_at, deleted_at, effective_date, source_path, trust_tier, generation)
        SELECT g.id, ${src}, 'notes/' || ${types} || '/p' || g.id, ${types},
          CASE WHEN g.id % 97 = 0 THEN 'Caf' || chr(233) || E'\\ttab "quote" back\\\\slash ' || g.id WHEN g.id % 89 = 0 THEN 'Emoji ' || chr(128578) || ' ' || chr(26085) || chr(26412) || ' ' || g.id ELSE 'Page title ' || g.id END,
          bench_body(g.id, ${seed}, ${bodyLen('g.id', seed)}),
          CASE WHEN g.id % 5 = 0 THEN bench_body(g.id + 7, ${seed}, 100 + (hashint8extended(g.id, ${seed + 2}) & 1023)::int) ELSE '' END,
          jsonb_build_object('n', g.id, 'tags', jsonb_build_array('a', g.id % 7), 'draft', g.id % 11 = 0),
          md5(g.id::text || '${seed}'), round((${u('g.id', 5, seed)} * 10)::numeric, 3)::real,
          timestamptz '2020-01-01 00:00:00+00' + (g.id * interval '37 seconds') + (g.id % 1000000) * interval '1 microsecond',
          timestamptz '2021-06-01 00:00:00+00' + (g.id * interval '11 seconds') + (g.id % 999983) * interval '1 microsecond',
          CASE WHEN g.id % 50 = 0 THEN timestamptz '2025-01-01 00:00:00+00' + g.id * interval '1 second' END,
          CASE WHEN g.id % 3 = 0 THEN timestamptz '2022-02-02 02:02:02+00' + g.id * interval '1 minute' END,
          'src/p' || g.id || '.md', (ARRAY['unknown','agent_written','tool_observed','operator_curated'])[1 + g.id % 4],
          1 + g.id % 5
        ${g}`;
    }
    case 'tags':
      return `INSERT INTO tags (id, page_id, tag, tag_source) SELECT g.id, 1 + (g.id - 1) % ${p.pages}, 't' || ((g.id - 1) / ${p.pages}) || '-' || (hashint8extended(g.id, ${seed}) & 63) % 40, CASE WHEN g.id % 3 = 0 THEN 'frontmatter' END ${g}`;
    case 'content_chunks':
      return `INSERT INTO content_chunks (id, page_id, chunk_index, chunk_text, chunk_source, embedding, model, token_count, embedded_at)
        SELECT g.id, 1 + (g.id - 1) % ${p.pages}, (g.id - 1) / ${p.pages},
          bench_body(g.id * 3 + 1, ${seed}, 200 + (hashint8extended(g.id, ${seed + 3}) & 1023)::int),
          'compiled_truth', ARRAY(SELECT (random() - 0.5)::float4 FROM generate_series(1, ${EMBEDDING_DIMENSIONS}))::vector(${EMBEDDING_DIMENSIONS}),
          'text-embedding-3-large', 100 + (g.id % 300), timestamptz '2024-03-03 03:03:03+00' + g.id * interval '1 second'
        ${g}`;
    case 'links': {
      const types = `(ARRAY['mentions','works_at','founded','invested_in','knows','attended'])[1 + (hashint8extended(g.id, ${seed + 4}) & 63) % 6]`;
      return `INSERT INTO links (id, from_page_id, to_page_id, link_type, context, link_source, link_kind, resolution_type, created_at)
        SELECT g.id, 1 + (g.id - 1) % ${p.pages}, 1 + (hashint8extended(g.id, ${seed + 5}) & 2147483647) % ${p.pages}, ${types},
          left(bench_body(g.id, ${seed}, 40 + (hashint8extended(g.id, ${seed + 6}) & 255)::int), 40 + (hashint8extended(g.id, ${seed + 6}) & 255)::int),
          'gen-' || ((g.id - 1) / ${p.pages}), CASE WHEN g.id % 4 = 0 THEN 'plain' END, CASE WHEN g.id % 5 = 0 THEN 'qualified' END,
          timestamptz '2023-01-01 00:00:00+00' + g.id * interval '3 seconds'
        ${g}`;
    }
    case 'timeline_entries':
      return `INSERT INTO timeline_entries (id, page_id, date, source, summary, detail, created_at)
        SELECT g.id, 1 + (g.id - 1) % ${p.pages}, date '2000-01-01' + (hashint8extended(g.id, ${seed}) & 8191)::int % 9000, 'meeting',
          'Met ' || g.id || ' ' || left(bench_body(g.id, ${seed}, 60 + (hashint8extended(g.id, ${seed + 7}) & 255)::int), 60 + (hashint8extended(g.id, ${seed + 7}) & 255)::int),
          CASE WHEN g.id % 4 = 0 THEN bench_body(g.id, ${seed}, 300) ELSE '' END,
          timestamptz '2024-01-01 00:00:00+00' + g.id * interval '5 seconds'
        ${g}`;
    case 'belief_events':
      return `INSERT INTO belief_events (id, event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, recorded_at, state_hash, cause)
        SELECT g.id, decode(md5(g.id::text || '${seed}'), 'hex'), 'default', (SELECT incarnation FROM sources WHERE id = 'default'),
          'notes/p' || (1 + (g.id - 1) % ${p.pages}), 'page', 'p' || (1 + (g.id - 1) % ${p.pages}), 'page_upsert', 'unknown', 'owner', md5('pub' || g.id)::uuid, 0,
          timestamptz '2024-06-01 00:00:00+00' + g.id * interval '2 seconds', md5('state' || g.id), '{}'::jsonb
        ${g}`;
    default:
      throw new Error(`unknown fixture table ${table}`);
  }
}

/** Creates the paragraph pool and the `bench_body` function; `dropHelpers` removes both. */
async function createHelpers(sql: Sql, seed: number): Promise<void> {
  await sql.unsafe('DROP TABLE IF EXISTS bench_pool');
  await sql.unsafe('CREATE TABLE bench_pool (i int PRIMARY KEY, t text NOT NULL)');
  const words = `ARRAY[${WORDS.map(w => `'${w}'`).join(',')}]`;
  const odd = `(ARRAY['', '', '', ' caf' || chr(233), ' na' || chr(239) || 've', ' ' || chr(128578), ' ' || chr(26085) || chr(26412) || chr(35486), E'\\ttabbed', E'\\nnewline', ' back\\\\slash', ' "quoted"', ' ''single'''])`;
  await sql.unsafe(`SELECT setseed(${(seed % 1000) / 1000.0})`);
  await sql.unsafe(`INSERT INTO bench_pool SELECT g.i, (SELECT string_agg(w, ' ') FROM (SELECT (${words})[1 + (random() * ${WORDS.length - 1})::int] || (${odd})[1 + (random() * 11)::int] AS w FROM generate_series(1, 150 + g.i % 20)) x) FROM generate_series(1, ${POOL}) AS g(i)`);
  await sql.unsafe(`CREATE OR REPLACE FUNCTION bench_body(id bigint, seed bigint, len int) RETURNS text LANGUAGE sql STABLE AS $f$
    SELECT CASE WHEN len <= 800 THEN left((SELECT t FROM bench_pool WHERE i = 1 + ((id * 7919 + 104729 + seed) % ${POOL})), len)
      ELSE left(coalesce((SELECT string_agg(p.t, E'\\n') FROM generate_series(1, (len / 800) + 1) g JOIN bench_pool p ON p.i = 1 + ((id * 7919 + g * 104729 + seed) % ${POOL})), ''), len) END
  $f$`);
  await sql.unsafe('ANALYZE bench_pool');
}

async function dropHelpers(sql: Sql): Promise<void> {
  await sql.unsafe('DROP FUNCTION IF EXISTS bench_body(bigint, bigint, int)');
  await sql.unsafe('DROP TABLE IF EXISTS bench_pool');
}

interface IndexDef { table: string; name: string; sql: string; constraint: boolean }

/** The secondary indexes (and unique constraints) of the large tables, to rebuild after the load. */
async function secondaryIndexes(sql: Sql, tables: string[]): Promise<IndexDef[]> {
  const rows = await sql.unsafe(`SELECT c.relname AS tbl, i.relname AS idx, pg_get_indexdef(x.indexrelid) AS def, co.conname AS con, pg_get_constraintdef(co.oid) AS condef
    FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid
    LEFT JOIN pg_constraint co ON co.conindid = x.indexrelid AND co.contype IN ('u','x')
    WHERE c.relname = ANY($1) AND c.relnamespace = 'public'::regnamespace AND NOT x.indisprimary`, [tables]) as unknown as Array<{ tbl: string; idx: string; def: string; con: string | null; condef: string | null }>;
  return rows.map(r => r.con
    ? { table: r.tbl, name: r.con, constraint: true, sql: `ALTER TABLE ${r.tbl} ADD CONSTRAINT ${r.con} ${r.condef}` }
    : { table: r.tbl, name: r.idx, constraint: false, sql: r.def });
}

/** Runs `jobs` over at most `width` connections of `url`. */
async function parallel<T>(url: string, width: number, jobs: Array<(sql: Sql) => Promise<T>>): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(width, jobs.length) }, async () => {
    const sql = postgres(url, { max: 1, onnotice: () => undefined, prepare: false });
    try {
      for (;;) {
        const i = next++;
        if (i >= jobs.length) return;
        out[i] = await jobs[i]!(sql);
      }
    } finally { await sql.end(); }
  });
  await Promise.all(lanes);
  return out;
}

export interface BuildLog { (line: string): void }

/**
 * Loads `p` into the already-initialized database at `dbUrl` (needs a superuser: replica role disables triggers).
 * `initSchema` must already have run with GBRAIN_EMBEDDING_DIMENSIONS=1536.
 */
export async function loadFixture(dbUrl: string, p: Profile, seed: number, log: BuildLog): Promise<FixtureMeta> {
  const main = postgres(dbUrl, { max: 1, onnotice: () => undefined, prepare: false });
  try {
    const [{ rolsuper }] = await main.unsafe(`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`) as unknown as [{ rolsuper: boolean }];
    if (!rolsuper) throw new Error('fixture_needs_superuser');
    await createHelpers(main, seed);
    const tables = loadPlan(p).map(t => t.table);
    // A vector ANN index (HNSW) over millions of 1536-dim rows takes hours to build and the seed never reads it: the large profile leaves it out.
    const indexes = (await secondaryIndexes(main, tables)).filter(ix => p.name !== 'large' || !/USING (hnsw|ivfflat)/.test(ix.sql));
    for (const ix of indexes) await main.unsafe(ix.constraint ? `ALTER TABLE ${ix.table} DROP CONSTRAINT ${ix.name}` : `DROP INDEX public.${ix.name}`);
    await main.unsafe(`INSERT INTO sources (id, name, config) SELECT 's' || g, 'bench source ' || g, '{}'::jsonb FROM generate_series(1, ${p.sources - 1}) g ON CONFLICT DO NOTHING`);
    const t0 = performance.now();
    for (const { table, n, batch } of loadPlan(p)) {
      const jobs: Array<(sql: Sql) => Promise<void>> = [];
      for (let lo = 1; lo <= n; lo += batch) {
        const hi = Math.min(n, lo + batch - 1);
        jobs.push(async sql => {
          await sql.unsafe('SET session_replication_role = replica');
          await sql.unsafe('SET synchronous_commit = off');
          await sql.unsafe(`SELECT setseed(${(((lo * 31 + seed) % 1000) / 1000.0)})`);
          await sql.unsafe(insertSql(table, p, seed, lo, hi));
        });
      }
      await parallel(dbUrl, LOAD_WORKERS, jobs);
      await main.unsafe(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), ${n})`);
      log(`loaded ${table} ${n} rows (${Math.round((performance.now() - t0) / 1000)}s)`);
    }
    await dropHelpers(main);
    await parallel(dbUrl, 4, indexes.map(ix => async (sql: Sql) => { await sql.unsafe('SET maintenance_work_mem = \'1GB\''); await sql.unsafe(ix.sql); }));
    log(`rebuilt ${indexes.length} indexes (${Math.round((performance.now() - t0) / 1000)}s)`);
    return await finishFixture(dbUrl, p, seed, log);
  } finally { await main.end(); }
}

/** VACUUM, counts and the meta row: the last step of a build (also run by hand after a stopped index build). */
export async function finishFixture(dbUrl: string, p: Profile, seed: number, log: BuildLog): Promise<FixtureMeta> {
  const main = postgres(dbUrl, { max: 1, onnotice: () => undefined, prepare: false });
  try {
    const tables = loadPlan(p).map(t => t.table);
    await parallel(dbUrl, 4, tables.map(t => async (sql: Sql) => { await sql.unsafe(`VACUUM (ANALYZE) ${t}`); }));
    await main.unsafe('VACUUM (ANALYZE) sources');
    const rows: Record<string, number> = {};
    for (const t of [...tables, 'sources']) rows[t] = Number((await main.unsafe(`SELECT count(*)::bigint::text AS n FROM ${t}`) as unknown as Array<{ n: string }>)[0]!.n);
    const meta: FixtureMeta = { profile: p.name, seed, rows, builtAt: new Date().toISOString(), version: FIXTURE_VERSION };
    await main.unsafe('DROP TABLE IF EXISTS bench_fixture_meta');
    await main.unsafe('CREATE TABLE bench_fixture_meta (k text PRIMARY KEY, v text NOT NULL)');
    await main.unsafe(`INSERT INTO bench_fixture_meta VALUES ('meta', $1)`, [JSON.stringify(meta)]);
    log(`fixture ready: ${Object.entries(rows).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    return meta;
  } finally { await main.end(); }
}

/**
 * What a fixture database holds: `ready` (its meta row), `absent` (no such database, or a database with no meta row, which a
 * build that has not finished also looks like), or `unreadable` (the read failed for any other reason: a dropped connection,
 * a permission error, a server that is down). An unreadable database is never treated as an absent one.
 */
export type FixtureProbe =
  | { state: 'ready'; meta: FixtureMeta }
  | { state: 'absent'; why: 'no_database' | 'no_meta' }
  | { state: 'unreadable'; code: string };

export async function probeFixture(dbUrl: string): Promise<FixtureProbe> {
  const sql = postgres(dbUrl, { max: 1, onnotice: () => undefined, prepare: false, connect_timeout: 5 });
  try {
    const rows = await sql.unsafe(`SELECT v FROM bench_fixture_meta WHERE k = 'meta'`) as unknown as Array<{ v: string }>;
    return rows[0] ? { state: 'ready', meta: JSON.parse(rows[0].v) as FixtureMeta } : { state: 'absent', why: 'no_meta' };
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === '3D000') return { state: 'absent', why: 'no_database' }; // invalid_catalog_name: the database does not exist
    if (code === '42P01') return { state: 'absent', why: 'no_meta' }; // undefined_table: a database with no meta table
    return { state: 'unreadable', code: typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'read_failed' };
  } finally { await sql.end().catch(() => undefined); }
}

/** The meta of a finished fixture at `dbUrl`, or null when there is none for this profile and seed. */
export async function readFixtureMeta(dbUrl: string): Promise<FixtureMeta | null> {
  const probe = await probeFixture(dbUrl);
  return probe.state === 'ready' ? probe.meta : null;
}

/**
 * Runs `fn` while holding the build lock of fixture `name` on the server `adminUrl` points at (a session advisory lock, held
 * by one connection until `fn` ends or the process dies). A second builder of the same fixture does not wait and does not
 * touch the database: it throws `fixture_build_in_progress`.
 */
export async function withFixtureBuildLock<T>(adminUrl: string, name: string, fn: () => Promise<T>): Promise<T> {
  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined, prepare: false });
  try {
    const rows = await admin.unsafe(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS got`, [`gbrain-seedbench-fixture:${name}`]) as unknown as Array<{ got: boolean }>;
    if (!rows[0]?.got) throw Object.assign(new Error('fixture_build_in_progress'), { code: 'fixture_build_in_progress' });
    return await fn();
  } finally { await admin.end().catch(() => undefined); }
}

/** A stable name for a fixture database. */
export function fixtureDbName(profile: string, seed: number): string {
  return `gbrain_seedbench_${profile}_s${seed}_${createHash('sha1').update(`v${FIXTURE_VERSION}`).digest('hex').slice(0, 4)}`;
}

/** The URL of database `name` on the server `adminUrl` points at. */
export function urlForDatabase(adminUrl: string, name: string): string {
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
}

/** Creates database `name` and runs `initSchema` at 1536 dimensions; needs a role that can CREATE DATABASE. */
export async function createFixtureDatabase(adminUrl: string, name: string): Promise<string> {
  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined, prepare: false });
  try { await admin.unsafe(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  const url = urlForDatabase(adminUrl, name);
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: EMBEDDING_DIMENSIONS, env: { OPENAI_API_KEY: 'sk-bench-unused' } });
  const engine = new PostgresEngine();
  await engine.connect({ database_url: url, poolSize: 2 });
  try { await engine.initSchema(); } finally { await engine.disconnect(); }
  return url;
}
