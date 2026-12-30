import type { BrainEngine } from '../engine.ts';
import type { Migration } from './types.ts';
import { runMigrationStatement } from './helpers.ts';
import { MANAGED_WRITER_GUARD_FUNCTION_SQL } from '../persistence/writer-guard-schema.ts';
import { resolveSchemaLockTimeoutMs, schemaLockBlockedError } from '../postgres-engine/schema-lock-timeout.ts';
import { isLockTimeoutError } from '../retry-matcher.ts';

const ADD_COLUMN = 'ALTER TABLE facts ADD COLUMN IF NOT EXISTS last_confirmed_at TIMESTAMPTZ';
const HAS_COLUMN = `SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('facts') AND attname = 'last_confirmed_at' AND NOT attisdropped`;
const LOCK_WAIT_MS = 2_000;

/** While ALTER TABLE waits for its lock, every read of facts waits behind it: wait briefly, let them through, try again. */
async function addColumn(engine: BrainEngine): Promise<void> {
  if ((await engine.executeRaw(HAS_COLUMN)).length) return;
  if (engine.kind === 'pglite') return runMigrationStatement(engine, 366, ADD_COLUMN);
  const timeoutMs = Math.max(1, Math.round(resolveSchemaLockTimeoutMs()));
  for (const giveUp = Date.now() + timeoutMs; ; await new Promise(r => setTimeout(r, 500))) {
    try {
      return await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL lock_timeout = '${Math.min(LOCK_WAIT_MS, timeoutMs)}ms'`);
        await tx.executeRaw(ADD_COLUMN);
      });
    } catch (error) {
      if (!isLockTimeoutError(error)) throw error;
      if (Date.now() >= giveUp) throw schemaLockBlockedError({ step: 'migration v366 (facts.last_confirmed_at)', timeoutMs, sessions: null, sampledDuringWait: false });
    }
  }
}

// When the user last said a fact that was already saved. Saving a repeat answers `duplicate` and changes nothing else, so
// a preference said again aged as if it had been said once. NULL until then; created_at keeps the original date.
// A nullable column without a default reads and rewrites no row. The guard's function lets exactly this column change
// outside a coordinated write (confirm-facts.ts); replacing a function locks no table.
export const v366: Migration = {
  version: 366,
  name: 'facts_last_confirmed',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: async engine => {
    await addColumn(engine);
    await runMigrationStatement(engine, 366, MANAGED_WRITER_GUARD_FUNCTION_SQL);
  },
};
