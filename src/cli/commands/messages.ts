/** `gbrain messages`: pre-connect dispatch (no brain database). The behavior lives in src/commands/messages.ts. */
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';

export async function run(args: string[]): Promise<void> {
  const { runMessages } = await import('../../commands/messages.ts');
  setCliExitVerdict(await runMessages(args));
}
