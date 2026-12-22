/**
 * What a `gbrain autopilot` argument list asks for. The command itself, the
 * upgrade's process census and the crontab reader all decide "is this the
 * daemon?" here, so a new mode cannot be the daemon in one and not another.
 */

/** Flags that consume the following argv token as their value (#1525). */
export const AUTOPILOT_VALUE_FLAGS = new Set(['--repo', '--interval', '--target', '--reason', '--phase']);

/** Positional spellings → their canonical flags. A Map (not a plain object)
 * so prototype-chain words like `constructor` stay unknown positionals. */
export const AUTOPILOT_POSITIONAL_ALIASES = new Map<string, string>([
  ['status', '--status'],
  ['install', '--install'],
  ['uninstall', '--uninstall'],
  ['pause', '--pause'],
  ['resume', '--resume'],
  ['help', '--help'],
]);

const NON_DAEMON_FLAGS = new Set([...AUTOPILOT_POSITIONAL_ALIASES.values(), '--retry-global', '-h']);

/** True when `gbrain autopilot <args>` runs the daemon rather than one of the modes that report or change it and exit. */
export function autopilotArgsRunDaemon(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (AUTOPILOT_VALUE_FLAGS.has(arg)) i++;
    else if (NON_DAEMON_FLAGS.has(AUTOPILOT_POSITIONAL_ALIASES.get(arg) ?? arg)) return false;
  }
  return true;
}
