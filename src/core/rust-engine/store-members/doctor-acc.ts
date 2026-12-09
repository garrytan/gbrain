import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
import { readAccessGroups, readAccessMembers } from './access-members.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const byteCmp = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

// ---- the pages that name readers (the member-access checks), from the store's page records -------------------------

/** One live page that names readers, as the store lists it (cli_reads/doctor_acc.rs `list_reader_pages`). */
interface ReaderPage {
  id: number; source_id: string; slug: string; readers: string[]; updated_at: string; updated_us: number; writer: string | null;
  prior_names_readers: boolean | null;
}

const readerPages = (brain: Parameters<Member<'listMalformedReaderPages'>>[0], member: string, withinDays: number | null): Promise<ReaderPage[]> =>
  storeCall({ member }, () => brain.listReaderPages(withinDays)) as Promise<ReaderPage[]>;

/** Live pages whose `readable_by` normalizes to nobody, by source then slug (the first `limit`), each with the total. */
export const listMalformedReaderPages: Member<'listMalformedReaderPages'> = async (brain, limit) => {
  const malformed = (await readerPages(brain, 'listMalformedReaderPages', null)).filter(p => p.readers.length === 1 && p.readers[0] === '!nobody');
  return malformed.slice(0, limit).map(p => ({ source_id: p.source_id, slug: p.slug, total: malformed.length }));
};

/**
 * Readers named by pages that match no live member (`unknown`, or `retired` for a removed one) or no group (`unknown`, or
 * `empty_group` for one with no member), with the pages naming each and the first of them, by kind then reader in byte order.
 * A disabled member is a live one. Members and groups come from the store's access members.
 */
export const listUnknownReaders: Member<'listUnknownReaders'> = async (brain, limit) => {
  const pages = await readerPages(brain, 'listUnknownReaders', null);
  const members = new Map((await readAccessMembers(brain, { includeRemoved: true })).map(m => [m.id, m]));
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

/** Live pages written in the last `days` days that name readers where the newest earlier version named none, newest first (a tie by page id). */
export const listRecentReaderNarrowings: Member<'listRecentReaderNarrowings'> = async (brain, days, limit) => {
  const narrowed = (await readerPages(brain, 'listRecentReaderNarrowings', days)).filter(p => p.prior_names_readers === false)
    .sort((a, b) => b.updated_us - a.updated_us || a.id - b.id);
  return narrowed.slice(0, limit).map(p => ({ source_id: p.source_id, slug: p.slug, readers: p.readers, writer: p.writer, updated_at: p.updated_at, total: narrowed.length }));
};
