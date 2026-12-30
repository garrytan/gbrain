/**
 * #13111: what gbrain says when a source goes away but its repository still pushes. The push hook and the credential
 * belong to the whole repository, and gbrain cannot see everyone who relies on them, so it deletes neither: it names them,
 * says who else uses them, and gives the user the commands. Pure text; the probe lives in brain-repo-durability.ts.
 */
import { renderAction, cliRenderContext, type Action, type RenderedAction } from './agent-output.ts';

const DOCS = 'docs/guides/multi-source-brains.md#backup-stays-on-after-a-source-is-removed';
export const BACKUP_CHECK = 'backup_still_on';

/** What Git says about the repository around one folder. Paths are real paths; `rel` is '' for the whole repository. */
export interface BackupProbe {
  hook: 'on' | 'off' | 'unknown';
  repository: string | null;
  rel: string;
  hookPath: string | null;
  /** The hook sits in a folder other repositories can use too (`core.hooksPath`). */
  outside: boolean;
  /** `gbrain.sourceRoot` from every Git config, as stored and relative to the repository. Empty: the hook pushes everything. */
  roots: { raw: string; rel: string; local: boolean }[];
  /** The `credential.helper` value gbrain saved here. */
  credential: string | null;
  /** Sources whose commits this hook doesn't push, but whose repository uses the credential. */
  credentialUsers: string[];
  /** A free name next to the hook for the copy the user keeps. */
  hookCopy: string | null;
  /** The hook leaves a repository alone that `gbrain sources unharden` marked. */
  obeysMark: boolean;
  why?: string;
}

/** Another user of the same hook. `rel` is null in another repository, `source` when gbrain knows no source there. */
/** `linked`: the folder is in another linked worktree, which shares the repository's Git settings. */
export interface BackupUser { source: string | null; folder: string; rel: string | null; linked?: boolean }

export interface BackupStillOn {
  code: 'backup_still_on' | 'backup_state_unknown';
  source_id: string;
  folder: string;
  repository: string | null;
  /** null: gbrain could not tell. */
  still_pushing: boolean | null;
  hook: string | null;
  credential: string | null;
  also_used_by: { source: string | null; folder: string }[];
  message: string;
  commands: { command: string; effect: string }[];
  fix: RenderedAction;
}

export const shq = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;
/** A Git value pattern that matches only this value. */
export const exactly = (value: string): string => `^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
const covers = (root: string, rel: string): boolean => root === '' || rel === root || rel.startsWith(`${root}/`);

/** Whether a commit in this folder is pushed: gbrain refuses to push changes outside the configured roots. */
export const inPushRoots = (p: BackupProbe, rel: string): boolean =>
  p.roots.length === 0 || p.roots.some(r => covers(r.rel, rel) || covers(rel, r.rel));

/** Roots that belong to nobody gbrain knows: someone else may have set them. */
export const unknownRoots = (p: BackupProbe, own: string[], users: BackupUser[]): BackupUser[] =>
  p.roots.filter(r => !own.includes(r.rel) && !users.some(u => u.rel === r.rel))
    .map(r => ({ source: null, folder: `${p.repository}${r.rel && `/${r.rel}`}`, rel: r.rel }));

function commandsFor(p: BackupProbe, users: BackupUser[]): BackupStillOn['commands'] {
  // A setting changed for one linked worktree changes what the others push.
  if (users.some(u => u.linked)) return [];
  const git = `git -C ${shq(p.repository!)} config --local`;
  const here = users.flatMap(u => (u.rel === null ? [] : [u.rel]));
  if (p.hook === 'on' && users.length > 0) {
    const own = p.roots.filter(r => r.rel === p.rel);
    // No command turns off this folder alone when a wider root covers it too, or when only another repository shares the hook.
    if (here.length === 0 || here.some(rel => covers(rel, p.rel)) || (p.roots.length > 0 && own.length === 0) || own.some(r => !r.local)) return [];
    const others = p.roots.filter(r => !own.includes(r));
    const missing = [...new Set(here)].filter(rel => !others.some(r => covers(r.rel, rel)));
    const name = p.rel || 'everything else';
    return [{
      command: [...missing.map(rel => `${git} --add gbrain.sourceRoot ${shq(rel)}`), ...[...new Set(own.map(r => r.raw))].map(raw => `${git} --unset-all gbrain.sourceRoot ${shq(exactly(raw))}`)].join(' && '),
      effect: `Keeps pushing ${[...new Set(here)].join(', ')} and stops pushing ${name}. If someone later commits a change in ${name}, gbrain holds back that push and the ones after it, and says so in brain-push.log.`,
    }];
  }
  if (users.length > 0 || p.outside) return [];
  return [
    ...(p.hook === 'on' ? [{ command: `mv -n ${shq(p.hookPath!)} ${shq(p.hookCopy!)}`,
      effect: `Turns the push hook off for all of ${p.repository} and keeps a copy. Commits there stay on this machine, also for another brain or tool that relied on the hook.` }] : []),
    ...(p.credential && !p.credentialUsers.length ? [{ command: `${git} --unset-all credential.helper ${shq(exactly(p.credential))} && ${git} --unset-all gbrain.durability.managedcredential`,
      effect: `Git in ${p.repository} stops using the token gbrain saved, so your own pushes there may ask you to sign in. The token stays in the file the setting names.` }] : []),
  ];
}

function headline(p: BackupProbe): string {
  if (p.hook === 'unknown') return `Couldn't tell whether backup is still on${p.repository ? ` in ${p.repository}` : ''}: commits there may still be pushed. ${p.why ?? ''}`.trim();
  return p.hook === 'on' ? `Backup is still on: commits in ${p.repository} are still pushed.`
    : `The push hook in ${p.repository} is off, but the credential gbrain saved there is still on.`;
}

/** What is still on for this folder, or null when nothing is. */
export function describeBackup(p: BackupProbe, sourceId: string, folder: string, users: BackupUser[]): BackupStillOn | null {
  const pushing = p.hook === 'on' && inPushRoots(p, p.rel);
  // A push root nobody can explain may be this source's folder under an earlier name.
  if (p.hook !== 'unknown' && !pushing && (p.hook === 'on' ? !users.some(u => u.source === null) : !p.credential || p.credentialUsers.length > 0)) return null;
  const commands = p.hook === 'unknown' ? [] : commandsFor(p, users);
  const who = users.map(u => (u.source ? `source "${u.source}" (${u.folder})` : `${u.folder} (no source gbrain knows)`)).join(', ');
  const details = [
    p.hookPath && p.hook !== 'off' ? `Push hook: ${p.hookPath}.` : '',
    p.credential ? `Saved credential: credential.helper = ${p.credential}.${p.credentialUsers.length ? ` It stays, because ${p.credentialUsers.map(id => `source "${id}"`).join(', ')} uses it.` : ''}` : '',
    `Folder: ${folder}.`,
    who ? `Also used by: ${who}.` : 'gbrain knows no other source that uses it, but it cannot see other brains or tools.',
    p.outside ? 'The hook is in a folder other repositories can use too, so moving it would turn it off for them as well. Ask the user what to do with it.' : '',
    p.hook === 'on' && !p.outside && commands.length === 0 ? 'No command turns it off for this folder alone while they use it.' : '',
  ].filter(Boolean);
  const message = [headline(p), ...details].join(' ');
  const action: Action = {
    ask_user: true, consent: [], actor: 'user', requires_exclusive: false, docs: DOCS,
    ...(commands.length > 0 ? { argv: ['sh', '-c', commands.map(c => c.command).join(' && ')] } : {}),
    why: `The hook and the credential belong to the whole repository, not to source "${sourceId}" alone, so gbrain leaves turning them off to the user.`,
    user_message: [message, ...commands.map(c => c.effect), commands.length > 0 ? 'Should I turn it off?' : 'What should happen with it?'].join(' '),
    verify: { argv: ['gbrain', 'doctor', '--only', BACKUP_CHECK, '--json'] },
  };
  return {
    code: p.hook === 'unknown' ? 'backup_state_unknown' : 'backup_still_on', source_id: sourceId, folder, repository: p.repository,
    still_pushing: p.hook === 'unknown' ? null : p.hook === 'on', hook: p.hook === 'off' ? null : p.hookPath, credential: p.credential,
    also_used_by: users.map(({ source, folder: at }) => ({ source, folder: at })), message, commands, fix: renderAction(action, cliRenderContext()),
  };
}

/** The same for a terminal: the state first, then each command with what it does. */
export function formatBackup(b: BackupStillOn, footer = 'gbrain left the hook and the credential as they are. gbrain doctor shows this until they are off.'): string {
  return [
    b.message,
    ...(b.commands.length > 0 ? ['To turn it off, ask the user, then run:', ...b.commands.flatMap(c => [`  ${c.command}`, `    ${c.effect}`])] : []),
    footer,
    'Next: ask_user',
  ].join('\n');
}

export type RemoteBackup = Pick<BackupStillOn, 'code' | 'source_id' | 'still_pushing' | 'message' | 'fix'>;

/** For a caller on another machine: that backup is on and who can see to it, without the host's other sources. */
export function backupForRemote(b: BackupStillOn): RemoteBackup | null {
  if (b.still_pushing === false) return null;
  const where = `for the folder of source "${b.source_id}" on the brain's machine`;
  const message = `${b.still_pushing ? `Backup is still on ${where}: commits there are still pushed.` : `Couldn't tell whether backup is still on ${where}: commits there may still be pushed.`} Removing the source changed nothing about it.`;
  return { code: b.code, source_id: b.source_id, still_pushing: b.still_pushing, message, fix: renderAction({
    ask_user: true, argv: ['gbrain', 'doctor', '--only', BACKUP_CHECK, '--json'], consent: [], actor: 'host_admin', requires_exclusive: false, docs: DOCS,
    why: 'Only someone on that machine can turn it off. Doctor there names the hook, the credential and the commands.',
    user_message: `${message} Someone on that machine can run gbrain doctor to see what is on and turn it off.`,
  }, cliRenderContext()) };
}
