import type { CliDispatchContext } from '../command-table.ts';

export async function run(args: string[], _ctx: CliDispatchContext): Promise<void> {
  const { runRelayCommand } = await import('../../commands/relay.ts');
  await runRelayCommand(args);
}
