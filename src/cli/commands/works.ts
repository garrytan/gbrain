/**
 * `gbrain works` (alias `gbrain published-works`): post-connect dispatch; implementation is src/commands/works.ts.
 */
import type { BrainEngine } from '../../core/engine.ts';
import type { CliDispatchContext } from '../command-table.ts';

export async function run(engine: BrainEngine, args: string[], _ctx: CliDispatchContext): Promise<void> {
  const { runWorks } = await import('../../commands/works.ts');
  await runWorks(engine, args);
}
