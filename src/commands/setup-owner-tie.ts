/**
 * The user's own agent reads what the user marks private: how `gbrain setup claude-code` and `codex` tie the MCP entry
 * they write to the owner of a brain one person uses (`serve --stdio-member <owner>`).
 *
 * By itself setup does it for a brain this run creates, whose owner it names after the login, and for a new entry on a
 * brain whose owner is this login and that has no other member. Any other brain keeps its entry, and a note names
 * --as-owner, the user's yes. Never where other people may talk to the harness or are on the brain.
 */
import { existsSync } from 'node:fs';
import { gbrainPath } from '../core/config.ts';
import { HOST_BRAIN_ID, loadMounts } from '../core/brain-registry.ts';
import { getCliOptions } from '../core/cli-options.ts';
import type { OwnerView } from '../core/access/owner.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import type { ServesStatus } from './access-serves.ts';
import { gbrainChild, loginOwnerId, parsed, sharedStdioHarness, type EntryBinding, type ServesFlags } from './setup-serves.ts';
import { claudeCodeMayBeShared } from './shared-exposure-local.ts';

export interface OwnAgentTie { owner: string | null; /** The brain has no owner yet: setup names this one. */ name: boolean; note: string | null }
const NONE: OwnAgentTie = { owner: null, name: false, note: null };

export function ownAgentTie(o: {
  harness: 'claude-code' | 'codex';
  flags: ServesFlags & { asOwner?: boolean; noStdioMember?: boolean; householdRun?: unknown; teamRun?: unknown };
  binding: EntryBinding;
  hasBrain: boolean;
  /** Null when the brain couldn't be read, because this entry's own server holds it. */
  status: ServesStatus | null;
  /** A gbrain plugin serves this harness. */
  plugin: boolean;
  /** The harness's entry for gbrain: none, one setup wrote (or adopted) before, or one somebody wrote by hand. */
  entry: 'none' | 'setup' | 'by-hand';
}): OwnAgentTie | OperationError {
  const { flags, status, harness } = o;
  const refuse = (why: string): OwnAgentTie | OperationError => flags.asOwner
    ? opError('invalid_params', `--as-owner refused: ${why}. Nothing was written.`, `Run gbrain setup ${harness} without --as-owner. The gbrain command on this computer reads private pages either way.`) : NONE;
  const login = loginOwnerId();
  // The entry outlived its brain (the brain folder was deleted, or the harness's files moved to a new computer): the new brain needs its member.
  const again = !o.hasBrain && !!login && o.binding.member === login && o.binding.previous === login;
  if ((o.binding.member && !again) || flags.noStdioMember) return NONE;
  if (flags.serves === 'several' || flags.brain === 'company' || flags.brain === 'both' || flags.householdRun || flags.teamRun) return refuse('this run sets up a brain for several people');
  const shared = o.plugin ? 'a gbrain plugin serves this connection' : sharedStdioHarness() ? `${sharedStdioHarness()} runs on this computer, and other people may talk to it`
    : harness === 'claude-code' && claudeCodeMayBeShared() ? "a chat-channel plugin is on in Claude Code (or its settings can't be read), and other people may talk to it" : null;
  if (shared) return refuse(shared);
  if (o.entry === 'by-hand' && !again) return refuse('somebody wrote this connection by hand, and setup keeps it as it is; add --stdio-member <you> to its serve arguments, or remove it and run setup again');
  if (!o.hasBrain) return login && !existsSync(gbrainPath('brain.pglite')) && !otherBrains() ? tied(login, true) : refuse('setup could not tell whose brain this is');
  if (!status) return refuse('an open session holds the brain; quit it and run setup again');
  const owner = status.owner ?? login;
  if (status.serves !== 'one' || status.stdio_member || !owner || status.enabled_members.some(m => m !== owner)) return refuse('the brain already has members; gbrain access serves lists them, and --stdio-member <member> ties this connection to one');
  if (flags.asOwner || (status.owner && status.owner === login && o.entry === 'none' && !otherBrains())) return tied(owner, !status.owner);
  return { ...NONE, note: `this connection belongs to nobody, so ${harness === 'codex' ? 'Codex' : 'Claude Code'} can't read what is marked private, not even what it saves itself. To let it: gbrain setup ${harness} --as-owner` };
}

/**
 * The forms of its own entry setup looks for when its record of the entry is gone: as this run would write it, and tied
 * to the login. Found word for word, the entry is setup's own and stays as it is.
 */
export function ownForms<P extends { stdioMember?: string; brainId?: string }>(plan: P, flags: ServesFlags & { noStdioMember?: boolean }): P[] {
  const login = flags.stdioMember === undefined && !flags.noStdioMember ? loginOwnerId() : null;
  return login ? [plan, { ...plan, stdioMember: login, brainId: HOST_BRAIN_ID }] : [plan];
}

const tied = (owner: string, name: boolean): OwnAgentTie => ({ owner, name, note: `this connection reads as you, the brain's owner (${owner}), so your agent finds what is marked private; --no-stdio-member leaves it bound to nobody` });

/** With other brains mounted or one named, this run may be about a brain it doesn't create, and the folder a session starts in picks its brain; a tied entry stays with one, so setup asks. */
function otherBrains(): boolean {
  try { return (getCliOptions().brain ?? (process.env.GBRAIN_BRAIN_ID || HOST_BRAIN_ID)) !== HOST_BRAIN_ID || loadMounts().length > 0; } catch { return true; } // capability-refusal-ok: an unreadable mounts.json ties nothing
}

/**
 * Adds the member, unless the brain has it, and names it the owner; never over an owner the brain already names, one who
 * can't be used now included (`gbrain access serves` leaves those out). A failure stops setup before the entry is written.
 */
export function nameOwner(launcher: string, owner: string, status: ServesStatus | null): void {
  const now = gbrainChild(launcher, ['access', 'owner', '--json']);
  const view = now.ok ? parsed<OwnerView>(now.stdout) : null;
  if (view?.owner === undefined) throw new Error(`setup couldn't read this brain's owner, so it stopped before it wrote the MCP entry: ${(now.stderr || now.stdout).trim().split('\n')[0]}`);
  const named = view.owner ?? view.inactive?.value;
  if (named) throw new Error(`this brain's owner is already named (${named}), so setup named nobody and wrote no MCP entry. gbrain access owner shows it; gbrain access owner set <member> changes it.`);
  for (const args of [...(status?.enabled_members.includes(owner) ? [] : [['access', 'member', 'add', owner]]), ['access', 'owner', 'set', owner]]) {
    const r = gbrainChild(launcher, args);
    if (!r.ok) throw new Error(`\`gbrain ${args.join(' ')}\` failed, so setup stopped before it wrote the MCP entry: ${(r.stderr || r.stdout).trim().split('\n')[0]}. Run setup again; with --no-stdio-member it leaves the connection bound to nobody.`);
  }
}
