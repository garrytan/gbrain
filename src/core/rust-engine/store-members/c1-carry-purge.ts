/**
 * The Rust store adapters for the purge and timeline members a C1 import, reimport and purge reach: the source's purge
 * flags, the fact and take tombstone writers, a named purge probe's item list, the belief-event check, and a page's
 * own timeline rows (read in order and removed). The native store and N-API members were already here; these
 * adapters expose them. Carried by hand from the store members of the earlier part 8 branch (914f9cfd1b).
 *
 * Export only BrainEngine members from this file, each named after the member it serves: index.ts spreads the whole
 * module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import type { BrainEngine } from '../../engine.ts';
import type { OwnTimelineRow } from '../../engine-sql/timeline-reads.ts';
import { purgeProbeShape } from '../../facts/purge-plan-statements.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const INT32_MAX = 2 ** 31 - 1;

/** A value the SQL engines bind as an `integer`: one that is not an int4 is refused rather than guessed at. */
function int32(member: string, id: number): number {
  if (!Number.isInteger(id) || Math.abs(id) > INT32_MAX) refuseMember(member, 'an id that is not a 32-bit integer');
  return id;
}

const ownRow = (r: OwnTimelineRow): OwnTimelineRow =>
  ({ id: Number(r.id), date: r.date, source: r.source, summary: r.summary, detail: r.detail });

export const readSourcePurgeFlags: Member<'readSourcePurgeFlags'> = (brain, sourceId) =>
  storeCall({ member: 'readSourcePurgeFlags', sourceId }, () => brain.readSourcePurgeFlags(sourceId));

export const hasBeliefEvents: Member<'hasBeliefEvents'> = (brain, sourceId) =>
  storeCall({ member: 'hasBeliefEvents', sourceId }, () => brain.hasBeliefEvents(sourceId));

export const insertFactPurge: Member<'insertFactPurge'> = (brain, row) =>
  storeCall({ member: 'insertFactPurge', sourceId: row.sourceId }, () => brain.insertFactPurge(row));

export const insertTakePurge: Member<'insertTakePurge'> = (brain, row) =>
  storeCall({ member: 'insertTakePurge', sourceId: row.sourceId }, () => brain.insertTakePurge(row));

/**
 * A named probe (links, timeline entries, raw data) sends its shape (purgeProbeShape) to the store, which names its
 * first 20 carrying rows. A probe with nothing to search names none. The store answers null when a matching row has no
 * id to name it by (a raw_data record written before the store kept that id): that is refused, not guessed.
 */
export const listPurgeProbeItems: Member<'listPurgeProbeItems'> = async (brain, probe) => {
  const shape = purgeProbeShape(probe);
  if (!shape) return [];
  const args = {
    table: shape.table, sourceId: shape.sourceId, columns: [...shape.bare], scoped: shape.scoped, binary: shape.binary,
    needles: shape.needles.map(n => ({ text: n, lower: n.toLowerCase(), escaped: JSON.stringify(n).slice(1, -1).toLowerCase() })),
  };
  const items = await storeCall({ member: 'listPurgeProbeItems', sourceId: shape.sourceId }, () => brain.listPurgeProbeItems(args)) as string[] | null;
  if (items == null) return refuseMember('listPurgeProbeItems', `naming the ${probe.table} rows`);
  return items;
};

export const listStoredTimelineRowsOrdered: Member<'listStoredTimelineRowsOrdered'> = async (brain, pageId) => {
  const id = int32('listStoredTimelineRowsOrdered', pageId);
  const rows: OwnTimelineRow[] = await storeCall({ member: 'listStoredTimelineRowsOrdered' }, () => brain.listStoredTimelineRowsOrdered(id));
  return rows.map(ownRow);
};

export const removeTimelineRows: Member<'removeTimelineRows'> = (brain, pageId, rows) =>
  storeCall({ member: 'removeTimelineRows' }, () => brain.removeTimelineRows(pageId, [...rows]));

export const deleteCanonicalTimelineRows: Member<'deleteCanonicalTimelineRows'> = (brain, pageId, json) =>
  storeCall({ member: 'deleteCanonicalTimelineRows' }, () => brain.deleteTimelineRows({ pageId, deletions: JSON.parse(json) }));

export const refreshCanonicalTimelineDetails: Member<'refreshCanonicalTimelineDetails'> = (brain, pageId, json) =>
  storeCall({ member: 'refreshCanonicalTimelineDetails' }, () => brain.updateTimelineDetails(pageId, JSON.parse(json)).then((result: unknown) => {
    if (result !== null) throw Object.assign(new Error('refreshCanonicalTimelineDetails expected a null native answer'), { code: 'store_corrupt' });
    return [];
  }));
