/**
 * #9906: `gbrain people promote` and `gbrain people undo`, with their receipts (people_promotion_receipts).
 *
 * Promote applies exactly the plan the owner previewed (plan.ts): `--expect` must equal the plan's digest, so a changed
 * row, target, alias list or --facts refuses with `preview_changed`. One pending receipt per candidate is the claim (the
 * partial unique index), so a second promote of the same candidate refuses with `people_promote_busy` while the first is
 * unsettled. Steps, each recorded on the receipt so a crash resumes where it stopped (`promote --expect <digest>` again):
 * 1. page: create the private person page (put_page, database-only: F1 keeps pages built from private chat facts out of
 *    git), or on --into add the approved aliases at the previewed revision. A created page carries
 *    `promoted_from_candidate`, which is how a resume recognises its own page. A held name that would still resolve to
 *    the new page rolls the page back.
 *    A merge into a private page adds the aliases database-only too (they come from private chat facts).
 * 2. moves: the previewed rows, in one transaction (moves.ts). The readers check runs on the current state before the page
 *    is written and again before the rows move.
 * A write that is accepted but still pending (`write_pending`, exit 10) stays recorded on the receipt; running the same
 * command again waits on the same request instead of submitting a new one.
 *
 * Undo reverses one receipt, pending or committed: rows still as the promote left them move back, the aliases it added
 * are removed where still present, and a page it created is soft-deleted only while unchanged since the promote (the
 * revision recorded right after it was created, only while the page was still as created, or, when none was recorded,
 * still empty and as created). A create over a deleted page is allowed only over the empty tombstone an undo of this
 * candidate left, bound to that tombstone's revision. A receipt a
 * purge invalidated refuses (`people_undo_refused`): its plan, which named the rows and the page, was cleared. So does a
 * receipt whose page or move request is still queued (`write_pending`): that write could land after the undo.
 * A resume and an undo of one receipt never run at once: each holds the receipt's lease (lease_until, 15 minutes, so a
 * crashed run's lease expires), and a second command refuses with `people_promote_busy`.
 */
import { randomBytes } from 'node:crypto';
import type { BrainEngine, PageSnapshot } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { OperationError, opError, type OperationContext } from '../ops/contract.ts';
import { serializeMarkdown } from '../markdown.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';
import { resolveStrictEntityReference } from '../entities/resolve.ts';
import { maintenancePreflight, publishMaintenancePage, submitDatabaseMaintenanceIntent } from '../persistence/prepared-maintenance.ts';
import { importAtRevision } from '../repair/label-write.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { isTerminal } from '../persistence/model.ts';
import { authorizeStoredRequest } from '../persistence/authority.ts';
import { waitForWrite, writeResponse } from '../persistence/service.ts';
import type { PageType } from '../types.ts';
import { readCandidateFacts } from './candidates.ts';
import { applyMoves, PEOPLE_MOVE_ANCHOR, PEOPLE_MOVE_INTENT, type MoveBatch, type MoveResult } from './moves.ts';
import { planPromote, readersWiden, stableRequestId, UNDONE_TOMBSTONE_SQL, worldCreateEligibilityBlock, worldPrivateEvidence, type PromoteOptions, type PromotePlan } from './plan.ts';
import { assertPeopleOwner, PEOPLE_DOCS } from './access.ts';

/** The frontmatter key a created page carries: the candidate it was made from (name-free). */
export const PROMOTED_FROM = 'promoted_from_candidate';

/** What a receipt keeps of the plan: enough to resume and to undo. Names: purge clears it. */
type StoredPlan = Pick<PromotePlan, 'candidate_id' | 'key' | 'held' | 'mode' | 'target' | 'target_revision' | 'target_private' | 'title' | 'type' | 'aliases' | 'moves' | 'ineligible'>;
export interface PromotionReceipt {
  id: string;
  source_id: string;
  candidate_id: string;
  digest: string;
  mode: 'create' | 'into';
  target_slug: string;
  state: 'pending' | 'committed' | 'undone' | 'invalidated';
  step: 'page' | 'moves' | 'done';
  plan: StoredPlan | Record<string, never>;
  page_request_id: string | null;
  move_request_id: string | null;
  page_revision: string | null;
  outcome: Record<string, unknown> | null;
  invalidated_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface PromoteReport {
  status: 'would_promote' | 'blocked' | 'promoted' | 'already_promoted';
  receipt_id: string | null;
  digest: string;
  source_id: string;
  candidate_id: string;
  mode: 'create' | 'into';
  target: string;
  page: 'created' | 'aliases_added' | 'unchanged' | null;
  moved: number[];
  ineligible: PromotePlan['ineligible'];
  resumed: boolean;
  plan?: PromotePlan;
}

export async function readReceipt(engine: BrainEngine, id: string, sourceId?: string): Promise<PromotionReceipt | null> {
  return engine.readPeoplePromotionReceipt({ id, sourceId }) as Promise<PromotionReceipt | null>;
}
/** The newest pending or committed receipt of a previewed digest. */
async function receiptForDigest(engine: BrainEngine, sourceId: string, digest: string): Promise<PromotionReceipt | null> {
  return engine.readPeoplePromotionReceipt({ sourceId, digest, activeOnly: true }) as Promise<PromotionReceipt | null>;
}

const refused = (reason: string, message: string, suggestion: string) =>
  opError('people_promote_refused', message, suggestion, { reason, docs: `${PEOPLE_DOCS}#promote` });

const stored = (r: PromotionReceipt): StoredPlan => {
  if (!('moves' in r.plan)) throw opError('people_undo_refused', `Receipt ${r.id} was cleared by a purge, so it no longer says what to change.`,
    'Nothing to do: the purged rows and pages are gone. Promote the candidate again if it is still listed.', { reason: 'purged', docs: `${PEOPLE_DOCS}#undo` });
  return r.plan as StoredPlan;
};

const frontmatterAliases = (fm: Record<string, unknown> | undefined) => Array.isArray(fm?.aliases) ? (fm!.aliases as unknown[]).filter((a): a is string => typeof a === 'string') : [];

const pageIsPrivate = (s: PageSnapshot) => String(s.page.frontmatter?.visibility ?? '').toLowerCase() === 'private';

/** Whether a page is still exactly as promote creates it: no body or tags, the plan's title, visibility and aliases, and this candidate's marker. */
const asCreated = (s: PageSnapshot, plan: StoredPlan) => !(s.page.compiled_truth ?? '').trim() && !(s.page.timeline ?? '').trim()
  && Number(s.page.body_bytes ?? 0) === 0 && !s.tags.length && s.page.title === plan.title
  && s.page.frontmatter?.[PROMOTED_FROM] === plan.candidate_id && JSON.stringify(frontmatterAliases(s.page.frontmatter)) === JSON.stringify(plan.aliases)
  && pageIsPrivate(s) === plan.target_private;

async function putPage(ctx: OperationContext, params: Record<string, unknown>, databaseOnly: boolean): Promise<void> {
  const { submitPageMutation } = await import('../persistence/page-mutations.ts');
  await submitPageMutation(ctx, { operation: 'put_page', params, ...(databaseOnly ? { databaseOnly: 'private_derived' as const } : {}) });
}

/**
 * GBEV-143: the alias write of --into and of its undo, at the snapshot's revision. Adding or removing an approved alias
 * authors nothing on the owner's page, so it never goes through put_page (an agent edit, which lowers the page, files a
 * `lower_page` proposal, re-adds tags as `added` and renders the structured timeline into the body). It takes the
 * owner's tier-keeping door instead (repair/label-write.ts): a managed brain publishes through the maintenance door with
 * keep_trust (database-only for a page private now, F1); any other brain, repo-less included, imports under the page lock
 * with the tier kept, and a page that is not private now and has a file in its source's checkout gets that file rewritten
 * in the same transaction, as put_page would. An import that leaves the page unchanged refuses instead of reporting the
 * aliases written. The page keeps its tier, body, structured timeline and tag sources.
 */
async function writeAliases(ctx: OperationContext, r: PromotionReceipt, plan: StoredPlan, snapshot: PageSnapshot, content: string, requestId: string,
  next: { changed: string; rerun: string }): Promise<void> {
  const { engine } = ctx;
  const revision = snapshot.revision;
  const privateNow = String(snapshot.page.frontmatter?.visibility ?? '').toLowerCase() === 'private';
  const door = await maintenancePreflight(engine, r.source_id);
  if (door) {
    await publishMaintenancePage(engine, door, plan.target, content, { expectedRevision: revision, requestId, keepTrust: true, file: !privateNow });
    return;
  }
  const changed = () => opError('preview_changed', `${plan.target} changed while its aliases were being written, so they were not written.`, next.changed, { docs: `${PEOPLE_DOCS}#promote` });
  const unwritable = (why: string) => opError('unavailable', `The page file of ${plan.target} cannot be written (${why}); nothing was changed.`,
    `Fix the checkout (gbrain sources status), then run ${next.rerun} again.`);
  const { ownerRepairFile } = await import('../trust/page-handlers.ts');
  const file = privateNow ? null : await ownerRepairFile(engine, r.source_id, plan.target);
  if (file && !file.ok) {
    if (file.reason === 'file_database_drift') throw changed();
    throw unwritable(file.reason);
  }
  const target = file?.ok ? file.target : null;
  const written = await importAtRevision(engine, { source_id: r.source_id, slug: plan.target }, revision, content, false, next.rerun, target ? async tx => {
    const { writePageThrough } = await import('../write-through.ts');
    const result = await writePageThrough(tx, plan.target, { sourceId: r.source_id, expectedFileBytes: target.expectedFileBytes });
    if (result.skipped === 'file_changed') throw changed();
    if (!result.written) throw unwritable(result.skipped ?? result.error ?? 'the write failed');
  } : undefined);
  if (written === null) throw changed();
  if (written === revision) throw opError('unavailable', `The alias change to ${plan.target} was not written: the import left the page unchanged.`, `Run ${next.rerun} again; if it repeats, report it with the gbrain version.`);
}

/** Step 1. Returns what happened to the page; a resumed run recognises the page or aliases it already wrote. */
async function publishPage(ctx: OperationContext, r: PromotionReceipt, plan: StoredPlan): Promise<PromoteReport['page']> {
  const { engine } = ctx;
  const snapshot = await engine.readPageSnapshot(plan.target, { sourceId: r.source_id });
  const requestId = stableRequestId(['people-promote-page-v1', r.id]);
  await engine.patchPeoplePromotionReceipt(r.id, { page_request_id: requestId });
  if (plan.mode === 'create') {
    const [row] = await engine.executeRaw<{ live: boolean; ours: boolean; private: boolean; tombstone: boolean }>(`SELECT p.deleted_at IS NULL AS live,
        COALESCE(p.frontmatter->>'${PROMOTED_FROM}', '') = $3 AS ours,
        COALESCE(lower(p.frontmatter->>'visibility') = 'private', false) AS private,
        (${UNDONE_TOMBSTONE_SQL}) AS tombstone
      FROM pages p WHERE p.source_id = $1 AND p.slug = $2`, [r.source_id, plan.target, plan.candidate_id, plan.target_private]);
    if (row?.live && row.ours) {
      if (row.private !== plan.target_private) {
        throw opError('preview_changed', `${plan.target} changed its visibility since it was created, so nothing was moved onto it.`,
          `Release this promote with gbrain people undo ${r.id}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
      }
      return 'created';
    }
    const tombstone = row?.tombstone ? await engine.readPageSnapshot(plan.target, { sourceId: r.source_id, includeDeleted: true }) : null;
    if (row && !(tombstone?.page.deleted_at && asCreated(tombstone, plan))) {
      throw refused('target_exists', `A page ${plan.target} was written in source ${r.source_id} after the preview.`,
        `Release this promote with gbrain people undo ${r.id}, then preview again.`);
    }
    const content = serializeMarkdown({ visibility: plan.target_private ? 'private' : 'world', ...(plan.aliases.length ? { aliases: plan.aliases } : {}), [PROMOTED_FROM]: plan.candidate_id },
      '', '', { type: plan.type as PageType, title: plan.title, tags: [] });
    await putPage(ctx, { slug: plan.target, content, source_id: r.source_id, request_id: requestId, ...(tombstone ? { expected_revision: tombstone.revision } : {}) }, plan.target_private);
    return 'created';
  }
  if (!snapshot || snapshot.page.deleted_at) throw refused('target_missing', `${plan.target} is no longer a live page.`, `Release this promote with gbrain people undo ${r.id}.`);
  if ((String(snapshot.page.frontmatter?.visibility ?? '').toLowerCase() === 'private') !== plan.target_private) {
    throw opError('preview_changed', `${plan.target} changed its visibility since the preview, so nothing was moved onto it.`,
      `Release this promote with gbrain people undo ${r.id}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
  }
  if (!plan.aliases.length) return 'unchanged';
  const existing = frontmatterAliases(snapshot.page.frontmatter);
  if (plan.aliases.every(a => existing.includes(a))) return 'aliases_added';
  if (snapshot.revision !== plan.target_revision) {
    throw opError('preview_changed', `${plan.target} changed since the preview, so no alias was added.`,
      `Release this promote with gbrain people undo ${r.id}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
  }
  assertInlineBody({ ...snapshot.page, slug: plan.target, source_id: r.source_id }, 'people promote');
  const page = snapshot.page;
  const content = serializeMarkdown({ ...page.frontmatter, aliases: [...existing, ...plan.aliases.filter(a => !existing.includes(a))] },
    page.compiled_truth ?? '', page.timeline ?? '', { type: page.type, title: page.title, tags: snapshot.tags });
  await writeAliases(ctx, r, plan, snapshot, content, requestId, { changed: `Release this promote with gbrain people undo ${r.id}, then preview again.`,
    rerun: `gbrain people promote ${r.candidate_id} --source ${r.source_id} --expect ${r.digest}` });
  return 'aliases_added';
}

/** Runs one move batch: one coordinator request on a managed brain (resumed by its stable id), else one transaction. */
async function runMoves(ctx: OperationContext, sourceId: string, batch: MoveBatch, attemptKey: string): Promise<MoveResult> {
  const { engine } = ctx;
  const authority = await maintenancePreflight(engine, sourceId);
  if (!authority) return maintenanceTransaction(engine, tx => applyMoves(tx, sourceId, batch));
  for (let attempt = 0; ; attempt++) {
    const requestId = stableRequestId(['people-move-v1', attemptKey, batch.direction, attempt]);
    const prior = await getWriteRequest(engine, authority.writer.principal, requestId);
    if (prior && isTerminal(prior) && prior.state !== 'committed') continue;
    if (batch.direction === 'promote') {
      await engine.patchPeoplePromotionReceipt(batch.receipt_id, { move_request_id: requestId });
    }
    let receipt: Record<string, unknown>;
    if (prior) {
      await authorizeStoredRequest(engine, prior);
      receipt = writeResponse(await waitForWrite(engine, prior, ctx.config));
    } else {
      receipt = await submitDatabaseMaintenanceIntent(engine, authority, PEOPLE_MOVE_ANCHOR,
        { kind: PEOPLE_MOVE_INTENT, expected_revision: null, ...batch }, requestId);
    }
    return { moved: (receipt.moved as number[] | undefined) ?? [], skipped: (receipt.skipped as MoveResult['skipped'] | undefined) ?? [] };
  }
}

async function settle(engine: BrainEngine, id: string, patch: { state?: PromotionReceipt['state']; step?: PromotionReceipt['step']; outcome?: Record<string, unknown>; page_revision?: string | null }): Promise<void> {
  await engine.patchPeoplePromotionReceipt(id, { ...patch, onlyValid: true });
}

/** Runs `fn` holding the receipt's lease, on the receipt as it is once the lease is held; a held lease refuses. */
async function leased<T>(engine: BrainEngine, id: string, fn: (r: PromotionReceipt) => Promise<T>): Promise<T> {
  const holder = randomBytes(8).toString('hex');
  const held = await engine.acquirePeoplePromotionLease(id, holder);
  if (!held) {
    throw opError('people_promote_busy', `Another gbrain people command is applying receipt ${id} right now; nothing was changed.`,
      'Wait for it to finish, then run the command again. A lease a crashed run left expires after 15 minutes.', { docs: `${PEOPLE_DOCS}#promote` });
  }
  try {
    return await fn((await readReceipt(engine, id))!);
  } finally {
    await engine.releasePeoplePromotionLease(id, holder);
  }
}

/** Fail-closed resume gate: enforces visibility_with_into, create-only --visibility, and explicit boolean target_private. */
function canResumePrior(prior: Pick<PromotionReceipt, 'mode' | 'plan'>, opts: PromoteOptions): boolean {
  if (opts.into !== undefined && opts.visibility !== undefined) return false;
  if (opts.into !== undefined && prior.mode !== 'into') return false;
  if (opts.visibility !== undefined) {
    return prior.mode === 'create'
      && 'target_private' in prior.plan
      && typeof prior.plan.target_private === 'boolean'
      && (opts.visibility === 'private') === prior.plan.target_private;
  }
  return true;
}

/** Terminal post-page errors on create:world that must roll back the newly created world page (never write_pending). */
function shouldRollbackWorldCreate(plan: StoredPlan, err: unknown): boolean {
  return plan.mode === 'create' && !plan.target_private
    && err instanceof OperationError
    && (err.code === 'people_promote_refused' || err.code === 'preview_changed');
}

/** Steps 1 and 2 from wherever the receipt stopped, holding its lease. */
function resume(ctx: OperationContext, receipt: PromotionReceipt, resumed: boolean, fileCfg?: GBrainConfig | null): Promise<PromoteReport> {
  return leased(ctx.engine, receipt.id, r => resumeLeased(ctx, r, resumed, fileCfg));
}

async function resumeLeased(ctx: OperationContext, r: PromotionReceipt, resumed: boolean, fileCfg?: GBrainConfig | null): Promise<PromoteReport> {
  const { engine } = ctx;
  if (r.state === 'undone' || r.state === 'invalidated') {
    throw opError('preview_changed', `Receipt ${r.id} was ${r.state === 'undone' ? 'undone' : 'cleared by a purge'} while this command waited; nothing was written.`,
      'Preview again with --dry-run and pass the new --expect.', { docs: `${PEOPLE_DOCS}#promote` });
  }
  const plan = stored(r);
  const report: PromoteReport = { status: 'promoted', receipt_id: r.id, digest: r.digest, source_id: r.source_id, candidate_id: r.candidate_id,
    mode: plan.mode, target: plan.target, page: null, moved: [], ineligible: plan.ineligible, resumed };
  if (r.state === 'committed') {
    return { ...report, status: 'already_promoted', page: (r.outcome?.page as PromoteReport['page']) ?? null, moved: (r.outcome?.moved as number[]) ?? [] };
  }
  if (typeof plan.target_private !== 'boolean') {
    throw opError('preview_changed', `Receipt ${r.id} does not record its target visibility, so it cannot be resumed safely.`,
      `Release this promote with gbrain people undo ${r.id}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
  }
  const startedAtPageStep = r.step === 'page';
  const resolvedCfg = fileCfg !== undefined ? fileCfg : ctx.config;
  const verifyBefore = async (what: string, beforePage: boolean) => {
    const moveIds = plan.moves.map(m => m.id);
    let moveFacts;
    if (plan.mode === 'create' && !plan.target_private) {
      const worldBlock = await worldCreateEligibilityBlock(engine, r.source_id, resolvedCfg);
      if (worldBlock) throw refused(worldBlock.reason, `Promote stopped before ${what}: ${worldBlock.message}`, `Release this promote with gbrain people undo ${r.id}.`);
      const allIds = [...new Set([...moveIds, ...plan.ineligible.map(i => i.id)])];
      const liveAll = await readCandidateFacts(engine, r.source_id, allIds);
      const pages = [...new Set([...plan.moves.map(m => m.page), ...liveAll.map(f => f.page)])];
      const ev = await worldPrivateEvidence(engine, r.source_id, pages, allIds);
      if (ev.nonWorldFactIds.length) {
        throw refused('world_requires_world_facts', `Promote stopped before ${what}: selected fact(s) ${ev.nonWorldFactIds.join(', ')} are no longer world.`,
          `Release this promote with gbrain people undo ${r.id}.`);
      }
      if (ev.privatePages.size) {
        throw refused('world_requires_world_facts', `Promote stopped before ${what}: conversation page(s) ${[...ev.privatePages].sort().join(', ')} are now private, restricted, or owner-only.`,
          `Release this promote with gbrain people undo ${r.id}.`);
      }
      if (ev.missingPages.size) {
        throw refused('world_requires_world_facts', `Promote stopped before ${what}: conversation page(s) ${[...ev.missingPages].sort().join(', ')} are missing.`,
          `Release this promote with gbrain people undo ${r.id}.`);
      }
      if (ev.ownerOnlyFactIds.length) {
        throw refused('world_requires_world_facts', `Promote stopped before ${what}: selected fact(s) ${ev.ownerOnlyFactIds.join(', ')} carry owner-only lineage.`,
          `Release this promote with gbrain people undo ${r.id}.`);
      }
      if (ev.missingFactIds.length) {
        throw opError('preview_changed', `Selected fact row(s) ${ev.missingFactIds.join(', ')} no longer exist since the preview, so nothing was moved.`,
          `Release this promote with gbrain people undo ${r.id}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
      }
      if (ev.deletedPages.size) {
        throw opError('preview_changed', `Conversation page(s) ${[...ev.deletedPages].sort().join(', ')} were deleted since the preview, so nothing was moved.`,
          `Release this promote with gbrain people undo ${r.id}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
      }
      if (startedAtPageStep) {
        const liveById = new Map(liveAll.map(f => [f.id, f]));
        for (const m of plan.moves) {
          const cur = liveById.get(m.id);
          if (!cur || cur.revision !== m.revision) {
            throw opError('preview_changed', `Fact row ${m.id} changed since the preview of this promote, so nothing was ${beforePage ? 'written' : 'moved'}.`,
              `Release this promote with gbrain people undo ${r.id}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
          }
        }
      }
      const moveIdSet = new Set(moveIds);
      moveFacts = liveAll.filter(f => moveIdSet.has(f.id));
    } else {
      moveFacts = await readCandidateFacts(engine, r.source_id, moveIds);
    }
    const widen = await readersWiden(engine, r.source_id, plan.target, plan.target_private, moveFacts);
    if (widen) throw refused('readers_widen', `Promote stopped before ${what}: ${widen}.`, `Release this promote with gbrain people undo ${r.id}.`);
  };
  await verifyBefore('writing anything', true);
  report.page = await publishPage(ctx, r, plan);
  if (plan.mode === 'create' && plan.held) {
    const answer = await resolveStrictEntityReference(engine, r.source_id, plan.key, { sameName: true });
    if (answer.slug === plan.target) {
      const fresh = (await readReceipt(engine, r.id)) ?? r;
      await undoLeased(ctx, fresh, { forceDeleteUnchanged: !plan.target_private });
      throw refused('target_adopts_held_key', `${plan.target} would answer for the held name, so the other person's rows would read as this page's; the page was removed again.`,
        'Pick a slug and a title whose slug differ from the held name, and no alias spelled like it.');
    }
  }
  const created = plan.mode === 'create' && r.page_revision === null ? await engine.readPageSnapshot(plan.target, { sourceId: r.source_id }) : null;
  const pageRevision = created && asCreated(created, plan) ? created.revision : r.page_revision;
  await settle(engine, r.id, { step: 'moves', ...(created && asCreated(created, plan) ? { page_revision: created.revision } : {}) });
  let moved: MoveResult;
  try {
    await verifyBefore('moving any row', false);
    moved = await runMoves(ctx, r.source_id, { receipt_id: r.id, target: plan.target, direction: 'promote', moves: plan.moves }, r.id);
  } catch (err) {
    if (shouldRollbackWorldCreate(plan, err)) {
      const fresh = (await readReceipt(engine, r.id)) ?? { ...r, step: 'moves' as const, page_revision: pageRevision };
      await undoLeased(ctx, fresh, { forceDeleteUnchanged: true });
    }
    throw err;
  }
  report.moved = moved.moved;
  await settle(engine, r.id, { state: 'committed', step: 'done', outcome: { page: report.page, moved: moved.moved, ineligible: plan.ineligible.length } });
  return report;
}

/** `gbrain people promote`: the dry run returns the plan and its digest; otherwise --expect must equal the digest. */
export async function promote(ctx: OperationContext, opts: PromoteOptions & { expect?: string; dryRun?: boolean }): Promise<PromoteReport> {
  assertPeopleOwner(ctx);
  const { engine } = ctx;
  const effectiveConfig = opts.config !== undefined ? opts.config : ctx.config;
  if (opts.expect && !opts.dryRun) {
    const prior = await receiptForDigest(engine, opts.sourceId, opts.expect);
    if (prior && canResumePrior(prior, opts)) return resume(ctx, prior, true, effectiveConfig);
  }
  const plan = await planPromote(engine, { ...opts, config: effectiveConfig });
  const summary: PromoteReport = { status: plan.blocked ? 'blocked' : 'would_promote', receipt_id: null, digest: plan.digest, source_id: plan.source_id,
    candidate_id: plan.candidate_id, mode: plan.mode, target: plan.target, page: null, moved: [], ineligible: plan.ineligible, resumed: false, plan };
  if (opts.dryRun) return summary;
  if (plan.blocked) throw refused(plan.blocked.reason, plan.blocked.message, plan.blocked.suggestion);
  if (!opts.expect) throw refused('expect_required', `Promote writes only a previewed plan; this one's digest is ${plan.digest}.`,
    'Review it with --dry-run, then run the same command with --expect <digest>.');
  if (opts.expect !== plan.digest) {
    throw opError('preview_changed', `The candidate, its rows or the options changed since the preview (digest ${opts.expect}, now ${plan.digest}); nothing was written.`,
      'Preview again with --dry-run and pass the new --expect.', { docs: `${PEOPLE_DOCS}#promote` });
  }
  const id = randomBytes(8).toString('hex');
  const keep: StoredPlan = { candidate_id: plan.candidate_id, key: plan.key, held: plan.held, mode: plan.mode, target: plan.target, target_revision: plan.target_revision,
    target_private: plan.target_private, title: plan.title, type: plan.type, aliases: plan.aliases, moves: plan.moves, ineligible: plan.ineligible };
  const claimed = await engine.insertPeoplePromotionReceipt({ id, source_id: plan.source_id, source_incarnation: plan.source_incarnation,
    candidate_id: plan.candidate_id, digest: plan.digest, mode: plan.mode, target_slug: plan.target, plan: keep as unknown as Record<string, unknown> });
  if (!claimed) {
    const busy = await engine.readPeoplePromotionReceipt({ sourceId: plan.source_id, candidateId: plan.candidate_id, pendingOnly: true });
    if (busy?.digest === plan.digest) {
      const busyFull = await readReceipt(engine, busy.id);
      if (busyFull && canResumePrior(busyFull, opts)) return resume(ctx, busyFull, true, effectiveConfig);
    }
    throw opError('people_promote_busy', `Another promote of candidate ${plan.candidate_id} is unsettled (receipt ${busy?.id ?? 'unknown'}); nothing was written.`,
      busy ? `Finish it with gbrain people promote ${plan.candidate_id} --expect ${busy.digest}, or release it with gbrain people undo ${busy.id}.` : 'Run the command again.',
      { docs: `${PEOPLE_DOCS}#promote` });
  }
  return resume(ctx, (await readReceipt(engine, id))!, false, effectiveConfig);
}

export interface UndoReport {
  status: 'undone' | 'already_undone';
  receipt_id: string;
  source_id: string;
  target: string;
  restored: number[];
  skipped: MoveResult['skipped'];
  page: 'deleted' | 'kept_changed' | 'kept_in_use' | 'aliases_removed' | 'unchanged' | 'absent';
}

/** `gbrain people undo <receipt>`: conditional, exact reversal of one promote (pending or committed). */
export async function undoPromote(ctx: OperationContext, receiptId: string, sourceId?: string): Promise<UndoReport> {
  assertPeopleOwner(ctx);
  const { engine } = ctx;
  const r = await readReceipt(engine, receiptId, sourceId);
  if (!r) throw opError('people_receipt_unknown', `No promote receipt ${receiptId}${sourceId ? ` in source ${sourceId}` : ''}.`,
    'Run gbrain people promote again to see its receipt id, or gbrain doctor --only people_promotions_pending for unsettled ones.', { docs: `${PEOPLE_DOCS}#undo` });
  return leased(engine, r.id, current => undoLeased(ctx, current));
}

/** A page or move request of the receipt still queued or running: it could land after an undo. */
async function outstandingRequest(engine: BrainEngine, r: PromotionReceipt): Promise<string | null> {
  const ids = [r.page_request_id, r.move_request_id].filter((id): id is string => !!id);
  if (!ids.length) return null;
  const [row] = await engine.executeRaw<{ request_id: string }>(`SELECT request_id::text AS request_id FROM persistence_requests
    WHERE request_id = ANY($1::uuid[]) AND state IN ('queued', 'deferred', 'running', 'recovering') LIMIT 1`, [ids]);
  return row?.request_id ?? null;
}

async function undoLeased(ctx: OperationContext, r: PromotionReceipt, opts: { forceDeleteUnchanged?: boolean } = {}): Promise<UndoReport> {
  const { engine } = ctx;
  if (r.state === 'invalidated') throw opError('people_undo_refused', `Receipt ${r.id} was invalidated by a purge (${r.invalidated_reason ?? 'purged'}), so it can no longer be undone.`,
    'Nothing to undo: what the purge removed is gone. Fix any remaining page by hand.', { reason: 'purged', docs: `${PEOPLE_DOCS}#undo` });
  const plan = stored(r);
  const base = { receipt_id: r.id, source_id: r.source_id, target: plan.target };
  if (r.state === 'undone') return { status: 'already_undone', ...base, restored: [], skipped: [], page: 'unchanged' };
  const pending = r.state === 'pending' ? await outstandingRequest(engine, r) : null;
  if (pending) {
    throw opError('people_undo_refused', `Receipt ${r.id} still has a write in progress (request ${pending}), which could land after an undo; nothing was changed.`,
      `Wait for it with gbrain write-request ${pending}, then run gbrain people undo ${r.id} again.`, { reason: 'write_pending', docs: `${PEOPLE_DOCS}#undo` });
  }
  const back = plan.moves.length ? await runMoves(ctx, r.source_id, { receipt_id: r.id, target: plan.target, direction: 'undo', moves: plan.moves }, `undo:${r.id}`)
    : { moved: [], skipped: [] };
  const snapshot = await engine.readPageSnapshot(plan.target, { sourceId: r.source_id });
  let page: UndoReport['page'] = snapshot && !snapshot.page.deleted_at ? 'unchanged' : 'absent';
  const requestId = stableRequestId(['people-undo-page-v1', r.id]);
  const { submitPageMutation } = await import('../persistence/page-mutations.ts');
  if (snapshot && !snapshot.page.deleted_at && plan.mode === 'create' && snapshot.page.frontmatter?.[PROMOTED_FROM] === plan.candidate_id) {
    const [inUse] = await engine.executeRaw(`SELECT 1 FROM facts WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL
        AND (valid_until IS NULL OR valid_until > now()) LIMIT 1`, [r.source_id, plan.target]);
    const unchanged = r.page_revision !== null ? snapshot.revision === r.page_revision : asCreated(snapshot, plan);
    if (!unchanged) page = 'kept_changed';
    else if (inUse && !opts.forceDeleteUnchanged) page = 'kept_in_use';
    else {
      await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: plan.target, source_id: r.source_id, expected_revision: snapshot.revision, request_id: requestId } });
      page = 'deleted';
    }
  } else if (snapshot && !snapshot.page.deleted_at && plan.mode === 'into' && plan.aliases.length) {
    const existing = frontmatterAliases(snapshot.page.frontmatter);
    if (plan.aliases.some(a => existing.includes(a))) {
      assertInlineBody({ ...snapshot.page, slug: plan.target, source_id: r.source_id }, 'people undo');
      const p = snapshot.page;
      const aliases = existing.filter(a => !plan.aliases.includes(a));
      const { aliases: _old, ...rest } = p.frontmatter ?? {};
      const content = serializeMarkdown({ ...rest, ...(aliases.length ? { aliases } : {}) }, p.compiled_truth ?? '', p.timeline ?? '', { type: p.type, title: p.title, tags: snapshot.tags });
      await writeAliases(ctx, r, plan, snapshot, content, requestId, { changed: `Run gbrain people undo ${r.id} again; it reads the page as it is now.`, rerun: `gbrain people undo ${r.id}` });
      page = 'aliases_removed';
    }
  }
  await settle(engine, r.id, { state: 'undone', outcome: { ...(r.outcome ?? {}), undo: { restored: back.moved, skipped: back.skipped, page } } });
  return { status: 'undone', ...base, restored: back.moved, skipped: back.skipped, page };
}

/** Receipts not settled: pending promotes (doctor people_promotions_pending). */
export async function pendingReceipts(engine: BrainEngine): Promise<Array<Pick<PromotionReceipt, 'id' | 'source_id' | 'candidate_id' | 'digest' | 'step' | 'updated_at'>>> {
  return (await engine.listPendingPeoplePromotions()) ?? [];
}

export const isWritePending = (e: unknown) => e instanceof OperationError && e.code === 'write_pending';
