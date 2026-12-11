import type { AccessMemberStatus } from '../../engine-sql/doctor-join.ts';
import type { BrainEngine } from '../../engine.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const isAccessStateUnreadable: Member<'isAccessStateUnreadable'> = (brain) =>
  storeCall({ member: 'isAccessStateUnreadable' }, () => brain.readAccessStateUnreadable());

export const listAccessMemberRows: Member<'listAccessMemberRows'> = async (brain, includeRemoved) =>
  ((await storeCall({ member: 'listAccessMemberRows' }, () => brain.readAccessMembers({ includeRemoved }))) as Array<Record<string, unknown>>)
    .map(row => withDates(row, ['disabled_at', 'tombstoned_at', 'created_at']));

export const readFeedbackStatus: Member<'readFeedbackStatus'> = async (brain) => {
  type Status = {
    counts: { events: number; ratings_explicit: number; ratings_cited: number; weights_total: number; weights_off_neutral: number; last_rating_at: string | null; top_client_share_7d: number | null };
    lowest: Array<{ source_id: string; slug: string; weight: number; low_ratings: number }>;
    highest: Array<{ source_id: string; slug: string; weight: number }>;
  };
  const { counts, lowest, highest } = await storeCall({ member: 'readFeedbackStatus' }, () => brain.readFeedbackStatus()) as Status;
  return {
    events: Number(counts.events), ratings_explicit: Number(counts.ratings_explicit), ratings_cited: Number(counts.ratings_cited),
    weights_total: Number(counts.weights_total), weights_off_neutral: Number(counts.weights_off_neutral),
    last_rating_at: counts.last_rating_at ? new Date(counts.last_rating_at) : null,
    top_client_share_7d: counts.top_client_share_7d == null ? null : Number(counts.top_client_share_7d),
    lowest: lowest.map(r => ({ source_id: r.source_id, slug: r.slug, weight: Number(r.weight), low_ratings: Number(r.low_ratings) })),
    highest: highest.map(r => ({ source_id: r.source_id, slug: r.slug, weight: Number(r.weight) })),
  };
};

const byBytes = <T>(key: (row: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

export const listAccessMemberStatuses: Member<'listAccessMemberStatuses'> = async (brain) => {
  const rows = await storeCall({ member: 'listAccessMemberStatuses' }, () => brain.readAccessMembers({ includeRemoved: true })) as
    Array<{ id: string; disabled_at: string | null; tombstoned_at: string | null }>;
  return rows.map(r => ({ id: r.id, status: (r.tombstoned_at !== null ? 'removed' : r.disabled_at !== null ? 'disabled' : 'enabled') as AccessMemberStatus }))
    .sort(byBytes(r => r.id));
};

export const listAccessGroupMemberships: Member<'listAccessGroupMemberships'> = async (brain) => {
  const groups = await storeCall({ member: 'listAccessGroupMemberships' }, () => brain.readAccessGroups(null)) as Array<{ id: string; members: string[] }>;
  return groups.flatMap(g => g.members.map(member_id => ({ group_id: g.id, member_id })));
};


import { readAccessGroups } from './access.ts';
const byteCmp = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
interface ReaderPage {
  id: number; source_id: string; slug: string; readers: string[]; updated_at: string; updated_us: number; writer: string | null;
  prior_names_readers: boolean | null;
}
const readerPages = (brain: Parameters<Member<'listMalformedReaderPages'>>[0], member: string, withinDays: number | null): Promise<ReaderPage[]> =>
  storeCall({ member }, () => brain.listReaderPages(withinDays)) as Promise<ReaderPage[]>;
export const listMalformedReaderPages: Member<'listMalformedReaderPages'> = async (brain, limit) => {
  const malformed = (await readerPages(brain, 'listMalformedReaderPages', null)).filter(p => p.readers.length === 1 && p.readers[0] === '!nobody');
  return malformed.slice(0, limit).map(p => ({ source_id: p.source_id, slug: p.slug, total: malformed.length }));
};
export const listUnknownReaders: Member<'listUnknownReaders'> = async (brain, limit) => {
  const pages = await readerPages(brain, 'listUnknownReaders', null);
  const rows = await storeCall({ member: 'listUnknownReaders' }, () => brain.readAccessMembers({ includeRemoved: true })) as
    Array<{ id: string; tombstoned_at: string | null }>;
  const members = new Map(rows.map(m => [m.id, m]));
  const groups = new Map((await readAccessGroups(brain, null)).map(g => [g.id, g.members.length]));
  const classify = (reader: string): 'unknown' | 'retired' | 'empty_group' | null => {
    if (reader.startsWith('member:')) {
      const member = members.get(reader.slice('member:'.length));
      return member === undefined ? 'unknown' : member.tombstoned_at != null ? 'retired' : null;
    }
    const size = groups.get(reader.slice('group:'.length));
    return size === undefined ? 'unknown' : size === 0 ? 'empty_group' : null;
  };
  const found = new Map<string, { reader: string; kind: 'unknown' | 'retired' | 'empty_group'; pages: number; sample: { source_id: string; slug: string } }>();
  for (const page of pages) {
    for (const reader of page.readers) {
      if (reader === '!nobody') continue;
      const kind = classify(reader);
      if (kind === null) continue;
      const row = found.get(reader);
      if (row) row.pages += 1;
      else found.set(reader, { reader, kind, pages: 1, sample: { source_id: page.source_id, slug: page.slug } });
    }
  }
  return [...found.values()].sort((a, b) => byteCmp(a.kind, b.kind) || byteCmp(a.reader, b.reader)).slice(0, limit);
};
export const listRecentReaderNarrowings: Member<'listRecentReaderNarrowings'> = async (brain, days, limit) => {
  const narrowed = (await readerPages(brain, 'listRecentReaderNarrowings', days)).filter(p => p.prior_names_readers === false)
    .sort((a, b) => b.updated_us - a.updated_us || a.id - b.id);
  return narrowed.slice(0, limit).map(p => ({ source_id: p.source_id, slug: p.slug, readers: p.readers, writer: p.writer, updated_at: p.updated_at, total: narrowed.length }));
};

/**
 * The store keeps no `page_readers` column: every read derives a page's readers from its frontmatter (the facts privacy
 * reader), so the readers a page has stored can never differ from the readers its frontmatter names. None, as on a SQL
 * brain whose pages were all written after member access (rust/docs/store/cli-reads-doctor-acc.md).
 */
export const countAccessReaderDrift: Member<'countAccessReaderDrift'> = async () => 0;
