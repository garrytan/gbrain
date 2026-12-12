/**
 * Part 7b (7.4, group b): the Rust store adapters for the members in engine-members/part7b-74-b.ts, served from
 * rust/crates/gbrain-store/src/facts/{repair,label_repair,text_repair}.rs. None applies a read policy, so none takes one.
 * The label line must have the shape labelsOf reads (label-line.ts); any other pattern refuses, so the store evaluates no
 * regular expression. lockFactRows locks no row: a store write transaction holds the whole store until it ends, so
 * the rows the SQL locks with FOR UPDATE are already held by the caller's transaction. It still makes a write-path round trip
 * on that transaction, so a closed store or a read-only transaction refuses it as the SQL does.
 */
import type { Part7b74BMembers } from '../../engine-members/part7b-74-b.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { labelsOf } from './label-line.ts';
import { checkPgIntegerList, pgBigintList } from './pg-integer.ts';

type Member<K extends keyof Part7b74BMembers> = Part7b74BMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
const guarded = async <T>(fn: () => Promise<T>): Promise<T> => { throwIfRequestAborted(); return fn(); };
/** A fact id binds as `bigint` and a fence row number as `int`: each reads as Postgres reads its digits, so a valid id past 2^53 passes and any other fails as the cast does. */
const wholeIds = (ids: readonly number[] | null): bigint[] | null => (ids === null ? null : pgBigintList(ids));
const labelsFor = (member: string, labelLine: string): string[] => labelsOf(labelLine) ?? refuseMember(member, 'a label line other than literal labels between the fixed head and tail');

/** The store counts up to `LIMIT cap + 1` rows and this member caps the count, as the SQL does. The context pattern must be `%text%` with no `%`, `_` or `\`. */
export const countLabelFacts: Member<'countLabelFacts'> = (brain, sourceIds, cap, args) => guarded(async () => {
  const m = 'countLabelFacts';
  if (!Number.isSafeInteger(cap) || cap + 1 < 0) refuseMember(m, 'a cap that is not an integer of -1 or more');
  const labels = labelsFor(m, args.labelLine);
  const like = /^%([^%_\\]*)%$/.exec(args.contextLike);
  if (like === null) refuseMember(m, 'a context pattern other than %text%');
  const query = { sourceIds, limit: cap + 1, segmentSource: args.segmentSource, contextContains: like[1]!, labels,
    terminalSource: args.terminalSource, nonExtractableSource: args.nonExtractableSource };
  return storeCall({ member: m }, async () => {
    const n = Number(await brain.countLabelFacts(query));
    return { count: Math.min(n, cap), capped: n > cap };
  });
});

export const listLabelFactCandidates: Member<'listLabelFactCandidates'> = (brain, sourceIds, slug, args) => guarded(async () => {
  const m = 'listLabelFactCandidates';
  const query = { sourceIds: [...sourceIds], slug, segmentSource: args.segmentSource, labels: labelsFor(m, args.labelLine),
    terminalSource: args.terminalSource, nonExtractableSource: args.nonExtractableSource };
  const rows: Awaited<ReturnType<Part7b74BMembers['listLabelFactCandidates']>> = await storeCall({ member: m }, () => brain.listLabelFactCandidates(query));
  return rows.map(row => ({ ...row, id: Number(row.id) }));
});

export const listSegmentedLabelPages: Member<'listSegmentedLabelPages'> = (brain, sourceIds, args) => guarded(async () => {
  const query = { sourceIds: [...sourceIds], segmentSource: args.segmentSource, terminalSource: args.terminalSource, nonExtractableSource: args.nonExtractableSource };
  const rows: Awaited<ReturnType<Part7b74BMembers['listSegmentedLabelPages']>> = await storeCall({ member: 'listSegmentedLabelPages' }, () => brain.listSegmentedLabelPages(query));
  return rows.map(row => ({ source_id: row.source_id, slug: row.slug, n: Number(row.n) }));
});

export const hasActiveAuditMarker: Member<'hasActiveAuditMarker'> = (brain, sourceId, slug, sources) =>
  guarded(() => storeCall({ member: 'hasActiveAuditMarker' }, () => brain.hasActiveAuditMarker({ sourceId, slug, sources: [...sources] })));

export const listRedactedFactCandidates: Member<'listRedactedFactCandidates'> = (brain, sourceIds, ids) => guarded(async () => {
  const wire = wholeIds(ids);
  const rows: Awaited<ReturnType<Part7b74BMembers['listRedactedFactCandidates']>> = await storeCall({ member: 'listRedactedFactCandidates' },
    () => brain.listRedactedFactCandidates({ sourceIds: [...sourceIds], ids: wire }));
  return rows.map(row => ({ ...row, id: Number(row.id), row_num: row.row_num == null ? null : Number(row.row_num) }));
});

export const restoreRedactedFactTexts: Member<'restoreRedactedFactTexts'> = (brain, sourceId, restores, marker) => guarded(async () => {
  const wire = pgBigintList(restores.map(r => r.id));
  const ids: number[] = await storeCall({ member: 'restoreRedactedFactTexts' }, () => brain.restoreRedactedFactTexts({ sourceId,
    restores: restores.map((r, i) => ({ id: wire[i]!, from_text: r.from_text, to_text: r.to_text, visibility: r.visibility, entity_slug: r.entity_slug,
      source_markdown_slug: r.source_markdown_slug, row_num: r.row_num })), marker }));
  return ids.map(Number);
});

export const listProjectedFenceRows: Member<'listProjectedFenceRows'> = (brain, sourceId, slug, rowNums, texts) => guarded(async () => {
  checkPgIntegerList('int4', rowNums);
  const rows: number[] = await storeCall({ member: 'listProjectedFenceRows', slug, sourceId },
    () => brain.listProjectedFenceRows({ sourceId, slug, rowNums: [...rowNums], texts: [...texts] }));
  return rows.map(Number);
});

export const listUnexpiredFactIds: Member<'listUnexpiredFactIds'> = (brain, ids) => guarded(async () => {
  const wire = pgBigintList(ids);
  const rows: number[] = await storeCall({ member: 'listUnexpiredFactIds' }, () => brain.listUnexpiredFactIds({ ids: wire }));
  return rows.map(Number);
});

export const lockFactRows: Member<'lockFactRows'> = (brain, sourceId, ids) => guarded(async () => {
  pgBigintList(ids);
  // The round trip takes the write path, so a closed store fails and a read-only transaction refuses it as SELECT ... FOR UPDATE does.
  await storeCall({ member: 'lockFactRows', sourceId }, () => brain.pingStoreWith([sourceId], true)).catch((error: unknown) => {
    // Postgres names the statement, not the member: `SELECT FOR UPDATE`.
    if ((error as { code?: unknown } | null)?.code === '25006') throw Object.assign(new Error('cannot execute SELECT FOR UPDATE in a read-only transaction'), { code: '25006' });
    throw error;
  });
});

export const expireFactWithNote: Member<'expireFactWithNote'> = (brain, sourceId, id, note) => guarded(async () => {
  const [wire] = pgBigintList([id]);
  return storeCall({ member: 'expireFactWithNote', sourceId }, () => brain.expireFactWithNote({ sourceId, id: wire!, note }));
});

export const expirePageFactsBySource: Member<'expirePageFactsBySource'> = (brain, sourceId, slug, sources) => guarded(async () => {
  const n: number = await storeCall({ member: 'expirePageFactsBySource', slug, sourceId }, () => brain.expirePageFactsBySource({ sourceId, slug, sources: [...sources] }));
  return Number(n);
});

export const readMaxFactRowNum: Member<'readMaxFactRowNum'> = (brain, sourceId, slug) => guarded(async () => {
  const n: number | null = await storeCall({ member: 'readMaxFactRowNum', slug, sourceId }, () => brain.readMaxFactRowNum({ sourceId, slug }));
  return n == null ? null : Number(n);
});
