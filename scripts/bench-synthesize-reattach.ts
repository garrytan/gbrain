/** Usage: bun scripts/bench-synthesize-reattach.ts --database-url postgres://user@host:port/bench [--filler 1100000] [--reseed] [--json]
 * The explicit Postgres URL must name a scratch database with a `bench`, `scratch` or `test` name segment.
 * Creates or reuses the synthetic bench_synth_reattach schema. Only --reseed drops and recreates it.
 */
import postgres from '#postgres';
import type { BrainEngine } from '../src/core/engine.ts';
import type { DiscoveredTranscript } from '../src/core/cycle/transcript-discovery.ts';
import { loadCompletedSynthChildren } from '../src/core/cycle/synthesize-completion.ts';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const FILLER = Number(arg('filler', '1100000'));
const SCHEMA = 'bench_synth_reattach';
const IDENTITY = 'bench/00000000-0000-4000-8000-000000000001';
const JOBS = `${SCHEMA}.minion_jobs`;
const OLD_SQL = `SELECT id,idempotency_key FROM ${JOBS} WHERE status='completed' AND (idempotency_key=$1 OR pg_catalog.left(idempotency_key,pg_catalog.length($1)+2)=$1||':c') ORDER BY id`;

const target = URL.parse(arg('database-url', ''));
const database = target?.pathname.slice(1) ?? '';
if (!target || !['postgres:', 'postgresql:'].includes(target.protocol) || !target.username ||
    !/^[a-z0-9.-]+$/i.test(target.hostname) || !target.port ||
    !/^[a-z0-9_-]+$/i.test(database) || !/(^|[_-])(bench|scratch|test)([_-]|$)/i.test(database)) {
  console.error('--database-url must explicitly name a Postgres user, host, port, and bench, scratch or test database. DATABASE_URL is ignored.');
  process.exit(2);
}
if (!Number.isSafeInteger(FILLER) || FILLER < 0 || FILLER + 2500 > 2 ** 31 - 1) {
  console.error('--filler must be a nonnegative integer within the fixture ID range.');
  process.exit(2);
}
const sql = postgres(target.href, { max: 1, prepare: false, onnotice: () => {} });
const COMPLETED_CHILDREN_LOOKUP = /^SELECT id, idempotency_key FROM minion_jobs WHERE status='completed' AND idempotency_key = ANY\(\$1::text\[\]\) ORDER BY id$/;
let batchedStatements = 0;
const fixtureLookupEngine: Pick<BrainEngine, 'executeRaw'> = {
  async executeRaw<T>(text: string, params: unknown[] = []): Promise<T[]> {
    if (!COMPLETED_CHILDREN_LOOKUP.test(text)) throw new Error('Unexpected SQL from the completed-child lookup');
    const [keys] = params;
    if (params.length !== 1 || !Array.isArray(keys) || !keys.every((key: unknown) => typeof key === 'string')) {
      throw new Error('Expected one array of completed-child keys');
    }
    batchedStatements++;
    return sql.unsafe<T[]>(text.replace('FROM minion_jobs', `FROM ${JOBS}`), [keys]);
  },
};

const transcript = (t: number, hash: string): DiscoveredTranscript =>
  ({ filePath: `/bench/corpus/transcript-${t}.md`, basename: `transcript-${t}`, content: '', contentHash: hash.padEnd(64, '0') } as DiscoveredTranscript);
const prefix = (t: number, hash: string) => `dream:synth-v2:${encodeURIComponent(IDENTITY)}:filename:transcript-${t}.md:${hash}`;

async function seed(): Promise<void> {
  if (process.argv.includes('--reseed')) {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  } else {
    const [existing] = await sql.unsafe<{ present: boolean }[]>(`SELECT pg_catalog.to_regnamespace($1) IS NOT NULL AS present`, [SCHEMA]);
    if (existing.present) {
      const [{ n }] = await sql.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${JOBS}`);
      if (n === FILLER + 2500) return;
      throw new Error(`Existing ${JOBS} has ${n} rows; expected ${FILLER + 2500}. Use --reseed to replace it.`);
    }
  }
  await sql.unsafe(`CREATE SCHEMA ${SCHEMA}`);
  await sql.unsafe(`CREATE TABLE ${JOBS} (id serial PRIMARY KEY, name text NOT NULL, status text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
    idempotency_key text, result jsonb, finished_at timestamptz)`);
  await sql.unsafe(`CREATE UNIQUE INDEX uniq_minion_jobs_idempotency ON ${JOBS} (idempotency_key) WHERE idempotency_key IS NOT NULL`);
  await sql.unsafe(`CREATE INDEX idx_minion_jobs_status ON ${JOBS} (status)`);
  await sql.unsafe(`INSERT INTO ${JOBS} (name, status, data, idempotency_key, result, finished_at)
    SELECT CASE WHEN g % 7 = 0 THEN 'subagent' ELSE 'sync' END,
           CASE WHEN g % 100 = 0 THEN 'dead' WHEN g % 97 = 0 THEN 'cancelled' ELSE 'completed' END,
           pg_catalog.jsonb_build_object('source_id', 'default', 'pad', pg_catalog.repeat('x', 300)),
           CASE WHEN g % 3 = 0 THEN 'job:' || pg_catalog.md5(g::text) END, pg_catalog.jsonb_build_object('pad', pg_catalog.repeat('y', 200)), pg_catalog.now()
      FROM pg_catalog.generate_series(1, $1::int) g`, [FILLER]);
  const key = `'dream:synth-v2:${encodeURIComponent(IDENTITY)}:filename:transcript-' || t || '.md:' || pg_catalog.substr(pg_catalog.md5(t::text),1,16)`;
  await sql.unsafe(`INSERT INTO ${JOBS} (name, status, data, idempotency_key, finished_at)
    SELECT 'subagent', 'completed', '{"source_id":"bench"}', ${key}, pg_catalog.now() FROM pg_catalog.generate_series(1, 1000) t`);
  await sql.unsafe(`INSERT INTO ${JOBS} (name, status, data, idempotency_key, finished_at)
    SELECT 'subagent', 'completed', '{"source_id":"bench"}', ${key} || ':c' || c || 'of3', pg_catalog.now() FROM pg_catalog.generate_series(1001, 1500) t, pg_catalog.generate_series(0, 2) c`);
  await sql.unsafe(`VACUUM ANALYZE ${JOBS}`);
}

async function main() {
  // The driver lets URL query parameters override the startup database. Check the server before any writes.
  const [{ actual }] = await sql.unsafe<{ actual: string }[]>('SELECT pg_catalog.current_database() AS actual');
  if (actual !== database) throw new Error(`Connected to ${actual}, not ${database}; refusing to write the benchmark fixture.`);
  await sql.unsafe('SET search_path = pg_catalog');
  const seedStart = performance.now();
  await seed();
  const seedMs = performance.now() - seedStart;
  const picked = [...Array.from({ length: 33 }, (_, i) => 1 + i * 30), ...Array.from({ length: 33 }, (_, i) => 1001 + i * 15)];
  const hashes = await sql.unsafe(`SELECT t, pg_catalog.substr(pg_catalog.md5(t::text),1,16) AS h FROM pg_catalog.unnest($1::int[]) t`, [picked]) as Array<{ t: number; h: string }>;
  const transcripts = hashes.map(r => transcript(r.t, r.h));
  const keys = (await sql.unsafe(`SELECT idempotency_key FROM ${JOBS} WHERE idempotency_key LIKE $1`, ['dream:synth-v2:%']) as Array<{ idempotency_key: string }>)
    .map(r => r.idempotency_key);

  let t0 = performance.now();
  const oldRows: Array<{ id: number; idempotency_key: string }> = [];
  for (const r of hashes) oldRows.push(...await sql.unsafe(OLD_SQL, [prefix(r.t, r.h)]) as Array<{ id: number; idempotency_key: string }>);
  const oldMs = performance.now() - t0;
  t0 = performance.now();
  const batched = await loadCompletedSynthChildren(fixtureLookupEngine, keys, transcripts, IDENTITY);
  const newMs = performance.now() - t0;
  const newRows = transcripts.flatMap(t => batched.get(t.filePath) ?? []);

  const ids = (rows: Array<{ id: number }>) => rows.map(r => Number(r.id)).sort((a, b) => a - b).join(',');
  const [{ n: total }] = await sql.unsafe(`SELECT count(*)::int AS n FROM ${JOBS}`) as Array<{ n: number }>;
  const result = {
    minion_jobs_rows: total, transcripts: transcripts.length, seed_ms: Math.round(seedMs),
    per_transcript: { statements: transcripts.length, rows: oldRows.length, elapsed_ms: Math.round(oldMs) },
    batched: { statements: batchedStatements, rows: newRows.length, elapsed_ms: Number(newMs.toFixed(1)) },
    rows_equal: ids(oldRows) === ids(newRows),
  };
  if (process.argv.includes('--json')) console.log(JSON.stringify(result));
  else {
    console.log(`minion_jobs rows ${total}, ${transcripts.length} completed transcripts (seed ${result.seed_ms} ms)`);
    console.log(`per-transcript  ${transcripts.length} statements  ${oldRows.length} rows  ${result.per_transcript.elapsed_ms} ms`);
    console.log(`batched         ${batchedStatements} statement(s) ${newRows.length} rows  ${result.batched.elapsed_ms} ms`);
    console.log(`rows equal: ${result.rows_equal}`);
  }
  if (!result.rows_equal) process.exitCode = 1;
}

try {
  await main();
} finally {
  await sql.end();
}
