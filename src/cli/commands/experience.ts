/**
 * `gbrain experience`: engine-free pre-connect command module.
 */
import type { CliDispatchContext } from '../command-table.ts';

export async function run(args: string[], _ctx: CliDispatchContext): Promise<void> {
  const { runExperience } = await import('../../commands/experience.ts');
  await runExperience(args);
}
