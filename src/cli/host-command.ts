/** A live serve holds the local brain: it runs the command (core/persistence/hosted-commands.ts) for this terminal. False: the command runs here. */
import { isHostedCommand } from '../core/persistence/hosted-commands.ts';
import { tryLoadConfig } from './safe-config.ts';

export async function hostCommandInServe(command: string, args: string[]): Promise<boolean> {
  return isHostedCommand(command, args) && (await import('../commands/hosted-command-delegate.ts')).maybeHostCommand(tryLoadConfig(), command, args);
}
