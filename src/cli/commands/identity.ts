/**
 * `gbrain identity`: post-connect dispatch, run by handleCliOnly with the engine connectEngine() opened; the record lives
 * in src/cli/command-table.ts.
 */
import type { BrainEngine } from '../../core/engine.ts';
import type { CliDispatchContext } from '../command-table.ts';

export async function run(engine: BrainEngine, args: string[], ctx?: CliDispatchContext): Promise<void> {
  const { runIdentity } = await import('../../commands/identity.ts');
  const config = engine ? (ctx?.SELECTED_CONFIG_BY_ENGINE.get(engine) ?? ({ engine: engine.kind } as never)) : undefined;
  await runIdentity(engine, args, config);
}
