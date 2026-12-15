/**
 * The git sync hold reads (src/core/persistence/sync-holds.ts readGitSourceHolds, readGitHoldRetryPaths and
 * buildHoldReport's summary and mirror reads) reach op_checkpoints and sources through the typed members
 * readGitHoldRecords, readGitHoldRetryRequest and readGitHoldReportInputs (engine-sql/sync-hold-reads.ts). On PGLite
 * and Postgres those members send the statements and binds the helpers sent through `executeRaw` before they were
 * members. A drift here changes a query plan, a row order or a result on one engine alone, which parity cannot see.
 *
 * Protects: every hold statement equals the old raw statement byte for byte, with the same binds (null source ids and
 * run id when none is given; the `<source>:<incarnation>` fingerprint), including the row order clause (`ORDER BY
 * s.id,h.fingerprint` under the database collation). Fails when a member reorders a clause, adds a collation,
 * renumbers a placeholder, changes whitespace or binds a value differently. The report's three reads run in parallel,
 * so this pins them as a set; the other helpers are pinned in call order. Postgres runs on the recording fake (no
 * database); PGLite runs a real engine with its `executeRaw` recorded.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { buildHoldReport, readGitHoldRetryPaths, readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

const OLD_RECORDS = `SELECT CASE WHEN COALESCE(s.config->>'mirror_read_only','false')='true' THEN jsonb_set(h.completed_keys->0,'{read_only_checkout}','true'::jsonb) ELSE h.completed_keys->0 END AS record FROM op_checkpoints h
    JOIN sources s ON s.id=h.completed_keys->0->>'source_id' AND s.incarnation::text=h.completed_keys->0->>'incarnation'
    WHERE h.op=$1 AND ($2::text[] IS NULL OR s.id=ANY($2::text[])) AND ($3::text IS NULL OR h.completed_keys->0->>'run_id'=$3)
    ORDER BY s.id,h.fingerprint`;
const OLD_RETRY = 'SELECT completed_keys FROM op_checkpoints WHERE op=$1 AND fingerprint=$2';
const OLD_SUMMARY = `SELECT COALESCE((completed_keys->0->>'count')::int,0) AS count,
      COALESCE((completed_keys->0->>'drift')::int,0) AS drift,
      COALESCE((completed_keys->0->>'images')::int,0) AS images, COALESCE((completed_keys->0->>'fences')::int,0) AS fences, COALESCE((completed_keys->0->>'stalled')::int,0) AS stalled,
      COALESCE((completed_keys->0->>'concurrent')::int,0) AS concurrent, COALESCE((completed_keys->0->>'dirty')::int,0) AS dirty
    FROM op_checkpoints WHERE op=$1 AND fingerprint=$2`;
const OLD_MIRROR = "SELECT config->>'mirror_read_only' AS mirror FROM sources WHERE id=$1";
const OLD = new Set([OLD_RECORDS, OLD_RETRY, OLD_SUMMARY, OLD_MIRROR]);

const POLICY = { mode: 'hold', cap: 50 } as never;

/** The helper calls a sync of an added folder makes, in a sync's order; the report last. */
async function holdRound(engine: BrainEngine): Promise<void> {
  await readGitSourceHolds(engine, { sourceIds: ['notes'] });
  await readGitSourceHolds(engine);
  await readGitHoldRetryPaths(engine, 'notes', '1');
  await buildHoldReport(engine, { sourceId: 'notes', incarnation: '1', runId: 'run-1', remote: false, policy: POLICY, screened: 1 });
}

const SEQUENCE = [
  { text: OLD_RECORDS, params: ['sync-hold', ['notes'], null] },
  { text: OLD_RECORDS, params: ['sync-hold', null, null] },
  { text: OLD_RETRY, params: ['sync-hold-retry', 'notes:1'] },
];
/** The report's reads, sorted by text. */
const REPORT = [
  { text: OLD_RECORDS, params: ['sync-hold', ['notes'], 'run-1'] },
  { text: OLD_SUMMARY, params: ['sync-hold-summary', 'notes:1'] },
  { text: OLD_MIRROR, params: ['notes'] },
];
const byText = (a: { text: string }, b: { text: string }) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0);

function check(sent: Array<{ text: string; params: unknown[] }>) {
  expect(sent.slice(0, 3)).toEqual(SEQUENCE);
  expect(sent.slice(3).sort(byText)).toEqual(REPORT);
}

let pglite: PGLiteEngine;
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
}, 120_000);
afterAll(async () => { await pglite.disconnect(); });

test('Postgres: the hold reads send the old statements with the old binds', async () => {
  const fake = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  await holdRound(engine);
  check(fake.statements().filter(s => OLD.has(s.text)).map(s => ({ text: s.text, params: s.params })));
});

test('PGLite: the hold reads send the old statements with the old binds', async () => {
  const sent: Array<{ text: string; params: unknown[] }> = [];
  const target = pglite as unknown as Record<string, unknown>;
  const executeRaw = pglite.executeRaw.bind(pglite);
  target.executeRaw = (text: string, params?: unknown[], opts?: unknown) => {
    if (OLD.has(text)) sent.push({ text, params: params ?? [] });
    return executeRaw(text, params, opts as never);
  };
  try { await holdRound(pglite); } finally { delete target.executeRaw; }
  check(sent);
}, 60_000);
