/**
 * How `gbrain setup claude-code` and `codex` tie the MCP entry of a one-person brain to its owner, so the user's own agent
 * reads what is marked private: the decision (soloOwner in setup-serves.ts) put to work, the question, and the user's no.
 */
import type { Notice } from '../core/agent-output.ts';
import { opError, type OperationError } from '../core/ops/contract.ts';
import type { ServesStatus } from './access-serves.ts';
import { pinSetupBrain } from './setup-brain-layout.ts';
import { blankBrain, loginOwnerId, nameSoloOwner, otherBrains, readServesStatus, saveTieAnswer, soloOwner, soloOwnerAsk, tieDeclinedHere, type EntryBinding, type ServesFlags } from './setup-serves.ts';

type Note = (line: string) => void;
type TieFlags = ServesFlags & { dryRun: boolean; asOwner?: boolean; noStdioMember?: boolean; name: string; scope?: string };

export interface OwnerTie<P> {
  /** The owner the entry is tied to in this run, or null when it stays as it is. */
  owner: string | null;
  binding: EntryBinding;
  plan: P;
  status: ServesStatus | null;
  /** The question for the user, when setup may tie the entry only after a yes. */
  ask: Notice[];
}

/** Decides whether this run ties the entry, names the owner of a brain that is already there, and keeps the user's yes or no. */
export function planOwnerTie<P extends { stdioMember?: string; brainId?: string; ownerTie?: boolean }>(o: {
  harness: string; label: string; launcher: string; flags: TieFlags; plan: P; binding: EntryBinding;
  brainId: string | null; priorBrain: string | undefined; status: ServesStatus | null; hasBrain: boolean;
  /** Another rule of setup already ties the entry. */
  tied: boolean;
  /** Other people may talk to this harness, or setup didn't write its entry. */
  notOurs: boolean;
  /** This entry's own server is running and holds the brain. */
  liveOurs: boolean;
  note: Note;
}): OwnerTie<P> | OperationError {
  const { flags, launcher, binding, plan, status, note } = o;
  const severalBrains = !o.brainId && otherBrains();
  const solo = o.tied || ((severalBrains || tieDeclinedHere()) && !flags.asOwner) ? null : soloOwner(flags, status, o.hasBrain, binding, o.notOurs);
  if (o.liveOurs && !binding.member && !o.tied && !o.notOurs && !severalBrains && !flags.noStdioMember && !tieDeclinedHere()) note(LIVE_UNTIED);
  if (flags.asOwner && !solo && !binding.member) return asOwnerRefusal(o.harness, o.notOurs);
  const ties = !!solo && !solo.ask && (!o.hasBrain || flags.dryRun || !solo.name || soloNamed(launcher, solo.member, status, note));
  if (o.hasBrain && !flags.dryRun && (flags.noStdioMember || flags.asOwner || flags.stdioMember !== undefined)) rememberTieAnswer(launcher, flags.noStdioMember ? 'declined' : 'clear', note);
  if (!solo || !ties) return { owner: null, binding, plan, status, ask: solo?.ask ? [soloOwnerAsk(o.harness, o.label, solo, flags)] : [] };
  const pin = o.brainId ?? (severalBrains ? pinSetupBrain(o.priorBrain, true) : null);
  note(soloNote(solo.member));
  return { owner: solo.member, binding: { member: solo.member, previous: binding.previous }, plan: { ...plan, stdioMember: solo.member, ...(pin ? { brainId: pin } : { ownerTie: true }) },
    status: status && { ...status, owner: solo.member, enabled_members: [...new Set([...status.enabled_members, solo.member])] }, ask: [] };
}

/** Right after `gbrain init`: names the owner the entry is about to carry, or keeps the user's no in the new brain. */
export function afterBrainInit(launcher: string, owner: string | null, flags: { noStdioMember?: boolean }, note: Note): void {
  if (owner) nameNewBrainOwner(launcher, owner);
  if (flags.noStdioMember) rememberTieAnswer(launcher, 'declined', note);
}

/** The entry setup writes on a one-person brain, for this login: how an entry whose receipt is gone is known again. */
export const ownerTied = <P extends { stdioMember?: string; ownerTie?: boolean }>(plan: P): P[] => {
  const member = loginOwnerId();
  return member ? [{ ...plan, stdioMember: member, ownerTie: true }] : [];
};

/** The entry was there before setup: it stays as its author wrote it, so setup ties nothing by itself. */
export const handWritten = (state: string, prior: { entry_hash?: string | null; mcp_adopted?: boolean } | null | undefined): boolean =>
  state !== 'absent' && state !== 'remote' && (!prior?.entry_hash || !!prior.mcp_adopted);

/** --as-owner where setup ties nothing by itself: say why instead of leaving the entry as it was without a word. */
function asOwnerRefusal(harness: string, shared: boolean): OperationError {
  return shared
    ? opError('invalid_params', `--as-owner refused: other people may talk to this ${harness} connection (OpenClaw, Hermes or a chat channel runs here), or setup didn't write its entry (a gbrain plugin or you did); nothing was written.`,
      `Run gbrain setup ${harness} without --as-owner. Private pages stay readable with the gbrain command on this computer.`)
    : opError('invalid_params', `--as-owner refused: this brain has other members, no owner setup could name, or couldn't be read; nothing was written.`,
      `Name the owner and tie this connection to them: gbrain access owner set <you>, then gbrain setup ${harness} --stdio-member <you>. gbrain access serves shows who is on this brain.`);
}

const LIVE_UNTIED = "this connection belongs to nobody, so your agent can't read what is marked private. An open session holds the brain, so setup couldn't change that: quit every session that uses gbrain, then run the same command in a terminal";

const soloNote = (owner: string): string => `this connection reads as you, the brain's owner (${owner}), so your agent finds what is marked private; --no-stdio-member leaves it bound to nobody`;

/** Names the owner of an existing brain before its entry is tied; on a failure the entry stays bound to nobody. */
function soloNamed(launcher: string, member: string, status: ServesStatus | null, note: Note): boolean {
  const error = nameSoloOwner(launcher, member, status);
  if (error) note(`the brain's owner could not be named (${error}), so this connection stays bound to nobody and can't read what is marked private; run setup again to retry`);
  return !error;
}

/** --no-stdio-member is kept in the brain, so no later run of either harness ties by itself; --as-owner and --stdio-member take it back. */
function rememberTieAnswer(launcher: string, answer: 'declined' | 'clear', note: Note): void {
  const error = saveTieAnswer(launcher, answer);
  if (error && answer === 'declined') note(`your no could not be saved (${error}); pass --no-stdio-member again on the next run`);
}

/**
 * Names the owner of the brain this run just created; the entry already carries the name, so a failure stops setup.
 * `gbrain init` also reopens a brain whose config.json was gone, so the brain is read first: anything in it means a
 * normal run decides, which reads that brain before it ties.
 */
function nameNewBrainOwner(launcher: string, member: string): void {
  const read = readServesStatus(launcher, { ownerOnly: true });
  if ('error' in read || !blankBrain(read.status)) {
    throw opError('setup_owner_unnamed', 'The brain was already there and only its config.json was missing, or it could not be read, so setup stopped before it named an owner or wrote the MCP entry.', 'Run the same setup command again: it now finds the brain and asks before this agent reads anything private.');
  }
  const error = nameSoloOwner(launcher, member, read.status);
  if (error) throw opError('setup_owner_unnamed', `The brain was created, but its owner could not be named (${error}), so setup stopped before it wrote the MCP entry.`, 'Run the same setup command again.');
}
