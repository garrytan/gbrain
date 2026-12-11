/**
 * Postgres-only lock_timeout GUC helpers for bounded derived-link page-guard acquisition (#9535).
 * Callers MUST gate on `tx.kind === 'postgres'` before invoking these functions; PGLite and Rust
 * never touch `pg_settings` or `set_config`.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

export async function readPostgresLockTimeout(tx: Raw): Promise<{ value: string; ms: number }> {
  const [prior] = await tx.executeRaw<{ value: string; ms: string }>(
    "SELECT current_setting('lock_timeout') AS value, setting AS ms FROM pg_settings WHERE name='lock_timeout'",
  );
  if (!prior) throw new Error('Cannot read lock_timeout');
  return { value: prior.value, ms: Number(prior.ms) };
}

export async function setLocalPostgresLockTimeout(tx: Raw, value: string): Promise<void> {
  await tx.executeRaw("SELECT set_config('lock_timeout',$1,true)", [value]);
}
