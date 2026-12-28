/**
 * #11104: `persistence_terminal_failures` (`readTerminalFailureSummary`) O(N) set-based aggregate.
 *
 * 1. Protects: the set-based CTE aggregate (`supersessionAggregateCtes`) matches the correlated `supersessionSql`
 *    predicate row for row across all six supersession branches, `resolved` vs `settled`, connector retry lineage
 *    (up to 32 hops and capped at 33), recovery holders, compacted receipts, and archived sources; and finishes well
 *    under `TERMINAL_STATEMENT_MS` (5 s) on Postgres with ~5,000 failed receipts and hundreds of later receipts per
 *    slug instead of timing out as `unknown` (doctor --alert exit 18).
 * 2. Fails when: the aggregate regresses to a correlated per-failed-row scan over `persistence_requests`, drops a
 *    supersession branch or `resolved`/`settled` distinction, or detoasts committed intents on non-connector slugs.
 * 3. Backends: PGLite in-memory and isolated Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  CONNECTOR_RETRY_LINEAGE_MAX_DEPTH,
  CONNECTION_MESSAGE_PATTERN,
  LEGACY_PUBLICATION_PREFIX,
  supersessionSql,
  terminalKnockOnSql,
} from '../src/core/persistence/terminal-classify.ts';
import {
  readTerminalFailureSummary,
  TERMINAL_HISTORICAL_SQL,
  TERMINAL_STATEMENT_MS,
  terminalFailureSummarySql,
} from '../src/core/persistence/terminal-failures.ts';
import { SYNC_PASS_SUPERSEDED } from '../src/core/persistence/sync-checkpoint-replaced.ts';
import { terminalFailuresCheck } from '../src/commands/doctor/checks/persistence-requests.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const ROUTED_MESSAGE = (r: string) => `CASE
    WHEN ${r}.error_code='source_changed' AND ${r}.error_detail->>'reason' IS NULL THEN left(${r}.error_message, 500)
    WHEN ${r}.error_code IN ('storage_error','writer_coordinator_required') AND ${r}.error_detail IS NULL AND ${r}.error_message LIKE '${LEGACY_PUBLICATION_PREFIX}%' THEN '${LEGACY_PUBLICATION_PREFIX}'
    WHEN ${r}.error_code='storage_error' AND ${r}.error_message ~* '${CONNECTION_MESSAGE_PATTERN}' THEN 'connection closed' END`;
const HISTORICAL_BY_BUILD = (b: string) => `COALESCE(${Object.values(TERMINAL_HISTORICAL_SQL).map(sql => sql(b)).join(' OR ')}, false)`;
const BUILD = (r: string) => `COALESCE(${r}.error_detail->'attempt'->>'consumer_version', ${r}.admitter_version)`;
const ENDED = (r: string) => `COALESCE(${r}.completed_at, ${r}.updated_at)`;
const TERMINAL = (r: string) => `${r}.state IN ('failed','conflict','cancelled')`;
const SCHEMA_AWARE_REASON = (r: string) => `COALESCE(${r}.error_detail->>'reason', CASE WHEN ${r}.error_detail->>'origin'='owner_exception' AND ${r}.error_detail->>'errno' IN ('42P01','42703') THEN 'schema_missing' END)`;
const RECOVERY = (r: string) => `(${r}.recovery IS NOT NULL AND ${r}.state IN ('committed','recovering','failed','conflict','cancelled'))`;

const daysSql = Array.from({ length: 7 }, (_, i) =>
  `count(*) FILTER (WHERE state IN ('failed','conflict','cancelled') AND NOT settled AND ended_at <= now()-interval '${i + 1} day' AND ended_at > now()-interval '${i + 2} day')::int AS d${i + 2}`,
).join(',\n      ');

const ORDER_BY = `ORDER BY source_id COLLATE "C", 1, state COLLATE "C", error_code COLLATE "C", origin COLLATE "C", reason COLLATE "C", cause COLLATE "C", operation COLLATE "C",
  intent_kind COLLATE "C", has_recovery, blocked_reason COLLATE "C", compacted, knock_on, routed_message COLLATE "C", build COLLATE "C", resolved`;

function referenceCorrelatedSql(): string {
  return `WITH base AS (
      SELECT r.id, r.request_id::text AS request_id, r.source_id, r.slug, r.digest, r.sequence, r.operation, r.intent->>'kind' AS intent_kind, r.state, r.error_code,
        r.error_detail->>'origin' AS origin, ${SCHEMA_AWARE_REASON('r')} AS reason, r.error_detail->>'cause' AS cause,
        r.recovery IS NOT NULL AS has_recovery, r.blocked_reason, r.compacted, ${terminalKnockOnSql('r')} AS knock_on,
        ${ROUTED_MESSAGE('r')} AS routed_message, ${BUILD('r')} AS build, ${ENDED('r')} AS ended_at
      FROM persistence_requests r JOIN sources s ON s.id=r.source_id AND s.archived IS NOT TRUE
      WHERE (${RECOVERY('r')} OR (${TERMINAL('r')} AND ${ENDED('r')} > now()-($1::int*interval '1 day')))
        AND ($2::text[] IS NULL OR r.source_id=ANY($2::text[]))
    ), resolved AS (
      SELECT r.id, EXISTS (SELECT 1 FROM persistence_requests c WHERE ${supersessionSql('r', 'c', 'r.intent_kind')} AND c.state='committed') AS settled
      FROM base r WHERE NOT r.has_recovery AND EXISTS (SELECT 1 FROM persistence_requests c WHERE ${supersessionSql('r', 'c', 'r.intent_kind')})
    ), tagged AS (
      SELECT b.*, (x.id IS NOT NULL OR (NOT b.has_recovery AND b.error_code='${SYNC_PASS_SUPERSEDED}')) AS resolved,
        (COALESCE(x.settled, false) OR (NOT b.has_recovery AND b.error_code='${SYNC_PASS_SUPERSEDED}')) AS settled,
        (b.has_recovery OR b.ended_at > now()-($3::int*interval '1 day')) AS in_window, ${HISTORICAL_BY_BUILD('b')} AS historical_build
      FROM base b LEFT JOIN resolved x ON x.id=b.id
    )
    SELECT GROUPING(state) AS set, source_id, state, error_code, origin, reason, cause, operation, intent_kind, has_recovery, blocked_reason, compacted, knock_on, routed_message, build, resolved,
      count(*) FILTER (WHERE in_window)::int AS rows, count(*) FILTER (WHERE in_window)::int AS in_window,
      count(*) FILTER (WHERE state IN ('failed','conflict','cancelled') AND NOT settled AND ended_at > now()-interval '1 day')::int AS n_24h,
      ${daysSql},
      to_char(min(ended_at) FILTER (WHERE in_window) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS oldest,
      count(DISTINCT slug) FILTER (WHERE in_window AND NOT resolved AND NOT has_recovery AND NOT historical_build)::int AS distinct_slugs,
      count(DISTINCT digest) FILTER (WHERE in_window AND NOT resolved AND NOT has_recovery AND NOT historical_build)::int AS distinct_intents,
      (array_agg(request_id ORDER BY sequence) FILTER (WHERE has_recovery))[1:20] AS recovery_ids,
      (array_agg(slug ORDER BY sequence) FILTER (WHERE has_recovery))[1:20] AS recovery_slugs
    FROM tagged
    GROUP BY GROUPING SETS ((source_id, state, error_code, origin, reason, cause, operation, intent_kind, has_recovery, blocked_reason, compacted, knock_on, routed_message, build, resolved), (source_id))
    ${ORDER_BY}`;
}

function productionSql(): string {
  return terminalFailureSummarySql();
}

function normalizeSummaryRow(row: Record<string, unknown>): Record<string, unknown> {
  const { oldest_age: _age, ...rest } = row;
  return rest;
}

function sortSummaryRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map(normalizeSummaryRow).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

for (const kind of testBackends()) describe(`#11104 terminal failure aggregate (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (kind === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = pg.engine;
      close = pg.close;
    } else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
  }, 120_000);

  afterAll(async () => { await close?.(); });

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM persistence_requests');
    await engine.executeRaw('DELETE FROM persistence_worktrees');
    await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
    await engine.executeRaw("INSERT INTO sources(id, name, local_path, config) VALUES ('source-a','source-a','/nonexistent/a','{}'), ('source-b','source-b','/nonexistent/b','{}'), ('source-arch','source-arch','/nonexistent/arch','{}')");
    await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'source-arch'");
  });

  test('set-based aggregate matches correlated supersessionSql row for row across all six branches', async () => {
    const wt = randomUUID();
    await engine.executeRaw('INSERT INTO persistence_worktrees(id, owner_host_id) VALUES ($1::uuid, gen_random_uuid())', [wt]);
    const incRows = await engine.executeRaw<{ id: string; incarnation: string }>('SELECT id, incarnation::text AS incarnation FROM sources');
    const inc = new Map(incRows.map(r => [r.id, r.incarnation]));

    const ins = async (opts: {
      source?: string; slug: string; op: string; digest: string; state: string;
      intent?: Record<string, unknown> | null; errorCode?: string | null; detail?: Record<string, unknown> | null;
      recovery?: Record<string, unknown> | null; compacted?: boolean; worktreeId?: string | null;
      principal?: string; ageHours?: number;
    }) => {
      const src = opts.source ?? 'source-a';
      const rid = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, worktree_id, authority, intent_bytes, terminal_reservation, state, intent, error_code, error_detail, recovery, compacted, completed_at, updated_at)
         VALUES ('local_cli', $1, $2::uuid, $3, $4, $5::uuid, $6, $7, $8::uuid, '{}'::jsonb, 1, 1, $9, $10::text::jsonb, $11, $12::text::jsonb, $13::text::jsonb, $14, now() - ($15::int * interval '1 hour'), now() - ($15::int * interval '1 hour'))`,
        [
          opts.principal ?? 'alice-example', rid, opts.op, src, inc.get(src), opts.slug, opts.digest,
          opts.worktreeId ?? null, opts.state, opts.intent ? JSON.stringify(opts.intent) : null,
          opts.errorCode ?? null, opts.detail ? JSON.stringify(opts.detail) : null,
          opts.recovery ? JSON.stringify(opts.recovery) : null, opts.compacted ?? false, opts.ageHours ?? 2,
        ],
      );
      return rid;
    };

    // Unresolved baseline
    await ins({ slug: 's/unres', op: 'remember', digest: 'd-unres', state: 'failed', errorCode: 'storage_error', ageHours: 5 });
    // Branch 1: same digest -> failed (resolved, !settled), queued (resolved, !settled), committed (resolved & settled), cancelled (!resolved)
    await ins({ slug: 's/dig-fail', op: 'remember', digest: 'd-df', state: 'failed', errorCode: 'storage_error', ageHours: 6 });
    await ins({ slug: 's/dig-fail', op: 'remember', digest: 'd-df', state: 'failed', errorCode: 'storage_error', ageHours: 3 });
    await ins({ slug: 's/dig-q', op: 'remember', digest: 'd-dq', state: 'failed', errorCode: 'storage_error', ageHours: 6 });
    await ins({ slug: 's/dig-q', op: 'remember', digest: 'd-dq', state: 'queued', ageHours: 1 });
    await ins({ slug: 's/dig-c', op: 'remember', digest: 'd-dc', state: 'failed', errorCode: 'storage_error', ageHours: 6 });
    await ins({ slug: 's/dig-c', op: 'remember', digest: 'd-dc', state: 'committed', ageHours: 1 });
    await ins({ slug: 's/dig-can', op: 'remember', digest: 'd-dcan', state: 'failed', errorCode: 'storage_error', ageHours: 6 });
    await ins({ slug: 's/dig-can', op: 'remember', digest: 'd-dcan', state: 'cancelled', errorCode: 'cancelled', ageHours: 1 });
    // Branch 2: page removal & put_page active/committed
    await ins({ slug: 's/rem-q', op: 'remember', digest: 'd-rq1', state: 'failed', errorCode: 'storage_error', ageHours: 26 });
    await ins({ slug: 's/rem-q', op: 'delete_page', digest: 'd-rq2', state: 'queued', ageHours: 1 });
    await ins({ slug: 's/rem-c', op: 'remember', digest: 'd-rc1', state: 'failed', errorCode: 'storage_error', ageHours: 26 });
    await ins({ slug: 's/rem-c', op: 'purge_page', digest: 'd-rc2', state: 'committed', ageHours: 1 });
    await ins({ slug: 's/put-run', op: 'put_page', digest: 'd-pr1', state: 'failed', errorCode: 'revision_conflict', ageHours: 4 });
    await ins({ slug: 's/put-run', op: 'remember', digest: 'd-pr2', state: 'running', ageHours: 1 });
    await ins({ slug: 's/put-com', op: 'put_page', digest: 'd-pc1', state: 'failed', errorCode: 'revision_conflict', ageHours: 4 });
    await ins({ slug: 's/put-com', op: 'remember', digest: 'd-pc2', state: 'committed', ageHours: 1 });
    // Branch 3: __managed_sync_checkpoint__ uncompacted & compacted vs non-checkpoint
    await ins({ slug: '__managed_sync_checkpoint__', op: 'submit_job', digest: 'd-cp1', state: 'failed', intent: { kind: 'managed_sync_checkpoint' }, errorCode: 'revision_conflict', ageHours: 4 });
    await ins({ slug: '__managed_sync_checkpoint__', op: 'submit_job', digest: 'd-cp2', state: 'failed', compacted: true, errorCode: 'revision_conflict', ageHours: 4 });
    await ins({ slug: '__managed_sync_checkpoint__', op: 'submit_job', digest: 'd-cp3', state: 'failed', intent: { kind: 'other_job' }, errorCode: 'revision_conflict', ageHours: 4 });
    await ins({ slug: '__managed_sync_checkpoint__', op: 'submit_job', digest: 'd-cp4', state: 'committed', compacted: true, ageHours: 1 });
    // Branch 4: put_page + later failed caller put_page vs owner put_page vs compacted
    await ins({ slug: 's/put-fc', op: 'put_page', digest: 'd-pfc1', state: 'failed', errorCode: 'revision_conflict', ageHours: 4 });
    await ins({ slug: 's/put-fc', op: 'put_page', digest: 'd-pfc2', state: 'failed', intent: { title: 't' }, errorCode: 'revision_conflict', ageHours: 1 });
    await ins({ slug: 's/put-fo', op: 'put_page', digest: 'd-pfo1', state: 'failed', errorCode: 'revision_conflict', ageHours: 4 });
    await ins({ slug: 's/put-fo', op: 'put_page', digest: 'd-pfo2', state: 'failed', intent: { kind: 'managed_repair' }, errorCode: 'revision_conflict', ageHours: 1 });
    await ins({ slug: 's/put-fcomp', op: 'put_page', digest: 'd-pfcomp1', state: 'failed', errorCode: 'revision_conflict', ageHours: 4 });
    await ins({ slug: 's/put-fcomp', op: 'put_page', digest: 'd-pfcomp2', state: 'failed', compacted: true, errorCode: 'revision_conflict', ageHours: 1 });
    // Branch 5: managed_sync_import / managed_sync_delete settled by put_page or worktree submit_job, not non-worktree/add_tag/compacted
    await ins({ slug: 's/sync-put', op: 'submit_job', digest: 'd-sp1', state: 'failed', intent: { kind: 'managed_sync_import' }, errorCode: 'storage_error', ageHours: 4 });
    await ins({ slug: 's/sync-put', op: 'put_page', digest: 'd-sp2', state: 'committed', ageHours: 1 });
    await ins({ slug: 's/sync-wt', op: 'submit_job', digest: 'd-sw1', state: 'failed', intent: { kind: 'managed_sync_delete' }, errorCode: 'storage_error', ageHours: 4 });
    await ins({ slug: 's/sync-wt', op: 'submit_job', digest: 'd-sw2', state: 'committed', worktreeId: wt, compacted: true, ageHours: 1 });
    await ins({ slug: 's/sync-nowt', op: 'submit_job', digest: 'd-snw1', state: 'failed', intent: { kind: 'managed_sync_import' }, errorCode: 'storage_error', ageHours: 4 });
    await ins({ slug: 's/sync-nowt', op: 'submit_job', digest: 'd-snw2', state: 'committed', intent: { kind: 'extract_takes' }, ageHours: 1 });
    await ins({ slug: 's/sync-tag', op: 'submit_job', digest: 'd-st1', state: 'failed', intent: { kind: 'managed_sync_import' }, errorCode: 'storage_error', ageHours: 4 });
    await ins({ slug: 's/sync-tag', op: 'add_tag', digest: 'd-st2', state: 'committed', ageHours: 1 });
    await ins({ slug: 's/sync-comp', op: 'submit_job', digest: 'd-sc1', state: 'failed', compacted: true, errorCode: 'storage_error', ageHours: 4 });
    await ins({ slug: 's/sync-comp', op: 'put_page', digest: 'd-sc2', state: 'committed', ageHours: 1 });
    // Branch 6: connector retry chain depth 2, depth 33 (exceeds 32), mismatched principal/kind/non-UUID
    const c1 = await ins({ slug: 's/conn-2', op: 'submit_job', digest: 'd-c1', state: 'failed', intent: { kind: 'connector_v2_import' }, errorCode: 'storage_error', ageHours: 6 });
    const c2 = await ins({ slug: 's/conn-2', op: 'submit_job', digest: 'd-c2', state: 'failed', intent: { kind: 'connector_v2_import', retryOf: c1 }, errorCode: 'storage_error', ageHours: 4 });
    await ins({ slug: 's/conn-2', op: 'submit_job', digest: 'd-c3', state: 'committed', intent: { kind: 'connector_v2_import', retryOf: c2 }, ageHours: 1 });
    const cm1 = await ins({ slug: 's/conn-mis', op: 'submit_job', digest: 'd-cm1', state: 'failed', intent: { kind: 'connector_v2_checkpoint' }, errorCode: 'storage_error', principal: 'alice-example', ageHours: 5 });
    await ins({ slug: 's/conn-mis', op: 'submit_job', digest: 'd-cm2', state: 'committed', intent: { kind: 'connector_v2_checkpoint', retryOf: cm1 }, principal: 'bob-example', ageHours: 1 });
    await ins({ slug: 's/conn-mis', op: 'submit_job', digest: 'd-cm3', state: 'committed', intent: { kind: 'connector_v2_checkpoint', retryOf: 'not-a-uuid' }, principal: 'alice-example', ageHours: 1 });
    await ins({ slug: 's/conn-mis', op: 'submit_job', digest: 'd-cm4', state: 'committed', intent: { kind: 'connector_v2_import', retryOf: cm1 }, principal: 'alice-example', ageHours: 1 });
    // Pass-superseded, recovery holder, archived source, d8 outside-window settled vs unsettled
    await ins({ slug: 's/pass-sup', op: 'submit_job', digest: 'd-ps1', state: 'cancelled', errorCode: SYNC_PASS_SUPERSEDED, ageHours: 4 });
    await ins({ slug: 's/rec', op: 'put_page', digest: 'd-rec1', state: 'failed', errorCode: 'storage_error', recovery: { step: 'git' }, ageHours: 50 });
    await ins({ slug: 's/rec', op: 'put_page', digest: 'd-rec1', state: 'committed', ageHours: 1 });
    await ins({ source: 'source-arch', slug: 's/arch', op: 'remember', digest: 'd-arch', state: 'failed', errorCode: 'storage_error', ageHours: 2 });
    await ins({ source: 'source-b', slug: 's/d8', op: 'remember', digest: 'd-d8', state: 'failed', errorCode: 'storage_error', ageHours: 180 });
    await ins({ source: 'source-b', slug: 's/d8-set', op: 'remember', digest: 'd-d8s', state: 'failed', errorCode: 'storage_error', ageHours: 180 });
    await ins({ source: 'source-b', slug: 's/d8-set', op: 'remember', digest: 'd-d8s', state: 'committed', ageHours: 1 });

    for (const sourceFilter of [null, ['source-a'], ['source-b'], ['source-arch']]) {
      const refRows = await engine.executeRaw<Record<string, unknown>>(referenceCorrelatedSql(), [8, sourceFilter, 7]);
      const optRows = await engine.executeRaw<Record<string, unknown>>(productionSql(), [8, sourceFilter, 7]);
      expect(sortSummaryRows(optRows)).toEqual(sortSummaryRows(refRows));
    }

    const summary = await readTerminalFailureSummary(engine);
    expect(summary.status).toBe('ok');
    if (summary.status !== 'ok') return;
    expect(summary.sources.map(s => s.source_id)).toEqual(['source-a', 'source-b']);
    const srcA = summary.sources.find(s => s.source_id === 'source-a')!;
    expect(srcA.active_blockers.length).toBe(1);
    expect(srcA.unresolved.distinct_slugs).toBe(11);
    expect(srcA.unresolved.distinct_intents).toBe(13);
    const srcB = summary.sources.find(s => s.source_id === 'source-b')!;
    expect(srcB.daily_7d[6]).toBe(1);

    // Verify 32-hop connector lineage cap on set-based aggregate (33rd ancestor stays unresolved; 1..32 resolve & settle).
    let prev = await ins({ slug: 's/conn-33', op: 'submit_job', digest: 'd-c33-0', state: 'failed', intent: { kind: 'connector_v2_delete' }, errorCode: 'storage_error', ageHours: 10 });
    for (let i = 1; i <= CONNECTOR_RETRY_LINEAGE_MAX_DEPTH; i++) {
      prev = await ins({ slug: 's/conn-33', op: 'submit_job', digest: `d-c33-${i}`, state: 'failed', intent: { kind: 'connector_v2_delete', retryOf: prev }, errorCode: 'storage_error', ageHours: 9 });
    }
    await ins({ slug: 's/conn-33', op: 'submit_job', digest: 'd-c33-end', state: 'committed', intent: { kind: 'connector_v2_delete', retryOf: prev }, ageHours: 1 });
    const after33 = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
    expect(after33.status).toBe('ok');
    if (after33.status !== 'ok') return;
    expect(after33.sources[0]!.unresolved.distinct_slugs).toBe(12);
    expect(after33.sources[0]!.unresolved.distinct_intents).toBe(14);
    expect(after33.sources[0]!.historical_rows).toBe(srcA.historical_rows + CONNECTOR_RETRY_LINEAGE_MAX_DEPTH);

    // Null error_code on a schema-valid cancelled receipt counts as unresolved (COALESCE(..., false) matches Rust doctor_terminal.rs instead of SQL three-valued NULL exclusion).
    await ins({ slug: 's/null-err', op: 'remember', digest: 'd-null-err', state: 'cancelled', errorCode: null, ageHours: 2 });
    const afterNullErr = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
    expect(afterNullErr.status).toBe('ok');
    if (afterNullErr.status !== 'ok') return;
    expect(afterNullErr.sources[0]!.unresolved.distinct_slugs).toBe(13);
    expect(afterNullErr.sources[0]!.unresolved.distinct_intents).toBe(15);
  }, 120_000);

  if (kind === 'pglite') {
    test('unanalyzed 2,500-failure burst after 10,000 analyzed healthy receipts stays under TERMINAL_STATEMENT_MS on PGLite', async () => {
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='source-a'");
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'healthy/' || g, md5('ph-' || g::text), '{}'::jsonb, 10, 1, 'committed', '{}'::jsonb, now() - interval '10 days', now() - interval '10 days'
        FROM generate_series(1, 10000) g`, [src!.incarnation]);
      await engine.executeRaw('ANALYZE sources');
      await engine.executeRaw('ANALYZE persistence_requests');
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, error_code, error_message, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'burst/' || g, md5('pb-' || g::text), '{}'::jsonb, 10, 1, 'failed', 'storage_error', 'timeout', '{}'::jsonb, now() - interval '1 hour', now() - interval '1 hour'
        FROM generate_series(1, 2500) g`, [src!.incarnation]);
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'burst/' || g, md5('pb-' || g::text), '{}'::jsonb, 10, 1, 'committed', '{}'::jsonb, now() - interval '1 minute', now() - interval '1 minute'
        FROM generate_series(1, 2500) g`, [src!.incarnation]);

      const started = performance.now();
      const summary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedMs = performance.now() - started;

      expect(summary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies stale-stats burst stays under the 5 s statement timeout
      expect(elapsedMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (summary.status !== 'ok') return;
      expect(summary.sources[0]!.unresolved.rows).toBe(0);
      expect(summary.sources[0]!.historical_rows).toBe(2500);
    }, 120_000);

    test('skewed hot-slug stale-stats burst (50,000 receipts on one slug + 5,000 unanalyzed new-slug failures) stays under TERMINAL_STATEMENT_MS on PGLite', async () => {
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='source-a'");
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'hot-slug', md5('skh-' || g::text), '{}'::jsonb, 10, 1, 'committed', '{}'::jsonb, now() - interval '10 days', now() - interval '10 days'
        FROM generate_series(1, 50000) g`, [src!.incarnation]);
      await engine.executeRaw('ANALYZE sources');
      await engine.executeRaw('ANALYZE persistence_requests');

      // 5,000 unanalyzed failures + matching commits on 5,000 new slugs WITHOUT ANALYZE.
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, error_code, error_message, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'skew-burst/' || g, md5('skb-' || g::text), '{}'::jsonb, 10, 1, 'failed', 'storage_error', 'timeout', '{}'::jsonb, now() - interval '1 hour', now() - interval '1 hour'
        FROM generate_series(1, 5000) g`, [src!.incarnation]);
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'skew-burst/' || g, md5('skb-' || g::text), '{}'::jsonb, 10, 1, 'committed', '{}'::jsonb, now() - interval '1 minute', now() - interval '1 minute'
        FROM generate_series(1, 5000) g`, [src!.incarnation]);

      const started = performance.now();
      const summary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedMs = performance.now() - started;

      expect(summary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies skewed hot-slug + unanalyzed burst stays well under the 5 s statement timeout
      expect(elapsedMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (summary.status !== 'ok') return;
      expect(summary.sources[0]!.unresolved.rows).toBe(0);
      expect(summary.sources[0]!.historical_rows).toBe(5000);

      // Also guard early hot-slug failure at min(sequence) alongside the 5,000-slug burst (must scan once, never 5,001x).
      await engine.executeRaw(`UPDATE persistence_requests SET state='failed', error_code='storage_error', error_message='timeout', completed_at=now() - interval '1 hour', updated_at=now() - interval '1 hour' WHERE sequence=(SELECT min(sequence) FROM persistence_requests)`);
      const startedEarly = performance.now();
      const earlySummary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedEarlyMs = performance.now() - startedEarly;

      expect(earlySummary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies early hot-slug failure + 5k burst stays under the 5 s statement timeout
      expect(elapsedEarlyMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (earlySummary.status !== 'ok') return;
      expect(earlySummary.sources[0]!.unresolved.rows).toBe(1);
      expect(earlySummary.sources[0]!.historical_rows).toBe(5000);
    }, 120_000);

    test('75 early failures ahead of 100,000 unrelated healthy receipts discards unrelated rows before windowing on PGLite', async () => {
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='source-a'");
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, error_code, error_message, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'early/' || g, md5('pe-' || g::text), '{}'::jsonb, 10, 1, 'failed', 'storage_error', 'timeout', '{}'::jsonb, now() - interval '1 hour', now() - interval '1 hour'
        FROM generate_series(1, 75) g`, [src!.incarnation]);
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'unrelated/' || g, md5('pu-' || g::text), '{}'::jsonb, 10, 1, 'committed', '{}'::jsonb, now() - interval '10 days', now() - interval '10 days'
        FROM generate_series(1, 100000) g`, [src!.incarnation]);
      await engine.executeRaw('ANALYZE sources');
      await engine.executeRaw('ANALYZE persistence_requests');

      const started = performance.now();
      const summary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedMs = performance.now() - started;

      expect(summary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies >64 early failed slugs never sort unrelated healthy history
      expect(elapsedMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (summary.status !== 'ok') return;
      expect(summary.sources[0]!.unresolved.rows).toBe(75);
      expect(summary.sources[0]!.historical_rows).toBe(0);

      const planRows = await engine.executeRaw<Record<string, string>>(`EXPLAIN (ANALYZE) ${productionSql()}`, [8, ['source-a'], 7]);
      const planText = planRows.map(r => Object.values(r)[0]).join('\n');
      expect(planText).not.toContain('external merge');
      expect(planText).toContain('WindowAgg');
    }, 120_000);
  }

  if (kind === 'postgres') {
    test('5,000 failed receipts + 656 later receipts per slug answers ok well under TERMINAL_STATEMENT_MS', async () => {
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='source-a'");
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code, error_message, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'notes/hot-' || (g % 8), md5('fail-' || g::text), '{}'::jsonb, 1, 1, 'failed', jsonb_build_object('text', 'fact ' || g), 'storage_error', 'timeout', now() - ((g % 144) || ' hours')::interval, now() - ((g % 144) || ' hours')::interval
        FROM generate_series(1, 5000) g`, [src!.incarnation]);
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'notes/hot-' || (g % 8), md5('later-' || g::text), '{}'::jsonb, 1, 1, 'committed', jsonb_build_object('text', 'later ' || g), now() - interval '1 minute', now() - interval '1 minute'
        FROM generate_series(1, 8 * 656) g`, [src!.incarnation]);
      await engine.executeRaw('ANALYZE sources; ANALYZE persistence_requests');

      const started = performance.now();
      const summary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedMs = performance.now() - started;

      expect(summary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies the aggregate completes under the 5 s statement timeout
      expect(elapsedMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (summary.status !== 'ok') return;
      expect(summary.sources).toHaveLength(1);
      expect(summary.sources[0]!.unresolved.rows).toBe(5000);
      expect(summary.sources[0]!.unresolved.distinct_slugs).toBe(8);

      const check = (await terminalFailuresCheck(engine))!;
      expect(check.details?.health).not.toBe('unknown');

      // Plan check: no correlated SubPlan over persistence_requests and connector_lineage does not execute when no connector failure exists.
      const planRows = await engine.executeRaw<Record<string, string>>(`EXPLAIN (ANALYZE) ${productionSql()}`, [8, ['source-a'], 7]);
      const planText = planRows.map(r => Object.values(r)[0]).join('\n');
      expect(planText).not.toContain('SubPlan');
      expect(planText).toContain('(never executed)');
    }, 120_000);

    test('one hot slug with 5,000 failed receipts + 656 later receipts answers ok well under TERMINAL_STATEMENT_MS', async () => {
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='source-a'");
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code, error_message, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'notes/one-hot-slug', md5('f-' || g::text), '{}'::jsonb, 1, 1, 'failed', jsonb_build_object('text', 'f ' || g), 'storage_error', 'timeout', now() - ((g % 144) || ' hours')::interval, now() - ((g % 144) || ' hours')::interval
        FROM generate_series(1, 5000) g`, [src!.incarnation]);
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'notes/one-hot-slug', md5('l-' || g::text), '{}'::jsonb, 1, 1, 'committed', jsonb_build_object('text', 'l ' || g), now() - interval '1 minute', now() - interval '1 minute'
        FROM generate_series(1, 656) g`, [src!.incarnation]);
      await engine.executeRaw('ANALYZE sources; ANALYZE persistence_requests');

      const started = performance.now();
      const summary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedMs = performance.now() - started;

      expect(summary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies the aggregate completes under the 5 s statement timeout
      expect(elapsedMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (summary.status !== 'ok') return;
      expect(summary.sources[0]!.unresolved.rows).toBe(5000);
      expect(summary.sources[0]!.unresolved.distinct_slugs).toBe(1);
    }, 120_000);

    test('mixed connector failure + 5,000 other failures + 10,000 unrelated committed submit_jobs avoids committed_seen scan and unrelated TOAST detoast', async () => {
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='source-a'");
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code, error_message, completed_at, updated_at)
        VALUES ('local_cli', 'example', gen_random_uuid(), 'submit_job', 'source-a', $1::uuid, 'conn/one', 'd-conn-one', '{}'::jsonb, 100, 1, 'failed', '{"kind":"connector_v2_import"}'::jsonb, 'storage_error', 'timeout', now() - interval '2 hours', now() - interval '2 hours')`,
        [src!.incarnation]);
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code, error_message, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'put_page', 'source-a', $1::uuid, 'fail/' || (g % 10), md5('mf-' || g::text), '{}'::jsonb, 100, 1, 'failed', '{}'::jsonb, 'conflict', 'conflict', now() - ((g % 144) || ' hours')::interval, now() - ((g % 144) || ' hours')::interval
        FROM generate_series(1, 5000) g`, [src!.incarnation]);
      const pad = 'x'.repeat(4000);
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'submit_job', 'source-a', $1::uuid, 'unrelated/' || g, md5('mc-' || g::text), '{}'::jsonb, 4100, 1, 'committed', jsonb_build_object('kind', 'managed_sync_page', 'pad', $2::text), now() - interval '1 minute', now() - interval '1 minute'
        FROM generate_series(1, 10000) g`, [src!.incarnation, pad]);
      await engine.executeRaw('ANALYZE sources; ANALYZE persistence_requests');

      const started = performance.now();
      const summary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedMs = performance.now() - started;

      expect(summary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies mixed connector backlog stays under the 5 s statement timeout
      expect(elapsedMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (summary.status !== 'ok') return;
      // 1 connector failure + newest failed caller put_page per slug (10 slugs) stay unresolved; earlier 4,990 put_pages supersede into history.
      expect(summary.sources[0]!.unresolved.rows).toBe(11);
      expect(summary.sources[0]!.historical_rows).toBe(4990);

      const planRows = await engine.executeRaw<Record<string, string>>(`EXPLAIN (ANALYZE) ${productionSql()}`, [8, ['source-a'], 7]);
      const planText = planRows.map(r => Object.values(r)[0]).join('\n');
      expect(planText).not.toContain('persistence_requests_committed_seen');
      expect(planText).toContain('WindowAgg');
      expect(planText).not.toContain('SubPlan');
    }, 120_000);

    test('unanalyzed 5,000-failure burst after 100,000 analyzed healthy receipts stays under TERMINAL_STATEMENT_MS with zero CTE joins', async () => {
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='source-a'");
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'healthy/' || g, md5('h-' || g::text), '{}'::jsonb, 10, 1, 'committed', '{}'::jsonb, now() - interval '10 days', now() - interval '10 days'
        FROM generate_series(1, 100000) g`, [src!.incarnation]);
      await engine.executeRaw('ANALYZE sources');
      await engine.executeRaw('ANALYZE persistence_requests');

      // Sudden failure burst across 5,000 distinct slugs + 1 matching commit per slug WITHOUT running ANALYZE.
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, error_code, error_message, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'burst/' || g, md5('b-' || g::text), '{}'::jsonb, 10, 1, 'failed', 'storage_error', 'timeout', '{}'::jsonb, now() - interval '1 hour', now() - interval '1 hour'
        FROM generate_series(1, 5000) g`, [src!.incarnation]);
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'burst/' || g, md5('b-' || g::text), '{}'::jsonb, 10, 1, 'committed', '{}'::jsonb, now() - interval '1 minute', now() - interval '1 minute'
        FROM generate_series(1, 5000) g`, [src!.incarnation]);

      const started = performance.now();
      const summary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedMs = performance.now() - started;

      expect(summary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies stale-stats burst stays well under the 5 s statement timeout
      expect(elapsedMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (summary.status !== 'ok') return;
      expect(summary.sources[0]!.unresolved.rows).toBe(0);
      expect(summary.sources[0]!.historical_rows).toBe(5000);

      const planRows = await engine.executeRaw<Record<string, string>>(`EXPLAIN (ANALYZE) ${productionSql()}`, [8, ['source-a'], 7]);
      const planText = planRows.map(r => Object.values(r)[0]).join('\n');
      expect(planText).toContain('WindowAgg');
      expect(planText).not.toContain('SubPlan');
    }, 120_000);

    test('skewed hot-slug stale-stats burst (50,000 receipts on one slug + 5,000 unanalyzed new-slug failures) stays under TERMINAL_STATEMENT_MS on Postgres', async () => {
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='source-a'");
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'hot-slug', md5('pgskh-' || g::text), '{}'::jsonb, 10, 1, 'committed', '{}'::jsonb, now() - interval '10 days', now() - interval '10 days'
        FROM generate_series(1, 50000) g`, [src!.incarnation]);
      await engine.executeRaw('ANALYZE sources');
      await engine.executeRaw('ANALYZE persistence_requests');

      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, error_code, error_message, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'skew-burst/' || g, md5('pgskb-' || g::text), '{}'::jsonb, 10, 1, 'failed', 'storage_error', 'timeout', '{}'::jsonb, now() - interval '1 hour', now() - interval '1 hour'
        FROM generate_series(1, 5000) g`, [src!.incarnation]);
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'skew-burst/' || g, md5('pgskb-' || g::text), '{}'::jsonb, 10, 1, 'committed', '{}'::jsonb, now() - interval '1 minute', now() - interval '1 minute'
        FROM generate_series(1, 5000) g`, [src!.incarnation]);

      const started = performance.now();
      const summary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedMs = performance.now() - started;

      expect(summary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies skewed hot-slug burst stays well under the 5 s statement timeout
      expect(elapsedMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (summary.status !== 'ok') return;
      expect(summary.sources[0]!.unresolved.rows).toBe(0);
      expect(summary.sources[0]!.historical_rows).toBe(5000);

      await engine.executeRaw(`UPDATE persistence_requests SET state='failed', error_code='storage_error', error_message='timeout', completed_at=now() - interval '1 hour', updated_at=now() - interval '1 hour' WHERE sequence=(SELECT min(sequence) FROM persistence_requests)`);
      const startedEarly = performance.now();
      const earlySummary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedEarlyMs = performance.now() - startedEarly;

      expect(earlySummary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies early hot-slug failure + 5k burst stays under the 5 s statement timeout
      expect(elapsedEarlyMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (earlySummary.status !== 'ok') return;
      expect(earlySummary.sources[0]!.unresolved.rows).toBe(1);
      expect(earlySummary.sources[0]!.historical_rows).toBe(5000);

      const planRows = await engine.executeRaw<Record<string, string>>(`EXPLAIN (ANALYZE) ${productionSql()}`, [8, ['source-a'], 7]);
      const planText = planRows.map(r => Object.values(r)[0]).join('\n');
      expect(planText).toContain('WindowAgg');
      expect(planText).not.toContain('SubPlan');
    }, 120_000);

    test('75 early failures ahead of 200,000 unrelated healthy receipts discards unrelated rows before windowing on Postgres', async () => {
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='source-a'");
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, error_code, error_message, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'early/' || g, md5('pge-' || g::text), '{}'::jsonb, 10, 1, 'failed', 'storage_error', 'timeout', '{}'::jsonb, now() - interval '1 hour', now() - interval '1 hour'
        FROM generate_series(1, 75) g`, [src!.incarnation]);
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent, completed_at, updated_at)
        SELECT 'local_cli', 'example', gen_random_uuid(), 'remember', 'source-a', $1::uuid, 'unrelated/' || g, md5('pgu-' || g::text), '{}'::jsonb, 10, 1, 'committed', '{}'::jsonb, now() - interval '10 days', now() - interval '10 days'
        FROM generate_series(1, 200000) g`, [src!.incarnation]);
      await engine.executeRaw('ANALYZE sources');
      await engine.executeRaw('ANALYZE persistence_requests');

      const started = performance.now();
      const summary = await readTerminalFailureSummary(engine, { sourceIds: ['source-a'] });
      const elapsedMs = performance.now() - started;

      expect(summary.status).toBe('ok');
      // gstack-timing-ok: #11104 contract verifies >64 early failed slugs never sort unrelated healthy history
      expect(elapsedMs).toBeLessThan(TERMINAL_STATEMENT_MS);
      if (summary.status !== 'ok') return;
      expect(summary.sources[0]!.unresolved.rows).toBe(75);
      expect(summary.sources[0]!.historical_rows).toBe(0);

      const planRows = await engine.executeRaw<Record<string, string>>(`EXPLAIN (ANALYZE) ${productionSql()}`, [8, ['source-a'], 7]);
      const planText = planRows.map(r => Object.values(r)[0]).join('\n');
      expect(planText).not.toContain('external merge');
      expect(planText).toContain('WindowAgg');
      expect(planText).not.toContain('SubPlan');
    }, 120_000);
  }
});
