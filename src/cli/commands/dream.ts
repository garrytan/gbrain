/**
 * `gbrain dream`: pre-connect dispatch (opens its own engine), run by
 * handleCliOnly before the connectEngine() terminator. Moved verbatim from
 * src/cli.ts (refactor wave 1, W4 cli); the record lives in src/cli/command-table.ts.
 */
import { finishCliTeardown } from '../../core/cli-force-exit.ts';
import { loadConfig } from '../../core/config.ts';
import { resolveBrainId } from '../../core/brain-resolver.ts';
import { getCliOptions } from '../../core/cli-options.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { withEngineScope } from '../../core/engine-scope.ts';
import type { CliDispatchContext } from '../command-table.ts';

export async function run(args: string[], ctx: CliDispatchContext): Promise<void> {
  const { connectEngine } = ctx;
  // Filesystem phases still run when the DB is unreachable so operators get
  // local lint/backlink signal, but a configured brain whose database failed
  // to connect marks the cycle failed (exit 1, reason: database_unreachable)
  // rather than exiting 0 with "Brain is healthy" (#10053).
  const { runDream } = await import('../../commands/dream.ts');
  let eng: BrainEngine | null = null;
  let databaseUnreachable = false;
  try {
    eng = await connectEngine();
  } catch (err) {
    // A brain on a retired engine is not one that is down for now: no phase may work on its notes as if it were.
    if ((err as { code?: unknown } | null)?.code === 'rust_engine_retired') throw err;
    let selectedNonHost = false;
    try { selectedNonHost = resolveBrainId(getCliOptions().brain) !== 'host'; } catch { selectedNonHost = true; }
    if (selectedNonHost) {
      databaseUnreachable = true;
    } else {
      try { databaseUnreachable = loadConfig() != null; } catch { databaseUnreachable = true; }
    }
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[dream] WARNING: could not connect to DB (${msg}). ` +
      `Running filesystem-only phases (lint, backlinks, extract). ` +
      `DB-dependent phases (sync, embed, synthesize, etc.) will report as skipped.\n`
    );
  }
  try {
    const connected = eng;
    if (connected) {
      await withEngineScope(connected, () => runDream(connected, args, { databaseUnreachable }));
    } else {
      await runDream(eng, args, { databaseUnreachable });
    }
  } finally {
    // #1471 invariant tripwire (the dream-cycle owner): `eng` created the
    // module singleton (first module connector) and is torn down LAST,
    // here, after the whole cycle. The ownership fix relies on this owner's
    // lifetime strictly dominating every borrower (lint/doctor probe engines
    // created mid-cycle). Do NOT tear down `eng` before runDream returns, or
    // a borrower could outlive the owner and lose the shared singleton.
    // #2084: routed through the shared bounded teardown — dream runs as an
    // overnight cron, where a lingering-socket hang is a silent zombie
    // (closes the TODOS.md drain-before-owner-disconnect item).
    if (eng) await finishCliTeardown({ engine: eng });
  }
}
