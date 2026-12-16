/**
 * Postgres-only lock_timeout GUC helpers for bounded derived-link page-guard acquisition (#9535).
 * Callers MUST gate on `tx.kind === 'postgres'` before invoking these functions; PGLite and Rust
 * never touch `pg_settings` or `set_config`.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/**
 * The session's lock_timeout as shown (`0`, `150ms`, `2s`, `1min`) and in milliseconds. current_setting always carries
 * the unit, so the interval cast gives the same milliseconds as pg_settings.setting; it runs once per page-guard
 * acquisition, and pg_settings builds every setting of the server on each read (about 0.3 ms against well under 0.01 ms).
 */
export async function readPostgresLockTimeout(tx: Raw): Promise<{ value: string; ms: number }> {
  const [prior] = await tx.executeRaw<{ value: string; ms: string }>(
    "SELECT current_setting('lock_timeout') AS value, (extract(epoch FROM current_setting('lock_timeout')::interval) * 1000)::bigint AS ms",
  );
  if (!prior) throw new Error('Cannot read lock_timeout');
  return { value: prior.value, ms: Number(prior.ms) };
}

export async function setLocalPostgresLockTimeout(tx: Raw, value: string): Promise<void> {
  await tx.executeRaw("SELECT set_config('lock_timeout',$1,true)", [value]);
}
