/**
 * #12976: `gbrain sources writer deactivate --retire-lost-owner`. A PGLite brain copied to another machine still names
 * the old machine as the owner of its worktrees, so every write waits for a host that never returns. This is what the
 * deactivation does for such a lost owner, inside its own transaction: the old host's id goes on
 * `persistence_brain.retired_hosts` (the v360 triggers and `assertHostNotRetired` then refuse it), every open write on
 * its worktrees ends `failed` / `owner_retired` with its intent and author kept, and its unfinished follow-up work ends
 * settled. Nothing is written again here: `gbrain repair failed-writes` lists every ended write and resubmits the safe ones.
 *
 * A write the old host had started publishing (`half_finished`) keeps the path and hashes of each file it touched and is
 * never resubmitted. The database cannot reach the separate copy of the brain the old machine still holds (COPY_LIMIT), so
 * applying needs the owner's own word that it stopped writing, passed as --confirm-owner-stopped.
 */
import type { BrainEngine } from '../engine.ts';
import { hasCapability } from '../engine-capabilities.ts';
import { countOpenWrites, lockOpenWrites, readOpenEffects, readOwnedWorktrees, readRetiredHosts, releaseRecovery, retiredHostReadmitted, retireOwners, settleOpenEffects } from '../engine-sql/owner-retirement.ts';
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { existingHostIdFor, replaceCopiedHostIdentity } from './identity.ts';
import { completeWrite, lockCounters } from './journal.ts';
import { recoveryFiles } from './model.ts';
import { ownerActivity } from './owner-activity.ts';
import { declarePersistenceProtocol } from './protocol.ts';
import { trueUpRequests } from './receipt-true-up.ts';
import { localCliUnrestricted } from './unsourced-put-fork.ts';

export const OWNER_RETIRED = 'owner_retired';
const RETIRE_ARGV = ['gbrain', 'sources', 'writer', 'deactivate', '--retire-lost-owner'];
const DOCS = 'docs/architecture/topologies.md#retire-lost-owner';
/** What the command cannot do; printed by the preview, the refusal and the result. */
export const COPY_LIMIT = 'GBrain cannot stop a computer it cannot reach. If the old computer runs gbrain again, it writes to its own separate copy: those changes never reach this brain, and if both computers push to one Git remote the old one can push first, so the two copies drift apart.';
const CONFIRM_QUESTION = 'Has gbrain stopped on the old computer, and will nobody run it on that copy of the brain again?';
export const OWNER_STOPPED_CONFIRMATION = { ask_user: CONFIRM_QUESTION, flag: '--confirm-owner-stopped' };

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
  /** Preview only: what the owner must answer before applying. */
  confirmation?: { ask_user: string; flag: string };
}
export interface RetirementPlan { owners: LostOwner[]; worktrees: string[]; copiedIdentity: boolean }

/**
 * Refuses to open a brain whose ownership moved off this host. PGLite serves one process at a time, so checking at
 * connect also covers a command that writes outside the journal. A transfer the current owner prepared stays open.
 */
export async function assertHostNotRetired(engine: BrainEngine): Promise<void> {
  const hosts = await readRetiredHosts(engine);
  const host = hosts.length ? existingHostIdFor(engine) : null;
  if (!host || !hosts.includes(host)) return;
  if (await retiredHostReadmitted(engine, host)) return;
  throw opError(OWNER_RETIRED, 'This machine no longer owns this brain: its ownership was retired when the brain moved to another machine.',
    `Use the brain on the machine it moved to. If the user moved it back here on purpose and the other machine is stopped, ${RETIRE_ARGV.join(' ')} --dry-run previews taking it back.`,
    { fix: readFix('Previews taking the brain back on this machine; changes nothing.', { argv: [...RETIRE_ARGV, '--dry-run', '--json'] }) });
}

/** The hosts whose ownership ends, or a refusal when no other host owns a worktree here. Read-only. */
export async function planOwnerRetirement(engine: BrainEngine, copiedIdentity: boolean): Promise<RetirementPlan> {
  const refuse = (message: string, suggestion: string) => opError('invalid_params', message, suggestion,
    { fix: readFix('Shows this machine\'s id and each worktree\'s owner, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] }) });
  if (!hasCapability(engine, 'single_owner')) throw refuse('--retire-lost-owner works only on a PGLite brain.',
    'On Postgres the owner may still be running against the same database. Move ownership with gbrain sources writer transfer prepare on the owner and transfer accept here.');
  if (!await localCliUnrestricted(engine)) throw opError('permission_denied', "This installation's CLI writer is limited to some sources, operations or pages, so it cannot retire a brain's owner.",
    'The retirement ends the waiting writes of every caller. The user runs it from an installation with the full grant.',
    { fix: readFix('Lists the local writer registrations with their grants, read-only.', { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'] }) });
  const self = existingHostIdFor(engine);
  const rows = await readOwnedWorktrees(engine);
  const lost = rows.filter(row => copiedIdentity || row.owner !== self);
  if (!lost.length && !(self && (await readRetiredHosts(engine)).includes(self))) {
    throw rows.length ? refuse('This machine has the same gbrain id as the owner, so there is no other owner to retire.',
      'If this machine is a copy of another one (its GBRAIN_HOME folder or the whole virtual machine), both carry one id: add --copied-identity to give this machine its own id and retire the old one. Otherwise this machine is the owner and needs no retirement.')
      : refuse('No machine owns a worktree of this brain, so there is nothing to retire.', 'Write to the brain normally; the first write claims it for this machine.');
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
export function retirementRequest(params: Record<string, unknown>): { retireLostOwner?: { copiedIdentity: boolean }; flags: string } {
  const copiedIdentity = params.copied_identity === true;
  if (params.retire_lost_owner === true) {
    if (params.dry_run !== true && params.confirm_owner_stopped !== true) throw ownerStoppedUnconfirmed(copiedIdentity, params);
    return { retireLostOwner: { copiedIdentity }, flags: ` --retire-lost-owner${copiedIdentity ? ' --copied-identity' : ''}` };
  }
  if (params.confirm_owner_stopped === true || copiedIdentity) throw opError('invalid_params', '--confirm-owner-stopped and --copied-identity apply only with --retire-lost-owner.',
    'Add --retire-lost-owner to retire the machine a moved brain left behind, or drop the flag for an ordinary deactivation.');
  return { flags: '' };
}

/** Refuses an apply without the owner's confirmation (exit 3). `--yes` does not stand in for it: this command has no such flag. */
function ownerStoppedUnconfirmed(copiedIdentity: boolean, params: Record<string, unknown>) {
  const base = [...RETIRE_ARGV, ...copiedIdentity ? ['--copied-identity'] : []];
  return opError('confirmation_required', 'Nothing changed. Only the owner of this brain can confirm that the old computer has stopped writing.',
    `${COPY_LIMIT} Ask the user: ${CONFIRM_QUESTION} Add --confirm-owner-stopped only after they answer yes; never answer it for them.`,
    { docs: DOCS, fix: { ask_user: true, argv: [...base, '--confirm-owner-stopped', ...(params.admin_intent && params.expected_state ? ['--admin-intent', String(params.admin_intent), '--expected-state', String(params.expected_state)] : [])],
      preview_argv: [...base, '--dry-run', '--json'], consent: ['destructive'], actor: 'user', why: 'Ends the old computer\'s ownership of this brain.', user_message: `${CONFIRM_QUESTION} ${COPY_LIMIT}`, requires_exclusive: true } });
}

/** The host id this run keeps: a copied identity is replaced by a fresh one first, so the old id can be retired. */
export function identityAfterRetirement(engine: BrainEngine, plan: RetirementPlan): string | null {
  return plan.copiedIdentity ? replaceCopiedHostIdentity() : existingHostIdFor(engine);
}

const LIST_WRITES = 'gbrain repair failed-writes';
const EFFECT_NEXT: Record<string, string> = {
  git: 'commit these page files in the checkout if git status still shows them',
  embedding: 'gbrain embed --stale',
  links: 'gbrain extract --stale',
  'facts-backstop': 'gbrain extract --stale',
};

/** What a retirement would end (preview). Read-only. */
export async function describeOwnerRetirement(engine: BrainEngine, plan: RetirementPlan): Promise<OwnerRetirement> {
  const { check_files, ...writes } = await countOpenWrites(engine, plan.worktrees);
  const effects = await readOpenEffects(engine, plan.worktrees);
  return { owners: plan.owners, writes: { ...writes, next: LIST_WRITES }, check_files,
    effects: effects.map(row => ({ ...row, count: Number(row.count), next: EFFECT_NEXT[row.kind] ?? 'read each page; its file may still show what the database withdrew' })), limit: COPY_LIMIT };
}

/** Ends the lost owners' work and records them as retired, in the deactivation's transaction (worktrees and sources locked). */
export async function retireLostOwners(tx: BrainEngine, plan: RetirementPlan, self: string | null): Promise<OwnerRetirement> {
  await declarePersistenceProtocol(tx);
  const report = await describeOwnerRetirement(tx, plan);
  await lockCounters(tx, ['brain', ...plan.worktrees.map(id => `worktree:${id}`)]);
  const ended: string[] = [];
  for (const row of await lockOpenWrites(tx, plan.worktrees)) {
    ended.push(row.id);
    const half = row.recovery !== null || row.publication_started || row.state === 'recovering';
    await completeWrite(tx, row, 'failed', {}, { code: OWNER_RETIRED, detail: { origin: OWNER_RETIRED, half_finished: half },
      message: half ? 'The machine that owned this write stopped while writing it. Compare the page with the write before making it again.'
        : 'The machine that owned this write was retired before it ran.' });
    if (!row.recovery) continue;
    await releaseRecovery(tx, row, recoveryFiles(row.recovery).map(file => ({ path: file.path, before_hash: file.beforeHash, after_hash: file.afterHash })));
  }
  ended.push(...await settleOpenEffects(tx, plan.worktrees, OWNER_RETIRED, self));
  await retireOwners(tx, plan.worktrees, plan.owners.map(owner => owner.host_id), self);
  await trueUpRequests(tx, ended);
  return report;
}
