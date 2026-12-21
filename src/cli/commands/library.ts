/**
 * `gbrain library`: post-connect dispatch; implementation is src/commands/library.ts.
 */
import type { BrainEngine } from '../../core/engine.ts';
import type { CliDispatchContext } from '../command-table.ts';

export async function run(engine: BrainEngine, args: string[], _ctx: CliDispatchContext): Promise<void> {
  const { runLibrary } = await import('../../commands/library.ts');
  await runLibrary(engine, args);
}
