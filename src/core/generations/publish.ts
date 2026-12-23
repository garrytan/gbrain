/**
 * GBRA-161 PR 1a: the generation primitive. `publishGeneration` is the one way a derived producer replaces the set of
 * items one input owns (docs/architecture/generations.md). Under the item page locks and the generation key lock it
 * replays an identical operation, fences a stale producer (`generation_fenced`), plans the result (plan.ts), and either
 * records it as held (`generation_held`, nothing retired) or, in one attributed transaction, writes the new and changed
 * items, marks them complete, rechecks each at its identity hash, versions and retires what the new generation no longer
 * has with bounded preimages on the ledger, supersedes the previous generation and activates the new one. Nothing is
 * retired except in the transaction that makes a complete successor live (D2, unmanaged path). Managed sources keep
 * their coordinator path until PR 1b.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { digest, jsonBytes } from '../persistence/digest.ts';
import { faultPoint } from '../persistence/fault-points.ts';
import { LATEST_VERSION } from '../migrate.ts';
import { policyHash, readGenerationsConfig, type GenerationsConfig } from './config.ts';
import type { DerivedRetiredBy } from '../persistence/derived-retirement-hold.ts';
import type { GenerationAdapter, GenerationKey, HeldReason, InputState, ItemRow, Preimage, ProposedItem } from './contract.ts';
import { planGeneration, resultLands, type LiveGeneration, type Plan } from './plan.ts';
import type { WriteTrust } from '../trust/tier.ts';
import { proofHolds, type EmptySourceProof } from './proofs.ts';

/** The largest held proposal the ledger keeps (UTF-8 bytes of its JSON); a larger one is held without a releasable copy. */
export const HELD_PROPOSAL_MAX_BYTES = 4 * 1024 * 1024;

export interface PublishRequest<C = unknown> {
  key: GenerationKey;
  items: readonly ProposedItem[];
  /** For an empty result: the proof that the input really holds nothing (proofs.ts). */
  proof?: EmptySourceProof;
  /** The input the producer read; activation refuses when it moved (`pin_moved`). Omit for an `originGone` proof. */
  input?: InputState | null;
  /** The live generation number the producer planned against (0: none); a different live generation refuses (`stale_generation`). */
  expectedGeneration?: number;
  runId?: string;
  /** The input was cut short: write the items, retire nothing, leave them incomplete. */
  partial?: boolean;
  context?: C;
  /** An operator release of this held row (repair generations --mode release-held). */
  release?: { holdId: string; reason: HeldReason };
  /** A previewed operator or automatic withdrawal retirement: retire matched keys, stamped `retiredBy`; `items` is ignored. */
  approved?: { retire: readonly string[]; retiredBy: DerivedRetiredBy; expect?: Readonly<Record<string, string>>; requireEvidence?: boolean };
  /** Unrecorded withdrawn-quote candidate keys that non-approved publication may adopt via strict write_origin evidence. */
  writeOriginEvidenceKeys?: readonly string[];
  /** Selection-time identity hashes for non-approved withdrawn-quote candidates; changed keys stay live and report mismatched. */
  retireExpect?: Readonly<Record<string, string>>;
  /** Minimum shrink-floor denominator preserved across post-withdrawal retry of a held shrink. */
  minFloorBase?: number;
  /** Unmanaged only: runs in the activation transaction after the retirements (stale-atoms invalidates the origin's completions there). */
  onRetired?: (tx: BrainEngine, retired: readonly string[]) => Promise<void>;
  /** Unmanaged only: extra item keys locked under lockGeneration before activation (e.g. carried chronicle events). */
  lockExtraKeys?: readonly string[];
  /** Unmanaged only: runs inside the locked transaction right after unchanged clearing or generation activation. */
  onActivated?: (tx: BrainEngine, info: { state: 'published' | 'unchanged'; live: LiveGeneration | null; itemKeys: readonly string[] }) => Promise<void>;
  /** A transcript key's current file, recorded on the generation so a moved file keeps its key. */
  locator?: string;
  /** Recorded on the generation's completeness evidence (synthesis: the earlier outputs it left live, for the cleanup listing). */
  note?: Record<string, unknown>;
  /** The write trust of a derived item (single-page kinds): the activation transaction is attributed at this tier. */
  trust?: WriteTrust;
}

export type PublishOutcome =
  | { state: 'published'; generationId: number; generation: number; puts: string[]; kept: string[]; adopted: string[]; retired: string[]; protected: string[]; edited?: string[]; mismatched?: string[] }
  | { state: 'unchanged'; generation: number | null; retired: string[]; protected: string[]; edited?: string[]; mismatched?: string[] }
  | { state: 'held'; reason: HeldReason; holdId: string; context: Record<string, unknown> };

/** Item-set hash of a result: what an identical replay and a held row bind. */
export function itemSetHash(items: readonly Pick<ProposedItem, 'key' | 'identityHash'>[]): string {
  return digest(['generation-items-v1', [...items].map(item => [item.key, item.identityHash]).sort((a, b) => a[0]!.localeCompare(b[0]!))]);
}

/** The advisory lock name of a generation key (taken after its page locks, D7). */
export const generationKeyLock = (key: GenerationKey) => `gbrain:generation:${key.kind}:${key.sourceId}:${key.ownerKey}`;

/** Takes the item page locks (slug order) and then the generation key lock (D7). */
export async function lockGeneration(tx: BrainEngine, adapter: GenerationAdapter<unknown>, key: GenerationKey, itemKeys: readonly string[]): Promise<void> {
  const pages = adapter.lockKeys(key, itemKeys).sort((a, b) => a.slug.localeCompare(b.slug));
  if (pages.length) await tx.lockPageKeys(pages);
  await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [generationKeyLock(key)]);
}

/** The live generation of `key` with its owned items, or null. */
export async function readLiveGeneration(db: BrainEngine, key: GenerationKey): Promise<LiveGeneration | null> {
  const [row] = await db.executeRaw<{ id: number; generation: number; input_pin: string | null; input_size: number | null; locator: string | null }>(
    `SELECT id, generation, input_pin, input_size, locator FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='live'`,
    [key.sourceId, key.kind, key.ownerKey]);
  if (!row) return null;
  const items = await db.executeRaw<{ item_key: string; identity_hash: string }>(
    `SELECT item_key, identity_hash FROM derived_generation_items WHERE generation_id=$1 AND action IN ('published','kept','adopted','revived')`, [row.id]);
  return { id: Number(row.id), generation: Number(row.generation), inputPin: row.input_pin, inputSize: row.input_size === null ? null : Number(row.input_size),
    items: new Map(items.map(item => [item.item_key, item.identity_hash])), locator: row.locator };
}

export function generationFenced(reason: 'stale_generation' | 'pin_moved', key: GenerationKey, detail: string) {
  return opError('generation_fenced', `The ${key.kind} generation of ${key.ownerKey} was not published: ${detail}; nothing was written.`,
    'Run the producer again; it reads the current generation and input and recomputes.', { reason, docs: 'docs/architecture/generations.md#publishing' });
}

/** `pending`: a managed member request still has to overwrite or retire the item (it stays live until then). */
export interface LedgerItem { key: string; identityHash: string; action: 'published' | 'retired' | 'revived' | 'kept' | 'adopted'; preimage?: Preimage; pending?: boolean }

/** Supersedes the live row (if any) and activates a new generation with its items, in the caller's transaction. */
export async function activateGeneration(tx: BrainEngine, key: GenerationKey, live: LiveGeneration | null, row: {
  operationId: string; runId?: string; input: InputState | null; setHash: string; completeness: Record<string, unknown>; restoreOf?: number;
  activationId?: string; locator?: string | null;
}, items: readonly LedgerItem[]): Promise<{ id: number; generation: number }> {
  const generation = (live?.generation ?? 0) + 1;
  if (live) await tx.executeRaw(`UPDATE derived_generations SET state='superseded', updated_at=now() WHERE id=$1 AND state='live'`, [live.id]);
  const [created] = await tx.executeRaw<{ id: number }>(
    `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, run_id, operation_id, input_pin, input_size, completeness, item_set_hash, restore_of,
       activation_id, locator)
     VALUES ($1,$2,$3,$4,'live',$5,$6,$7,$8,$9::text::jsonb,$10,$11,$12,$13) RETURNING id`,
    [key.sourceId, key.kind, key.ownerKey, generation, row.runId ?? null, row.operationId, row.input?.pin ?? null, row.input?.size ?? null,
      JSON.stringify(row.completeness), row.setHash, row.restoreOf ?? null, row.activationId ?? null, row.locator ?? live?.locator ?? null]);
  const id = Number(created!.id);
  if (live) await tx.executeRaw('UPDATE derived_generations SET superseded_by=$1 WHERE id=$2', [id, live.id]);
  if (items.length) {
    await tx.executeRaw(`INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, preimage, preimage_bytes, pending)
      SELECT $1, i.item_key, i.identity_hash, i.action, i.preimage, i.preimage_bytes, i.pending
      FROM jsonb_to_recordset($2::text::jsonb) AS i(item_key text, identity_hash text, action text, preimage jsonb, preimage_bytes integer, pending boolean)`,
      [id, JSON.stringify(items.map(item => ({ item_key: item.key, identity_hash: item.identityHash, action: item.action, preimage: item.preimage?.json ?? null,
        preimage_bytes: item.preimage?.bytes ?? null, pending: item.pending === true })))]);
  }
  await tx.executeRaw(`WITH held AS (DELETE FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held' RETURNING 1)
    DELETE FROM derived_generation_attempts WHERE source_id=$1 AND kind=$2 AND owner_key=$3`, [key.sourceId, key.kind, key.ownerKey]);
  return { id, generation };
}

/** Rechecks that each item is live at the identity the generation records (Eng-outside r3). */
export async function assertItemsLive(tx: BrainEngine, adapter: GenerationAdapter<unknown>, key: GenerationKey, expected: ReadonlyMap<string, string>, context?: unknown): Promise<void> {
  if (!expected.size) return;
  const rows = await adapter.readItems(tx, key, [...expected.keys()], context);
  const wrong = [...expected].filter(([itemKey, identity]) => { const row = rows.get(itemKey); return !row?.live || row.identityHash !== identity; }).map(([itemKey]) => itemKey);
  if (wrong.length) throw liveConflict(key, wrong);
}

/** `generation_live_conflict`: these items are not live at the identity the generation records. */
export function liveConflict(key: GenerationKey, wrong: readonly string[]) {
  return opError('generation_live_conflict', `The ${key.kind} generation of ${key.ownerKey} was not activated: ${wrong.slice(0, 5).join(', ')} is not live at the content just written; nothing was committed.`,
    'Run the producer again; it reads the items as they are now.', { docs: 'docs/architecture/generations.md#publishing' });
}

/** A held result's identity: key, input pin, policy, item set and reason. The attempts counter and `heldForInput` share it. */
function holdIdFor(key: GenerationKey, pin: string | null, config: GenerationsConfig, setHash: string, reason: HeldReason): string {
  return digest(['generation-hold-v1', key, pin, policyHash(config), setHash, reason]).slice(0, 32);
}

/** Terminal failures of one hold identity before its result is held `attempts_exhausted` (plan D2, CEO r3 F4). */
export const MAX_GENERATION_ATTEMPTS = 3;

export async function recordHeld(tx: BrainEngine, key: GenerationKey, config: GenerationsConfig, request: PublishRequest<unknown>, setHash: string,
  reason: HeldReason, context: Record<string, unknown>): Promise<PublishOutcome> {
  if (request.release) {
    return { state: 'held', reason, holdId: request.release.holdId, context };
  }
  const holdId = holdIdFor(key, request.input?.pin ?? null, config, setHash, reason);
  const [existing] = await tx.executeRaw<{ id: number; hold_id: string }>(
    `SELECT id, hold_id FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held'`, [key.sourceId, key.kind, key.ownerKey]);
  if (existing?.hold_id === holdId) {
    await tx.executeRaw('UPDATE derived_generations SET attempts=attempts+1, held_context=$2::text::jsonb, updated_at=now() WHERE id=$1',
      [existing.id, JSON.stringify({ ...context, partial: request.partial === true })]);
    return { state: 'held', reason, holdId, context };
  }
  if (existing) await tx.executeRaw('DELETE FROM derived_generations WHERE id=$1', [existing.id]);
  const proposal = request.items.map(item => ({ key: item.key, content: item.content, identityHash: item.identityHash }));
  const bytes = jsonBytes(proposal);
  await tx.executeRaw(
    `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, run_id, operation_id, hold_id, input_pin, input_size, item_set_hash,
       held_reason, held_context, proposal, proposal_bytes, attempts)
     VALUES ($1,$2,$3,0,'held',$4,$5,$6,$7,$8,$9,$10,$11::text::jsonb,$12::text::jsonb,$13,1)`,
    [key.sourceId, key.kind, key.ownerKey, request.runId ?? null, `held:${holdId}`, holdId, request.input?.pin ?? null, request.input?.size ?? null, setHash,
      reason, JSON.stringify({ ...context, partial: request.partial === true }), bytes <= HELD_PROPOSAL_MAX_BYTES ? JSON.stringify(proposal) : null, bytes]);
  return { state: 'held', reason, holdId, context };
}

/** Whether `key` holds a result for this same input and policy, so the producer can skip recomputing it (CEO-outside r3 F5). */
export async function heldForInput(engine: BrainEngine, key: GenerationKey, pin: string): Promise<boolean> {
  const config = await readGenerationsConfig(engine);
  const rows = await engine.executeRaw<{ hold_id: string; item_set_hash: string; held_reason: string }>(
    `SELECT hold_id, item_set_hash, held_reason FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held' AND input_pin=$4`,
    [key.sourceId, key.kind, key.ownerKey, pin]);
  return rows.some(row => row.hold_id === holdIdFor(key, pin, config, row.item_set_hash, row.held_reason as HeldReason));
}

/** The hold ids of `kind` that `heldForInput` still matches (same input pin and current policy), for backlogs that leave those items out (#10270). */
export async function currentHoldIds(engine: BrainEngine, kind: string): Promise<string[]> {
  const config = await readGenerationsConfig(engine);
  const rows = await engine.executeRaw<{ source_id: string; owner_key: string; input_pin: string; hold_id: string; item_set_hash: string; held_reason: string }>(
    `SELECT source_id, owner_key, input_pin, hold_id, item_set_hash, held_reason FROM derived_generations WHERE kind=$1 AND state='held' AND input_pin IS NOT NULL`, [kind]);
  return rows.filter(row => row.hold_id === holdIdFor({ kind, sourceId: row.source_id, ownerKey: row.owner_key }, row.input_pin, config, row.item_set_hash, row.held_reason as HeldReason))
    .map(row => row.hold_id);
}

/**
 * Counts one terminal failure of this hold identity (a fenced producer is not a failure of the result, so it is not
 * counted); the third holds the result `attempts_exhausted` with the last three error codes. Only codes are stored.
 */
async function recordAttempt(engine: BrainEngine, key: GenerationKey, config: GenerationsConfig, request: PublishRequest<unknown>, setHash: string, code: string): Promise<void> {
  const holdId = holdIdFor(key, request.input?.pin ?? null, config, setHash, 'attempts_exhausted');
  await maintenanceTransaction(engine, async tx => {
    const [row] = await tx.executeRaw<{ attempts: number; codes: string[] }>(
      `INSERT INTO derived_generation_attempts (hold_id, source_id, kind, owner_key, attempts, codes) VALUES ($1,$2,$3,$4,1,jsonb_build_array($5::text))
       ON CONFLICT (hold_id) DO UPDATE SET attempts=derived_generation_attempts.attempts+1, codes=derived_generation_attempts.codes || jsonb_build_array($5::text), updated_at=now()
       RETURNING attempts, codes`, [holdId, key.sourceId, key.kind, key.ownerKey, code]);
    if (Number(row!.attempts) < MAX_GENERATION_ATTEMPTS) return;
    await tx.executeRaw('DELETE FROM derived_generation_attempts WHERE hold_id=$1', [holdId]);
    await recordHeld(tx, key, config, request, setHash, 'attempts_exhausted', { attempts: Number(row!.attempts), codes: row!.codes.slice(-MAX_GENERATION_ATTEMPTS) });
  });
}

const failureCode = (error: unknown): string => error instanceof OperationError ? error.code
  : typeof (error as { code?: unknown })?.code === 'string' ? String((error as { code: string }).code) : 'error';

/** `mode`: the brain's persistence mode when the step failed (GST-3612: it was always printed as unmanaged). */
function logFailure(key: GenerationKey, operationId: string, step: string, mode: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[generations] ${step} failed: kind=${key.kind} source=${key.sourceId} schema=v${LATEST_VERSION} mode=${mode} operation=${operationId}: ${message.slice(0, 300)}`);
}

/** The set hash an operation binds: the proposal, or for an approved retirement the keys it retires. */
export function requestSetHash(request: Pick<PublishRequest<unknown>, 'items' | 'approved'>): string {
  return request.approved ? digest(['generation-approved-retire-v1', [...request.approved.retire].sort(), request.approved.retiredBy, request.approved.expect ?? null]) : itemSetHash(request.items);
}

/** The operation identity an identical replay matches (D2): kind, key, expected generation, input pin and result item-set hash. */
export function publishOperationId(request: PublishRequest<unknown>, setHash: string): string {
  return digest(['generation-publish-v1', request.key, request.expectedGeneration ?? null, request.input?.pin ?? null, setHash,
    request.partial === true, request.release?.holdId ?? null]);
}

/** The held `attempts_exhausted` outcome this result already stopped at, or null (an operator release never stops here). */
export async function exhaustedHold(db: BrainEngine, request: PublishRequest<unknown>, config: GenerationsConfig, setHash: string): Promise<PublishOutcome | null> {
  if (request.release) return null;
  const { key } = request;
  const exhausted = holdIdFor(key, request.input?.pin ?? null, config, setHash, 'attempts_exhausted');
  const [stopped] = await db.executeRaw<{ held_context: Record<string, unknown> | null }>(
    `SELECT held_context FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held' AND hold_id=$4`, [key.sourceId, key.kind, key.ownerKey, exhausted]);
  return stopped ? { state: 'held', reason: 'attempts_exhausted', holdId: exhausted, context: stopped.held_context ?? {} } : null;
}

/** Reads the input, the items and the valve and plans the result (plan.ts); under the key lock for a publication, unlocked for a managed preview. */
export async function planPublication<C>(db: BrainEngine, adapter: GenerationAdapter<C>, request: PublishRequest<C>, config: GenerationsConfig,
  live: LiveGeneration | null, extraKeys: readonly string[] = [], opts: { prepared?: boolean; managed?: boolean } = {}): Promise<{ input: InputState | null; rows: Map<string, ItemRow>; plan: Plan; proposal: readonly ProposedItem[] }> {
  const { key } = request;
  const itemKeys = [...new Set([...request.items.map(item => item.key), ...(request.approved?.retire ?? []), ...(live?.items.keys() ?? []), ...extraKeys])];
  const proposedKeys = new Set(request.items.map(item => item.key));
  const input = await adapter.readInput(db, key, request.context);
  const liveItemKeys = live ? new Set(live.items.keys()) : undefined;
  const proposal = !opts.prepared && adapter.prepareItems
    ? await adapter.prepareItems(db, key, request.items, request.context, { managed: opts.managed, liveLocator: live?.locator ?? null, liveItemKeys })
    : request.items;
  const rows = await adapter.readItems(db, key, itemKeys, request.context);
  const requireEvidence = request.approved?.requireEvidence === true;
  const keepEdited = request.release !== undefined && adapter.releaseKeepsEdited === true;
  const approvedLiveRows = requireEvidence
    ? [...new Set(request.approved!.retire)].map(k => rows.get(k)).filter((row): row is ItemRow => Boolean(row?.live))
    : [];
  const unproposedRecordedRows = !request.approved && adapter.autoRetireEligible
    ? [...(live?.items.keys() ?? [])].filter(k => !proposedKeys.has(k)).map(k => rows.get(k)).filter((row): row is ItemRow => Boolean(row?.live))
    : [];
  const autoRetireEligible = adapter.autoRetireEligible
    ? (requireEvidence
        ? (approvedLiveRows.length ? await adapter.autoRetireEligible(db, key, approvedLiveRows) : new Set<string>())
        : (!request.approved
            ? (unproposedRecordedRows.length ? await adapter.autoRetireEligible(db, key, unproposedRecordedRows) : new Set<string>())
            : undefined))
    : undefined;
  const unrecorded = requireEvidence
    ? approvedLiveRows.filter(row => row.owned && !live?.items.has(row.key))
    : [...rows.values()].filter(row => row.owned && row.live && !live?.items.has(row.key) && !proposedKeys.has(row.key));
  let evidence = new Set<string>();
  if (unrecorded.length && !keepEdited) {
    if (requireEvidence) {
      evidence = await adapter.legacyEvidence(db, key, unrecorded, { includeWriteOrigin: true });
    } else if (request.writeOriginEvidenceKeys?.length) {
      const strictSet = new Set(request.writeOriginEvidenceKeys);
      const strictRows = unrecorded.filter(row => strictSet.has(row.key));
      const ordinaryRows = unrecorded.filter(row => !strictSet.has(row.key));
      const [strictEv, ordinaryEv] = await Promise.all([
        strictRows.length ? adapter.legacyEvidence(db, key, strictRows, { includeWriteOrigin: true }) : Promise.resolve(new Set<string>()),
        ordinaryRows.length ? adapter.legacyEvidence(db, key, ordinaryRows) : Promise.resolve(new Set<string>()),
      ]);
      evidence = new Set([...strictEv, ...ordinaryEv]);
    } else {
      evidence = await adapter.legacyEvidence(db, key, unrecorded);
    }
  }
  const valve = await readValve(db, key, request.runId);
  const proven = request.proof?.kind === 'originIneligible' ? await adapter.proofHolds?.(db, key, request.proof) === true
    : request.proof ? proofHolds(request.proof, input, live?.inputPin) : false;
  const plan = planGeneration({ live, rows, proposal, input, config, modelProduced: adapter.modelProduced, inPlace: adapter.publishesInPlace, strictOrder: adapter.strictOrder, additive: request.partial === true,
    proofHolds: proven, evidence, valve, release: request.release?.reason, keepEdited, approvedRetire: request.approved?.retire, approvedExpect: request.approved?.expect,
    approvedRequireEvidence: requireEvidence, autoRetireEligible, retireExpect: request.retireExpect, minFloorBase: request.minFloorBase });
  if (keepEdited && plan.kind === 'publish' && !resultLands(plan, proposal)) throw liveConflict(key, proposal.map(item => item.key));
  return { input, rows, plan, proposal };
}

/** The ledger rows of a publish plan; `pending` marks the items a managed member request still overwrites or retires. */
export function ledgerItems(plan: Extract<Plan, { kind: 'publish' }>, rows: ReadonlyMap<string, ItemRow>, live: LiveGeneration | null,
  pending: { overwrites?: ReadonlySet<string>; retires?: boolean; preserveKeptIdentity?: boolean } = {}): LedgerItem[] {
  const preimage = (itemKey: string) => rows.get(itemKey)?.preimage();
  const rewritten = (itemKey: string) => pending.overwrites?.has(itemKey) === true;
  return [
    ...plan.puts.map(item => ({ key: item.key, identityHash: item.identityHash, action: 'published' as const,
      ...(rows.get(item.key)?.live ? { preimage: preimage(item.key) } : {}), ...(rewritten(item.key) ? { pending: true } : {}) })),
    ...plan.kept.map(itemKey => ({ key: itemKey,
      identityHash: pending.preserveKeptIdentity && live?.items.has(itemKey) ? live.items.get(itemKey)! : rows.get(itemKey)!.identityHash,
      action: 'kept' as const, ...(rewritten(itemKey) ? { pending: true } : {}) })),
    ...plan.adopted.map(itemKey => ({ key: itemKey, identityHash: rows.get(itemKey)!.identityHash, action: 'adopted' as const, ...(rewritten(itemKey) ? { pending: true } : {}) })),
    ...plan.carried.map(itemKey => ({ key: itemKey, identityHash: live!.items.get(itemKey)!, action: 'kept' as const })),
    ...plan.retires.map(itemKey => ({ key: itemKey, identityHash: rows.get(itemKey)!.identityHash, action: 'retired' as const, preimage: preimage(itemKey),
      ...(pending.retires ? { pending: true } : {}) })),
  ];
}

async function readLiveReplay(tx: BrainEngine, operationId: string): Promise<PublishOutcome | null> {
  const [replay] = await tx.executeRaw<{ generation: number }>(`SELECT generation FROM derived_generations WHERE operation_id=$1 AND state = 'live'`, [operationId]);
  return replay ? { state: 'unchanged', generation: Number(replay.generation), retired: [], protected: [] } : null;
}

export async function publishGeneration<C>(engine: BrainEngine, adapter: GenerationAdapter<C>, request: PublishRequest<C>): Promise<PublishOutcome> {
  const { key } = request;
  const config = await readGenerationsConfig(engine);
  const initialSetHash = requestSetHash(request);
  const initialOpId = publishOperationId(request as PublishRequest<unknown>, initialSetHash);
  let activeRequest: PublishRequest<unknown> = request as PublishRequest<unknown>;
  let activeSetHash = initialSetHash;
  let activeOpId = initialOpId;
  const preLive = request.approved ? null : await readLiveGeneration(engine, key);
  const preLiveKeys = [...(preLive?.items.keys() ?? [])];
  const itemKeys = [...new Set([...request.items.map(item => item.key), ...(request.approved?.retire ?? []), ...(request.writeOriginEvidenceKeys ?? []), ...(request.lockExtraKeys ?? [])])];
  const preRows = request.approved ? null : await adapter.readItems(engine, key, [...new Set([...itemKeys, ...preLiveKeys])], request.context);
  const lockItemKeys = [...new Set([...itemKeys, ...preLiveKeys, ...(preRows ? [...preRows.values()].filter(row => row.live && row.owned).map(row => row.key) : [])])];
  const lockedItemKeySet = new Set(lockItemKeys);
  const stopped = await exhaustedHold(engine, activeRequest, config, activeSetHash);
  if (stopped) return stopped;
  const rawItems = new Map(request.items.map(item => [item.key, item]));
  try {
    const outcome = await maintenanceTransaction(engine, async tx => {
      await lockGeneration(tx, adapter as GenerationAdapter<unknown>, key, lockItemKeys);
      const { heldGenerationStillActive } = await import('../engine-sql/generation-holds.ts');
      // The same result can be held again after its release; an active hold is never a replay of the earlier one.
      const holdActive = request.release !== undefined && await heldGenerationStillActive(tx.executeRaw.bind(tx), key, request.release.holdId);
      const replay = holdActive ? null : await readLiveReplay(tx, initialOpId);
      if (replay) return replay;
      if (request.release && !holdActive) {
        throw generationFenced('stale_generation', key, `held generation ${request.release.holdId} was already released or superseded`);
      }
      if (request.release && !await heldGenerationStillActive(tx.executeRaw.bind(tx), key, request.release.holdId, request.partial === true)) {
        throw generationFenced('stale_generation', key, `held generation ${request.release.holdId} changed between partial and complete`);
      }
      const live = await readLiveGeneration(tx, key);
      if (request.release && adapter.releaseKeepsEdited && [...(live?.items.keys() ?? [])].some(itemKey => !lockedItemKeySet.has(itemKey))) {
        throw generationFenced('stale_generation', key, 'the live generation changed while the release was starting');
      }
      const liveItemKeys = live ? new Set(live.items.keys()) : undefined;
      const staleExpected = request.expectedGeneration !== undefined && (live?.generation ?? 0) !== request.expectedGeneration;
      let preparedProposal: readonly ProposedItem[] = request.items;
      if (adapter.prepareItems) {
        try {
          preparedProposal = await adapter.prepareItems(tx, key, request.items, request.context, { liveLocator: live?.locator ?? null, liveItemKeys, ...(request.release ? { releaseHeld: true } : {}) });
        } catch (err) {
          rethrowCapabilityRefusal(err);
          if (staleExpected && err instanceof OperationError && err.code === 'page_identity_changed') {
            throw generationFenced('stale_generation', key, `the live generation is ${live?.generation ?? 0}, the producer planned against ${request.expectedGeneration}`);
          }
          throw err;
        }
      }
      const effectiveRequest = preparedProposal === request.items ? request : { ...request, items: preparedProposal };
      const effectiveSetHash = preparedProposal === request.items ? initialSetHash : requestSetHash(effectiveRequest);
      const effectiveOpId = preparedProposal === request.items ? initialOpId : publishOperationId(effectiveRequest as PublishRequest<unknown>, effectiveSetHash);
      activeRequest = effectiveRequest as PublishRequest<unknown>;
      activeSetHash = effectiveSetHash;
      activeOpId = effectiveOpId;
      if (effectiveOpId !== initialOpId && !holdActive) {
        const preparedReplay = await readLiveReplay(tx, effectiveOpId);
        if (preparedReplay) return preparedReplay;
      }
      if (staleExpected) {
        throw generationFenced('stale_generation', key, `the live generation is ${live?.generation ?? 0}, the producer planned against ${request.expectedGeneration}`);
      }
      if (effectiveOpId !== initialOpId) {
        const preparedStopped = await exhaustedHold(tx, activeRequest, config, effectiveSetHash);
        if (preparedStopped) return preparedStopped;
      }
      const { input, rows, plan } = await planPublication(tx, adapter, effectiveRequest, config, live, [], { prepared: true });
      if (request.input && input?.pin !== request.input.pin) throw generationFenced('pin_moved', key, 'its input changed after the producer read it');
      if (plan.kind === 'held') return recordHeld(tx, key, config, effectiveRequest, effectiveSetHash, plan.reason, plan.context);
      if (plan.kind === 'unchanged') {
        if (!request.partial && !request.approved && !plan.mismatched?.length) await adapter.completeItems?.(tx, key, itemKeys, request.context);
        if (request.release) {
          const { clearHeldGenerationRow } = await import('../engine-sql/generation-holds.ts');
          if (!await clearHeldGenerationRow(tx.executeRaw.bind(tx), key, request.release.holdId)) {
            throw generationFenced('stale_generation', key, `held generation ${request.release.holdId} was already released or superseded`);
          }
        }
        await request.onActivated?.(tx, { state: 'unchanged', live, itemKeys: [...(live?.items.keys() ?? [])] });
        return { state: 'unchanged', generation: live?.generation ?? null, retired: [], protected: plan.protectedKeys, edited: plan.edited,
          ...(plan.mismatched?.length ? { mismatched: plan.mismatched } : {}) } satisfies PublishOutcome;
      }
      const unlockedRetires = plan.retires.filter(itemKey => !lockedItemKeySet.has(itemKey));
      if (unlockedRetires.length) throw liveConflict(key, unlockedRetires);
      if (plan.puts.length) await adapter.publishItems(tx, key, plan.puts, request.context, { liveLocator: live?.locator ?? null, liveItemKeys, rawItems, ...(request.release ? { releaseHeld: true } : {}) });
      await faultPoint('generation:published', { sourceId: key.sourceId, operation: key.kind });
      const current = [...plan.puts.map(item => [item.key, item.identityHash] as const), ...[...plan.kept, ...plan.adopted].map(itemKey => [itemKey, rows.get(itemKey)!.identityHash] as const)];
      if (!request.partial && !request.approved && !plan.mismatched?.length) await adapter.completeItems?.(tx, key, [...current.map(([itemKey]) => itemKey), ...plan.edited.filter(itemKey => effectiveRequest.items.some(item => item.key === itemKey))], request.context);
      await assertItemsLive(tx, adapter as GenerationAdapter<unknown>, key, new Map(current), request.context);
      await adapter.retireItems(tx, key, plan.retires, request.approved?.retiredBy ?? adapter.retiredBy);
      if (plan.retires.length) await request.onRetired?.(tx, plan.retires);
      await faultPoint('generation:retired', { sourceId: key.sourceId, operation: key.kind });
      const activatedItems = ledgerItems(plan, rows, live, { preserveKeptIdentity: request.approved !== undefined });
      const activatedOpId = plan.mismatched?.length ? `${effectiveOpId}:mismatched:${live?.generation ?? 0}` : effectiveOpId;
      const activated = await activateGeneration(tx, key, live, { operationId: activatedOpId, runId: request.runId, input, setHash: effectiveSetHash, locator: request.locator,
        completeness: { complete: !request.partial, proof: request.proof?.kind ?? null, released: request.release?.reason ?? null,
          ...(request.approved ? { approved: request.approved.retiredBy } : {}), ...request.note } }, activatedItems);
      await request.onActivated?.(tx, { state: 'published', live, itemKeys: activatedItems.filter(i => i.action !== 'retired').map(i => i.key) });
      if (plan.retires.length) await bumpValve(tx, key, request.runId, plan.retires.length);
      return { state: 'published', generationId: activated.id, generation: activated.generation, puts: plan.puts.map(item => item.key), kept: plan.kept,
        adopted: plan.adopted, retired: plan.retires, protected: plan.protectedKeys, edited: plan.edited,
        ...(plan.mismatched?.length ? { mismatched: plan.mismatched } : {}) } satisfies PublishOutcome;
    }, request.trust);
    if (outcome.state === 'published') await faultPoint('generation:activated', { sourceId: key.sourceId, operation: key.kind });
    return outcome;
  } catch (error) {
    const mode = await managedPersistenceEnabled(engine).then(managed => managed ? 'managed' : 'unmanaged', () => 'unknown');
    logFailure(key, activeOpId, 'publish', mode, error);
    const code = failureCode(error);
    if (code !== 'generation_fenced' && !(request.approved?.requireEvidence && code === 'generation_live_conflict')) {
      await recordAttempt(engine, key, config, activeRequest, activeSetHash, code)
        .catch(counted => logFailure(key, activeOpId, 'attempt count', mode, counted));
    }
    throw error;
  }
}

const windowKey = (runId: string | undefined) => runId ? `run:${runId}` : `day:${new Date().toISOString().slice(0, 10)}`;

export async function readValve(tx: BrainEngine, key: GenerationKey, runId: string | undefined): Promise<{ windowRetired: number; ownedTotal: number }> {
  const [row] = await tx.executeRaw<{ retired: number | null; owned: number }>(
    `SELECT (SELECT retired FROM derived_generation_valve WHERE source_id=$1 AND kind=$2 AND window_key=$3) AS retired,
            (SELECT count(*)::int FROM derived_generation_items i JOIN derived_generations g ON g.id=i.generation_id
              WHERE g.source_id=$1 AND g.kind=$2 AND g.state='live' AND i.action IN ('published','kept','adopted','revived')) AS owned`,
    [key.sourceId, key.kind, windowKey(runId)]);
  return { windowRetired: Number(row?.retired ?? 0), ownedTotal: Number(row?.owned ?? 0) };
}

export async function bumpValve(tx: BrainEngine, key: GenerationKey, runId: string | undefined, retired: number): Promise<void> {
  await tx.executeRaw(`INSERT INTO derived_generation_valve (source_id, kind, window_key, retired) VALUES ($1,$2,$3,$4)
    ON CONFLICT (source_id, kind, window_key) DO UPDATE SET retired=derived_generation_valve.retired+EXCLUDED.retired, updated_at=now()`,
    [key.sourceId, key.kind, windowKey(runId), retired]);
}

