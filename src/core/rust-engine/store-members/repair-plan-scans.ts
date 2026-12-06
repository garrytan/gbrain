/**
 * The plan reads of the frontmatter, segmented-tiling, attribution-backfill and failed-writes repairs, the drift-conflict audit and the source
 * hold listing (BrainEngine listPagesByOriginPath through readDriftConflictDetails, the statements of engine-sql/repair-plan-scans.ts). The store
 * scans its page, body, checkpoint and request records as the SQL filters its rows (rust/crates/gbrain-store/src/repair_plan_scans.rs,
 * drift_conflicts.rs). `listDriftConflictGroups`' `excludePrivate` is the caller's remote read floor as a store page policy
 * (private-provenance.ts `storePageTextPolicy`, the caller's reader identity included); any other caller policy refuses.
 */
import { untiledPageOf } from '../../engine-sql/repair-plan-scans.ts';
import type { OriginPathPageRow, SourceHoldQuery, SourceHoldRecordRow, UntiledPage, UntiledPageQuery, UntiledPageRow } from '../../engine-sql/repair-plan-scans.ts';
import { storeCall, type StoreMember } from './common.ts';

export const listPagesByOriginPath: StoreMember<[sourceId: string], OriginPathPageRow[]> = async (brain, sourceId) =>
  await storeCall({ member: 'listPagesByOriginPath', sourceId }, () => brain.listPagesByOriginPath(sourceId)) as OriginPathPageRow[];

export const listUntiledSegmentedPages: StoreMember<[opts?: UntiledPageQuery], UntiledPage[]> = async (brain, opts = {}) => {
  // Postgres refuses `LIMIT -1` ("LIMIT must not be negative"), so a negative limit is refused here too, before any read.
  if (opts.limit !== undefined && opts.limit < 0) {
    throw Object.assign(new Error('listUntiledSegmentedPages limit: LIMIT must not be negative'), { code: 'invalid_argument' });
  }
  const limit = Math.floor(opts.limit ?? 1000);
  const rows = await storeCall({ member: 'listUntiledSegmentedPages' }, () =>
    brain.listUntiledSegmentedPages(opts.sourceIds ? [...opts.sourceIds] : null, opts.slugs ? [...opts.slugs] : null, limit)) as UntiledPageRow[];
  return rows.map(untiledPageOf);
};

export const listSourceHoldRecords: StoreMember<[op: string, opts?: SourceHoldQuery], SourceHoldRecordRow[]> = async (brain, op, opts = {}) =>
  await storeCall({ member: 'listSourceHoldRecords' }, () =>
    brain.listSourceHoldRecords(op, opts.sourceIds ? [...opts.sourceIds] : null, opts.runId ?? null)) as SourceHoldRecordRow[];
