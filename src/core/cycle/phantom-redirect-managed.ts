/**
 * Phantom redirect on a managed brain (#5280). The legacy handler edits the
 * canonical file, moves rows, soft-deletes the phantom and unlinks its file
 * outside coordination. Here the same lossless merge is two maintenance
 * requests through the coordinator:
 *
 *   1. `managed_maintenance_phantom_merge` on the canonical page publishes
 *      the canonical body with the phantom's fence rows appended and, in the
 *      same transaction, moves withdrawals, the phantom's fact rows (by id, to
 *      the row numbers written to the fence), its links and the rename alias.
 *   2. `managed_maintenance_phantom_delete` on the phantom soft-deletes it and
 *      removes its canonical file, moving any edge added since the merge.
 *
 * Both requests are keyed by their intents, so a retry after a crash between
 * them replays the merge and completes the delete.
 */
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { Page } from '../types.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { digest } from '../persistence/digest.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { parseFactsFence } from '../facts-fence.ts';
import { fenceRewriteWarnings } from '../fence-shared.ts';
import { serializePageToMarkdown, type ParseOpts } from '../markdown.ts';
import { logPhantomEvent } from '../facts/phantom-audit.ts';
import { COPY_WITHDRAWAL_SUBJECT_SQL } from '../facts/withdrawal-schema.ts';
import { withHeldFactsFence } from '../facts/unfenced-facts.ts';
import { recordRenameAlias } from '../page-state/rename-alias.ts';
import { noteBelief } from '../belief/ledger.ts';
import { hashFile } from '../persistence/large-file.ts';
import { fileNotUtf8, fileNotUtf8Refusal } from '../file-encoding.ts';
import { prepareFileTarget, preparePageMutation } from '../persistence/page-prepare.ts';
import { CANONICAL_FILE_MISSING } from '../persistence/publication-failure.ts';
import { writeFailureDiagnostic } from '../persistence/verb-errors.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { maintenancePreflight, submitMaintenanceIntent, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { loadActivePackForEngine } from '../schema-pack/engine-resolution.ts';
import { lockPhantomPageRow, movePhantomWithdrawals, recordPhantomRedirectTombstone } from '../engine-sql/phantom-residue.ts';
import { inspectRegularFile, mergePhantomFenceRows, mergePhantomLinks, movePhantomFacts, pathsReferToSameFile, phantomHasResidue, type RedirectResult } from './phantom-redirect.ts';

async function loadOptionalActivePack(engine: BrainEngine, sourceId: string, remote: boolean): Promise<ParseOpts['activePack']> {
  try {
    return (await loadActivePackForEngine(engine, { remote, sourceId })).manifest;
  } catch (err) { // silent-read-ok: optional custom schema pack fallback matching page-prepare.ts; prepareFileTarget validates with default parsing
    rethrowCapabilityRefusal(err);
    return undefined;
  }
}

const PHANTOM_FILE_DRIFT_ORIGINS = new Set<string>([
  CANONICAL_FILE_MISSING,
  'file_database_drift',
  'file_not_utf8',
  'raw_file_changed',
  'unsafe_file_target',
  'path_escapes_source_root',
  'refusal_breaker',
  'pending_import',
  'sync_held',
  'uncommitted_local_edit',
  'canonical_path_occupied',
  'pinned_git_worktree_conflict',
  'sync_lag_file_ahead',
  'true_divergence',
]);

const NATIVE_TARGET_UNSAFE_MESSAGE = 'The canonical file target has no unambiguous native identity.';
const MAX_PHANTOM_MAINTENANCE_ATTEMPTS = 64;

function phantomRequestId(
  authority: MaintenanceAuthority,
  slug: string,
  intent: Record<string, unknown>,
  attempt: number,
): string {
  const key = digest({ authority: authority.writer, slug, intent, ...(attempt ? { attempt } : {}) });
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

async function nextPhantomRequestId(
  engine: BrainEngine,
  authority: MaintenanceAuthority,
  slug: string,
  intent: Record<string, unknown>,
): Promise<string> {
  for (let attempt = 0; attempt < MAX_PHANTOM_MAINTENANCE_ATTEMPTS; attempt++) {
    const requestId = phantomRequestId(authority, slug, intent, attempt);
    const prior = await getWriteRequest(engine, authority.writer.principal, requestId);
    if (!prior || prior.state === 'committed' || !isTerminal(prior)) return requestId;
  }
  return phantomRequestId(authority, slug, intent, MAX_PHANTOM_MAINTENANCE_ATTEMPTS);
}

function isPhantomFileDriftRefusal(err: unknown): err is OperationError {
  if (!(err instanceof OperationError) || err.code !== 'source_changed') return false;
  if (err.message === NATIVE_TARGET_UNSAFE_MESSAGE) return true;
  const origin = (err.writeRequest as { write_error_detail?: { origin?: unknown } } | undefined)?.write_error_detail?.origin;
  const diagnosed = writeFailureDiagnostic(err.code, err.message).reason;
  return [err.detail, err.reason, origin, diagnosed].some(
    (tag): tag is string => typeof tag === 'string' && PHANTOM_FILE_DRIFT_ORIGINS.has(tag),
  );
}

/** The file of one side of a redirect. The redirect moves the stored text and deletes the phantom's file, so a file whose bytes that text lost (#11623) refuses. */
async function verifyManagedPhantomFileTarget(
  engine: BrainEngine,
  target: Pick<WriteRequest, 'source_id' | 'worktree_id'> & Partial<Pick<WriteRequest, 'source_incarnation'>>,
  phantomSlug: string,
  phantom: PageSnapshot,
  activePack?: ParseOpts['activePack'],
  remote = false,
): Promise<PreparedMutation['file']> {
  const file = await prepareFileTarget(
    engine,
    {
      source_id: target.source_id,
      worktree_id: target.worktree_id,
      slug: phantomSlug,
      source_incarnation: target.source_incarnation,
    },
    phantom,
    null,
    undefined,
    { activePack, remote },
  );
  if (file && fileNotUtf8(file.path)) throw fileNotUtf8Refusal(phantomSlug, target.source_id);
  return file;
}

function reverifyManagedPhantomFile(
  phantomFile: PreparedMutation['file'],
  sourceId: string,
  phantomSlug: string,
): void {
  if (!phantomFile) return;
  if (!isWriteTargetContained(phantomFile.path, phantomFile.root)) {
    throw opError(
      'source_changed',
      'The canonical file target is outside its registered source.',
      `Nothing was written for ${phantomSlug} in '${sourceId}': the resolved file path escaped its source worktree root.`,
      { detail: 'unsafe_file_target' },
    );
  }
  const kind = inspectRegularFile(phantomFile.path);
  if (kind === 'not_regular') {
    throw opError(
      'source_changed',
      'The canonical file contains an uncoordinated local edit.',
      `Nothing was written for ${phantomSlug} in '${sourceId}': the target on disk is no longer a regular file. Inspect the worktree and retry with a new request_id.`,
      { detail: 'file_database_drift' },
    );
  }
  let currentHash: string | null = null;
  if (kind === 'regular') {
    try {
      currentHash = hashFile(phantomFile.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  if (phantomFile.expectedBeforeHash === undefined) return;
  const driftError = () => opError(
    'source_changed',
    'The canonical file contains an uncoordinated local edit.',
    `On the brain host, run gbrain sources reconcile ${sourceId} ${phantomSlug} --brain <brain id, host by default> --preview, review and apply the resolved preview, then retry this write with a new request_id. Neither copy was overwritten.`,
    {
      detail: 'file_database_drift',
      fix: readFix(
        `Previews how page ${phantomSlug}'s canonical file and database copy reconcile; a preview never changes canonical content.`,
        { argv: ['gbrain', 'sources', 'reconcile', sourceId, phantomSlug, '--brain', 'host', '--preview'] },
      ),
    },
  );
  if (phantomFile.expectedBeforeHash === null) {
    if (currentHash !== null) throw driftError();
    return;
  }
  if (currentHash === null) {
    throw opError(
      'source_changed',
      'The canonical file was removed outside coordinated publication.',
      `Import the local deletion or recover the canonical file before editing this page. To narrow who reads it without restoring its file, add a page rule: gbrain access rule add --slug ${phantomSlug} --readers <member> --source ${sourceId} (it previews; --yes applies).`,
      { detail: CANONICAL_FILE_MISSING },
    );
  }
  if (currentHash !== phantomFile.expectedBeforeHash) {
    throw driftError();
  }
}

export async function redirectManagedPhantom(engine: BrainEngine, page: Page, canonical: string, sourceId: string): Promise<RedirectResult> {
  const authority = (await maintenancePreflight(engine, sourceId))!;
  const drift = (reason: string): RedirectResult => {
    logPhantomEvent({ phantom_slug: page.slug, outcome: 'drift', source_id: sourceId, reason });
    return { outcome: 'drift', canonical };
  };
  const target = await engine.readPageSnapshot(canonical, { sourceId });
  if (!target) return drift('canonical page unavailable on a managed brain');
  const phantom = await engine.readPageSnapshot(page.slug, { sourceId });
  // Eligibility, merge and delete all bind to this one snapshot revision.
  if (!phantom || phantom.page.id !== page.id || phantom.page.compiled_truth !== page.compiled_truth
    || await phantomHasResidue(engine, phantom.page)) return drift('phantom page changed');

  const [dbMax] = await engine.executeRaw<{ n: number | string | null }>(
    'SELECT MAX(row_num) AS n FROM facts WHERE source_id = $1 AND source_markdown_slug = $2', [sourceId, canonical]);
  // #6385 R12: a fence that parses with warnings would lose its skipped rows, the phantom's with the deleted page and the canonical's in the re-render.
  const phantomFence = parseFactsFence(page.compiled_truth ?? '');
  if (fenceRewriteWarnings(phantomFence).length > 0) return drift('phantom facts fence does not parse cleanly');
  if (fenceRewriteWarnings(parseFactsFence(target.page.compiled_truth)).length > 0) return drift('canonical facts fence does not parse cleanly');
  if (authority.binding) {
    const activePack = await loadOptionalActivePack(engine, sourceId, authority.writer.remote);
    const bindingTarget = {
      source_id: sourceId,
      worktree_id: authority.binding.worktree_id,
      source_incarnation: authority.writer.sourceIncarnation,
    };
    try {
      const phantomFile = await verifyManagedPhantomFileTarget(
        engine,
        bindingTarget,
        page.slug,
        phantom,
        activePack,
        authority.writer.remote,
      );
      const canonicalFile = await verifyManagedPhantomFileTarget(
        engine,
        bindingTarget,
        canonical,
        target,
        activePack,
        authority.writer.remote,
      );
      if (phantomFile && canonicalFile && pathsReferToSameFile(phantomFile.path, canonicalFile.path)) {
        return drift('phantom file path resolves to canonical file');
      }
    } catch (err) {
      if (isPhantomFileDriftRefusal(err)) return drift(err.message);
      throw err;
    }
  }
  const canonicalBody = (await withHeldFactsFence(engine, sourceId, canonical, { compiled_truth: target.page.compiled_truth, timeline: target.page.timeline })).compiled_truth;
  const merged = mergePhantomFenceRows(canonicalBody, phantomFence.facts, Number(dbMax?.n ?? 0));
  if (merged.body !== null && parseFactsFence(merged.body).warnings.length > 0) return drift('rendered fence failed re-parse');
  const mergeIntent = {
    kind: 'managed_maintenance_phantom_merge', expected_revision: target.revision,
    content: serializePageToMarkdown({ ...target.page, compiled_truth: merged.body ?? target.page.compiled_truth }, target.tags),
    phantom_slug: page.slug, phantom_page_id: page.id, phantom_revision: phantom.revision, row_map: [...merged.renumber],
  };
  const mergeRequestId = await nextPhantomRequestId(engine, authority, canonical, mergeIntent);
  let outcome: Record<string, unknown>;
  try {
    outcome = await submitMaintenanceIntent(engine, authority, canonical, mergeIntent, mergeRequestId);
  } catch (err) {
    if (isPhantomFileDriftRefusal(err)) return drift(err.message);
    if (err instanceof OperationError && err.code === 'revision_conflict') {
      return drift('phantom or canonical changed during managed merge');
    }
    throw err;
  }

  // The delete is bound to the revision that was merged: an edit committed
  // since then never reached the canonical page, so the next run remerges it.
  const current = await engine.readPageSnapshot(page.slug, { sourceId });
  if (current?.page.id === page.id) {
    if (current.revision !== phantom.revision) return drift('phantom page edited after its merge; delete deferred to the next run');
    if (await phantomHasResidue(engine, current.page)) return drift('phantom page gained unmoved data after its merge; delete deferred to the next run');
    const deleteIntent = {
      kind: 'managed_maintenance_phantom_delete',
      expected_revision: phantom.revision,
      canonical_slug: canonical,
    };
    const deleteRequestId = await nextPhantomRequestId(engine, authority, page.slug, deleteIntent);
    try {
      await submitMaintenanceIntent(engine, authority, page.slug, deleteIntent, deleteRequestId);
    } catch (err) {
      if (isPhantomFileDriftRefusal(err)) return drift(err.message);
      if (err instanceof OperationError && err.code === 'revision_conflict') {
        return drift('phantom page changed or gained unmoved data during managed delete');
      }
      throw err;
    }
  }
  logPhantomEvent({ phantom_slug: page.slug, canonical_slug: canonical, outcome: 'redirected',
    fact_count: Number(outcome.facts_moved ?? 0), source_id: sourceId });
  return { outcome: 'redirected', canonical };
}

/** Preparer for `managed_maintenance_phantom_merge`: the canonical page publication plus the phantom's row moves. */
export async function preparePhantomMerge(engine: BrainEngine, row: WriteRequest, config: GBrainConfig): Promise<PreparedMutation> {
  const p = row.intent!;
  const phantomSlug = String(p.phantom_slug);
  const phantomId = Number(p.phantom_page_id);
  const rowMap = new Map((p.row_map as Array<[number, number]>).map(([from, to]) => [Number(from), Number(to)]));
  const phantomUnchanged = async (db: BrainEngine, lock: boolean) => {
    if (lock && !await lockPhantomPageRow(db, phantomId, row.source_id)) {
      throw opError('revision_conflict', 'The phantom page changed before its redirect.',
        `Phantom page ${phantomSlug} in source ${row.source_id} changed before request ${row.request_id} could redirect it, so nothing was merged. Review the page; the next cycle re-evaluates it.`,
        { fix: readFix(`Shows page ${phantomSlug} as it is now, read-only.`, { argv: ['gbrain', 'get', '--source', row.source_id, '--', phantomSlug] }) });
    }
    const phantom = await db.readPageSnapshot(phantomSlug, { sourceId: row.source_id });
    if (!phantom || phantom.page.id !== phantomId || phantom.revision !== p.phantom_revision || await phantomHasResidue(db, phantom.page)) {
      throw opError('revision_conflict', 'The phantom page changed before its redirect.',
        `Phantom page ${phantomSlug} in source ${row.source_id} changed before request ${row.request_id} could redirect it, so nothing was merged. Review the page; the next cycle re-evaluates it.`,
        { fix: readFix(`Shows page ${phantomSlug} as it is now, read-only.`, { argv: ['gbrain', 'get', '--source', row.source_id, '--', phantomSlug] }) });
    }
    return phantom;
  };
  const phantom = await phantomUnchanged(engine, false);
  const activePack = await loadOptionalActivePack(engine, row.source_id, row.authority.remote);
  const phantomFile = await verifyManagedPhantomFileTarget(engine, row, phantomSlug, phantom, activePack, row.authority.remote);
  const page = await preparePageMutation(engine, row, config);
  const canonicalSnap = !page.file && row.worktree_id ? await engine.readPageSnapshot(row.slug, { sourceId: row.source_id }) : null;
  const canonicalFile = page.file ?? (canonicalSnap
    ? await verifyManagedPhantomFileTarget(engine, row, row.slug, canonicalSnap, activePack, row.authority.remote)
    : undefined);
  if (phantomFile && canonicalFile && pathsReferToSameFile(phantomFile.path, canonicalFile.path)) {
    throw opError(
      'source_changed',
      'The canonical file contains an uncoordinated local edit.',
      `Nothing was written for ${phantomSlug} in '${row.source_id}': the phantom page resolves to the same checkout file as canonical page ${row.slug}.`,
      { detail: 'file_database_drift' },
    );
  }
  return { ...page, additionalPageKeys: [...(page.additionalPageKeys ?? []), { sourceId: row.source_id, slug: phantomSlug }],
    validate: async tx => {
      await page.validate?.(tx);
      await phantomUnchanged(tx, true);
      reverifyManagedPhantomFile(phantomFile, row.source_id, phantomSlug);
    },
    apply: async tx => {
      // Copy withdrawals onto canonical without removing phantomSlug yet so a
      // post-merge residue abort that leaves the phantom live never resurrects
      // forgotten claims on the phantom; preparePhantomDelete moves/cleans them.
      await tx.executeRaw(COPY_WITHDRAWAL_SUBJECT_SQL, [row.source_id, phantomSlug, row.slug]);
      const phantomLinks = await tx.executeRaw<{ id: number }>('SELECT id FROM links WHERE from_page_id = $1 AND origin_page_id IS NULL', [phantomId]);
      const phantomFacts = await tx.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL', [row.source_id, phantomSlug]);
      const moved = await movePhantomFacts(tx, row.source_id, phantomSlug, row.slug, rowMap, phantomId, Number(row.page_id));
      const outcome = await page.apply(tx);
      await mergePhantomLinks(tx, phantomId, Number(row.page_id));
      // W1 #6783 §3: a merge is not a rename; each assertion that moved to the canonical page is one *.transferred from the phantom's lifetime.
      const movedFacts = await tx.executeRaw<{ id: number }>('SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND source_markdown_slug = $2 AND expired_at IS NULL',
        [phantomFacts.map(f => Number(f.id)), row.slug]);
      const movedLinks = await tx.executeRaw<{ id: number }>('SELECT id FROM links WHERE id = ANY($1::int[]) AND from_page_id = $2', [phantomLinks.map(l => Number(l.id)), Number(row.page_id)]);
      noteBelief({ kind: 'transferred', fromSlug: phantomSlug, table: 'facts', ids: movedFacts.map(f => Number(f.id)) });
      noteBelief({ kind: 'transferred', fromSlug: phantomSlug, table: 'links', ids: movedLinks.map(l => Number(l.id)) });
      return { ...outcome, facts_moved: moved };
    } };
}

/**
 * Preparer for `managed_maintenance_phantom_delete`: the phantom's soft delete
 * and file removal, holding the canonical key too. Edges added to the phantom
 * after the merge (they advance no revision) move in the same transaction;
 * any unmoved data (attachments, raw_data, timeline entries, takes, tags,
 * entity identities, aliases, open loops, holds, etc.) added since then defers
 * the delete. Inside validate(tx), lockPhantomPageRow takes FOR UPDATE as a
 * separate statement before phantomHasUnmovedRows so PostgreSQL READ COMMITTED
 * waits for concurrent FOR SHARE / FOR KEY SHARE writers and reads a fresh
 * MVCC snapshot.
 */
export async function preparePhantomDelete(engine: BrainEngine, row: WriteRequest, config: GBrainConfig): Promise<PreparedMutation> {
  const canonicalSlug = String(row.intent!.canonical_slug);
  const noResidue = async (db: BrainEngine, lock: boolean) => {
    const pageId = Number(row.page_id);
    if (lock && !await lockPhantomPageRow(db, pageId, row.source_id)) {
      throw opError('revision_conflict', 'The phantom page changed after its merge.',
        `Phantom page ${row.slug} in source ${row.source_id} changed before request ${row.request_id} could delete it, so nothing was deleted. Review the page; the next cycle re-evaluates it.`,
        { fix: readFix(`Shows page ${row.slug} as it is now, read-only.`, { argv: ['gbrain', 'get', '--source', row.source_id, '--', row.slug] }) });
    }
    const current = await db.readPageSnapshot(row.slug, { sourceId: row.source_id });
    if (!current || current.page.id !== pageId || await phantomHasResidue(db, current.page)) {
      throw opError('revision_conflict', 'The phantom gained unmoved data after its merge.',
        `Phantom page ${row.slug} in source ${row.source_id} gained unmoved data after its merge, so request ${row.request_id} did not delete it. Review the page; the next cycle re-evaluates it.`,
        { fix: readFix(`Shows page ${row.slug} as it is now, read-only.`, { argv: ['gbrain', 'get', '--source', row.source_id, '--', row.slug] }) });
    }
  };
  await noResidue(engine, false);
  const page = await preparePageMutation(engine, { ...row, operation: 'delete_page' }, config);
  if (page.file && fileNotUtf8(page.file.path)) throw fileNotUtf8Refusal(row.slug, row.source_id);
  return { ...page, additionalPageKeys: [...(page.additionalPageKeys ?? []), { sourceId: row.source_id, slug: canonicalSlug }],
    validate: async tx => { await page.validate?.(tx); await noResidue(tx, true); },
    apply: async tx => {
      const canonical = await tx.readPageSnapshot(canonicalSlug, { sourceId: row.source_id });
      if (!canonical) {
        throw opError('page_not_found', 'The redirect target disappeared before the phantom delete.',
          `Canonical page ${canonicalSlug} in source ${row.source_id} was deleted before request ${row.request_id} could redirect phantom ${row.slug} to it, so the transaction rolled back and the phantom stays. No manual step is needed; the next cycle re-evaluates it.`);
      }
      await mergePhantomLinks(tx, Number(row.page_id), canonical.page.id);
      const outcome = await page.apply(tx);
      await recordPhantomRedirectTombstone(tx, Number(row.page_id), row.source_id, row.slug);
      await movePhantomWithdrawals(tx, row.source_id, row.slug, canonicalSlug);
      await recordRenameAlias(tx, row.source_id, row.slug, canonicalSlug);
      return outcome;
    } };
}
