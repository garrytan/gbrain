/**
 * #12976: `gbrain sources writer deactivate --retire-lost-owner`, for a PGLite brain whose owner is a machine that never returns.
 * In the deactivation's transaction the old host's id goes on `persistence_brain.retired_hosts` (the v361 triggers and
 * `assertHostNotRetired` then refuse it), its open writes end `failed` / `owner_retired` with intent and author kept, and
 * its follow-up work ends settled. `gbrain repair failed-writes` lists those writes and resubmits the safe ones, never one
 * the old host had started publishing (`half_finished`). A shared Postgres brain is refused before anything is written.
 */
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { hasCapability } from '../engine-capabilities.ts';
import { hasPendingMigrations } from '../migrate-pending.ts';
import { countOpenWrites, lockOpenWrites, readOpenEffects, readOwnedWorktrees, keepGitOff, keepUploadText, readRetiredHosts, readStoppedRemovals, releaseRecovery, retireOwners, settleOpenEffects } from '../engine-sql/owner-retirement.ts';
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { promptTypedConfirmation } from '../trust/confirm.ts';
import { currentVerifiedLocalWriter, existingHostIdFor, persistenceHome, replaceCopiedHostIdentity } from './identity.ts';
import { completeWrite, lockCounters } from './journal.ts';
import { atomicWriteFileSync, mkdirPrivate } from '../atomic-write.ts';
import { OWNER_RETIRED, ownerRetired } from './owner-retired-refusal.ts';
import { isTerminal, recoveryFiles, type FileRecoveryRecord } from './model.ts';
import { ownerActivity } from './owner-activity.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { beforeStageCopyPath, streamingStagePath } from './large-file.ts';
import { isStagingBodyRef, stagedUploadText } from './page-upload.ts';
import { declarePersistenceProtocol } from './protocol.ts';
import { trueUpRequests } from './receipt-true-up.ts';
import { RETIRE_SUPERSEDED, settleTopologyRetire } from './topology-receipts.ts';
import { localCliUnrestricted } from './unsourced-put-fork.ts';

/** What the command cannot do; printed by the preview, the prompt, the refusal and the result. */
const COPY_LIMIT = 'GBrain cannot stop a computer it cannot reach. If the old computer runs gbrain again, it writes to its own separate copy: those changes never reach this brain, and if both computers push to one Git remote the old one can push first, so the two copies drift apart. Update gbrain on the old computer, or shut that computer down, before you move the brain: until the takeover is done, an older gbrain that can open this brain\'s database folder can still change it.';

export interface LostOwner { host_id: string; worktree_ids: string[]; source_ids: string[]; last_active: string | null }
export interface EndedEffects { kind: string; source_id: string; count: number; pages: string[]; next: string }
export interface OwnerRetirement {
  owners: LostOwner[];
  /** Writes that wait on the lost owner (preview) or that ended `owner_retired` (apply), listed one by one by `next`. */
  writes: { waiting: number; half_finished: number; next: string };
  /** Pages of writes that had finished in the database while their file was still being checked. */
  check_files: string[];
  /** Hidden files (at their old paths) in which a save a crash cut short may have left a page's text; no purge looks there. */
  unfinished_copies: string[];
  /** Waiting uploads over 24 MiB: too large to resubmit from a request, so the takeover saves each one's text to a file (`upload_copy` in the listing). */
  large_uploads: string[];
  /** Source removals that stopped partway: the takeover drops the request and keeps the pages that are left; run the removal again to finish it. */
  stopped_removals: string[];
  effects: EndedEffects[];
  limit: string;
}
export interface RetirementRequest { copiedIdentity: boolean }
export interface RetirementPlan { owners: LostOwner[]; worktrees: string[]; copiedIdentity: boolean }

/** Refuses to open a brain whose ownership moved off this host, which also covers a write outside the journal. */
export async function assertHostNotRetired(engine: BrainEngine): Promise<void> {
  const hosts = await readRetiredHosts(engine);
  if (hosts.length && hosts.includes(existingHostIdFor(engine) ?? '')) throw ownerRetired();
}

/** Only a PGLite brain has its owner retired; other machines work on a shared one, which stays exactly as it is. */
function assertSingleOwner(engine: BrainEngine): void {
  if (!hasCapability(engine, 'single_owner')) throw opError('invalid_params', '--retire-lost-owner works only on a PGLite brain. This one is on a shared Postgres database, so nothing changed.',
    'Reads work, and so do writes to sources other machines own. Writes to the lost machine\'s sources are kept and wait. They publish once gbrain runs with that machine\'s gbrain folder, for example restored from a backup: set GBRAIN_HOME to the folder that holds its .gbrain, and keep the checkout at its old path. Without a backup, leave the brain as it is: do not edit the database by hand.',
    { docs: 'docs/architecture/topologies.md#retire-lost-owner', fix: readFix('Shows each source\'s owner and the waiting writes, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] }) });
}

/** The hosts whose ownership ends, or a refusal when no other host owns a worktree here. Read-only. */
export async function planOwnerRetirement(engine: BrainEngine, { copiedIdentity }: RetirementRequest): Promise<RetirementPlan> {
  assertSingleOwner(engine);
  const refuse = (message: string, suggestion: string) => opError('invalid_params', message, suggestion,
    { fix: readFix('Shows this machine\'s id and each worktree\'s owner, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] }) });
  if (!await localCliUnrestricted(engine)) throw opError('permission_denied', "This installation's CLI writer is limited to some sources, operations or pages, so it cannot retire a brain's owner.",
    'The retirement ends the waiting writes of every caller. The user runs it from an installation with the full grant.',
    { fix: readFix('Lists the local writer registrations with their grants, read-only.', { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'] }) });
  const self = existingHostIdFor(engine);
  const rows = await readOwnedWorktrees(engine);
  const lost = rows.filter(row => copiedIdentity || row.owner !== self);
  if (!lost.length && !(self && (await readRetiredHosts(engine)).includes(self))) {
    throw rows.length ? refuse('This machine has the same gbrain id as the owner, so there is no other owner to retire.',
      'If this machine is a copy of another one (its GBRAIN_HOME folder or the whole virtual machine), both carry one id: add --copied-identity to give this machine its own id and retire the old one. Otherwise this machine is the owner and needs no retirement.')
      : refuse('No machine owns a worktree of this brain, so there is nothing to retire.', 'The first write claims a source nobody owns for this machine.');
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
  return { owners: [...owners.values()], worktrees: lost.map(row => row.id), copiedIdentity: copiedIdentity && lost.some(row => row.owner === self) };
}

/** The command's flags: what to retire, how the printed commands spell it, and a refusal of a flag that needs --retire-lost-owner. */
export function retirementRequest(params: Record<string, unknown>): { retireLostOwner?: RetirementRequest; flags: string } {
  const copiedIdentity = params.copied_identity === true;
  if (params.retire_lost_owner === true) return { retireLostOwner: { copiedIdentity }, flags: ` --retire-lost-owner${copiedIdentity ? ' --copied-identity' : ''}` };
  if (copiedIdentity) throw opError('invalid_params', '--copied-identity applies only with --retire-lost-owner.',
    'Add --retire-lost-owner to retire the machine a moved brain left behind, or drop the flag for an ordinary deactivation.');
  return { flags: '' };
}

/**
 * The person's word that the old computer has stopped writing: its id, typed at a terminal. A pipe, an agent's shell and
 * `--yes` never confirm, and a delegated call has no terminal. Only then is an older brain migrated, for the v361 fence.
 */
export async function confirmOwnerStopped(engine: BrainEngine, request: RetirementRequest, command: string[]): Promise<void> {
  const plan = await planOwnerRetirement(engine, request);
  const token = plan.owners[0]?.host_id.slice(0, 8) ?? 'retire';
  const answer = currentVerifiedLocalWriter() ? 'non_interactive' : await promptTypedConfirmation({ ref: token, command,
    summary: `${COPY_LIMIT}\nThis ends the ownership of ${plan.owners.map(owner => `${owner.host_id} (${owner.source_ids.join(', ')}; last active ${owner.last_active ?? 'at no recorded time'})`).join(', ') || 'the machine this brain came back from'}. The person must type this: an agent that controls this terminal could answer the prompt, and GBrain cannot tell. Confirm only if gbrain has stopped on that computer and nobody will run it there again.` });
  if (answer !== 'confirmed') throw opError('confirmation_required', answer === 'declined' ? `Not confirmed: what was typed is not ${token}. Nothing changed.` : 'Nothing changed. The owner of this brain must confirm, at a terminal, that the old computer has stopped writing.',
    `${COPY_LIMIT} Give the user the command in fix to run in their own terminal; it asks them to type ${token}. No flag, pipe or --yes confirms it, and an agent must not answer for them.`,
    { docs: 'docs/architecture/topologies.md#retire-lost-owner', fix: { argv: command, consent: [], actor: 'user', why: "Ends the old computer's ownership of this brain.", user_message: `${COPY_LIMIT} If gbrain has stopped on the old computer, run this command yourself, in your own terminal, and type ${token} when it asks.`, requires_exclusive: true } });
  if (await hasPendingMigrations(engine)) await engine.initSchema({ ifNeeded: true });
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
  const { recoveries, check_files, large_uploads, ...writes } = await countOpenWrites(engine, plan.worktrees, PAGE_MAX_BYTES);
  const effects = await readOpenEffects(engine, plan.worktrees);
  const stopped_removals = (await readStoppedRemovals(engine)).map(row => `${row.operation} of ${row.source_id} (request ${row.request_id})`);
  return { owners: plan.owners, stopped_removals, writes: { ...writes, next: LIST_WRITES }, check_files, large_uploads, unfinished_copies: recoveries.flatMap(recoveryFiles).flatMap(unfinishedCopies),
    effects: effects.map(row => ({ ...row, count: Number(row.count), next: EFFECT_NEXT[row.kind] ?? 'read each page; its file may still show what the database withdrew' })), limit: COPY_LIMIT };
}

/** Saves a text only the ending work holds in this machine's gbrain folder, for this user alone. */
function keepFile(name: string, data: string | Buffer): string {
  const copy = join(persistenceHome(), 'retired', name);
  mkdirPrivate(dirname(copy), persistenceHome());
  atomicWriteFileSync(copy, data, { mode: 0o600, durable: true });
  return copy;
}

/** Keeps the file a half-made write was replacing: its record may hold the only good copy. A very large one is already a file beside the original. */
function earlierFile(file: FileRecoveryRecord, name: string): { before_copy?: string } {
  if (file.before === null) return file.staging?.before ? { before_copy: file.staging.before.path } : {};
  return { before_copy: keepFile(name, Buffer.from(file.before, 'base64')) };
}

/** Every hidden file a crash can leave beside `file`, under its final and its in-progress name; `before` itself is the `before_copy`. */
const unfinishedCopies = ({ staging }: FileRecoveryRecord): string[] => [...(staging?.publication ? [staging.publication.path, streamingStagePath(staging.publication.path)] : []),
  ...(staging?.restoration ? [staging.restoration.path] : []), ...(staging?.before ? [beforeStageCopyPath(staging.before.path)] : [])];

/** Ends the lost owners' work and records them as retired, in the deactivation's transaction (worktrees and sources locked). */
export async function retireLostOwners(tx: BrainEngine, plan: RetirementPlan, self: string | null): Promise<OwnerRetirement> {
  assertSingleOwner(tx);
  await declarePersistenceProtocol(tx);
  const report = await describeOwnerRetirement(tx, plan);
  await lockCounters(tx, ['brain', ...plan.worktrees.map(id => `worktree:${id}`)]);
  const ended: string[] = [];
  for (const row of await lockOpenWrites(tx, plan.worktrees)) {
    ended.push(row.id);
    // An upload's text waits outside the request, where it expires once the write has ended.
    const ref = row.intent?.body_ref, upload = !isTerminal(row) && isStagingBodyRef(ref) ? ref : null, text = upload && await stagedUploadText(tx, upload);
    const large = upload && text !== null && upload.bytes > PAGE_MAX_BYTES ? { upload_copy: keepFile(`${row.id}-upload`, text) } : {};
    if (text !== null && !('upload_copy' in large)) await keepUploadText(tx, row.id, row.operation === 'append_page' ? 'text' : 'content', text);
    await completeWrite(tx, row, 'failed', {}, { code: OWNER_RETIRED, detail: { origin: OWNER_RETIRED, half_finished: row.half, ...large },
      message: row.half ? 'The machine that owned this write stopped while writing it. Compare the page with the write before making it again.'
        : 'The machine that owned this write was retired before it ran.' });
    if (row.recovery) await releaseRecovery(tx, row, recoveryFiles(row.recovery).map((file, i) => ({ path: file.path, before_hash: file.beforeHash, after_hash: file.afterHash, unfinished_copies: unfinishedCopies(file), ...(row.state === 'committed' ? {} : earlierFile(file, `${row.id}-${i}`)) })));
  }
  ended.push(...await settleOpenEffects(tx, plan.worktrees, OWNER_RETIRED, self));
  for (const row of await readStoppedRemovals(tx)) await settleTopologyRetire(tx, row, 'failed', { ...row.outcome, error: RETIRE_SUPERSEDED });
  await keepGitOff(tx);
  await retireOwners(tx, plan.worktrees, plan.owners.map(owner => owner.host_id), self);
  await trueUpRequests(tx, ended);
  return report;
}
