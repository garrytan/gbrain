/**
 * `gbrain batch`: pre-connect dispatch that opens its own engine, so
 * `pickup --wait` can release a PGLite brain between polls. The record lives
 * in src/cli/command-table.ts; the behavior in src/commands/batch.ts.
 */
import type { BrainEngine } from '../../core/engine.ts';
import { finishCliTeardown, setCliExitVerdict } from '../../core/cli-force-exit.ts';
import type { CliDispatchContext } from '../command-table.ts';

export async function run(args: string[], ctx: CliDispatchContext): Promise<void> {
  const batch = await import('../../commands/batch.ts');
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help' || args.includes('--help')) { batch.printUsage(); return; }
  if (sub === 'pickup') {
    await batch.batchPickup(() => ctx.connectEngine(), async engine => { await finishCliTeardown({ engine }); }, args);
    return;
  }
  let engine: BrainEngine | null = null;
  try {
    engine = await ctx.connectEngine();
    if (sub === 'status') await batch.batchStatus(engine, args);
    else if (sub === 'cancel') await batch.batchCancel(engine, args);
    else if (sub === 'release') await batch.batchRelease(engine, args);
    else if (sub === 'allow') await batch.batchAllow(engine, args);
    else if (sub === 'revoke') await batch.batchRevoke(engine, args);
    else { process.stderr.write(`Unknown subcommand: gbrain batch ${sub}\n`); batch.printUsage(); setCliExitVerdict(2); }
  } finally {
    if (engine) await finishCliTeardown({ engine });
  }
}
