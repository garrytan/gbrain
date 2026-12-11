/**
 * The write-attribution read of one fact, take or timeline entry (BrainEngine readRowAttribution; SQL in
 * engine-sql/write-attribution.ts), served by gbrain-store `write_attribution`. Every fact, take and timeline write on the
 * store stamps the receipts PGLite's attribution triggers stamp, so the read answers the same row. What it answers:
 * rust/docs/store/write_attribution.md.
 */
import type { RowAttributionRow, RowAttributionTarget } from '../../engine-sql/write-attribution.ts';
import { ownerOnlyTakeSql, ownerOnlyTimelineSql } from '../../access/owner-only.ts';
import { ownerOnlyTakeAllowedSql, ownerOnlyTimelineAllowedSql, privateFactFilterForReader } from '../../search/private-visibility.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { storePrivacyPolicy, type StoreOwnerOnly } from './private-provenance.ts';

/**
 * The owner-only form a take or timeline row is read under (`ownerOnlyTakeAllowedSql` / `ownerOnlyTimelineAllowedSql`):
 * 'off' for a read without excludePrivate or for the owner (the SQL adds no test); a text the store has no form for refuses.
 */
function rowOwnerOnly(member: string, excludePrivate: boolean | undefined, table: 'takes' | 'timeline_entries'): StoreOwnerOnly {
  if (!excludePrivate) return 'off';
  const sql = table === 'takes' ? ownerOnlyTakeAllowedSql(table) : ownerOnlyTimelineAllowedSql(table);
  if (sql === '') return 'off';
  const render = table === 'takes' ? ownerOnlyTakeSql : ownerOnlyTimelineSql;
  if (sql.includes(render(table, 'fn')) || sql.includes(render(table, 'mode'))) return 'lineage';
  if (sql.includes(render(table, 'closed'))) return 'closed';
  return refuseMember(member, 'excludePrivate under an owner-only rule the store does not model');
}

/** The row the target names; a fact read under excludePrivate takes the reader's policy, or refuses one the store cannot judge. */
export const readRowAttribution: StoreMember<[target: RowAttributionTarget], RowAttributionRow | null> = async (brain, target) => {
  const member = 'readRowAttribution';
  const wire = target.kind === 'fact'
    ? { kind: 'fact', id: target.id, sourceId: target.sourceId, slug: target.slug, worldOnly: target.worldOnly,
        excludePrivate: await storePrivacyPolicy(brain, member, target.excludePrivate, () => privateFactFilterForReader('facts'), { callerReaders: true }) ?? null }
    : target.kind === 'take'
      ? { kind: 'take', pageId: target.pageId, rowNum: target.rowNum, holders: target.holders ? [...target.holders] : null,
          ownerOnly: rowOwnerOnly(member, target.excludePrivate, 'takes') }
      : { kind: 'timeline', id: target.id, pageId: target.pageId, ownerOnly: rowOwnerOnly(member, target.excludePrivate, 'timeline_entries') };
  const row: RowAttributionRow | null = await storeCall({ member }, () => brain.readRowAttribution(wire));
  return row ? withDates(row, ['created_at', 'last_written_at']) : null;
};
