import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { enableEpisodes, episodeStatus, queryEpisodes, purgeEpisodes } from '../src/core/episodes/service.ts';
import { episodesDue, syncEpisodes } from '../src/core/episodes/sync.ts';
import { assertSafeE2eDatabaseUrl } from '../test/helpers/db-guard.ts';

function percentile(times: number[], p: number) {
  return Math.round([...times].sort((a, b) => a - b)[Math.ceil(times.length * p) - 1] * 100) / 100;
}

const postgres = process.argv.includes('--postgres');
const url = postgres ? process.env.DATABASE_URL : '';
if (postgres) {
  if (!url || new URL(url).hostname !== '127.0.0.1' || new URL(url).pathname !== '/gbrain_test') throw Error('Use a disposable loopback gbrain_test database');
  assertSafeE2eDatabaseUrl(url);
}
const home = mkdtempSync(join(tmpdir(), 'episodes-bench-'));
process.env.GBRAIN_HOME = home;
const engine: BrainEngine = postgres ? new PostgresEngine() : new PGLiteEngine();
const source = `bench-${randomUUID().slice(0, 12)}`;
const scope = { source_id: source, tenant: 'lab', room: 'dev', project: 'bench' };
const path = join(home, 'stream.jsonl');
const input = { id: 'main', origin: 'portable' as const, producer: 'ci', principal: 'job', path };
const sizes = async () => {
  const [row] = await engine.executeRaw<{ bytes: string; indexes: string }>(`SELECT sum(pg_total_relation_size(t))::text AS bytes,
    sum(pg_indexes_size(t))::text AS indexes
    FROM unnest(ARRAY['episode_enrollments'::regclass,'episode_evidence'::regclass,'episode_replay_seals'::regclass]) t`);
  return { bytes: Number(row.bytes), indexes: Number(row.indexes) };
};

async function run() {
  await engine.connect({ database_url: url ?? '' });
  await engine.initSchema();
  await engine.executeRaw('INSERT INTO sources (id,name) VALUES ($1,$1)', [source]);
  const initial = await sizes();
  const off: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    if (await episodesDue(engine, new Date())) throw Error('Disabled collection was due');
    off.push(performance.now() - t);
  }
  writeFileSync(path, '');
  await enableEpisodes(engine, { ...scope, inputs: [input], readers: [], dictionary: [] });
  const sync: number[] = [];
  const lags: number[] = [];
  const started = performance.now();
  let n = 0;
  for (const target of [1000, 10000]) {
    while (n < target) {
      const batch = Array.from({ length: 100 }, () => {
        n++;
        return JSON.stringify({
          schema_version: 'engineering-event/v1', ...scope, producer_stream: 'main', seq: n,
          event_id: `e${n}`, occurred_at: new Date().toISOString(), run_id: `r${Math.ceil(n / 20)}`,
          kind: 'tool_result', status: n % 5 ? 'ok' : 'error', tool: 'test', call_id: `c${n}`,
          provenance: 'observed', cited_event_ids: [], unknown_fields: [],
        });
      });
      appendFileSync(path, batch.join('\n') + '\n');
      const t = performance.now();
      const result = await syncEpisodes(engine, source, scope.project);
      sync.push(performance.now() - t);
      if (!('inserted' in result) || result.inserted !== 100) throw Error('Batch not ingested');
      if (typeof result.lag_ms === 'number') lags.push(result.lag_ms);
    }
    const reads: number[] = [];
    let replyBytes = 0;
    for (let i = 0; i < 11; i++) {
      const t = performance.now();
      const page = await queryEpisodes(engine, { ...scope, view: 'timeline', tool: 'test', limit: 25 });
      if (!Array.isArray(page.items) || page.items.length !== 25) throw Error('Page not searchable');
      reads.push(performance.now() - t);
      replyBytes = Buffer.byteLength(JSON.stringify(page));
    }
    const status = await episodeStatus(engine, scope);
    if (status.count !== n) throw Error('Count mismatch');
    const size = await sizes();
    const bytes = size.bytes - initial.bytes;
    const first = reads.shift();
    console.log(JSON.stringify({
      engine: engine.kind, n, bytes_with_indexes: bytes, bytes_per_event: bytes / n,
      index_bytes_per_event: (size.indexes - initial.indexes) / n,
      projected_bytes_30d_at_1000_per_day: Math.ceil(bytes / n * 30000),
      disabled_due_ms: [percentile(off, .5), percentile(off, .95)], cold_page_ms: first,
      lag_ms: [percentile(lags, .5), percentile(lags, .95)], elapsed_ms: Math.round(performance.now() - started),
      returned_rows: 25, returned_bytes: replyBytes,
      events_per_sync_second: Math.round(1000 * n / sync.reduce((a, b) => a + b)),
      sync_ms: [percentile(sync, .5), percentile(sync, .95)], read_ms: [percentile(reads, .5), percentile(reads, .95)],
      peak_rss_kib: process.resourceUsage().maxRSS, model_calls: 0,
    }));
  }
  const preview = await purgeEpisodes(engine, scope, 'preview');
  await purgeEpisodes(engine, scope, preview.token!);
  await engine.executeRaw('DELETE FROM sources WHERE id=$1', [source]);
}

try { await run(); }
finally {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
}
