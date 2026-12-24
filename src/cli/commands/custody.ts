/** `gbrain custody`: pre-connect dispatch. The brain is opened only to read its list of source folders. */
import type { CliDispatchContext } from '../command-table.ts';

export async function run(args: string[], ctx: CliDispatchContext): Promise<void> {
  const { runCustody } = await import('../../commands/custody.ts');
  await runCustody(args, { openEngine: () => ctx.connectEngine({ probeOnly: true }) });
}
