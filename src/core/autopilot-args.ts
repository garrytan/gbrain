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

/**
 * How the CLI takes `gbrain autopilot <args>`: the `daemon`, a `mode` that
 * reports or changes it and exits (a mode flag counts even where it stands as
 * another flag's value), or `refused` (an unknown word). A word right after a
 * flag can be that flag's value, such as the global `brain` option's: the CLI
 * takes those out before it dispatches.
 */
export function autopilotArgsRole(args: string[]): 'daemon' | 'mode' | 'refused' {
  let role: 'daemon' | 'refused' = 'daemon';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (NON_DAEMON_FLAGS.has(arg) || AUTOPILOT_POSITIONAL_ALIASES.has(arg)) return 'mode';
    if (AUTOPILOT_VALUE_FLAGS.has(arg)) {
      if (NON_DAEMON_FLAGS.has(args[++i] ?? '')) return 'mode';
    } else if (!arg.startsWith('-') && arg !== 'start' && !args[i - 1]?.startsWith('-')) {
      role = 'refused';
    }
  }
  return role;
}

const DAEMON_SWITCHES = new Set(['start', '--json', '--no-worker', '--inline']);
const DAEMON_VALUE_FLAGS = new Set(['--repo', '--interval']);

/** Are these only the daemon's own arguments, spelled in full? Anything else may name another brain or not run at all. */
export function isPlainDaemonArgs(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    if (DAEMON_SWITCHES.has(args[i]!)) continue;
    if (!DAEMON_VALUE_FLAGS.has(args[i]!) || !/^[^-]/.test(args[++i] ?? '')) return false;
  }
  return true;
}
