/**
 * The commands a CLI hands to the process that holds a local brain (command-run.ts). One line per command: the word, and
 * which of its forms. A form belongs here when all it needs is the brain: it opens no second engine, replaces no database
 * file and starts no process that outlives it. Everything else keeps the refusal that names the serve.
 */
const positional = (args: readonly string[]): string[] => args.filter(arg => !arg.startsWith('-'));

const HOSTED_COMMANDS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  sources: ([sub]) => sub === 'status' || sub === 'list',
  repair: ([kind]) => kind === 'file-drift',
  recall: args => !args.includes('--watch'),
  config: args => args[0] === 'get' || (args[0] === 'set' || args[0] === 'unset') && positional(args)[1]?.startsWith('memory.') === true,
  transcripts: ([group, sub]) => group === 'archive' && sub !== undefined && sub !== 'setup-import',
};

export function isHostedCommand(command: string, args: readonly string[]): boolean {
  if (args.some(arg => arg === '--help' || arg === '-h')) return false;
  return Object.hasOwn(HOSTED_COMMANDS, command) && HOSTED_COMMANDS[command]!(args);
}
