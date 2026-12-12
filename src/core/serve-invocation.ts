/**
 * #5079: is this process `serve --http`, whose stdout/stderr are log streams
 * only (the MCP transport is the HTTP socket)? cli.ts installs the cleanup
 * handlers through installCleanupSignalHandlers below, before main(). Kept
 * out of cli-force-exit.ts, which most commands import: the CLI flag-registry
 * generator harvests flag literals from imported modules, so the literal here
 * would widen their accepted flags.
 */
import { parseGlobalFlags } from './cli-options.ts';
import { installSignalHandlers } from './process-cleanup.ts';

/** Captured eagerly at CLI startup before PGLite opens; on Linux Bun 1.4.4 process.ppid calls live getppid(). */
export const PROCESS_LAUNCH_PPID = process.ppid;

export function isHttpServeInvocation(argv: string[] = process.argv.slice(2)): boolean {
  let rest: string[];
  try {
    rest = parseGlobalFlags(argv).rest;
  } catch {
    rest = argv;
  }
  if (rest[0] === 'serve' && rest.includes('--http')) return true;
  if (rest[0] === 'relay') {
    const pos = rest.slice(1).filter((a) => !a.startsWith('-'));
    if (pos[0] === 'serve' || (pos[0] === 'worker' && pos[1] === 'start')) return true;
  }
  return false;
}

/** cli.ts entrypoint: the process-cleanup handlers, log-pipe tolerant for `serve --http` only. */
export function installCleanupSignalHandlers(argv: string[] = process.argv.slice(2)): void {
  installSignalHandlers({ keepServingOnLogEpipe: isHttpServeInvocation(argv) });
}
