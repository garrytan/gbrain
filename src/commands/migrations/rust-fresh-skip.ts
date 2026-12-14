/**
 * The setup-migration steps a new Rust brain cannot run through the raw-SQL
 * paths PGLite and Postgres use, each with the ledger reason that says why.
 * A step is held only when all three parts hold: the saved config names the
 * Rust engine, `gbrain init` created this brain with that migration still in
 * `pending_fresh_install`, and the caller is that exact step. PGLite and
 * Postgres brains never match, so their migrations run unchanged.
 *
 * - 0.11.0 smoke: the TypeScript Minions worker reads the job tables with raw
 *   SQL, which the Rust engine does not serve, so `gbrain jobs smoke` cannot
 *   run on a Rust brain yet. This is a real gap, not a no-op.
 * - 0.22.4 audit: the audit walks each source's `local_path`; the caller reads
 *   the sources through the Rust store's typed list and skips only when none
 *   has one, the same `no_sources_registered` result PGLite gives.
 * - 0.28.0 backfill: the takes extractor reads the persistence journal, which
 *   the Rust engine does not serve yet; the caller reads the page count through
 *   the store and skips only when the new brain has no pages to backfill.
 * - 0.53.0 inventory: real work the Rust store cannot do yet. It is never
 *   recorded: init and apply-migrations both leave 0.53.0 pending with no ledger
 *   row (so it never goes partial or wedged), and the first `gbrain upgrade` to
 *   a release whose Rust store can run the step runs it.
 *
 * The 0.14.0 and 0.28.0 schema phases run on every engine and report the SQL
 * arm's exact result, so they need no entry here.
 */
import { loadConfig } from '../../core/config.ts';
import { migrationLedgerSummary } from '../../core/migration-ledger.ts';
import { VERSION } from '../../version.ts';

export const RUST_FRESH_STEP_REASONS = {
  '0.11.0:smoke': 'rust_engine_runs_no_minion_worker',
  '0.22.4:audit': 'no_sources_registered',
  '0.28.0:backfill': 'no_pages_to_backfill',
  '0.53.0:inventory': 'rust_store_defers_shared_skills_inventory',
} as const;

/** The one setup migration left pending, never recorded, on a new Rust brain (shared-content.ts's version; pinned by its test). */
export const RUST_DEFERRED_MIGRATION = '0.53.0';

/** What init and apply-migrations print, word for word, while the deferred migration is held. It names no command that cannot finish on Rust. */
export const RUST_DEFERRED_NOTICE = `${RUST_DEFERRED_MIGRATION} left pending because the Rust store cannot run the shared-skills inventory yet`
  + ` (${RUST_FRESH_STEP_REASONS['0.53.0:inventory']}). Nothing to run now: it runs on the first \`gbrain upgrade\` to a release whose Rust store can run that step.`;

export type RustFreshStep = keyof typeof RUST_FRESH_STEP_REASONS;

/** The three-part predicate, pure: Rust engine, the step's migration still pending on a fresh install, that exact step. */
export function rustFreshStepHeld(step: RustFreshStep, engine: string | undefined, pendingFreshInstall: readonly string[]): boolean {
  return engine === 'rust' && pendingFreshInstall.includes(step.slice(0, step.indexOf(':')));
}

/** The predicate on this brain: the saved config and the migration ledger under GBRAIN_HOME. */
export function rustFreshStepHeldHere(step: RustFreshStep): boolean {
  const engine = loadConfig()?.engine;
  return engine === 'rust' && rustFreshStepHeld(step, engine, migrationLedgerSummary(VERSION).pending_fresh_install);
}

/** apply-migrations on a new Rust brain: the run's pending list without the deferred migration while it is held here (no ledger row, so no partial and no wedge), with the notice printed. Any other brain gets its list back unchanged. */
export function withoutRustDeferred<T extends { version: string }>(pending: T[]): T[] {
  if (!pending.some(m => m.version === RUST_DEFERRED_MIGRATION) || !rustFreshStepHeldHere('0.53.0:inventory')) return pending;
  console.error(RUST_DEFERRED_NOTICE);
  return pending.filter(m => m.version !== RUST_DEFERRED_MIGRATION);
}
