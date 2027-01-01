/**
 * creds/onepassword-schedule: runs the 1Password sync once an hour while GBrain runs.
 *
 * Each minute it reads one small file that says when the next sync is due. A due one is a process of its own, because
 * 1Password's library takes about 100 MB of memory. Several running gbrain processes may start one at the same time: the
 * sync lets one through, and the others see that nothing is due any more.
 */
import { spawn } from '../spawn.ts';
import { syncDue } from './onepassword-state.ts';
import { credentialsPath, FileVaultBackend } from './vault.ts';

const LOOK_EVERY_MS = 60_000;
/** Two reads and a few key checks. Far beyond that the command hangs. */
const MOST_MS = 10 * 60_000;

export const SYNC_ARGS = ['creds', '1password', 'sync', '--scheduled', '--json'] as const;
/** Whether a sync is due in this process's gbrain folder. */
export const onePasswordSyncDue = (): boolean => { try { return syncDue(credentialsPath()); } catch { return false; } }; // silent-read-ok: without a usable folder there is nothing to sync

/** Starts the hourly sync again when the vault is connected but the small file is missing. Once per running gbrain is enough. */
export async function resumeOnePassword(): Promise<void> {
  try { await (await import('./onepassword.ts')).resume(new FileVaultBackend()); } catch { /* unreadable saved keys have messages of their own */ }
}

/** How this gbrain starts another command of itself. */
export async function ownCommand(): Promise<{ cmd: string; args: string[] } | null> {
  const [{ resolveGbrainCliPath }, { resolveChildCliInvocation }] = await Promise.all([import('../../commands/autopilot.ts'), import('../minions/job-isolation.ts')]);
  const found = resolveChildCliInvocation(process.env, process.execPath, process.argv[1], resolveGbrainCliPath);
  return found && { cmd: found.cmd, args: [...found.argsPrefix] };
}

export function startOnePasswordSchedule({ log, everyMs = LOOK_EVERY_MS }: { log: (line: string) => void; everyMs?: number }): { stop(): void } {
  let child: ReturnType<typeof spawn> | null = null, busy = false, stopped = false, resumed = false;
  const look = async (): Promise<void> => {
    if (busy || stopped) return;
    busy = true;
    try {
      if (!resumed) { resumed = true; await resumeOnePassword(); }
      if (!onePasswordSyncDue()) return;
      const own = await ownCommand();
      if (!own || stopped) return;
      child = spawn(own.cmd, [...own.args, ...SYNC_ARGS], { stdio: 'ignore', env: process.env });
      const running = child, tooLong = setTimeout(() => running.kill('SIGTERM'), MOST_MS);
      tooLong.unref();
      const code = await new Promise<number | null>(done => { running.on('error', () => done(null)); running.on('close', done); });
      clearTimeout(tooLong);
      // The reason is in the status. This only says where to look.
      if (code !== 0 && !stopped) log('[1password] The sync didn\'t go through. To see why: gbrain creds 1password status');
    } catch { log('[1password] The sync couldn\'t be started.'); } finally { child = null; busy = false; }
  };
  const timer = setInterval(() => { void look(); }, everyMs);
  timer.unref();
  return { stop: () => { stopped = true; clearInterval(timer); child?.kill('SIGTERM'); } };
}
