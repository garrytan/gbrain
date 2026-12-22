/**
 * #12976: `gbrain sources writer deactivate --retire-lost-owner`. A PGLite brain copied to another machine still names
 * the old machine as the owner of its worktrees, so every write waits for a host that never returns. This is what the
 * deactivation does for such a lost owner, inside its own transaction: the old host's id goes on
 * `persistence_brain.retired_hosts` (the v360 triggers and `assertHostNotRetired` then refuse it), every open write on
 * its worktrees ends `failed` / `owner_retired` with its intent and author kept, and its unfinished follow-up work ends
 * settled. Nothing is written again here: `gbrain repair failed-writes` lists every ended write and resubmits the safe ones.
 * On Postgres other machines may share the brain, so it stays managed and only the lost owner's checkouts are released
 * (`releaseLostOwner`); this machine then claims them. An owner that is still running there must use writer transfer.
 *
 * A write the old host had started publishing (`half_finished`) keeps the path and hashes of each file it touched and is
 * never resubmitted. On PGLite the database cannot reach the separate copy of the brain the old machine still holds
 * (COPY_LIMIT), so applying needs a person who types the old owner's id at a terminal; no flag stands in for that.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { hasCapability } from '../engine-capabilities.ts';
import { hasPendingMigrations } from '../migrate-pending.ts';
import { countOpenWrites, lockOpenWrites, readOpenEffects, readOwnedWorktrees, lockTopologyRows, keepGitOff, keepUploadText, readRetiredHosts, releaseBindings, releaseRecovery, retiredHostReadmitted, retireOwners, settleOpenEffects } from '../engine-sql/owner-retirement.ts';
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { promptTypedConfirmation } from '../trust/confirm.ts';
import { assertWriterAdminState } from './admin-intent.ts';
import { assertWriterAdminUnlocked } from './admin-lock.ts';
import { managedFilesystemDatastorePath, refreshManagedFilesystemRoots } from './filesystem-guard.ts';
import { currentVerifiedLocalWriter, existingHostIdFor, registerLocalWriter, replaceCopiedHostIdentity } from './identity.ts';
import { completeWrite, lockCounters } from './journal.ts';
import { readPersistenceBrain } from './managed-mode.ts';
import { OWNER_RETIRED, ownerRetired } from './owner-retired-refusal.ts';
import { recoveryFiles } from './model.ts';
import { ownerActivity } from './owner-activity.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { isStagingBodyRef, stagedUploadText } from './page-upload.ts';
import { declarePersistenceProtocol } from './protocol.ts';
import { trueUpRequests } from './receipt-true-up.ts';
import { lockTopologyPrincipal, topologyPrincipal } from './topology-locks.ts';
import { recordTopologyChange } from './topology-receipts.ts';
import { isWriteRequestId } from './types.ts';
import { localCliUnrestricted } from './unsourced-put-fork.ts';

/** What the command cannot do; printed by the preview, the prompt, the refusal and the result. */
const COPY_LIMIT = 'GBrain cannot stop a computer it cannot reach. If the old computer runs gbrain again, it writes to its own separate copy: those changes never reach this brain, and if both computers push to one Git remote the old one can push first, so the two copies drift apart.';
const SHARED_LIMIT = 'This database refuses every write from the old computer from now on, to any source, even if it only slept: it can read, and it writes again only after the current owner of a source transfers one to it (gbrain sources writer transfer prepare). GBrain cannot stop a computer it cannot reach: a program there can still change files in its own checkout, or push them to Git.';

export interface LostOwner { host_id: string; worktree_ids: string[]; source_ids: string[]; last_active: string | null }
export interface EndedEffects { kind: string; source_id: string; count: number; pages: string[]; next: string }
export interface OwnerRetirement {
  owners: LostOwner[];
  /** Writes that wait on the lost owner (preview) or that ended `owner_retired` (apply), listed one by one by `next`. */
  writes: { waiting: number; half_finished: number; next: string };
  /** Pages of writes that had finished in the database while their file was still being checked. */
  check_files: string[];
  effects: EndedEffects[];
  limit: string;
}
export interface RetirementRequest { copiedIdentity: boolean; ownerHost?: string }
export interface RetirementPlan { owners: LostOwner[]; worktrees: string[]; copiedIdentity: boolean; shared: boolean }

/**
 * Refuses to open a brain whose ownership moved off this host. PGLite serves one process at a time, so checking at
 * connect also covers a command that writes outside the journal. A transfer the current owner prepared stays open.
 */
export async function assertHostNotRetired(engine: BrainEngine): Promise<void> {
  const hosts = await readRetiredHosts(engine);
  const host = hosts.length ? existingHostIdFor(engine) : null;
  if (!host || !hosts.includes(host)) return;
  if (await retiredHostReadmitted(engine, host)) return;
  throw ownerRetired(!hasCapability(engine, 'single_owner'));
}

/** The hosts whose ownership ends, or a refusal when no other host owns a worktree here. Read-only. */
export async function planOwnerRetirement(engine: BrainEngine, { copiedIdentity, ownerHost }: RetirementRequest): Promise<RetirementPlan> {
  const shared = !hasCapability(engine, 'single_owner');
  const refuse = (message: string, suggestion: string) => opError('invalid_params', message, suggestion,
    { fix: readFix('Shows this machine\'s id and each worktree\'s owner, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] }) });
  if (!await localCliUnrestricted(engine)) throw opError('permission_denied', "This installation's CLI writer is limited to some sources, operations or pages, so it cannot retire a brain's owner.",
    'The retirement ends the waiting writes of every caller. The user runs it from an installation with the full grant.',
    { fix: readFix('Lists the local writer registrations with their grants, read-only.', { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'] }) });
  const self = existingHostIdFor(engine);
  const rows = await readOwnedWorktrees(engine);
  const lost = rows.filter(row => (copiedIdentity || row.owner !== self) && (!ownerHost || row.owner === ownerHost));
  const retired = await readRetiredHosts(engine);
  if (shared && self && retired.includes(self) && !await retiredHostReadmitted(engine, self)) throw ownerRetired(true); // only the current owner's transfer lets it back
  if (shared && !lost.length && retired.length && !(ownerHost && !retired.includes(ownerHost))) throw refuse('That machine is already retired.',
    'Claim each source it owned for this machine: gbrain sources writer claim <source> --path <folder>. Then gbrain repair failed-writes lists the writes that waited for it.');
  if (!lost.length && !(self && retired.includes(self))) {
    throw rows.some(row => row.owner === self) && !ownerHost ? refuse('This machine has the same gbrain id as the owner, so there is no other owner to retire.',
      'If this machine is a copy of another one (its GBRAIN_HOME folder or the whole virtual machine), both carry one id: add --copied-identity to give this machine its own id and retire the old one. Otherwise this machine is the owner and needs no retirement.')
      : refuse(ownerHost ? `No other machine with the id ${ownerHost} owns a worktree of this brain, so there is nothing to retire.` : 'No machine owns a worktree of this brain, so there is nothing to retire.', 'Read the owners with the command in fix; a source nobody owns is claimed by the first write (PGLite) or gbrain sources writer claim (Postgres).');
  }
  const activity = await ownerActivity(engine, lost.map(row => row.id));
  const owners = new Map<string, LostOwner>();
  for (const row of lost) {
    const owner = owners.get(row.owner) ?? { host_id: row.owner, worktree_ids: [], source_ids: [], last_active: null };
    owner.worktree_ids.push(row.id);
    owner.source_ids.push(...row.sources ?? []);
    const seen = activity.get(row.id)?.last_active ?? null;
    if (seen && (!owner.last_active || seen > owner.last_active)) owner.last_active = seen;
    owners.set(row.owner, owner);
  }
  if (shared && !ownerHost && owners.size && owners.size + retired.length > 1) throw refuse('Several machines own or owned checkouts of this brain, so name the one that is lost.',
    `Ask the user which machine is gone, then add --owner-host with its id: ${[...owners.values()].map(owner => `${owner.host_id} (${owner.source_ids.join(', ')}; last active ${owner.last_active ?? 'at no recorded time'})`).join('; ')}.`);
  const live = shared ? lost.find(row => activity.get(row.id)?.live) : undefined;
  if (live) throw refuse(`The owner ${live.owner} is still running against this database, so it is not lost.`,
    'Move its sources with gbrain sources writer transfer prepare <source> on that machine and transfer accept here, or stop gbrain there and run this again.');
  return { owners: [...owners.values()], worktrees: lost.map(row => row.id), copiedIdentity: copiedIdentity && lost.some(row => row.owner === self), shared };
}

/** The command's flags: what to retire, how the printed commands spell it, and a refusal of a flag that needs --retire-lost-owner. */
export function retirementRequest(params: Record<string, unknown>): { retireLostOwner?: RetirementRequest; flags: string } {
  const copiedIdentity = params.copied_identity === true;
  const ownerHost = typeof params.owner_host === 'string' ? params.owner_host.toLowerCase() : undefined;
  if (ownerHost !== undefined && !isWriteRequestId(ownerHost)) throw opError('invalid_params', '--owner-host takes the full id of a machine.', 'Copy owner_host_id from gbrain sources writer status --json.');
  if (params.retire_lost_owner === true) return { retireLostOwner: { copiedIdentity, ...(ownerHost ? { ownerHost } : {}) },
    flags: ` --retire-lost-owner${copiedIdentity ? ' --copied-identity' : ''}${ownerHost ? ` --owner-host ${ownerHost}` : ''}` };
  if (ownerHost !== undefined || copiedIdentity) throw opError('invalid_params', '--owner-host and --copied-identity apply only with --retire-lost-owner.',
    'Add --retire-lost-owner to retire the machine a moved brain left behind, or drop the flag for an ordinary deactivation.');
  return { flags: '' };
}

/**
 * The person's word that the old computer has stopped writing: its id, typed at a terminal (the prompt every owner-only
 * action uses). A pipe, an agent's shell and `--yes` never confirm, and a delegated call has no terminal of its own.
 * Only then is an older brain migrated, for the v360 fence.
 */
export async function confirmOwnerStopped(engine: BrainEngine, request: RetirementRequest, command: string[]): Promise<void> {
  const plan = await planOwnerRetirement(engine, request);
  const limit = plan.shared ? SHARED_LIMIT : COPY_LIMIT;
  const token = plan.owners[0]?.host_id.slice(0, 8) ?? 'retire';
  const answer = currentVerifiedLocalWriter() ? 'non_interactive' : await promptTypedConfirmation({ ref: token, command,
    summary: `${limit}\nThis ends the ownership of ${plan.owners.map(owner => `${owner.host_id} (${owner.source_ids.join(', ')}; last active ${owner.last_active ?? 'at no recorded time'})`).join(', ') || 'the machine this brain came back from'}. The person must type this: an agent that controls this terminal could answer the prompt, and GBrain cannot tell. Confirm only if gbrain has stopped on that computer and nobody will run it there again.` });
  if (answer === 'confirmed') {
    if (await hasPendingMigrations(engine)) await engine.initSchema({ ifNeeded: true });
    return;
  }
  throw opError('confirmation_required', answer === 'declined' ? `Not confirmed: what was typed is not ${token}. Nothing changed.` : 'Nothing changed. The owner of this brain must confirm, at a terminal, that the old computer has stopped writing.',
    `${limit} Give the user the command in fix to run in their own terminal; it asks them to type ${token}. No flag, pipe or --yes confirms it, and an agent must not answer for them.`,
    { docs: 'docs/architecture/topologies.md#retire-lost-owner', fix: { argv: command, consent: [], actor: 'user', why: "Ends the old computer's ownership of this brain.", user_message: `${limit} If gbrain has stopped on the old computer, run this command yourself, in your own terminal, and type ${token} when it asks.`, requires_exclusive: !plan.shared } });
}

/** The host id this run keeps: a copied identity is replaced by a fresh one first, so the old id can be retired. */
export function identityAfterRetirement(engine: BrainEngine, plan: RetirementPlan): string | null {
  return plan.copiedIdentity ? replaceCopiedHostIdentity() : existingHostIdFor(engine);
}

const LIST_WRITES = 'gbrain repair failed-writes';
const EFFECT_NEXT: Record<string, string> = {
  git: 'commit these page files in the checkout if git status still shows them; a page whose file this checkout lacks is still in the brain, and gbrain sources reconcile <source> --audit lists it',
  embedding: 'gbrain embed --stale',
  links: 'gbrain extract --stale',
  'facts-backstop': 'gbrain extract --stale',
};

/** What a retirement would end (preview). Read-only. */
export async function describeOwnerRetirement(engine: BrainEngine, plan: RetirementPlan): Promise<OwnerRetirement> {
  const { check_files, too_large, ...writes } = await countOpenWrites(engine, plan.worktrees, PAGE_MAX_BYTES);
  if (too_large.length) throw opError('request_too_large', `A waiting upload is too large to keep once its owner is retired: ${too_large.join(', ')}. Nothing changed.`,
    'Ask the user: gbrain cancel-write-request <request id> drops that upload, and its text is lost unless its author still has it. Then run this again.',
    { fix: readFix('Lists the waiting writes of each source, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] }) });
  const effects = await readOpenEffects(engine, plan.worktrees);
  return { owners: plan.owners, writes: { ...writes, next: LIST_WRITES }, check_files,
    effects: effects.map(row => ({ ...row, count: Number(row.count), next: EFFECT_NEXT[row.kind] ?? 'read each page; its file may still show what the database withdrew' })), limit: plan.shared ? SHARED_LIMIT : COPY_LIMIT };
}

/** Ends the lost owners' work and records them as retired, in the deactivation's transaction (worktrees and sources locked). */
export async function retireLostOwners(tx: BrainEngine, plan: RetirementPlan, self: string | null): Promise<OwnerRetirement> {
  await declarePersistenceProtocol(tx);
  const report = await describeOwnerRetirement(tx, plan);
  await lockCounters(tx, ['brain', ...plan.worktrees.map(id => `worktree:${id}`)]);
  const ended: string[] = [];
  for (const row of await lockOpenWrites(tx, plan.worktrees)) {
    ended.push(row.id);
    // An upload's text waits outside the request, where it expires once the write has ended.
    const upload = row.intent?.body_ref, text = isStagingBodyRef(upload) ? await stagedUploadText(tx, upload) : null;
    if (text !== null) await keepUploadText(tx, row.id, row.operation === 'append_page' ? 'text' : 'content', text);
    await completeWrite(tx, row, 'failed', {}, { code: OWNER_RETIRED, detail: { origin: OWNER_RETIRED, half_finished: row.half },
      message: row.half ? 'The machine that owned this write stopped while writing it. Compare the page with the write before making it again.'
        : 'The machine that owned this write was retired before it ran.' });
    if (!row.recovery) continue;
    await releaseRecovery(tx, row, recoveryFiles(row.recovery).map(file => ({ path: file.path, before_hash: file.beforeHash, after_hash: file.afterHash })));
  }
  ended.push(...await settleOpenEffects(tx, plan.worktrees, OWNER_RETIRED, self));
  await keepGitOff(tx, plan.worktrees);
  await retireOwners(tx, plan.worktrees, plan.owners.map(owner => owner.host_id), self);
  await trueUpRequests(tx, ended);
  return report;
}

/** A shared (Postgres) brain: retires the lost owner and unbinds its sources; every other machine's checkout stays managed. */
export async function releaseLostOwner(engine: BrainEngine, request: RetirementRequest, opts: { expectedState?: string; requestId?: string }):
Promise<{ retirement: OwnerRetirement; retired_worktrees: Array<{ id: string; roots: string[] }>; source_bindings: number }> {
  const plan = await planOwnerRetirement(engine, request);
  if (!currentVerifiedLocalWriter()) await registerLocalWriter(engine, 'cli');
  const principal = await topologyPrincipal(engine);
  const self = identityAfterRetirement(engine, plan);
  return engine.transaction(async tx => {
    const brain = await readPersistenceBrain(tx, { lock: 'update' });
    await assertWriterAdminState(tx, opts.expectedState);
    await assertWriterAdminUnlocked(tx);
    await lockTopologyRows(tx);
    // Read again under the locks: an owner that came back since the preview is not lost.
    const current = await planOwnerRetirement(tx, { ownerHost: plan.owners[0]?.host_id, copiedIdentity: false });
    const retirement = await retireLostOwners(tx, current, self);
    const released = await releaseBindings(tx, current.worktrees);
    const worktrees = current.worktrees.map(id => ({ id, roots: released.roots.filter(row => row.id === id).map(row => row.root) }));
    await lockTopologyPrincipal(tx, principal);
    await recordTopologyChange(tx, { principal, requestId: opts.requestId ?? randomUUID(), intent: { operation: 'writer_deactivate', retired: current.worktrees }, operation: 'writer_deactivate',
      sourceId: '*', incarnation: null, worktrees: current.worktrees }, { brain_id: brain.brain_id, retire_lost_owner: true, mode_epoch: Number(brain.mode_epoch), worktrees, sources: released.sources });
    await refreshManagedFilesystemRoots(tx, managedFilesystemDatastorePath(engine));
    return { retirement, retired_worktrees: worktrees, source_bindings: released.sources.length };
  });
}
