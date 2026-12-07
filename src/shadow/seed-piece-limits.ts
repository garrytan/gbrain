import type { BrainEngine } from '../core/engine.ts';

/** The piece's transaction engine with the deadline signal added to every `executeRaw` (Postgres cancel fencing). */
export function fencedTx(tx: BrainEngine, signal: AbortSignal): BrainEngine {
  // An own `executeRaw` on an object that inherits the rest of the transaction engine. A Proxy cannot do this: the
  // transaction engine (or a test wrapper) may define executeRaw as non-configurable and non-writable. Methods called
  // on the result run with it as `this`, so their own executeRaw calls are fenced too.
  const run = (sql: string, params?: unknown[], opts?: { signal?: AbortSignal; prepare?: boolean }) =>
    tx.executeRaw(sql, params, { ...opts, signal: opts?.signal ? AbortSignal.any([opts.signal, signal]) : signal });
  return Object.create(tx, { executeRaw: { value: run } }) as BrainEngine;
}

/** How the piece cap is enforced on this primary. */
export function capMechanism(postgres: boolean, serverVersion: number): string {
  if (!postgres) return 'pglite: client deadline between statements only (in-process, cannot interrupt a read)';
  if (serverVersion >= 170000) return 'postgres 17+: transaction_timeout and statement_timeout, plus the client deadline (cancel and close the connection)';
  return 'postgres 16: statement_timeout and the client deadline (cancel and close the connection); no server transaction bound';
}

export function budgetMinutes(ms: number): string {
  const m = ms / 60_000;
  return `${Number.isInteger(m) ? m : Number(m.toFixed(2))}-minute`;
}
