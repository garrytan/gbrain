/**
 * `gbrain repair hidden-derived-pages` (#13501): preview-first recovery for
 * standalone pages (dream patterns, entity pages, saved answers, notes) wrongly
 * hidden by an input-purge cascade, or already restored via `gbrain restore`
 * with a stale `needs_rederive` mark still hiding them from reads/search.
 *
 * Preview prints exact counts (restorable, own facts restorable, explicit-purge
 * held, synthesized concepts, restatements) and saves a preview hash;
 * `--apply --expect <hash>` restores exactly the previewed set, rechecking each
 * page under its lock and never resurfacing content matching explicit
 * `page_purges` or `fact_purges` tombstones.
 */
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { opError, OperationError, type OperationContext } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { preparePageMutation } from '../persistence/page-prepare.ts';
import { maintenancePreflight, submitMaintenanceIntent } from '../persistence/prepared-maintenance.ts';
import { clearApprovedSet, loadApprovedSet, previewChangedError, previewHash, saveApprovedSet } from '../persistence/preview-approval.ts';
import { hydrateHeldDerivedPage } from '../engine-sql/derived-purge-filter.ts';
import {
  clearHiddenDerivedPageMarks,
  listSourceIncarnations,
  scanHiddenDerivedPages,
  type RestorableHiddenDerivedPage,
} from '../engine-sql/hidden-derived-pages.ts';
import { afterCursor, repairRequestId, type RepairHandler, type RepairItem, type RepairItemOutcome, type RepairPlan, type RepairScope } from './core.ts';

export const HIDDEN_DERIVED_PAGES_INTENT = 'managed_maintenance_restore_hidden_derived_page';

interface HiddenDerivedItem extends RepairItem {
  page: RestorableHiddenDerivedPage;
  hash: string;
  last: boolean;
}

interface ApprovedHiddenDerivedPage extends RestorableHiddenDerivedPage {
  selection: string[];
  selection_slugs: string[];
}

function normalizeSelectedSlugs(slugs: readonly string[] | undefined): string[] {
  if (!slugs?.length) return [];
  return [...new Set(slugs.map(s => s.trim()).filter(Boolean))].sort();
}

function sameHiddenPage(live: RestorableHiddenDerivedPage | undefined, approved: RestorableHiddenDerivedPage): boolean {
  return !!live && ([
    'id', 'source_id', 'incarnation', 'slug', 'type', 'revision', 'deleted_at', 'marked_at', 'mark_reason', 'mark_request_id',
  ] as const).every(field => live[field] === approved[field])
    && Boolean(live.explicit_purge_override) === Boolean(approved.explicit_purge_override)
    && JSON.stringify(live.own_fact_ids) === JSON.stringify(approved.own_fact_ids);
}

function previewCommand(scope: RepairScope, slugs: readonly string[] = []): string {
  const srcPart = scope.source_ids.length === 1 ? ` --source ${scope.source_ids[0]}` : '';
  const slugPart = slugs.map(s => ` --slug ${s}`).join('');
  return `gbrain repair hidden-derived-pages${srcPart}${slugPart}`;
}

function item(page: RestorableHiddenDerivedPage, hash: string, last: boolean): HiddenDerivedItem {
  return { cursor: { phase: 1, id: page.id }, source_id: page.source_id, slug: page.slug, chars: 0, action: 'restore', page, hash, last };
}

async function hashParts(engine: BrainEngine, scope: RepairScope, pages: RestorableHiddenDerivedPage[], slugs: readonly string[] = []) {
  const sources = await listSourceIncarnations(engine, scope.source_ids);
  return {
    kind: 'hidden-derived-pages-v1',
    brain_id: scope.brain_id,
    sources,
    selection: { source_ids: scope.source_ids, ...(slugs.length ? { slugs } : {}) },
    pages,
  };
}

export const hiddenDerivedPagesRepair: RepairHandler = {
  kind: 'hidden-derived-pages',
  embeds: true,
  outcomeItemsLimit: 1000,
  render(details) {
    const held = Array.isArray(details.explicit_purge_held_pages)
      ? details.explicit_purge_held_pages as Array<{
        source_id: string;
        slug: string;
        type: string;
        mark_reason: string;
        delete_preview_command: string;
        restore_preview_command: string;
      }>
      : [];
    if (!held.length) return [];
    const lines = [
      `  explicit_purge_held (${held.length}, read-only; NOT included in bulk --apply):`,
    ];
    for (const page of held) {
      lines.push(`    ${page.source_id}:${page.slug} (type=${page.type}, mark=${page.mark_reason})`);
      lines.push(`      delete preview:  ${page.delete_preview_command}`);
      lines.push(`      restore preview: ${page.restore_preview_command}`);
    }
    return lines;
  },
  async plan(engine, scope, after, opts): Promise<RepairPlan> {
    const selectedSlugs = normalizeSelectedSlugs(opts?.slugs);
    const command = previewCommand(scope, selectedSlugs);
    if (!opts?.apply) {
      const scan = await scanHiddenDerivedPages(engine, scope.source_ids, undefined, selectedSlugs.length ? selectedSlugs : undefined);
      const hash = previewHash(await hashParts(engine, scope, scan.restorable, selectedSlugs));
      if (scan.restorable.length) {
        await saveApprovedSet<ApprovedHiddenDerivedPage>(
          engine,
          { command: 'hidden-derived-pages', hash },
          scan.restorable.map(page => ({ ...page, selection: scope.source_ids, selection_slugs: selectedSlugs })),
        );
      }
      const ownFactsRestorable = scan.restorable.reduce((sum, p) => sum + p.own_facts_restorable, 0);
      const inactiveTakesKept = scan.restorable.reduce((sum, p) => sum + p.inactive_takes_kept, 0);
      const explicitOverrides = scan.restorable.filter(p => p.explicit_purge_override).length;
      return {
        ...(explicitOverrides > 0
          ? {
            warnings: [
              `${explicitOverrides} explicitly selected page(s) were hidden by an explicit privacy purge and may still hold purged text. Review carefully before running ${command} --apply --expect ${hash} (or delete permanently with gbrain delete <slug> --purge --dry-run first).`,
            ],
          }
          : {}),
        items: scan.restorable.map((page, index) => item(page, hash, index === scan.restorable.length - 1)),
        preview_hash: hash,
        residuals: {
          restorable: scan.restorable.length,
          own_facts_restorable: ownFactsRestorable,
          inactive_takes_kept: inactiveTakesKept,
          explicit_purge_held: scan.kept.explicit_purge_held,
          synthesized_concept: scan.kept.synthesized_concept,
          restatement: scan.kept.restatement,
        },
        listing: scan.restorable.map(page => ({
          item: `${page.source_id}:${page.slug}`,
          class: page.explicit_purge_override ? 'explicit_purge_hidden' : (page.deleted_at ? 'hidden' : 'stale_rederive'),
          detail: `type ${page.type}, live_inputs=${page.live_inputs}, own_facts=${page.own_facts_restorable}, inactive_takes_kept=${page.inactive_takes_kept}, mark=${page.mark_reason}${page.explicit_purge_override ? ' (explicit --slug restore; may still hold purged text)' : ''}`,
        })),
        ...(scan.held.length > 0
          ? {
            details: {
              explicit_purge_held_pages: scan.held.map(page => {
                const cmds = hydrateHeldDerivedPage({
                  id: page.id,
                  source_id: page.source_id,
                  slug: page.slug,
                  type: page.type,
                  soft_deleted: page.deleted_at !== null,
                });
                return {
                  source_id: page.source_id,
                  slug: page.slug,
                  type: page.type,
                  soft_deleted: page.deleted_at !== null,
                  marked_at: page.marked_at,
                  mark_reason: page.mark_reason,
                  mark_request_id: page.mark_request_id,
                  delete_preview_command: cmds.delete_preview_command,
                  delete_command: cmds.delete_command,
                  restore_preview_command: cmds.restore_preview_command,
                  restore_apply_command: cmds.restore_apply_command,
                };
              }),
            },
          }
          : {}),
      };
    }
    if (!opts.expect) {
      throw new OperationError(
        'invalid_params',
        'gbrain repair hidden-derived-pages --apply restores only the set a preview printed.',
        `Preview first: ${command} — then run the apply command it prints: ${command} --apply --expect <preview-hash>`,
        'docs/guides/repair.md#explicit-only-repair-kinds',
      );
    }
    const approved = await loadApprovedSet<ApprovedHiddenDerivedPage>(engine, {
      command: 'hidden-derived-pages',
      hash: opts.expect,
      previewCommand: command,
      emptyHash: async () => previewHash(await hashParts(engine, scope, [], selectedSlugs)),
    });
    if (approved.items.some(page =>
      JSON.stringify(page.selection) !== JSON.stringify(scope.source_ids)
      || JSON.stringify(page.selection_slugs ?? []) !== JSON.stringify(selectedSlugs))) {
      throw previewChangedError(opts.expect, command);
    }
    const items = approved.items.map(({ selection: _selection, selection_slugs: _slugs, ...page }, index) => item(page, opts.expect!, index === approved.items.length - 1));
    return { items: items.filter(entry => afterCursor(entry.cursor, after)), preview_hash: opts.expect, residuals: {} };
  },
  async apply(ctx, entry): Promise<RepairItemOutcome> {
    const { page, hash, last } = entry as HiddenDerivedItem;
    const outcome = await restoreHiddenDerivedPage(ctx, page);
    if (last) await clearApprovedSet(ctx.engine, { command: 'hidden-derived-pages', hash });
    return outcome;
  },
};

async function restoreHiddenDerivedPage(ctx: OperationContext, page: RestorableHiddenDerivedPage): Promise<RepairItemOutcome> {
  const engine = ctx.engine;
  const changed = (reason: string): RepairItemOutcome => ({ applied: false, outcome: 'changed_since_preview', reason });
  const explicitSlugs = page.explicit_purge_override ? [page.slug] : undefined;
  const live = (await scanHiddenDerivedPages(engine, [page.source_id], page.id, explicitSlugs)).restorable[0];
  if (!sameHiddenPage(live, page)) return changed('the page, its mark, or purge tombstones changed since preview');
  if (await managedPersistenceEnabled(engine)) {
    const authority = (await maintenancePreflight(engine, page.source_id))!;
    const requestId = await repairRequestId(ctx, 'hidden-derived-pages', page, page.revision);
    try {
      await submitMaintenanceIntent(
        engine,
        authority,
        page.slug,
        {
          kind: HIDDEN_DERIVED_PAGES_INTENT,
          expected_revision: page.revision,
          ...(page.deleted_at !== null ? { deleted_page: true } : {}),
          page,
        },
        requestId,
      );
    } catch (error) {
      if (error instanceof OperationError && ['revision_conflict', 'page_not_found', 'page_identity_changed'].includes(error.code)) {
        return changed(error.message);
      }
      if (error instanceof OperationError && error.code === 'source_changed') {
        return { applied: false, outcome: 'file_conflict', reason: error.message, detail: { request_id: requestId } };
      }
      throw error;
    }
    return { applied: true, outcome: 'restored', detail: { request_id: requestId } };
  }
  const restored = await maintenanceTransaction(engine, async tx => {
    await tx.lockPageKeys([{ sourceId: page.source_id, slug: page.slug }]);
    const current = (await scanHiddenDerivedPages(tx, [page.source_id], page.id, explicitSlugs)).restorable[0];
    if (!sameHiddenPage(current, page)) return null;
    if (page.deleted_at !== null) {
      await tx.restorePage(page.slug, { sourceId: page.source_id });
    }
    return clearHiddenDerivedPageMarks(tx, page);
  });
  return restored
    ? { applied: true, outcome: 'restored', detail: restored }
    : changed('the page, its mark, or purge tombstones changed since preview');
}

const previewFix = (sourceId: string) => readFix(
  'Previews the hidden-derived-pages repair without changing anything.',
  { argv: ['gbrain', 'repair', 'hidden-derived-pages', '--source', sourceId, '--json'] },
);

/**
 * Preparer for `managed_maintenance_restore_hidden_derived_page`: rechecks the safety
 * rule under the page lock, restores the page if still soft-deleted, clears its stale
 * `needs_rederive` mark, and restores its own non-purged facts and takes.
 */
export async function prepareHiddenDerivedPageRestore(
  engine: BrainEngine,
  row: WriteRequest,
  config: GBrainConfig,
): Promise<PreparedMutation> {
  const page = row.intent?.page as RestorableHiddenDerivedPage | undefined;
  if (!page || page.slug !== row.slug || page.source_id !== row.source_id || page.id !== Number(row.page_id)) {
    throw opError(
      'invalid_params',
      'The hidden-derived-pages restore intent does not name its page.',
      `Request ${row.request_id} for ${row.slug} in source ${row.source_id} does not name the page it restores, so nothing changed. Preview the repair again and apply the new preview after review.`,
      { fix: previewFix(row.source_id) },
    );
  }
  const explicitSlugs = page.explicit_purge_override ? [page.slug] : undefined;
  const unchanged = async (db: BrainEngine) => {
    const live = (await scanHiddenDerivedPages(db, [row.source_id], page.id, explicitSlugs)).restorable[0];
    if (!sameHiddenPage(live, page)) {
      throw opError(
        'revision_conflict',
        'The hidden derived page, its mark, or purge tombstones changed since the preview.',
        `Page ${row.slug} in source ${row.source_id} no longer matches the restore preview, so request ${row.request_id} restored nothing. Preview the repair again and apply the new preview after review.`,
        { fix: previewFix(row.source_id) },
      );
    }
  };
  await unchanged(engine);
  await authorizeWrite(engine, row.authority, 'restore_page', row.slug);
  if (page.deleted_at !== null) {
    const prepared = await preparePageMutation(
      engine,
      { ...row, operation: 'restore_page', intent: { kind: HIDDEN_DERIVED_PAGES_INTENT, expected_revision: page.revision } },
      config,
      undefined,
      undefined,
      // Restore the page row without re-projecting Markdown ## Facts / ## Takes fences so unapproved
      // previously expired facts and superseded takes are never revived; clearHiddenDerivedPageMarks
      // restores ONLY the previewed, approved own_fact_ids inside the same transaction.
      { allowMissingFile: true, unprojected: true },
    );
    return {
      ...prepared,
      validate: async tx => {
        await prepared.validate?.(tx);
        await authorizeWrite(tx, row.authority, 'restore_page', row.slug);
        await unchanged(tx);
      },
      apply: async tx => {
        const outcome = await prepared.apply(tx);
        const cleared = await clearHiddenDerivedPageMarks(tx, page);
        return { ...outcome, ...cleared };
      },
    };
  }
  return {
    observedRevision: page.revision,
    validate: async tx => {
      await authorizeWrite(tx, row.authority, 'restore_page', row.slug);
      await unchanged(tx);
    },
    apply: async tx => {
      const cleared = await clearHiddenDerivedPageMarks(tx, page);
      return { status: 'restored', slug: row.slug, source_id: row.source_id, ...cleared };
    },
  };
}
