/**
 * The fix a database failure on a mount carries (a brain registered in mounts.json and selected by `--brain`,
 * GBRAIN_BRAIN_ID, `.gbrain-mount` or the mount's folder). No local command repairs it: `gbrain db-repair` refuses
 * mounts ("A mount outage must never repair — or rewrite — the HOST config"), and `gbrain apply-migrations` takes no
 * `--brain` and migrates the host (gbrain never migrates a mount: its schema is the publisher's job). So the fix names
 * the mount and its brain's host instead of a command that is refused or that acts on the host brain.
 */
import type { Action } from './agent-output.ts';
import { cliRouting } from './fix-routing.ts';

/** The mount `brainId` names, or null for the host brain (or no brain). */
export function mountOf(brainId: string | undefined): string | null {
  return brainId && brainId !== 'host' ? brainId : null;
}

/** The mount this CLI invocation routes to (`--brain`, GBRAIN_BRAIN_ID, `.gbrain-mount`, mount folder), or null for the host. */
export function cliMount(): string | null {
  return mountOf(cliRouting()?.brain);
}

/** Why the fix for a mount's database failure is not a gbrain command. */
export function mountDatabaseWhy(mount: string): string {
  return `Brain \`${mount}\` is a mount: gbrain does not repair or migrate a mount's database (db-repair refuses mounts; `
    + `apply-migrations migrates the host brain). Fix it where that brain is hosted, or correct its URL or path in mounts.json `
    + `(\`gbrain mounts list\` shows it).`;
}

/** The action: the mount's host fixes it; `verify` re-runs doctor's check (pinned to the mount at render time). */
export function mountDatabaseFix(mount: string, verifyCheck = 'connection'): Action {
  return {
    consent: [], actor: 'host_admin', why: mountDatabaseWhy(mount), requires_exclusive: false,
    verify: { argv: ['gbrain', 'doctor', '--only', verifyCheck, '--json'] },
  };
}
