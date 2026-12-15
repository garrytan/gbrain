/**
 * The persistence consumer's recovery scan and expired-claims statement run through typed engine members
 * (`listOwnerRecoveryHeads`, `expireStaleWriteClaims`). Master ran both inline through the consumer's statement engine
 * (`consumerStatementEngine`), which sends a statement to the direct pool exactly when the consumer lane is direct.
 * These cases pin what master did, on a real tick:
 * - Postgres, direct route configured: each statement runs once on the direct pool; with the consumer lane switched off
 *   (`GBRAIN_CONSUMER_DIRECT_LANE=0`) each runs once on the ordinary pool.
 * - Postgres and PGLite: the statement text is master's text, byte for byte.
 * The one-shot housekeeping turn's claim and completion (claimHousekeepingTurn, completeHousekeepingTurn) moved the same
 * way and carry the same pin, on the path a one-shot command takes at shutdown.
 * The preparation-attempt floor a preparation that outlives its ceiling sets (`floorPreparationAttempts`) moved too; it
 * carries the same pin on a real consumer whose preparer never settles.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setDirectPoolProfile } from '../../src/core/direct-pool-profile.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { PersistenceConsumer } from '../../src/core/persistence/consumer.ts';
import { consumerConnectionRoute } from '../../src/core/persistence/consumer-lane.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { waitFor } from '../helpers/wait-for.ts';

// Master c643da363d src/core/persistence/consumer.ts: the recovery_scan statement, as sent.
const MASTER_RECOVERY_SCAN = `SELECT r.id,r.source_id,r.worktree_id,r.state,r.blocked_reason FROM persistence_requests r
        JOIN persistence_worktrees w ON w.id=r.worktree_id
        WHERE w.owner_host_id=$1::uuid AND r.recovery IS NOT NULL AND NOT(r.worktree_id::text=ANY($2::text[]))
        AND NOT EXISTS (SELECT 1 FROM persistence_requests earlier WHERE earlier.worktree_id=r.worktree_id
          AND earlier.recovery IS NOT NULL AND earlier.sequence<r.sequence)
        ORDER BY r.updated_at,r.sequence LIMIT 16`;

// Master c643da363d src/core/persistence/consumer.ts: the expired_claims statement, as sent, with its two interpolations
// filled in (PERSISTENCE_PROTOCOL_PREDICATE, protocol.ts; EXPIRED_PREPARING_CHARGE_SQL('r'), claim-phase.ts).
const MASTER_EXPIRED_CLAIMS = `WITH expired AS (
        SELECT r.id FROM persistence_requests r WHERE r.state='running' AND r.recovery IS NULL
        AND r.publication_started=false AND set_config('gbrain.persistence_protocol','2',true)='2'
        AND (r.claim_expires_at<now() OR r.claim_phase->>'token'=r.execution_token::text
          AND concat_ws(':',r.claim_phase->'owner'->>'pid',r.claim_phase->'owner'->>'nonce',r.claim_phase->'owner'->>'start')=ANY($3::text[]))
        AND (r.worktree_id IS NULL OR EXISTS (SELECT 1 FROM persistence_worktrees w WHERE w.id=r.worktree_id AND w.owner_host_id=$1::uuid))
        ORDER BY r.sequence LIMIT 100 FOR UPDATE OF r SKIP LOCKED)
        UPDATE persistence_requests r SET state='queued',execution_token=NULL,claim_expires_at=NULL,
          preparation_attempts=r.preparation_attempts+CASE WHEN $2::boolean THEN CASE WHEN r.claim_phase->>'phase'='preparing' AND r.claim_phase->>'token'=r.execution_token::text THEN 1 ELSE 0 END ELSE 0 END
        FROM expired WHERE r.id=expired.id`;

// Master c643da363d src/core/persistence/housekeeping-turn.ts: the one-shot housekeeping turn's claim and completion, as
// sent (also the text at 730c7208ac's parent, which still ran them through the consumer's statement engine).
const MASTER_HOUSEKEEPING_CLAIM = `WITH claim AS (
      INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
      SELECT $1::text, $2::text, '["leased"]'::jsonb, now() WHERE NOT EXISTS (SELECT 1 FROM persistence_consumers WHERE host_id=$2::text::uuid
        AND kind=ANY($4::text[]) AND mode IN ('full','promoted') AND renewed_at > now() - ($5::integer * interval '1 millisecond'))
      ON CONFLICT (op, fingerprint) DO UPDATE SET updated_at=now(), completed_keys='["leased"]'::jsonb
      WHERE op_checkpoints.updated_at <= now() - (CASE WHEN op_checkpoints.completed_keys='["done"]'::jsonb THEN $3::bigint ELSE $6::bigint END
        * interval '1 millisecond') RETURNING 1)
    SELECT EXISTS (SELECT 1 FROM claim) AS claimed`;
const MASTER_HOUSEKEEPING_COMPLETE = `UPDATE op_checkpoints SET completed_keys='["done"]'::jsonb, updated_at=now()
    WHERE op=$1 AND fingerprint=$2 AND completed_keys='["leased"]'::jsonb`;

// Master c643da363d src/core/persistence/journal.ts floorPreparationAttempts: the statement, as sent, with
// PERSISTENCE_PROTOCOL_PREDICATE (protocol.ts) filled in.
const MASTER_PREPARATION_FLOOR = `UPDATE persistence_requests SET preparation_attempts=GREATEST(preparation_attempts,$2::integer),updated_at=now()
    WHERE id=$1::uuid AND state IN ('queued','running') AND set_config('gbrain.persistence_protocol','2',true)='2'`;

const PINNED = { recovery_scan: MASTER_RECOVERY_SCAN, expired_claims: MASTER_EXPIRED_CLAIMS,
  housekeeping_claim: MASTER_HOUSEKEEPING_CLAIM, housekeeping_complete: MASTER_HOUSEKEEPING_COMPLETE,
  preparation_floor: MASTER_PREPARATION_FLOOR } as const;
type Pinned = keyof typeof PINNED;

/** A marker for each pinned statement, so a near miss (indentation, a dropped line) still finds its statement. */
const marker: Record<Pinned, string> = { recovery_scan: 'ORDER BY r.updated_at,r.sequence LIMIT 16', expired_claims: 'WITH expired AS (',
  housekeeping_claim: 'INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)', housekeeping_complete: `UPDATE op_checkpoints SET completed_keys='["done"]'`,
  preparation_floor: 'SET preparation_attempts=GREATEST(' };

function pinnedOf(sql: string): Pinned | null {
  for (const name of Object.keys(PINNED) as Pinned[]) if (sql.includes(marker[name])) return name;
  return null;
}

function consumerFor(engine: BrainEngine, kind: 'postgres' | 'pglite', errors: unknown[], oneShot?: { waiting: () => boolean }): PersistenceConsumer {
  return new PersistenceConsumer(engine, { engine: kind } as never, async () => { throw new Error('unexpected preparation'); },
    { hostId: randomUUID(), pollMs: 60_000, onError: error => errors.push(error), ...(oneShot ? { oneShot } : {}) });
}

/** One real consumer tick: the first tick of a new consumer is a full tick (`fullTickRequested` starts true). */
async function oneTick(engine: BrainEngine, kind: 'postgres' | 'pglite'): Promise<unknown[]> {
  const errors: unknown[] = [];
  const consumer = consumerFor(engine, kind, errors);
  (consumer as unknown as { fullTickRequested: boolean }).fullTickRequested = true;
  try { await consumer.tick(); } finally { await consumer.stop(); }
  return errors;
}

/**
 * A one-shot command's shutdown housekeeping (`runOneShotHousekeeping`, the public path a one-shot command's consumer
 * takes after its reply, with no write awaited): it claims the host's housekeeping turn, runs one housekeeping tick and
 * marks the turn done once that tick's upkeep settles. A resident consumer never takes the turn.
 */
async function oneShotHousekeeping(engine: BrainEngine, kind: 'postgres' | 'pglite'): Promise<unknown[]> {
  const errors: unknown[] = [];
  const consumer = consumerFor(engine, kind, errors, { waiting: () => false });
  try { await consumer.runOneShotHousekeeping(60_000); } finally { await consumer.stop(); }
  return errors;
}

/**
 * A consumer whose preparer never settles: the preparation is cut off at its deadline, outlives the ceiling, and the
 * consumer floors the request's attempts at the limit. Ends once the floor has landed.
 */
async function preparationOutlivesCeiling(engine: BrainEngine, kind: 'postgres' | 'pglite'): Promise<unknown[]> {
  const source = await engine.readSourceMembership('default');
  const keys = ['principal:local_cli:a0000000-0000-4000-8000-0000000000a1', 'brain'];
  await engine.lockPersistenceCounters(keys);
  const { id } = await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: 'a0000000-0000-4000-8000-0000000000a1', requestId: randomUUID(), operation: 'remember',
    sourceId: 'default', sourceIncarnation: source!.incarnation, pageId: null, slug: 'people/alice-example', worktreeId: null,
    topologyGeneration: null, digest: 'd'.repeat(64), intent: { kind: 'remember', slug: 'people/alice-example' }, authority: { scopes: ['write'] },
    intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'route', admitterHostId: null,
    counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
  const errors: unknown[] = [];
  const never = Promise.withResolvers<never>();
  const consumer = new PersistenceConsumer(engine, { engine: kind } as never, async () => never.promise, { hostId: randomUUID(), pollMs: 20,
    preparationMs: 30, requestsOnly: true, preparationBudgets: { maxAttempts: 3, ceilingMs: 200 }, onError: error => errors.push(error) });
  try {
    consumer.start();
    await waitFor(async () => Number((await engine.readWriteRequestById(id))?.preparation_attempts ?? 0) === 3,
      { timeoutMs: 10_000, label: 'the overrun floors the attempts at the limit' });
  } finally { await consumer.stop(); }
  return errors;
}

const SCENARIOS = [
  { name: 'a full tick', statements: ['recovery_scan', 'expired_claims'] as Pinned[], run: oneTick },
  { name: 'one-shot shutdown housekeeping', statements: ['housekeeping_claim', 'housekeeping_complete'] as Pinned[], run: oneShotHousekeeping },
  { name: 'a preparation that outlives its ceiling', statements: ['preparation_floor'] as Pinned[], run: preparationOutlivesCeiling },
] as const;

describe('consumer statements that moved to typed engine members', () => {
  let pglite: PGLiteEngine | null = null;
  beforeAll(async () => {
    if (!testBackends().includes('pglite')) return;
    pglite = new PGLiteEngine();
    await pglite.connect({ database_url: '' });
    await pglite.initSchema();
  }, 60_000);
  afterAll(async () => { if (pglite) await pglite.disconnect(); });

  for (const scenario of SCENARIOS) {
    test(`pglite, ${scenario.name}: each statement runs once with master text`, async () => {
      if (!pglite) return;
      const db = pglite.db as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown> };
      const query = db.query.bind(db);
      const seen: { name: Pinned; sql: string }[] = [];
      db.query = (sql: string, params?: unknown[]) => {
        const name = pinnedOf(sql);
        if (name) seen.push({ name, sql });
        return query(sql, params);
      };
      try { expect(await scenario.run(pglite, 'pglite')).toEqual([]); }
      finally { delete (db as { query?: unknown }).query; }
      for (const name of scenario.statements) {
        const runs = seen.filter(row => row.name === name);
        expect(runs.length).toBe(1);
        expect(runs[0]!.sql).toBe(PINNED[name]);
      }
    }, 60_000);
  }

  if (testBackends().includes('postgres') && process.env.DATABASE_URL) {
    for (const scenario of SCENARIOS) for (const arm of ['direct', 'pool'] as const) {
      test(`postgres with a direct route, ${scenario.name}, consumer lane ${arm}: each statement runs once on the ${arm} handle with master text`, async () => {
        const brain = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        const engine = new PostgresEngine();
        try {
          await withEnv({ GBRAIN_DIRECT_DATABASE_URL: brain.databaseUrl, GBRAIN_DIRECT_POOL_SIZE: undefined, GBRAIN_DIRECT_POOL_BY_COMMAND: undefined,
            GBRAIN_DISABLE_DIRECT_POOL: undefined, GBRAIN_ONESHOT_HOUSEKEEPING_INTERVAL_MS: undefined,
            GBRAIN_CONSUMER_DIRECT_LANE: arm === 'pool' ? '0' : undefined }, async () => {
            setDirectPoolProfile('resident');
            await engine.connect({ database_url: brain.databaseUrl, poolSize: 2 });
            const manager = engine.connectionManager!;
            expect(manager.isDualPoolActive()).toBe(true);
            const direct = await manager.ddl();
            const pool = engine.sql;
            // Two distinct handles, or the labels below prove nothing.
            expect(direct === pool).toBe(false);
            expect(consumerConnectionRoute(engine).lane).toBe(arm);
            const seen: { name: Pinned; sql: string; handle: 'direct' | 'pool' | 'other' }[] = [];
            const target = engine as unknown as { runUnsafe: (conn: unknown, sql: string, ...rest: unknown[]) => Promise<unknown> };
            const runUnsafe = target.runUnsafe.bind(engine);
            // runUnsafe receives the pool handle itself (executeRawDirect passes `connectionManager.ddl()`, the pool
            // executors pass `engine.sql`); a reserved connection is taken inside runUnsafe, after this point.
            target.runUnsafe = (conn: unknown, sql: string, ...rest: unknown[]) => {
              const name = pinnedOf(sql);
              if (name) seen.push({ name, sql, handle: conn === direct ? 'direct' : conn === pool ? 'pool' : 'other' });
              return runUnsafe(conn, sql, ...rest);
            };
            try { expect(await scenario.run(engine, 'postgres')).toEqual([]); }
            finally { delete (target as { runUnsafe?: unknown }).runUnsafe; }
            expect(consumerConnectionRoute(engine).lane).toBe(arm);
            for (const name of scenario.statements) {
              const runs = seen.filter(row => row.name === name);
              expect(runs.map(row => row.handle)).toEqual([arm]);
              expect(runs[0]!.sql).toBe(PINNED[name]);
            }
          });
        } finally {
          setDirectPoolProfile('resident');
          await engine.disconnect();
          await brain.close();
        }
      }, 120_000);
    }
  }
});
