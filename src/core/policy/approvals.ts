/**
 * One-time owner approvals of one action (decision D, R2-T). When enforcement refuses an action with
 * policy_approval_required, it records a pending request bound to the brain, the exact operation, the execution
 * principal (actor and credential), the typed effect (verb, amount, merchant, recipient), a digest of the call's
 * parameters and the call's request_id. Only the owner approves it: gbrain policy approve <id> at a terminal with no
 * agent marker (the owner types a code taken from the binding's digest), or the owner session. The approval is valid
 * for APPROVAL_VALID_MS and single-use: dispatch claims it under the ledger's reservation lock before the action runs,
 * and a claim whose binding differs in anything but the request_id (the CLI gives each run a fresh one), or that comes
 * after expiry or after another claim, is refused. A retry carrying the claim's request_id after a lost response finds
 * its own claim and runs again, so the operation's own request_id replay answers it without a second effect; that
 * replay is bounded too, to APPROVAL_VALID_MS after the claim, so a claim never stands for a call made much later. No caller flag is an approval: only a record the owner proved.
 *
 * Records live in reserved config (`policy.approval.<id>`), so they work on every engine and on repo-less brains, and
 * no plain config writer can create, approve or reset one. Beside each, `policy.approval.by.<binding digest>` names the
 * newest request for that exact call, so a refusal reads one record instead of every one ever made (GST-4340), and
 * gbrain serve prunes records settled more than APPROVAL_RETENTION_MS ago (pruneApprovalRecords); each claimed one is
 * already recorded in the action ledger by the op it approved.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { withReservedConfigWrite } from '../config-snapshot.ts';
import { ACTION_APPROVAL_PREFIX, confirmOnTerminal, OWNER_SESSION_APPROVE_ROUTE, withOwnerProof, type OwnerProof, type TerminalProbe } from './authority.ts';
import type { PolicyQuery } from './evaluate.ts';

/** How long an approved action may be claimed (decision D). */
export const APPROVAL_VALID_MS = 10 * 60 * 1000;
/** How long a request waits for the owner before it can no longer be approved. */
export const APPROVAL_PENDING_MS = 24 * 3600 * 1000;
/** How long a used or expired request is kept before serve prunes it. */
export const APPROVAL_RETENTION_MS = 7 * 24 * 3600 * 1000;
const BY_BINDING = `${ACTION_APPROVAL_PREFIX}by.`;

export interface ApprovalBinding {
  /** The brain's one-way ref (brain-ref.ts), so an approval never carries to another brain. */
  brain: string | null;
  op: string;
  /** Who executes it: the stamped actor and the credential (client id, or the transport for a local pipe). */
  principal: string;
  effect: PolicyQuery;
  params_digest: string;
  request_id: string | null;
  /** A purge's exact pages (persistence/purge-deleted.ts purgeTargets): a claim purges only these. */
  targets?: string[];
}

export interface ApprovalRecord extends ApprovalBinding {
  id: string;
  state: 'pending' | 'approved' | 'claimed';
  created_at: string;
  expires_at: string;
  approved_at?: string;
  valid_until?: string;
  claimed_at?: string;
  /** The request_id the claim ran as: a retry repeating it is a replay; any other is a second use. */
  claimed_request_id?: string | null;
  proof?: OwnerProof;
}

const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => [k, canonical((v as Record<string, unknown>)[k])])) : v;

/** A digest of a call's parameters, leaving out the approval id and request_id the retry adds or repeats. */
export function paramsDigest(params: Record<string, unknown>): string {
  const { approval_id: _a, request_id: _r, ...rest } = params;
  return createHash('sha256').update(JSON.stringify(canonical(rest))).digest('hex');
}

/** What the owner's proof binds: the request id and every binding field. */
export function bindingDigest(r: Pick<ApprovalRecord, 'id' | keyof ApprovalBinding>): string {
  const { id, brain, op, principal, effect, params_digest, request_id, targets } = r;
  return createHash('sha256').update(JSON.stringify(canonical({ id, brain, op, principal, effect, params_digest, request_id, targets }))).digest('hex');
}

/** A stored time that is missing or not a date counts as passed, so a malformed record never reads as still valid. */
const passed = (at: string | undefined, now: Date): boolean => { const t = at ? Date.parse(at) : NaN; return !Number.isFinite(t) || t <= now.getTime(); };

function key(id: string): string {
  return `${ACTION_APPROVAL_PREFIX}${id}`;
}

export async function readApprovalRequest(engine: Pick<BrainEngine, 'getConfig'>, id: string): Promise<ApprovalRecord | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const raw = await engine.getConfig(key(id));
  if (!raw) return null;
  try { return JSON.parse(raw) as ApprovalRecord; } catch { return null; } // silent-read-ok: an unreadable record is refused as unknown, never approved
}

async function save(engine: BrainEngine, record: ApprovalRecord): Promise<void> {
  await withReservedConfigWrite(() => engine.setConfig(key(record.id), JSON.stringify(record)), [ACTION_APPROVAL_PREFIX]);
}

const bindingKey = (b: ApprovalBinding): string => BY_BINDING + bindingDigest({ ...b, id: '' }).slice(0, 32);

/** The newest request made for exactly this call, or null. One index read and one record read. */
async function latestFor(engine: BrainEngine, binding: ApprovalBinding): Promise<ApprovalRecord | null> {
  const id = await engine.getConfig(bindingKey(binding));
  const record = id ? await readApprovalRequest(engine, id) : null;
  return record && bindingDigest({ ...binding, id: record.id }) === bindingDigest(record) ? record : null;
}

/** A refused retry of the same call gets the request it already has, so retries never pile up pending rows. */
export async function createApprovalRequest(engine: BrainEngine, binding: ApprovalBinding, now = new Date()): Promise<ApprovalRecord> {
  const open = await latestFor(engine, binding);
  if (open?.state === 'pending' && !passed(open.expires_at, now)) return open;
  const record: ApprovalRecord = { id: randomUUID(), ...binding, state: 'pending', created_at: now.toISOString(), expires_at: new Date(now.getTime() + APPROVAL_PENDING_MS).toISOString() };
  await save(engine, record);
  await withReservedConfigWrite(() => engine.setConfig(bindingKey(binding), record.id), [ACTION_APPROVAL_PREFIX]);
  return record;
}

/** The owner-approved, unexpired, unused request for exactly this call (the hook path, R2-A), or null. */
export async function findApprovedRequest(engine: BrainEngine, binding: ApprovalBinding, now = new Date()): Promise<ApprovalRecord | null> {
  const record = await latestFor(engine, binding);
  return record?.state === 'approved' && !passed(record.valid_until, now) ? record : null;
}

/**
 * gbrain serve, on its publisher tick: delete requests whose last moment (claimed, approval window or pending window)
 * is more than APPROVAL_RETENTION_MS old, reading at most `max` records a run, and their index entries. Never throws.
 */
export async function pruneApprovalRecords(engine: BrainEngine, now = new Date(), max = 500): Promise<number> {
  let pruned = 0;
  try {
    const keys = (await engine.listConfigKeys(ACTION_APPROVAL_PREFIX)).filter(k => !k.startsWith(BY_BINDING)).slice(0, max);
    const cutoff = new Date(now.getTime() - APPROVAL_RETENTION_MS);
    for (const k of keys) {
      const record = await readApprovalRequest(engine, k.slice(ACTION_APPROVAL_PREFIX.length));
      if (!record) continue;
      const last = record.state === 'claimed' ? record.claimed_at : record.state === 'approved' ? record.valid_until : record.expires_at;
      if (!passed(last, cutoff)) continue;
      const index = bindingKey(record);
      await withReservedConfigWrite(async () => {
        if (await engine.getConfig(index) === record.id) await engine.unsetConfig(index);
        await engine.unsetConfig(k);
      }, [ACTION_APPROVAL_PREFIX]);
      pruned++;
    }
  } catch { /* the next tick tries again */ } // silent-read-ok: pruning is housekeeping; what it could not delete is retried on the next serve tick
  return pruned;
}

export type ApprovalProblem = 'unknown' | 'not_approved' | 'expired' | 'used' | 'mismatch';

export function approvalInvalid(id: string, reason: ApprovalProblem, detail = ''): OperationError {
  const why: Record<ApprovalProblem, string> = {
    unknown: 'no approval request has that id',
    not_approved: 'the owner has not approved it yet',
    expired: 'it expired',
    used: 'it was already used once',
    mismatch: `it was approved for a different call${detail ? ` (${detail} differs)` : ''}`,
  };
  return opError('policy_approval_invalid', `Approval ${id} was not used, because ${why[reason]}; nothing ran.`,
    reason === 'not_approved' ? `Ask the owner to run gbrain policy approve ${id} in their own terminal, then retry the same call with approval_id ${id}.`
      : 'Retry the same call without approval_id to get a new approval request, and ask the owner to approve that one.',
    { reason });
}

/**
 * Under the ledger's reservation lock (dispatch-guard.ts): claim an approval for exactly this call, once. A purge's
 * claim answers the pages the owner approved; the caller purges only those (its current set may have grown).
 */
export async function claimApproval(engine: BrainEngine, id: string, binding: ApprovalBinding, now = new Date()): Promise<{ outcome: 'claimed' | 'replay'; targets?: string[]; claimed_at?: string }> {
  const record = await readApprovalRequest(engine, id);
  if (!record) throw approvalInvalid(id, 'unknown');
  const differs = (['brain', 'op', 'principal', 'params_digest'] as const).find(k => record[k] !== binding[k])
    ?? (JSON.stringify(canonical(record.effect)) !== JSON.stringify(canonical(binding.effect)) ? 'effect' : undefined);
  if (differs) throw approvalInvalid(id, 'mismatch', differs);
  const targets = record.targets ? { targets: record.targets } : {};
  if (record.state === 'claimed') {
    const ranAs = record.claimed_request_id === undefined ? record.request_id : record.claimed_request_id;
    if (ranAs === null || ranAs !== binding.request_id) throw approvalInvalid(id, 'used');
    if (passed(record.claimed_at, new Date(now.getTime() - APPROVAL_VALID_MS))) throw approvalInvalid(id, 'expired');
    return { outcome: 'replay', ...targets };
  }
  if (record.state !== 'approved' || !record.proof || (record.proof.method !== 'terminal' && record.proof.method !== 'owner_session') || record.proof.digest !== bindingDigest(record)) {
    if (passed(record.expires_at, now)) throw approvalInvalid(id, 'expired');
    throw approvalInvalid(id, 'not_approved');
  }
  if (passed(record.valid_until, now)) throw approvalInvalid(id, 'expired');
  await save(engine, { ...record, state: 'claimed', claimed_at: now.toISOString(), claimed_request_id: binding.request_id });
  return { outcome: 'claimed', ...targets, claimed_at: now.toISOString() };
}

/**
 * Undo a claim whose action never started (a queued purge whose enqueue failed), so the owner's approval is not spent on
 * nothing. Only the claim made at `claimedAt` is undone, under the reservation lock claims take, and the record goes back
 * to approved with its original valid_until.
 */
export async function releaseClaim(engine: BrainEngine, id: string, claimedAt: string): Promise<boolean> {
  return (await import('../ledger/store.ts')).withReservationLock(engine, async () => {
    const record = await readApprovalRequest(engine, id);
    if (!record || record.state !== 'claimed' || record.claimed_at !== claimedAt) return false;
    const { claimed_at: _c, claimed_request_id: _r, ...rest } = record;
    await save(engine, { ...rest, state: 'approved' });
    await withReservedConfigWrite(() => engine.setConfig(bindingKey(record), id), [ACTION_APPROVAL_PREFIX]);
    return true;
  });
}

export function describeEffect(e: PolicyQuery): string {
  return [e.verb, e.amount ? `${e.amount.amount} ${e.amount.currency}` : '', e.merchant ? `at ${e.merchant}` : '', e.to ? `to ${e.to}` : ''].filter(Boolean).join(' ');
}

/** gbrain policy approve: the owner confirms at the terminal (a code from the binding's digest), or `proof` comes from the owner session. */
export async function approveAction(engine: BrainEngine, id: string, opts: { proof?: (digest: string) => OwnerProof; probe?: TerminalProbe; now?: Date } = {}): Promise<ApprovalRecord> {
  const record = await readApprovalRequest(engine, id);
  const now = opts.now ?? new Date();
  if (!record) throw approvalInvalid(id, 'unknown');
  if (record.state === 'claimed') throw approvalInvalid(id, 'used');
  if (record.state === 'approved' && !passed(record.valid_until, now)) return record;
  if (passed(record.expires_at, now)) throw approvalInvalid(id, 'expired');
  const digest = bindingDigest(record);
  const argv = ['gbrain', 'policy', 'approve', id];
  const proof = opts.proof ? opts.proof(digest)
    : await confirmOnTerminal({ argv, digest, probe: opts.probe, subject: 'one action', route: OWNER_SESSION_APPROVE_ROUTE,
      summary: [`Action: ${record.op} (${describeEffect(record.effect)})`, ...(record.targets ? [targetsLine(record.targets)] : []), `Asked by: ${record.principal}`, `Requested: ${record.created_at}`,
        `The agent may run this exact call once within ${APPROVAL_VALID_MS / 60_000} minutes.`] });
  if (proof.digest !== digest || proof.method === 'narrowing_only') throw approvalInvalid(id, 'not_approved');
  // Under the reservation lock claims take, so an approval running beside a claim (or another approval) never reopens it.
  return (await import('../ledger/store.ts')).withReservationLock(engine, async () => {
    const current = await readApprovalRequest(engine, id);
    if (!current || bindingDigest(current) !== digest) throw approvalInvalid(id, 'unknown');
    if (current.state === 'claimed') throw approvalInvalid(id, 'used');
    if (current.state === 'approved') return current;
    const approved: ApprovalRecord = { ...current, state: 'approved', approved_at: now.toISOString(), valid_until: new Date(now.getTime() + APPROVAL_VALID_MS).toISOString(), proof };
    await withOwnerProof(proof, () => engine.setConfig(key(id), JSON.stringify(approved)));
    return approved;
  });
}

function targetsLine(targets: readonly string[]): string {
  const shown = targets.slice(0, 5).map(t => t.replace(/@[^@]*$/, ''));
  return `Pages: ${targets.length} (${shown.join(', ')}${targets.length > shown.length ? ', ...' : ''}); pages soft-deleted later need a new approval`;
}
