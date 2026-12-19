/**
 * #11868: engineering episodes at scale. Rows read are counted under EXPLAIN ANALYZE of every SELECT sent to
 * episode_evidence, with sequential scans off so each statement gets the plan a large partition gets.
 * - A cursor page reuses the projection its first page built instead of reading and projecting the partition again,
 *   and a first page reads the partition once (its count and expiry come from the rows it reads).
 * - A sync and `status` read the expired rows, not every row's bytes: the partition's totals are kept with the
 *   enrollment, and they stay exact through prune and when another writer left none.
 * - An input file past the read limit says which limit.
 * Fails when: a page runs a stats scan and a full read, publish and status sum the partition, or boundedFile answers a
 * bare episodes_invalid.
 */
import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { episodeError } from '../src/core/episodes/errors.ts';
import { boundedFile } from '../src/core/episodes/portable.ts';
import { enableEpisodes, episodeStatus, queryEpisodes } from '../src/core/episodes/service.ts';
import { syncEpisodes } from '../src/core/episodes/sync.ts';
import { episodeEngine } from './helpers/episode-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const current = episodeEngine();
const scope = { source_id: 'default', tenant: 'lab', room: 'dev', project: 'scale' };

/** A live portable partition; `add(n)` appends n tool results to its stream and syncs them. */
async function partition(engine: BrainEngine, home: string) {
  const path = join(home, 'stream.jsonl');
  writeFileSync(path, '');
  await enableEpisodes(engine, { ...scope, inputs: [{ id: 'main', origin: 'portable', producer: 'ci', principal: 'job', path }], readers: [], dictionary: [] });
  let n = 0;
  return async (count: number) => {
    const lines = Array.from({ length: count }, () => {
      n++;
      return JSON.stringify({
        schema_version: 'engineering-event/v1', ...scope, producer_stream: 'main', seq: n, event_id: `e${n}`,
        occurred_at: new Date().toISOString(), run_id: `r${Math.ceil(n / 20)}`, kind: 'tool_result', status: n % 5 ? 'ok' : 'error',
        tool: 'test', call_id: `c${n}`, provenance: 'observed', cited_event_ids: [], unknown_fields: [],
      });
    });
    appendFileSync(path, lines.join('\n') + '\n');
    expect(await syncEpisodes(engine, scope.source_id, scope.project)).toMatchObject({ inserted: count });
  };
}

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };

function evidenceRows(node: PlanNode): number {
  const own = node['Relation Name'] === 'episode_evidence'
    ? (Number(node['Actual Rows'] ?? 0) + Number(node['Rows Removed by Filter'] ?? 0)) * Number(node['Actual Loops'] ?? 1)
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + evidenceRows(child), 0);
}

/**
 * Rows that the SELECTs `run` sends to episode_evidence read (those `match` keeps), under EXPLAIN ANALYZE with sequential
 * scans off. A transaction handle that hands its statements to the engine is counted once.
 */
async function evidenceRowsRead(engine: BrainEngine, run: () => Promise<unknown>, match: (sql: string) => boolean = () => true): Promise<number> {
  const seen: Array<{ sql: string; params?: unknown[] }> = [];
  const patched = new WeakSet<object>();
  let depth = 0;
  const capture = (target: BrainEngine) => {
    if (patched.has(target)) return () => {};
    patched.add(target);
    const executeRaw = target.executeRaw;
    target.executeRaw = async function (this: BrainEngine, sql: string, params?: unknown[], opts?: never) {
      if (depth === 0 && sql.includes('episode_evidence') && /^\s*SELECT\b/i.test(sql) && match(sql)) seen.push({ sql, params });
      depth++;
      try { return await executeRaw.call(this, sql, params, opts); } finally { depth--; }
    } as typeof target.executeRaw;
    return () => {
      target.executeRaw = executeRaw;
      patched.delete(target);
    };
  };
  const transaction = engine.transaction;
  engine.transaction = async function (this: BrainEngine, fn: (tx: BrainEngine) => Promise<unknown>) {
    return transaction.call(this, async (tx: BrainEngine) => {
      const release = capture(tx);
      try { return await fn(tx); } finally { release(); }
    });
  } as typeof engine.transaction;
  const release = capture(engine);
  try { await run(); } finally {
    engine.transaction = transaction;
    release();
  }
  let rows = 0;
  for (const { sql, params } of seen) {
    const [plan] = await engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL enable_seqscan = off');
      return tx.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    });
    const doc = plan!['QUERY PLAN'];
    for (const entry of (typeof doc === 'string' ? JSON.parse(doc) : doc) as Array<{ Plan: PlanNode }>) rows += evidenceRows(entry.Plan);
  }
  return rows;
}

/** Active rows and bytes, counted over the whole table. */
async function exact(engine: BrainEngine) {
  const [row] = await engine.executeRaw<{ count: number; bytes: number }>(
    `SELECT count(*)::int AS count, coalesce(sum(octet_length(data::text)),0)::bigint AS bytes FROM episode_evidence WHERE expires_at > clock_timestamp()`);
  return { count: Number(row!.count), bytes: Number(row!.bytes) };
}

test('a cursor page reuses the projection of its first page, and a first page reads the partition once', async () => {
  const engine = current();
  const home = mkdtempSync(join(tmpdir(), 'episodes-scale-'));
  await withEnv({ GBRAIN_HOME: home }, async () => {
    const add = await partition(engine, home);
    for (let i = 0; i < 3; i++) await add(100);
    const q = { ...scope, view: 'timeline' as const, tool: 'test', limit: 25 };
    let first: Record<string, unknown> = {};
    const firstRows = await evidenceRowsRead(engine, async () => { first = await queryEpisodes(engine, q); });
    expect(first).toMatchObject({ total: 300, coverage: { observed: 300 } });
    expect(firstRows).toBe(300);
    let second: Record<string, unknown> = {};
    const secondRows = await evidenceRowsRead(engine, async () => { second = await queryEpisodes(engine, { ...q, cursor: first.cursor as string }); });
    expect(secondRows).toBe(0);
    expect(second.items).toHaveLength(25);
    expect(second.items).not.toEqual(first.items);
    // Another walk takes the entry; the same cursor, read afresh, gives the same page.
    await queryEpisodes(engine, { ...q, outcome: 'ok', limit: 10 });
    expect(await queryEpisodes(engine, { ...q, cursor: first.cursor as string })).toEqual(second);
  }).finally(() => rmSync(home, { recursive: true, force: true }));
}, 120_000);

test('a sync and status read the expired rows, not the partition, and their totals stay exact', async () => {
  const engine = current();
  const home = mkdtempSync(join(tmpdir(), 'episodes-scale-'));
  await withEnv({ GBRAIN_HOME: home }, async () => {
    const add = await partition(engine, home);
    for (let i = 0; i < 3; i++) await add(100);
    // The statements that count rows and sum their bytes (master: the 310-row partition, in publish and again in status).
    expect(await evidenceRowsRead(engine, async () => {
      await add(10);
      await episodeStatus(engine, scope);
    }, sql => sql.includes('octet_length('))).toBeLessThan(10);
    expect(await episodeStatus(engine, scope)).toMatchObject(await exact(engine));
    // Expired rows leave the counts at once, and the totals follow when the next sync prunes them.
    await engine.executeRaw(`UPDATE episode_evidence SET expires_at = now() - interval '1 day'
      WHERE event_id IN (SELECT 'e' || g FROM generate_series(1, 30) g)`);
    expect(await episodeStatus(engine, scope)).toMatchObject({ ...await exact(engine), count: 280 });
    await add(5);
    expect(await engine.executeRaw('SELECT count(*)::int AS n FROM episode_evidence')).toEqual([{ n: 285 }]);
    expect(await episodeStatus(engine, scope)).toMatchObject({ ...await exact(engine), count: 285 });
    // Totals another writer did not keep are counted once, then kept again.
    await engine.executeRaw(`UPDATE episode_enrollments SET state = state - 'stored'`);
    expect(await episodeStatus(engine, scope)).toMatchObject(await exact(engine));
    await add(5);
    expect(await episodeStatus(engine, scope)).toMatchObject({ ...await exact(engine), count: 290 });
  }).finally(() => rmSync(home, { recursive: true, force: true }));
}, 120_000);

test('an input file past the read limit names the limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'episodes-limit-'));
  try {
    const path = join(dir, 'events.jsonl');
    writeFileSync(path, 'x'.repeat(1048577));
    const error = await boundedFile(path).then(() => null, (e: unknown) => e);
    expect(error).toMatchObject({ code: 'episodes_invalid' });
    const envelope = episodeError(error);
    expect(envelope.detail).toBe('events.jsonl is 1048577 bytes; an episode input file is read only up to 1048576 bytes (1 MiB).');
    expect(envelope.why).toBe(envelope.detail);
    writeFileSync(path, 'x'.repeat(1048576));
    expect(await boundedFile(path)).toHaveLength(1048576);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
