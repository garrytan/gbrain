/**
 * session-cwd.ts — the session directory for a gbrain process the hook
 * launcher started (#8424, #8426). The launcher
 * (src/core/setup/hook-launcher.ts) records the harness session's directory
 * in GBRAIN_HOOK_CWD and starts gbrain from its own directory, so Bun never
 * reads the session's bunfig.toml or .env. `gbrain hook` and `gbrain serve`
 * capture it at start; every read that means "the user's working directory"
 * (.gbrain-source, .gbrain-mount, the upload root, the skills dir) defaults
 * to sessionCwd(), which is process.cwd() for every other command. Nothing
 * here changes the process's working directory: a gbrain child started from
 * the session directory would load its bunfig.toml again.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { msysToNativePath } from './path-confine.ts';

export const HOOK_CWD_ENV = 'GBRAIN_HOOK_CWD';

let capturedSessionCwd: string | null = null;

/**
 * Take the session directory the launcher recorded and drop it from the
 * environment, so no child inherits a stale value. Resolved like
 * process.cwd() (sh keeps a symlinked $PWD), so project matching against
 * setup's realpath'd directories still holds. On Windows the launcher runs
 * under Git Bash, whose $PWD is /c/..., so that form is mapped back to C:\...
 */
export function captureHookSessionCwd(platform: NodeJS.Platform = process.platform): void {
  const recorded = msysToNativePath(process.env[HOOK_CWD_ENV] ?? '', platform);
  delete process.env[HOOK_CWD_ENV];
  if (!recorded || !(platform === 'win32' ? win32 : posix).isAbsolute(recorded)) { capturedSessionCwd = null; return; }
  try { capturedSessionCwd = realpathSync(recorded); } catch { capturedSessionCwd = recorded; }
}

/** The shell settings a command run on a CLI's behalf (#13297) takes from that CLI's shell: which source it means, and its limits on paid extraction. */
export const CALLER_ENV = ['GBRAIN_SOURCE', 'GBRAIN_F6', 'GBRAIN_F6_EXTRACT_CAP_USD', 'GBRAIN_F6_INCREMENTAL_TIMEOUT_MS', 'GBRAIN_F6_INCREMENTAL_MAX_SYNC_SLUGS'] as const;
export type CallerEnv = Partial<Record<typeof CALLER_ENV[number], string>>;
const callerShell = new AsyncLocalStorage<{ cwd: string; env: Record<string, string | undefined> }>();

/** Runs `fn` as if from another process's shell: its directory, and its values (unset ones too) of `CALLER_ENV`. */
export function withCallerShell<T>(cwd: string, env: CallerEnv, fn: () => Promise<T>): Promise<T> {
  return callerShell.run({ cwd, env: { ...process.env, ...Object.fromEntries(CALLER_ENV.map(key => [key, env[key]])) } }, fn);
}

/** The environment of the shell this command was typed in: the caller's under `withCallerShell`, else this process's. */
export function callerEnv(): Record<string, string | undefined> {
  return callerShell.getStore()?.env ?? process.env;
}

/** The session directory: the calling CLI's, else what the launcher recorded, else this process's directory. */
export function hookSessionCwd(): string {
  return callerShell.getStore()?.cwd ?? capturedSessionCwd ?? process.cwd();
}
