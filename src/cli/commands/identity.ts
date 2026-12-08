/**
 * `gbrain identity`: post-connect dispatch, run by handleCliOnly with the engine connectEngine() opened; the record lives
 * in src/cli/command-table.ts.
 */
import type { BrainEngine } from '../../core/engine.ts';
import type { CliDispatchContext } from '../command-table.ts';

export async function run(engine: BrainEngine, args: string[], ctx?: CliDispatchContext): Promise<void> {
  const [{ runIdentity }, { getCliOptions }] = await Promise.all([
    import('../../commands/identity.ts'),
    import('../../core/cli-options.ts'),
  ]);
  const config = engine ? (ctx?.SELECTED_CONFIG_BY_ENGINE.get(engine) ?? ({ engine: engine.kind } as never)) : undefined;
  const resolvedBrain = ctx?.dbMarkerBrainId();
  const brainFlag = getCliOptions().brain || (resolvedBrain && resolvedBrain !== 'host' ? resolvedBrain : undefined);
  await runIdentity(engine, args, config, brainFlag);
}
