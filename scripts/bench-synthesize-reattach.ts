/**
 * Managed synthesize re-attach lookup benchmark (#11044). Seeds a synthetic minion_jobs (default 1,100,000 filler
 * rows plus 1,000 single and 500 three-chunk synth-v2 keys) in its own schema, then times, for 66 completed
 * transcripts (33 single, 33 chunked): (1) the old per-transcript prefix statement, one call per transcript, and
 * (2) loadCompletedSynthChildren, the single exact-key statement. Both must find the same rows.
 *
 * Usage: DATABASE_URL=postgres://... bun scripts/bench-synthesize-reattach.ts [--filler 1100000] [--reseed] [--json]
 * Postgres only, synthetic data only. Creates (and with --reseed recreates) schema bench_synth_reattach on the
 * target and nothing else: use a scratch database.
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
const OLD_SQL = "SELECT id,idempotency_key FROM minion_jobs WHERE status='completed' AND (idempotency_key=$1 OR left(idempotency_key,length($1)+2)=$1||':c') ORDER BY id";

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required (a scratch Postgres); refusing to run.');
  process.exit(2);
}
const sql = postgres(process.env.DATABASE_URL, { max: 1, prepare: false, onnotice: () => {}, connection: { search_path: SCHEMA } });
const engine = { kind: 'postgres', executeRaw: (text: string, params: unknown[] = []) => sql.unsafe(text, params as never[]) } as unknown as BrainEngine;

const transcript = (t: number, hash: string): DiscoveredTranscript =>
  ({ filePath: `/bench/corpus/transcript-${t}.md`, basename: `transcript-${t}`, content: '', contentHash: hash.padEnd(64, '0') } as DiscoveredTranscript);
const prefix = (t: number, hash: string) => `dream:synth-v2:${encodeURIComponent(IDENTITY)}:filename:transcript-${t}.md:${hash}`;

async function seed(): Promise<void> {
  const [existing] = await sql.unsafe(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = $1 AND tablename = 'minion_jobs'`, [SCHEMA]);
  if (existing!.n && !process.argv.includes('--reseed')) {
    const [{ n }] = await sql.unsafe('SELECT count(*)::int AS n FROM minion_jobs') as Array<{ n: number }>;
    if (n === FILLER + 2500) return;
  }
  await sql.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await sql.unsafe(`CREATE SCHEMA ${SCHEMA}`);
  await sql.unsafe(`CREATE TABLE minion_jobs (id serial PRIMARY KEY, name text NOT NULL, status text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
    idempotency_key text, result jsonb, finished_at timestamptz)`);
  await sql.unsafe('CREATE UNIQUE INDEX uniq_minion_jobs_idempotency ON minion_jobs (idempotency_key) WHERE idempotency_key IS NOT NULL');
  await sql.unsafe('CREATE INDEX idx_minion_jobs_status ON minion_jobs (status)');
  await sql.unsafe(`INSERT INTO minion_jobs (name, status, data, idempotency_key, result, finished_at)
    SELECT CASE WHEN g % 7 = 0 THEN 'subagent' ELSE 'sync' END,
           CASE WHEN g % 100 = 0 THEN 'dead' WHEN g % 97 = 0 THEN 'cancelled' ELSE 'completed' END,
           jsonb_build_object('source_id', 'default', 'pad', repeat('x', 300)),
           CASE WHEN g % 3 = 0 THEN 'job:' || md5(g::text) END, jsonb_build_object('pad', repeat('y', 200)), now()
      FROM generate_series(1, $1::int) g`, [FILLER]);
  const key = `'dream:synth-v2:${encodeURIComponent(IDENTITY)}:filename:transcript-' || t || '.md:' || substr(md5(t::text),1,16)`;
  await sql.unsafe(`INSERT INTO minion_jobs (name, status, data, idempotency_key, finished_at)
    SELECT 'subagent', 'completed', '{"source_id":"bench"}', ${key}, now() FROM generate_series(1, 1000) t`);
  await sql.unsafe(`INSERT INTO minion_jobs (name, status, data, idempotency_key, finished_at)
    SELECT 'subagent', 'completed', '{"source_id":"bench"}', ${key} || ':c' || c || 'of3', now() FROM generate_series(1001, 1500) t, generate_series(0, 2) c`);
  await sql.unsafe('VACUUM ANALYZE minion_jobs');
}

async function main() {
  const seedStart = performance.now();
  await seed();
  const seedMs = performance.now() - seedStart;
  const picked = [...Array.from({ length: 33 }, (_, i) => 1 + i * 30), ...Array.from({ length: 33 }, (_, i) => 1001 + i * 15)];
  const hashes = await sql.unsafe(`SELECT t, substr(md5(t::text),1,16) AS h FROM unnest($1::int[]) t`, [picked]) as Array<{ t: number; h: string }>;
  const transcripts = hashes.map(r => transcript(r.t, r.h));
  const keys = (await sql.unsafe('SELECT idempotency_key FROM minion_jobs WHERE idempotency_key LIKE $1', ['dream:synth-v2:%']) as Array<{ idempotency_key: string }>)
    .map(r => r.idempotency_key);

  let t0 = performance.now();
  const oldRows: Array<{ id: number; idempotency_key: string }> = [];
  for (const r of hashes) oldRows.push(...await sql.unsafe(OLD_SQL, [prefix(r.t, r.h)]) as Array<{ id: number; idempotency_key: string }>);
  const oldMs = performance.now() - t0;
  t0 = performance.now();
  const batched = await loadCompletedSynthChildren(engine, keys, transcripts, IDENTITY);
  const newMs = performance.now() - t0;
  const newRows = transcripts.flatMap(t => batched.get(t.filePath) ?? []);

  const ids = (rows: Array<{ id: number }>) => rows.map(r => Number(r.id)).sort((a, b) => a - b).join(',');
  const [{ n: total }] = await sql.unsafe('SELECT count(*)::int AS n FROM minion_jobs') as Array<{ n: number }>;
  const result = {
    minion_jobs_rows: total, transcripts: transcripts.length, seed_ms: Math.round(seedMs),
    per_transcript: { statements: transcripts.length, rows: oldRows.length, elapsed_ms: Math.round(oldMs) },
    batched: { statements: 1, rows: newRows.length, elapsed_ms: Number(newMs.toFixed(1)) },
    rows_equal: ids(oldRows) === ids(newRows),
  };
  if (process.argv.includes('--json')) console.log(JSON.stringify(result));
  else {
    console.log(`minion_jobs rows ${total}, ${transcripts.length} completed transcripts (seed ${result.seed_ms} ms)`);
    console.log(`per-transcript  ${transcripts.length} statements  ${oldRows.length} rows  ${result.per_transcript.elapsed_ms} ms`);
    console.log(`batched         1 statement    ${newRows.length} rows  ${result.batched.elapsed_ms} ms`);
    console.log(`rows equal: ${result.rows_equal}`);
  }
  await sql.end();
  if (!result.rows_equal) process.exit(1);
}

await main();
