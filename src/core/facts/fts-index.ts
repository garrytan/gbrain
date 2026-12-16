/**
 * `idx_facts_fts`, the facts keyword index (`factsFtsDocument` under a literal
 * text search configuration), built and replaced without blocking writers or
 * leaving search without an index. The facts-index migration and
 * `gbrain reindex-search-vector` both call `ensureFactsFtsIndex`.
 *
 * The new definition is built as `idx_facts_fts_next` (CONCURRENTLY on
 * Postgres through `buildIndexOnline`), then one short direct-pool transaction
 * renames the live index to `idx_facts_fts_old` and the new one into place
 * under a bounded `SET LOCAL lock_timeout` with bounded retry on SQLSTATE
 * 55P03/40P01 (`ALTER INDEX ... RENAME` acquires `AccessExclusiveLock` on the
 * index relation, so a busy concurrent scanner can briefly contend with the
 * swap; aborting rolls back both renames cleanly, leaving `idx_facts_fts`
 * intact). The old index is dropped last (`DROP INDEX CONCURRENTLY` on a
 * reserved direct-pool connection on Postgres, never through a transaction
 * pooler). Every interrupted state converges on a rerun: a current
 * `idx_facts_fts` clears the leftovers, an invalid or stale `_next` is dropped
 * and rebuilt, and a stray `_old` is dropped before the swap.
 */

import { isDeadlockError } from '../deadlock-retry.ts';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { factsFtsIndexSql } from '../fts-language.ts';
import { resolveSchemaLockTimeoutMs, schemaLockBlockedError } from '../postgres-engine/schema-lock-timeout.ts';
import { isLockTimeoutError } from '../retry-matcher.ts';
import { buildIndexOnline } from '../schema-migrations/helpers.ts';

export const FACTS_FTS_INDEX = 'idx_facts_fts';
const NEXT = 'idx_facts_fts_next';
const OLD = 'idx_facts_fts_old';

const DEFAULT_SWAP_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_SWAP_MAX_ATTEMPTS = 3;
const DEFAULT_SWAP_BACKOFF_MS = 250;

export type FactsFtsSwapStep = 'built' | 'renamed';

const isPostgres = (engine: BrainEngine): boolean => engine.kind === 'postgres';

function resolveSwapLockTimeoutMs(explicitMs?: number): number {
  if (explicitMs !== undefined && Number.isFinite(explicitMs) && explicitMs > 0) return Math.max(1, Math.round(explicitMs));
  const resolved = resolveSchemaLockTimeoutMs();
  // Cap the default 60s schema lock timeout to 5s for the short index-rename
  // transaction unless the operator configured a tighter value.
  return Math.max(1, Math.round(Math.min(resolved, DEFAULT_SWAP_LOCK_TIMEOUT_MS)));
}

async function indexState(engine: BrainEngine, name: string, lang: string): Promise<'missing' | 'current' | 'stale' | 'invalid' | 'building'> {
  const [row] = await engine.executeRaw<{ valid: boolean; def: string; building?: boolean }>(
    isPostgres(engine)
      ? `SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def,
           EXISTS (SELECT 1 FROM pg_stat_progress_create_index p
                   WHERE p.relid = i.indrelid AND p.index_relid IN (i.indexrelid, 0)) AS building
           FROM pg_index i WHERE i.indexrelid = to_regclass($1)`
      : 'SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indexrelid = to_regclass($1)',
    [name],
  );
  if (!row) return 'missing';
  if (row.building) return 'building';
  if (!row.valid) return 'invalid';
  return row.def.includes(`to_tsvector('${lang}'::regconfig`) && row.def.includes('entity_slug')
    && row.def.includes('ts_delete(') && row.def.includes('tsvector_to_array(') ? 'current' : 'stale';
}

async function dropIndex(engine: BrainEngine, version: number, name: string): Promise<void> {
  if (isPostgres(engine)) {
    await engine.withReservedConnection(
      conn => conn.executeRaw(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`),
      { selfContained: true },
    );
    return;
  }
  await engine.runMigration(version, `DROP INDEX IF EXISTS ${name}`);
}

async function renameIndexSwap(
  engine: BrainEngine,
  opts: { swapLockTimeoutMs?: number; swapMaxAttempts?: number; swapBackoffMs?: number; _sleep?: (ms: number) => Promise<void> },
): Promise<void> {
  const pg = isPostgres(engine);
  const lockTimeoutMs = pg ? resolveSwapLockTimeoutMs(opts.swapLockTimeoutMs) : 0;
  const maxAttempts = pg ? Math.max(1, Math.floor(opts.swapMaxAttempts ?? DEFAULT_SWAP_MAX_ATTEMPTS)) : 1;
  const backoffMs = Math.max(0, opts.swapBackoffMs ?? DEFAULT_SWAP_BACKOFF_MS);
  const sleep = opts._sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const stmts = [
    ...(pg ? [`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`] : []),
    `ALTER INDEX IF EXISTS ${FACTS_FTS_INDEX} RENAME TO ${OLD}`,
    `ALTER INDEX ${NEXT} RENAME TO ${FACTS_FTS_INDEX}`,
  ];
  const runTx = <T>(fn: (tx: BrainEngine) => Promise<T>) => pg ? engine.transactionDirect(fn) : engine.transaction(fn);

  for (let attempt = 1; ; attempt++) {
    try {
      await runTx(async tx => {
        for (const sql of stmts) await tx.executeRaw(sql);
      });
      return;
    } catch (err) {
      rethrowCapabilityRefusal(err);
      const lockBlocked = pg && isLockTimeoutError(err);
      const deadlocked = pg && isDeadlockError(err);
      if ((!lockBlocked && !deadlocked) || attempt >= maxAttempts) {
        if (lockBlocked) {
          throw schemaLockBlockedError({
            step: 'facts_fts_swap',
            timeoutMs: lockTimeoutMs,
            sessions: null,
            sampledDuringWait: false,
            lock: `an index lock on ${FACTS_FTS_INDEX}`,
          });
        }
        throw err;
      }
      if (backoffMs > 0) await sleep(backoffMs * attempt);
    }
  }
}

/** Leaves a valid `idx_facts_fts` under `lang`; `swapped` when it built and swapped in a new one. */
export async function ensureFactsFtsIndex(
  engine: BrainEngine,
  opts: {
    lang: string;
    version: number;
    notice?: (line: string) => void;
    onStep?: (step: FactsFtsSwapStep) => Promise<void>;
    swapLockTimeoutMs?: number;
    swapMaxAttempts?: number;
    swapBackoffMs?: number;
    _sleep?: (ms: number) => Promise<void>;
  },
): Promise<'present' | 'swapped'> {
  const { lang, version } = opts;
  const liveState = await indexState(engine, FACTS_FTS_INDEX, lang);
  if (liveState === 'building') throw new Error(`${FACTS_FTS_INDEX} is being built by another session; rerun once it finishes`);
  const nextState = await indexState(engine, NEXT, lang);
  if (nextState === 'building') throw new Error(`${NEXT} is being built by another session; rerun once it finishes`);
  if (liveState === 'current') {
    if (nextState !== 'missing') await dropIndex(engine, version, NEXT);
    await dropIndex(engine, version, OLD);
    return 'present';
  }
  if (nextState === 'stale' || (nextState === 'invalid' && !isPostgres(engine))) await dropIndex(engine, version, NEXT);
  const built = await buildIndexOnline(engine, version, { name: NEXT, table: 'facts', sql: factsFtsIndexSql(NEXT, lang) }, { notice: opts.notice, reportBuilding: true });
  if (built === 'building') throw new Error(`${NEXT} is being built by another session; rerun once it finishes`);
  await opts.onStep?.('built');
  await dropIndex(engine, version, OLD);
  await renameIndexSwap(engine, opts);
  await opts.onStep?.('renamed');
  await dropIndex(engine, version, OLD);
  return 'swapped';
}
