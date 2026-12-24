/**
 * Owner release of a held fact through the page-mutation door (G5 lane C, #5575 CEO-9).
 *
 * On a managed brain a released fact whose page exists is published as that page's `## Facts` fence row, the way a
 * remember with an entity is: `submitTrustRelease` admits one journaled `trust_release` request (local CLI or the
 * resident owner's IPC only; the owner confirmation is established by `applyOwnerAction` before it), and
 * `prepareTrustReleaseMutation` prepares it with `prepareFenceFactAppend` (facts/fence-fact-append.ts):
 * - append: a held fact with an entity slug gets a new fence row on that entity's page;
 * - index-existing: a hold whose payload names `row_num` (a fence-guard or fence-reconcile hold) was gated while its
 *   page's file already held the row, so the facts row is indexed from that cell and no file changes (no twin row).
 * The publication transaction marks the hold released and writes the fact at user_confirmed (origin `trust_release`,
 * under the promotion capability); the page keeps its tier. #7656: an index-existing release raises the cell's fields
 * too (kind, confidence, notability, validity, typed claim, attribution), so the owner's preview shows them and binds
 * them (`releaseCell`, `releaseCellFields`); the request carries the approved fields' digest and preparation refuses
 * `preview_changed` when the cell no longer matches it, and the released row's origin records `fields_previewed`. The hold is locked and rechecked in `validate`, and a
 * hold decided meanwhile refuses `preview_changed` with nothing written. The request id derives from the hold and the
 * state the owner approved (its last_seen_at), so a retry of the same approval replays one receipt while it is pending or
 * committed; a request that ended without committing (the page was deleted meanwhile, its file was held) leaves the next
 * retry a fresh attempt, so the owner can release again once the cause is fixed.
 *
 * Every other hold returns null: a held take, which owner-actions.ts refuses (`unavailable`), and an unmanaged brain,
 * a hold with no entity slug, or one whose page is missing (GBRA-190 G4 owns that class), which take its transactional
 * database-only release; on a strict source an unmanaged brain refuses `git_home_required` instead (GST-2692). A
 * deleted or private page refuses and the fact stays held; a segmented page over the ceiling, a malformed fence or a
 * row that no longer reads back refuse at preparation the same way.
 *
 * `asSaved` (trust/held-release.ts) gives a held fact or take back without the owner's confirmation, as its writer saved
 * it: the fields, tier and origin it was held with (`savedFact`, `heldTrust`), on a private page as a private fact. Its
 * modes are `append-as-saved` and `take-as-saved`, which an older preparer refuses with nothing written.
 */
import type { BrainEngine, FactKind, NewFact } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { OperationContext } from '../ops/contract.ts';
import { opError } from '../ops/contract.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { pageIdentityError } from '../persistence/page-identity.ts';
import { withTrustPromotion } from '../persistence/context.ts';
import { digest } from '../persistence/digest.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { prepareFenceFactAppend } from '../facts/fence-fact-append.ts';
import { assertFactNotWithdrawn } from '../facts/single-prepare.ts';
import { FENCE_SOURCE_DEFAULT } from '../facts/extract-from-fence.ts';
import { isHoldingSlug, parseFactsFenceFor, UNATTRIBUTED_MEMORY_SLUG, type ParsedFact } from '../facts-fence.ts';
import { sourceCanonicalGit } from '../persistence/git-door.ts';
import { gitHomeRequired } from '../persistence/git-declared.ts';
import { holdingHome, refuseUnheldFact } from '../facts/held-fact-move.ts';
import { materializedPage, segmentedOverCeiling } from '../persistence/segmented-apply.ts';
import { claimColumns } from '../facts/typed-claim.ts';
import { assessFactForGate, assessTakeForGate } from '../write-gate.ts';
import { getWriteGateHold, recordWriteGateReceipt, releaseWriteGateHold, type WriteGateHold } from '../write-gate-store.ts';
import { gateInput, loadWriteGateConfig } from './gate-outcomes.ts';
import { storedTrustTier, type WriteOrigin, type WriteTrust } from './tier.ts';
import { recordTaintEdges } from './taint.ts';
import { isFactWithdrawn } from '../facts/withdrawal.ts';
import { ownedPageWithdrawalSubject } from '../access/member-facts.ts';
import { holdPage, refuseCandidateHold, releaseEntitySlug, type HoldPageInput } from './hold-page.ts';

export const TRUST_RELEASE_OPERATION = 'trust_release';
export const DOOR_WAIT_MS = 60_000;
/** The CLI's wait for trust_apply over the owner socket: the door's own wait plus room for the owner's work before admission. */
export const OWNER_APPLY_TIMEOUT_MS = DOOR_WAIT_MS + 30_000;

/**
 * The journaled release. #7821: an index-existing release is journaled as `index-previewed` with the approved cell
 * fields' digest, a mode a preparer built before the field preview (#7656) does not know, so that preparer refuses it
 * with nothing written instead of indexing fields the owner never saw. `index-existing` is the mode such older CLIs
 * wrote: with `cell_fields` (a build between the two fixes) it prepares as `index-previewed` does.
 */
interface ReleaseIntent { hold_id: number; last_seen_at: string; by: string; mode: 'append' | 'index-existing' | 'index-previewed' | 'append-as-saved' | 'take-as-saved'; row_num?: number; cell_fields?: string }

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const date = (v: unknown) => (v ? new Date(String(v)) : null);

/** The tier and origin a held item was saved with: what its row gets when it comes back unconfirmed. */
export function heldTrust(hold: Pick<WriteGateHold, 'tier' | 'write_origin' | 'request_id'>): WriteTrust {
  const origin = hold.write_origin as WriteOrigin | null;
  return { tier: storedTrustTier(hold.tier), origin: { ...origin, channel: origin?.channel ?? 'held', ...(hold.request_id && !origin?.request_id ? { request_id: hold.request_id } : {}) } };
}

/** Under the gate's `flag` mode the released row carries the mark any other save of it gets; `off` records nothing. */
export async function flagReleased(tx: BrainEngine, hold: WriteGateHold, id: number): Promise<void> {
  const p = hold.payload as Record<string, string | null | undefined>;
  const [input, cfg] = [gateInput(heldTrust(hold), hold.request_id), await loadWriteGateConfig(tx)];
  const assessment = hold.kind === 'fact' ? assessFactForGate({ fact: String(p.fact ?? ''), context: p.context, value: p.value, source: p.source }, input, cfg)
    : assessTakeForGate({ claim: String(p.claim ?? ''), source: p.source }, input, cfg);
  await recordWriteGateReceipt(tx, { targetTable: hold.kind === 'fact' ? 'facts' : 'takes', targetId: id, sourceId: hold.source_id, assessment, requestId: hold.request_id });
}

/** The setting that makes the gate hold text is the owner's: anything but a readable `flag`, `off` or unset leaves it held. A failed read throws. */
export async function ownerHoldsText(engine: BrainEngine): Promise<boolean> {
  const mode = await engine.getConfig('write_gate.external_mode');
  return mode != null && !['', 'flag', 'off'].includes(String(mode).trim().toLowerCase());
}

/**
 * The hold with its payload under the column names a row is stored by. Loops extraction holds `provenance`, `validUntil` and a free-form
 * `entity` that its writer (facts/write-single.ts) resolves at the insert; `takes_add` holds `since`.
 */
export async function savedHold(engine: BrainEngine, hold: WriteGateHold): Promise<WriteGateHold> {
  const { provenance, validUntil, entity, since, ...p } = hold.payload as Record<string, unknown>;
  if (since !== undefined) p.since_date ??= since;
  if (provenance !== undefined) p.source ??= provenance;
  if (validUntil !== undefined) p.valid_until ??= validUntil;
  if (p.entity_slug === undefined && str(entity)) {
    const { resolveEntitySlugWithSource } = await import('../entities/resolve.ts');
    const resolved = await resolveEntitySlugWithSource(engine, hold.source_id, str(entity)!);
    p.entity_slug = resolved?.source === 'fallback_slugify' && !(await managedPersistenceEnabled(engine)) ? null : resolved?.slug ?? null;
  }
  return { ...hold, payload: p };
}

/** The hold names only a sample of what the item was derived from, so an owner-only input may be missing from it. */
export const heldInputsUnknown = (hold: Pick<WriteGateHold, 'write_origin'>) => (hold.write_origin as WriteOrigin | null)?.taint_inputs_truncated === true;

/**
 * Whether what comes back has to be private: the page a held item belongs to, or the entity page it names, is private, or
 * what it was derived from isn't fully known.
 */
export async function heldFromPrivate(engine: BrainEngine, hold: WriteGateHold, slugs: ReadonlyArray<string | null | undefined>): Promise<boolean> {
  if (heldInputsUnknown(hold)) return true;
  for (const slug of new Set([...slugs, hold.page_id === null ? hold.slug : null, str(hold.payload.entity_slug)])) {
    if (slug && await engine.readPageSnapshot(slug, { sourceId: hold.source_id, includeDeleted: true })
      && !await engine.readPageSnapshot(slug, { sourceId: hold.source_id, excludePrivate: true })) return true;
  }
  return false;
}

/** The user withdrew this claim, at any visibility and also on the owned memory page it was saved on: an automatic release never brings it back. */
export function heldFactWithdrawn(engine: BrainEngine, hold: WriteGateHold, page: string | null): Promise<boolean> {
  return isFactWithdrawn(engine, hold.source_id, null, String(hold.payload.fact ?? ''), str(hold.payload.entity_slug), ownedPageWithdrawalSubject(page));
}

/** The held fact as its writer passed it; `slug` is the current name of the page it was held for. */
export function savedFact(hold: Pick<WriteGateHold, 'slug' | 'payload'>, slug: string | null, hidden: boolean): NewFact {
  const { row_num: _row, source_markdown_slug: _page, ...p } = hold.payload as Record<string, unknown> & Partial<NewFact>;
  return { ...p, fact: String(p.fact ?? ''), kind: (str(p.kind) ?? 'fact') as FactKind, source: str(p.source) ?? 'held',
    entity_slug: slug && p.entity_slug === hold.slug ? slug : str(p.entity_slug), visibility: p.visibility === 'world' && !hidden ? 'world' : 'private',
    valid_from: date(p.valid_from), valid_until: date(p.valid_until), expired_at: date(p.expired_at), embedding: null, embedding_model: null };
}

function decidedMeanwhile(holdId: number): Error {
  return opError('preview_changed', `h${holdId} was decided meanwhile; nothing was changed.`, 'Run gbrain trust review.');
}

/**
 * Where a held fact publishes: its own fence row (index-existing) or a new row on its entity's page; null takes the database-only release.
 * A hold bound to a page id publishes on that page under its current name (`bound`, trust/hold-page.ts), never on the page that took its old name.
 */
function releaseTarget(hold: Pick<WriteGateHold, 'slug' | 'payload'>, bound: { slug: string } | null): { slug: string; mode: 'append' | 'index-existing'; rowNum?: number } | null {
  const rowNum = hold.payload.row_num;
  if (typeof rowNum === 'number' && Number.isSafeInteger(rowNum) && hold.slug) return { slug: bound?.slug ?? hold.slug, mode: 'index-existing', rowNum };
  const entity = releaseEntitySlug(hold, bound);
  return entity ? { slug: entity, mode: 'append' } : null;
}

/** The fence cell at `rowNum`; null on a segmented page over the ceiling, which preparation refuses (prepareFenceFactAppend). */
async function cellAt(engine: BrainEngine, page: PageSnapshot['page'], rowNum: number): Promise<ParsedFact | null> {
  if (segmentedOverCeiling(page)) return null;
  const base = await materializedPage(engine, page);
  return [base.compiled_truth, base.timeline ?? ''].flatMap(text => parseFactsFenceFor(text, { slug: page.slug }).facts).find(f => f.rowNum === rowNum) ?? null;
}

/**
 * #7656: the fields of an index-existing release's cell that it raises to user_confirmed and the owner must have
 * previewed. The claim and visibility are checked against the hold by the read-back, and the context and source by
 * `held_row_edited`, so they are left out here and those refusals keep their codes.
 */
export function releaseCellFields(cell: ParsedFact): Record<string, unknown> {
  const { rowNum: _rowNum, claim: _claim, visibility: _visibility, context: _context, source: _source, ...fields } = cell;
  return fields;
}
const cellFieldsDigest = (cell: ParsedFact | null) => digest(cell ? releaseCellFields(cell) : null);

/**
 * #7656: the fence cell a release of this hold indexes (the live row its page holds), whose fields the owner previews
 * and approves; null for a release that publishes the held payload instead (append, database-only, a missing page).
 * Routes the way `submitTrustRelease` does.
 */
export async function releaseCell(engine: BrainEngine, hold: HoldPageInput & Pick<WriteGateHold, 'kind'>): Promise<ParsedFact | null> {
  if (hold.kind !== 'fact' || !(await managedPersistenceEnabled(engine))) return null;
  const target = releaseTarget(hold, await holdPage(engine, hold));
  if (target?.mode !== 'index-existing') return null;
  const snapshot = await engine.readPageSnapshot(target.slug, { sourceId: hold.source_id, includeDeleted: true });
  return snapshot ? cellAt(engine, snapshot.page, target.rowNum!) : null;
}

/**
 * Publishes a managed release through the door and waits for it; true once committed. Null when the hold takes the
 * transactional release instead (see the module comment); false when it is no longer held and no request of this
 * approval exists. `approved` (the owner's preview binding, re-read by owner-actions.ts) is checked after the replay of
 * an existing request and before admission: a hold re-gated since the owner confirmed it, or (index-existing) whose
 * cell it is given no longer matches the one the owner previewed, refuses `preview_changed`.
 */
export async function submitTrustRelease(engine: BrainEngine, holdId: number, by: string, config?: GBrainConfig,
  approved?: (hold: WriteGateHold, cell: ParsedFact | null) => Promise<boolean>, opts: { asSaved?: boolean } = {}): Promise<boolean | null> {
  const managed = await managedPersistenceEnabled(engine);
  const stored = await getWriteGateHold(engine, holdId);
  if (!stored || stored.kind !== 'fact' && !opts.asSaved) return null;
  const hold = opts.asSaved ? await savedHold(engine, stored) : stored;
  // A bound hold whose page is gone, or one an upgrade could not tie to a page, is refused here, before any release path (the transactional one included).
  const bound = hold.status === 'held' ? await holdPage(engine, hold) : null;
  // GST-2692: on a strict source a release with managed persistence off refuses, never a database-only release.
  if (!managed && await sourceCanonicalGit(engine, hold.source_id)) {
    throw gitHomeRequired({ source_id: hold.source_id, slug: releaseTarget(hold, bound)?.slug ?? UNATTRIBUTED_MEMORY_SLUG }, 'persistence_disabled', false);
  }
  if (!managed) return null;
  // As saved, an item goes back to the page its writer was writing: a fact on a member's own page never moves to the entity's page.
  const own = !opts.asSaved ? null : bound?.slug ?? (hold.slug && await engine.readPageSnapshot(hold.slug, { sourceId: hold.source_id }) ? hold.slug : null);
  let target = own ? { slug: own, mode: 'append' as const } : releaseTarget(hold, bound);
  let snapshot = target ? await engine.readPageSnapshot(target.slug, { sourceId: hold.source_id, includeDeleted: true }) : null;
  // GST-2492 PR 2: on a strict source a fact with no entity, or whose entity has no page, is released onto its holding page
  // (memory/unattributed, or its folder's under a folder rule; a held row names its entity), so it is committed to Git
  // before its database row.
  const home = hold.kind === 'fact' && (!target || !snapshot && target.mode === 'append') ? await holdingHome(engine, hold.source_id, releaseEntitySlug(hold, bound)) : null;
  if (home && 'slug' in home) {
    target = { slug: home.slug, mode: 'append' };
    snapshot = await engine.readPageSnapshot(home.slug, { sourceId: hold.source_id, includeDeleted: true });
  }
  // GST-2676: a fact no holding page can carry (an exact page rule, an unreadable access state) refuses, never a database-only release.
  if (home && 'refused' in home) await refuseUnheldFact(engine, hold.source_id, releaseEntitySlug(hold, bound)!, home.refused, false);
  if (!target || !snapshot && !isHoldingSlug(target.slug)) return null;
  const { initializeLocalPersistence, requestPrincipalForContext } = await import('../persistence/page-mutations.ts');
  const { submissionAuthority } = await import('../persistence/authority.ts');
  const { admitWrite, getWriteRequest } = await import('../persistence/journal.ts');
  const { assertPersistenceAccepting, waitForWrite, writeResponse } = await import('../persistence/service.ts');
  const cfg = config ?? ({ engine: engine.kind } as GBrainConfig);
  const ctx = { engine, sourceId: hold.source_id, remote: false, config: cfg, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  assertPersistenceAccepting(engine);
  await initializeLocalPersistence(ctx);
  const principal = await requestPrincipalForContext(ctx);
  let requestId = '';
  let prior: WriteRequest | null = null;
  for (let attempt = 0; ; attempt++) {
    const key = digest({ operation: TRUST_RELEASE_OPERATION, sourceId: hold.source_id, hold: hold.id, last_seen_at: hold.last_seen_at, ...(opts.asSaved ? { as_saved: true } : {}), ...(attempt ? { attempt } : {}) });
    requestId = `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
    prior = await getWriteRequest(engine, principal, requestId);
    if (!prior || prior.state === 'committed' || !isTerminal(prior)) break;
  }
  if (prior) { writeResponse(await waitForWrite(engine, prior, cfg, DOOR_WAIT_MS)); return true; }
  if (hold.status !== 'held') return false;
  const cell = target.mode === 'index-existing' ? await cellAt(engine, snapshot!.page, target.rowNum!) : null;
  if (approved && !(await approved(hold, cell))) {
    throw opError('preview_changed', `h${hold.id} changed after you approved it; nothing was changed.`,
      'Run the command again: it shows the current state and asks for a new confirmation.');
  }
  const ref = `${hold.source_id}/${target.slug}`;
  if (snapshot?.page.deleted_at) {
    throw opError('page_not_found', `The page h${hold.id} would be released into (${ref}) is deleted; nothing was changed and the fact stays held.`,
      `Restore the page first (gbrain restore ${target.slug}), or drop the hold with gbrain trust drop h${hold.id}.`);
  }
  if (snapshot && !opts.asSaved && !(await engine.readPageSnapshot(target.slug, { sourceId: hold.source_id, excludePrivate: true }))) {
    throw opError('page_not_found', `The page h${hold.id} would be released into (${ref}) is private; nothing was changed and the fact stays held.`,
      `Drop the hold with gbrain trust drop h${hold.id} and remember the fact on the page yourself if it belongs there.`);
  }
  const [source] = await engine.executeRaw<{ incarnation: string; archived: boolean; local_path: string | null; kind: string | null }>(
    "SELECT incarnation, archived, local_path, config->>'kind' AS kind FROM sources WHERE id = $1", [hold.source_id]);
  if (!source || source.archived) throw opError('source_changed', `Source ${hold.source_id} is archived or missing; nothing was changed and the fact stays held.`, 'Restore the source first (the user\'s call).');
  const authority = await submissionAuthority(ctx, TRUST_RELEASE_OPERATION, hold.source_id, source.incarnation, target.slug);
  let binding: { worktree_id: string; topology_generation: string | number } | null = null;
  if (target.mode === 'append') {
    const { resolveFactWriteTarget } = await import('../persistence/fact-write-target.ts');
    const write = await resolveFactWriteTarget(engine, hold.source_id, source, { fileBacked: snapshot ? Boolean(snapshot.page.source_path) : true, remote: false });
    if (write.kind === 'publish') {
      binding = write.binding;
      if (write.databaseOnlyReason) authority.databaseOnlyReason = write.databaseOnlyReason;
    } else {
      const { claimWorktree } = await import('../persistence/ownership.ts');
      binding = await claimWorktree(engine, hold.source_id, write.root, undefined, undefined, { automatic: true });
    }
  }
  const intent: ReleaseIntent = { hold_id: hold.id, last_seen_at: hold.last_seen_at, by, mode: opts.asSaved ? hold.kind === 'take' ? 'take-as-saved' : 'append-as-saved' : target.mode === 'index-existing' ? 'index-previewed' : 'append',
    ...(target.rowNum !== undefined ? { row_num: target.rowNum, cell_fields: cellFieldsDigest(cell) } : {}) };
  const row = await admitWrite(engine, {
    principal, operation: TRUST_RELEASE_OPERATION, sourceId: hold.source_id, sourceIncarnation: source.incarnation, slug: target.slug,
    pageId: snapshot?.page.id ?? null, requestId, callerIntent: { ...intent }, intent: { ...intent }, authority,
    worktreeId: binding?.worktree_id ?? null, topologyGeneration: binding?.topology_generation ?? null,
  });
  writeResponse(await waitForWrite(engine, row, cfg, DOOR_WAIT_MS));
  return true;
}

/** The coordinator preparer for `trust_release` (persistence/service.ts). */
export async function prepareTrustReleaseMutation(engine: BrainEngine, row: WriteRequest, config: GBrainConfig): Promise<PreparedMutation> {
  const intent = row.intent as unknown as ReleaseIntent | null;
  const indexed = intent?.mode === 'index-existing' || intent?.mode === 'index-previewed';
  const asSaved = intent?.mode === 'append-as-saved' || intent?.mode === 'take-as-saved';
  const approvedUnpreviewed = intent?.mode === 'index-existing' && intent.cell_fields === undefined;
  if (row.operation !== TRUST_RELEASE_OPERATION || row.authority.remote || !intent || !Number.isSafeInteger(intent.hold_id) || typeof intent.last_seen_at !== 'string'
    || typeof intent.by !== 'string' || (intent.mode !== 'append' && !indexed && !asSaved) || (indexed && !Number.isSafeInteger(intent.row_num))
    || (indexed && !approvedUnpreviewed && typeof intent.cell_fields !== 'string')) {
    throw opError('confirmation_required', 'This release is not confirmed by the owner; nothing was changed.',
      'Run gbrain trust release on the brain host in an interactive terminal.');
  }
  if (approvedUnpreviewed) {
    throw opError('preview_changed', `h${intent.hold_id} was approved before the release preview showed its fence row's fields; nothing was changed and the fact stays held.`,
      `Run gbrain trust release h${intent.hold_id} again: it shows the row's fields and asks for a new confirmation.`);
  }
  const current = (hold: WriteGateHold | null): hold is WriteGateHold =>
    hold !== null && hold.kind === (intent.mode === 'take-as-saved' ? 'take' : 'fact') && hold.status === 'held' && hold.last_seen_at === intent.last_seen_at && hold.source_id === row.source_id;
  const stored = await getWriteGateHold(engine, intent.hold_id);
  if (!current(stored)) throw decidedMeanwhile(intent.hold_id);
  const hold = asSaved ? await savedHold(engine, stored) : stored;
  // A request admitted before the upgrade can name a hold the upgrade has since marked with candidate pages: refused here and again under the final lock.
  refuseCandidateHold(hold);
  const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
  const firstHolding = !snapshot && isHoldingSlug(row.slug) && row.page_id === null && (intent.mode === 'append' || intent.mode === 'append-as-saved');
  if (!firstHolding && (!snapshot || snapshot.page.deleted_at || snapshot.page.id !== row.page_id)) {
    throw pageIdentityError(Boolean(snapshot && !snapshot.page.deleted_at), `The page h${hold.id} is released into was deleted or recreated; the fact stays held.`);
  }
  const lockHold = async (tx: BrainEngine) => {
    await tx.executeRaw('SELECT id FROM write_gate_holds WHERE id = $1 FOR UPDATE', [intent.hold_id]);
    const locked = await getWriteGateHold(tx, intent.hold_id);
    if (!current(locked)) throw decidedMeanwhile(intent.hold_id);
    refuseCandidateHold(locked);
    if (locked.page_id !== hold.page_id || asSaved && await ownerHoldsText(tx)) throw decidedMeanwhile(intent.hold_id);
  };
  const saved = heldTrust(hold);
  if (asSaved && hold.page_id !== null && snapshot?.page.id !== hold.page_id) {
    throw pageIdentityError(Boolean(snapshot && !snapshot.page.deleted_at), `The page h${hold.id} is bound to is not the page this release was admitted for; the fact stays held.`);
  }
  if (intent.mode === 'take-as-saved') {
    const p = hold.payload;
    const { prepareTakesMutation } = await import('../persistence/takes-prepare.ts');
    const take = await prepareTakesMutation(engine, { ...row, operation: 'takes_add', intent: { claim: p.claim, kind: p.kind, holder: p.holder,
      ...(p.weight != null ? { weight: p.weight } : {}), ...(p.source != null ? { source: p.source } : {}), ...(p.since_date != null ? { since: p.since_date } : {}) } }, config, undefined, saved);
    return { ...take, trust: saved, validate: async tx => { await lockHold(tx); await take.validate?.(tx); },
      apply: async tx => {
        const receipt = await take.apply(tx);
        if (take.noop || !(await releaseWriteGateHold(tx, intent.hold_id, intent.by))) throw decidedMeanwhile(intent.hold_id);
        const [written] = await tx.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id = $1 AND row_num = $2', [snapshot!.page.id, Number(receipt?.row_num)]);
        if (!written) throw decidedMeanwhile(intent.hold_id);
        await recordTaintEdges(tx, { table: 'takes', id: Number(written.id), sourceId: row.source_id }, saved.origin?.taint_inputs ?? []);
        return { ...receipt, status: 'released', hold_ref: `h${intent.hold_id}` };
      } } as PreparedMutation;
  }
  // The hold's origin page (the page its writer gated against) is one thing and the page the fact is published on is another: a conversation
  // extraction is gated against the conversation page and may be about an entity page. Only a release that publishes on the bound page itself
  // (an index-existing row, or an entity subject that is the hold's own page) must find the bound page's id on its target.
  const p = hold.payload;
  const publishesOnBound = indexed || (str(p.entity_slug) !== null && str(p.entity_slug) === hold.slug);
  if (hold.page_id !== null && publishesOnBound && snapshot?.page.id !== hold.page_id) {
    throw pageIdentityError(Boolean(snapshot && !snapshot.page.deleted_at), `The page h${hold.id} is bound to is not the page this release was admitted for; the fact stays held.`);
  }
  const entity = hold.page_id !== null && str(p.entity_slug) === hold.slug ? row.slug : str(p.entity_slug);
  const hidden = asSaved && await heldFromPrivate(engine, hold, [row.slug]);
  const fact: NewFact & { valid_from: Date | null } = asSaved
    ? { ...savedFact(hold, null, hidden), entity_slug: entity, valid_from: date(p.valid_from) } : {
    fact: String(p.fact ?? ''), kind: (str(p.kind) ?? 'fact') as NewFact['kind'], entity_slug: entity ?? (isHoldingSlug(row.slug) ? null : row.slug),
    visibility: p.visibility === 'world' ? 'world' : 'private', source: str(p.source) ?? `trust release h${hold.id}`, context: str(p.context),
    source_session: str(p.source_session), confidence: 1, valid_from: str(p.valid_from) ? new Date(String(p.valid_from)) : null,
    valid_until: str(p.valid_until) ? new Date(String(p.valid_until)) : null, embedding: null, embedding_model: null, ...claimColumns(p as never),
  };
  const claim = { fact: fact.fact, kind: fact.kind ?? 'fact', visibility: fact.visibility ?? 'private', entity_slug: fact.entity_slug ?? null };
  const refuseWithdrawn = async (e: BrainEngine) => {
    await assertFactNotWithdrawn(e, row.source_id, claim);
    if (asSaved && await heldFactWithdrawn(e, hold, row.slug)) throw decidedMeanwhile(intent.hold_id);
  };
  await refuseWithdrawn(engine);
  const append = await prepareFenceFactAppend(engine, row, config, snapshot, indexed
    ? { mode: 'index-existing', rowNum: intent.row_num!, fact, pendingTier: 'user_confirmed' }
    : { fact, pendingTier: asSaved ? saved.tier : 'user_confirmed' });
  if (indexed) {
    const cell = await cellAt(engine, snapshot!.page, intent.row_num!);
    if (cell && ((cell.context ?? null) !== (str(p.context) ?? null) || (cell.source ?? FENCE_SOURCE_DEFAULT) !== (str(p.source) ?? FENCE_SOURCE_DEFAULT))) {
      throw opError('fence_row_changed', `Fence row ${intent.row_num} of ${row.slug} was edited after h${hold.id} was held (held_row_edited); nothing was changed and the fact stays held.`,
        `The row's context or source no longer matches what h${hold.id} held, so releasing it would index content the owner did not review, and releasing h${hold.id} again refuses the same way. Drop it (gbrain trust drop h${hold.id}); if the edit was itself held, gbrain trust review lists it separately.`,
        { reason: 'held_row_edited', detail: JSON.stringify({ slug: row.slug, row_num: intent.row_num, problem: 'held_row_edited' }) });
    }
    if (cellFieldsDigest(cell) !== intent.cell_fields) {
      throw opError('preview_changed', `Fence row ${intent.row_num} of ${row.slug} changed after you approved releasing h${hold.id}; nothing was changed and the fact stays held.`,
        'Run the command again: it shows the row as it stands and asks for a new confirmation.');
    }
  }
  const page = append.prepared;
  return {
    ...(page ?? {}), observedRevision: snapshot?.revision ?? null,
    trust: asSaved ? saved : { tier: 'user_confirmed', origin: { channel: 'trust_release', ...(hold.request_id ? { request_id: hold.request_id } : {}),
      ...(indexed ? { fields_previewed: true as const } : {}) } },
    validate: async tx => { await lockHold(tx); await refuseWithdrawn(tx); await page?.validate?.(tx); },
    apply: tx => {
      const publish = async () => {
        if (!(await releaseWriteGateHold(tx, intent.hold_id, intent.by))) throw decidedMeanwhile(intent.hold_id);
        const { id, pageReceipt } = await append.apply(tx);
        if (asSaved) await flagReleased(tx, hold, id);
        if (asSaved) await recordTaintEdges(tx, { table: 'facts', id, sourceId: row.source_id }, saved.origin?.taint_inputs ?? []);
        return { ...pageReceipt, ...append.fencesNormalized, status: 'released', hold_ref: `h${intent.hold_id}`, fact_id: id, row_num: append.rowNum, slug: row.slug };
      };
      return asSaved ? publish() : withTrustPromotion(tx, 'user_confirmed', publish);
    },
  } as PreparedMutation;
}
