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
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { Page } from '../types.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { parseFactsFence } from '../facts-fence.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { logPhantomEvent } from '../facts/phantom-audit.ts';
import { COPY_WITHDRAWAL_SUBJECT_SQL } from '../facts/withdrawal-schema.ts';
import { withHeldFactsFence } from '../facts/unfenced-facts.ts';
import { recordRenameAlias } from '../page-state/rename-alias.ts';
import { noteBelief } from '../belief/ledger.ts';
import { preparePageMutation } from '../persistence/page-prepare.ts';
import { maintenancePreflight, submitMaintenanceIntent } from '../persistence/prepared-maintenance.ts';
import { lockPhantomPageRow, movePhantomWithdrawals } from '../engine-sql/phantom-residue.ts';
import { mergePhantomFenceRows, mergePhantomLinks, movePhantomFacts, phantomHasResidue, type RedirectResult } from './phantom-redirect.ts';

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
  if (phantomFence.warnings.length > 0) return drift('phantom facts fence does not parse cleanly');
  if (parseFactsFence(target.page.compiled_truth).warnings.length > 0) return drift('canonical facts fence does not parse cleanly');
  const canonicalBody = (await withHeldFactsFence(engine, sourceId, canonical, { compiled_truth: target.page.compiled_truth, timeline: target.page.timeline })).compiled_truth;
  const merged = mergePhantomFenceRows(canonicalBody, phantomFence.facts, Number(dbMax?.n ?? 0));
  if (merged.body !== null && parseFactsFence(merged.body).warnings.length > 0) return drift('rendered fence failed re-parse');
  const mergeIntent = {
    kind: 'managed_maintenance_phantom_merge', expected_revision: target.revision,
    content: serializePageToMarkdown({ ...target.page, compiled_truth: merged.body ?? target.page.compiled_truth }, target.tags),
    phantom_slug: page.slug, phantom_page_id: page.id, phantom_revision: phantom.revision, row_map: [...merged.renumber],
  };
  const submitOrDrift = async (slug: string, intent: Record<string, unknown> & { kind: string; expected_revision: string | null }, checkClean: () => Promise<boolean>) => {
    try {
      return await submitMaintenanceIntent(engine, authority, slug, intent);
    } catch (err) {
      if (!(err instanceof OperationError) || err.code !== 'revision_conflict') throw err;
      // A prior transient non-revision-advancing residue race leaves a deterministic conflict receipt;
      // if the page is clean and its revision still matches now, retry once with a fresh request id.
      if (!await checkClean()) return null;
      try {
        return await submitMaintenanceIntent(engine, authority, slug, intent, randomUUID());
      } catch (retryErr) {
        if (retryErr instanceof OperationError && retryErr.code === 'revision_conflict') return null;
        throw retryErr;
      }
    }
  };
  const outcome = await submitOrDrift(canonical, mergeIntent, async () => {
    const [curTarget, curPhantom] = await Promise.all([
      engine.readPageSnapshot(canonical, { sourceId }),
      engine.readPageSnapshot(page.slug, { sourceId }),
    ]);
    return Boolean(curTarget && curTarget.revision === target.revision && curPhantom && curPhantom.page.id === page.id
      && curPhantom.revision === phantom.revision && !await phantomHasResidue(engine, curPhantom.page));
  });
  if (!outcome) return drift('phantom or canonical changed during managed merge');

  // The delete is bound to the revision that was merged: an edit committed
  // since then never reached the canonical page, so the next run remerges it.
  const current = await engine.readPageSnapshot(page.slug, { sourceId });
  if (current?.page.id === page.id) {
    if (current.revision !== phantom.revision) return drift('phantom page edited after its merge; delete deferred to the next run');
    if (await phantomHasResidue(engine, current.page)) return drift('phantom page gained unmoved data after its merge; delete deferred to the next run');
    const deleted = await submitOrDrift(page.slug, { kind: 'managed_maintenance_phantom_delete',
      expected_revision: phantom.revision, canonical_slug: canonical }, async () => {
      const curPhantom = await engine.readPageSnapshot(page.slug, { sourceId });
      return Boolean(curPhantom && curPhantom.page.id === page.id && curPhantom.revision === phantom.revision
        && !await phantomHasResidue(engine, curPhantom.page));
    });
    if (!deleted) return drift('phantom page changed or gained unmoved data during managed delete');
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
  };
  await phantomUnchanged(engine, false);
  const page = await preparePageMutation(engine, row, config);
  return { ...page, additionalPageKeys: [...(page.additionalPageKeys ?? []), { sourceId: row.source_id, slug: phantomSlug }],
    validate: async tx => { await page.validate?.(tx); await phantomUnchanged(tx, true); },
    apply: async tx => {
      // Copy withdrawals onto canonical without removing phantomSlug yet so a
      // post-merge residue abort that leaves the phantom live never resurrects
      // forgotten claims on the phantom; preparePhantomDelete moves/cleans them.
      await tx.executeRaw(COPY_WITHDRAWAL_SUBJECT_SQL, [row.source_id, phantomSlug, row.slug]);
      const phantomLinks = await tx.executeRaw<{ id: number }>('SELECT id FROM links WHERE from_page_id = $1 AND origin_page_id IS NULL', [phantomId]);
      const phantomFacts = await tx.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL', [row.source_id, phantomSlug]);
      const moved = await movePhantomFacts(tx, row.source_id, phantomSlug, row.slug, rowMap);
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
      await movePhantomWithdrawals(tx, row.source_id, row.slug, canonicalSlug);
      await recordRenameAlias(tx, row.source_id, row.slug, canonicalSlug);
      return outcome;
    } };
}
