/**
 * archive-openclaw-day.ts — how the archive writes an OpenClaw day whose pages it can't simply write again.
 *
 * The archive renders a day from what the source shows now. For OpenClaw that can lack something the day's pages have:
 * OpenClaw dropped messages (a reset it can't read past, a deletion), or a person edited a page or deleted one. Writing
 * the day again would then lose the old text, or bring back what the person removed. So:
 *
 *   - a page of the day was deleted: the day is left alone;
 *   - messages are missing from the source, or a page was edited: the pages stay as they are, and what was said since
 *     is written after them as a further part. A further part is never written over either;
 *   - everything is there and nothing was edited: the day is written again as a whole, like any other.
 *
 * A write can stop halfway (a crash, a write the coordinator accepted and then dropped). The ledger row therefore names
 * the pages a write is about to touch (writing) before it touches them, beside what is confirmed. The next run looks at
 * those pages first and settles what they hold, so the archive never takes its own half-done work for a person's
 * deletion, and never writes over text it does not know.
 *
 * Also here: a Gateway conversation merged with the session files of the same session, and the run errors for text the
 * Gateway has but did not return (openclaw-full-text.ts).
 */

import type { BrainEngine } from '../engine.ts';
import { isTerminalWriteState, type WriteRequestState } from '../persistence/types.ts';
import { archiveMessageId } from './archive-message-id.ts';
import { ARCHIVE_AUTHOR, compareDayText, livePartNumbers, readDayPages, storedText, textBlocks, textSum, checkoutId, type DayPage, type DayText, type PagePlace } from './archive-day-pages.ts';
import { archivePartSlug, dayPartSlugs, renderArchiveDay, type ArchiveDayInput, type DaySlice } from './archive-day.ts';
import { OMITTED, type ArchiveGap } from './openclaw-full-text.ts';
import type { RedactedSession, RenderedPart } from './render.ts';
import { mergeMessageVoiceMetadata, transcriptFullId, type ParsedSession, type TranscriptMessage } from './types.ts';
import type { ArchiveConversation, ArchiveLedgerEntry, ArchiveRunError, ArchiveScanEntry } from './archive.ts';

/** A Gateway conversation with the session files of the same session id: its key and channel, every message once, oldest first. */
function mergeScanEntries(gateway: ArchiveScanEntry, files: ArchiveScanEntry[]): ArchiveScanEntry {
  const dayIds: Record<string, string[]> = {};
  for (const e of [gateway, ...files]) for (const [day, ids] of Object.entries(e.dayIds ?? {})) dayIds[day] = [...new Set([...(dayIds[day] ?? []), ...ids])];
  const days = [...new Set([gateway, ...files].flatMap(e => e.days))];
  const newest = [gateway, ...files].map(e => e.newest).filter((s): s is string => !!s).sort().pop();
  return {
    ...gateway, days, dayIds, ...(newest ? { newest } : {}),
    async load() {
      const base = await gateway.load();
      if (!base) return null;
      const byId = new Map<string, number>();
      const messages: TranscriptMessage[] = [];
      for (const m of base.session.messages) {
        const id = archiveMessageId(m);
        const existingIdx = byId.get(id);
        if (existingIdx !== undefined) {
          messages[existingIdx] = mergeMessageVoiceMetadata(messages[existingIdx]!, m);
        } else {
          byId.set(id, messages.length);
          messages.push(m);
        }
      }
      for (const f of files) {
        const conv = await f.load();
        for (const m of conv?.session.messages ?? []) {
          const id = archiveMessageId(m);
          const existingIdx = byId.get(id);
          if (existingIdx !== undefined) {
            messages[existingIdx] = mergeMessageVoiceMetadata(messages[existingIdx]!, m);
            continue;
          }
          byId.set(id, messages.length);
          messages.push(m);
        }
      }
      messages.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
      return { ...base, session: { ...base.session, messages } };
    },
  };
}

/**
 * A Gateway conversation and the session files of the same session id are one conversation: a reset in place leaves
 * the earlier messages only in the .jsonl.reset.* file, so the file messages merge in, each message once.
 */
export function mergeOpenClawEntries(entries: ArchiveScanEntry[]): ArchiveScanEntry[] {
  const filesBySession = new Map<string, ArchiveScanEntry[]>();
  for (const e of entries) if (e.harness === 'openclaw' && e.via === 'file') filesBySession.set(e.sessionId, [...(filesBySession.get(e.sessionId) ?? []), e]);
  const merged = new Set<ArchiveScanEntry>();
  const out: ArchiveScanEntry[] = [];
  for (const e of entries) {
    if (e.harness !== 'openclaw' || e.via !== 'gateway' || !filesBySession.has(e.sessionId)) continue;
    const files = filesBySession.get(e.sessionId)!;
    files.forEach(f => merged.add(f));
    merged.add(e);
    out.push(mergeScanEntries(e, files));
  }
  return [...out, ...entries.filter(e => !merged.has(e))];
}

/** This much of a cut message's opening tells it apart from any other. */
const CUT_OPENING = 2_000;

/** So many more part numbers than a write needs have to be free. */
const SPARE_PARTS = 10;

/** What a ledger row says about the day once a write is confirmed. */
type Confirmed = Pick<ArchiveLedgerEntry, 'hash' | 'complete' | 'slug' | 'parts' | 'messages' | 'ids' | 'source' | 'redaction' | 'kept' | 'holes' | 'sums'>;

/** A write the archive is about to make or was making: enough to tell from the pages alone how far it came. */
export interface ArchiveAttempt {
  /** What the row says once every page is written. */
  next: Confirmed;
  first: number;
  /** Its pages from part first on: their text's fingerprint and messages, and how the page was before (its fingerprint, or when it was deleted). */
  parts: Array<{ sum: string; ids: string[]; was?: { sum?: string | null; deleted?: string } }>;
  /** Pages it deletes once the others are written. */
  stale: Array<{ slug: string; sum: string | null }>;
  /** A person deleted one of these since. */
  deleted?: string[];
  /** Checkout only: every file is written in this checkout (checkoutId), so one that is missing there now was deleted. */
  filed?: string;
  /** Written to the database directly: this many parts are written, recorded together with the page. */
  wrote?: number;
  /** Written through the coordinator: the newest request in its journal before this write. */
  after?: string;
  /** Checkout only: files of an interrupted write that this one commits as they are. */
  again?: string[];
}

const attemptSlugs = (w: ArchiveAttempt) => dayPartSlugs(w.next.slug!, w.first, w.first + w.parts.length - 1);
const holdsParts = (row: ArchiveLedgerEntry): string[] => (row.slug && row.hash ? dayPartSlugs(row.slug, 1, row.parts ?? 1).filter((_, i) => !row.holes?.includes(i + 1)) : []);

/** Whether a page the archive wrote for this day is gone: someone deleted it, and the day is not written again. */
async function dayDeleted(engine: BrainEngine, place: PagePlace, row: ArchiveLedgerEntry): Promise<boolean> {
  return (await readDayPages(engine, place, [...holdsParts(row), ...(row.writing?.deleted ?? [])])).some(p => !p.live);
}

/** The row to save before a day's pages are written: what is confirmed, and what this write is about to do. */
export async function beginArchiveDay(engine: BrainEngine, place: PagePlace, opts: {
  next: ArchiveLedgerEntry; before: ArchiveLedgerEntry | undefined; parts: readonly RenderedPart[]; first: number; ids: (index: number) => string; stale: string[]; again?: string[];
}): Promise<{ begin: ArchiveLedgerEntry; ledger: ArchiveLedgerEntry; again?: string[] }> {
  const { next, before, parts, first } = opts;
  const sums = parts.map(p => textSum(storedText(p.body)));
  const known = first > 1 ? Array.from({ length: first - 1 }, (_, i) => before?.sums?.[i] ?? null) : [];
  const { source_id, harness, conversation_key_hash, day, ...row } = next;
  // Part numbers between the day's own parts and this one belong to pages the archive did not write.
  const skipped = first > 1 ? Array.from({ length: first - 1 - (before?.parts ?? 1) }, (_, i) => (before?.parts ?? 1) + 1 + i) : [];
  const holes = [...(row.holes ?? []), ...skipped];
  const confirmed: Confirmed = { ...row, sums: [...known, ...sums], ...(holes.length ? { holes } : {}) };
  const was = await readDayPages(engine, place, parts.map(p => p.slug));
  const stale = await readDayPages(engine, place, opts.stale);
  const { writing: _, pending: __, held: ___, ...kept } = before ?? { source_id, harness, conversation_key_hash, day, slug: next.slug };
  const sumOf = (p: DayPage) => (p.body === null ? null : textSum(p.body));
  const again = opts.again?.length ? { again: opts.again } : {};
  return {
    ...again,
    ledger: { source_id, harness, conversation_key_hash, day, ...confirmed },
    begin: { ...kept, slug: kept.slug ?? next.slug, writing: {
      next: confirmed, first,
      parts: parts.map((p, i) => ({ sum: sums[i]!, ids: (p.messages ?? []).map(opts.ids), ...(was[i]!.live ? { was: { sum: sumOf(was[i]!) } } : was[i]!.deleted ? { was: { deleted: was[i]!.deleted } } : {}) })),
      stale: stale.filter(p => p.live).map(p => ({ slug: p.slug, sum: sumOf(p) })),
      ...again,
    } },
  };
}

/** The row of a write under way, with what is known about it now. */
export const attemptRow = (row: ArchiveLedgerEntry, known: Partial<ArchiveAttempt>): ArchiveLedgerEntry => ({ ...row, writing: { ...row.writing!, ...known } });

/** The newest request in the coordinator's journal. */
export async function newestRequest(engine: BrainEngine): Promise<string> {
  return (await engine.executeRaw<{ newest: string }>('SELECT COALESCE(max(sequence), 0)::text AS newest FROM persistence_requests'))[0]!.newest;
}

export type OpenClawDayPlan = {
  /** The day's row with an interrupted write settled; undefined when nothing is confirmed. */
  before: ArchiveLedgerEntry | undefined;
  /** Pages of an interrupted write that this one replaces. */
  stale?: string[];
} & (
  /** Write the day as a whole. */
  | { action: 'whole' }
  /** Write nothing; the pages stay as they are. */
  | { action: 'leave'; message: string }
  /** The coordinator has yet to publish a write for this day. */
  | { action: 'wait' }
  /** The files of an interrupted write hold text OpenClaw no longer has: commit them as they are. */
  | { action: 'commit'; slugs: string[]; message: string }
  /** Keep the pages and write these messages after them. removed: messages a person took out, never to be added again. */
  | { action: 'extend'; message: string; slice: DaySlice; after: { slug: string; first: number }; removed: string[]; again?: string[] });

export interface OpenClawDayOpts {
  place: PagePlace;
  conv: ArchiveConversation;
  before: ArchiveLedgerEntry | undefined;
  /** The day rendered as a whole hashes to this, in this many parts. */
  contentHash: string;
  parts: number;
  dayInput: ArchiveDayInput;
  /** The session's messages before redaction, index for index with the redacted ones. */
  raw: readonly TranscriptMessage[];
  redactionVersion: string;
  redact: (session: ParsedSession) => RedactedSession;
  /** Records a settled row; absent in a dry run. */
  save?: (row: ArchiveLedgerEntry) => Promise<void>;
}

/** The day's messages as the source has them now, and the text each was written as. */
function daySource({ conv, before, dayInput, raw, redact }: OpenClawDayOpts) {
  const indexOf = new Map(dayInput.slice.indexes.map(i => [archiveMessageId(raw[i]!), i]));
  const copies = new Map((conv.shortened?.copies ?? []).map(c => [c.id, c]));
  const written = new Map<string, string[]>();
  let cutSession: RedactedSession | undefined;
  /** The session with every message the archive holds cut put back to that shorter text. */
  const asCut = () => {
    const texts = new Map([...(before?.ids ?? []), ...(before?.writing?.next.ids ?? [])].flatMap(id => { const c = copies.get(id); return c && !indexOf.has(id) ? [[c.of, c.text] as const] : []; }));
    // Beside the whole messages, as the pages are (pageTexts): a secret can be named in the part that was cut off.
    return redact({ ...conv.session, messages: [...raw.map(m => { const text = texts.get(archiveMessageId(m)); return text === undefined ? m : { ...m, text }; }), ...conv.session.messages] });
  };
  const render = (id: string): string[] => {
    const copy = indexOf.has(id) ? undefined : copies.get(id);
    const index = indexOf.get(copy ? copy.of : id);
    if (index === undefined) return [];
    const redacted = copy ? cutSession ??= asCut() : dayInput.redacted;
    const slice = { day: dayInput.day, messages: [redacted.session.messages[index]!], indexes: [index] };
    return renderArchiveDay({ ...dayInput, after: undefined, redacted, slice }).parts.flatMap(p => textBlocks(storedText(p.body)));
  };
  return {
    copies,
    /** The source has this message, or the whole of what was archived cut. */
    has: (id: string) => indexOf.has(id) || copies.has(id),
    /** The blocks a message was written as; none when the source no longer has it. */
    blocks: (id: string): string[] => { let out = written.get(id); if (!out) written.set(id, out = render(id)); return out; },
  };
}
type DaySource = ReturnType<typeof daySource>;

/** The text of these pages under today's redaction rules and beside the whole session, so that a rule added since, or a secret the session shows elsewhere, does not read as an edit. */
function pageTexts({ conv, redact }: OpenClawDayOpts, pages: DayPage[]): string[] {
  const texts = pages.map(p => p.body ?? '');
  if (!texts.some(Boolean)) return texts;
  const at = conv.session.messages[0]!.timestamp;
  const redacted = redact({ ...conv.session, messages: [...conv.session.messages, ...texts.map(text => ({ role: 'user' as const, timestamp: at, text }))] });
  return redacted.session.messages.slice(-texts.length).map(m => m.text);
}

/** Someone changed these pages: the database names another writer, or, where nobody vouches for a text, a message is gone from it, may be gone from it, or something was added. */
function dayEdited(opts: OpenClawDayOpts, row: Confirmed, pages: DayPage[], source: DaySource): { edited: boolean; text: DayText } {
  const text = compareDayText(pageTexts(opts, pages), row.ids ?? [], source.blocks);
  const vouched = (p: DayPage, i: number) => p.ours || (p.body !== null && textSum(p.body) === row.sums?.[i]);
  // The text of a message the source dropped can't be looked for, so a page that changed may have lost it.
  const unknown = (row.ids ?? []).some(id => !source.blocks(id).length);
  return { text, edited: pages.some(p => p.others) || (!pages.every(vouched) && (text.changed || unknown)) };
}

/** The same for a row that does not say which messages the day holds: the source has all of them, and the pages show as many and nothing else. */
function changedWithoutIds(opts: OpenClawDayOpts, row: ArchiveLedgerEntry, pages: DayPage[], source: DaySource): boolean {
  if (pages.some(p => p.others)) return true;
  if (pages.every(p => p.ours)) return false;
  const text = compareDayText(pageTexts(opts, pages), opts.dayInput.slice.indexes.map(i => archiveMessageId(opts.raw[i]!)), source.blocks);
  return text.count < (row.messages ?? 0) || text.rest.some(r => !r.endsWith('...(truncated)...') && !r.endsWith(OMITTED));
}

type Settled = { row: ArchiveLedgerEntry | undefined; stale?: string[]; commit?: string[]; result?: OpenClawDayPlan };

/** Finds out from the pages how far an interrupted write came, and makes the row say so. */
async function settle(engine: BrainEngine, opts: OpenClawDayOpts, source: DaySource): Promise<Settled> {
  const { place, before, save } = opts;
  if (!before) return { row: undefined };
  const { writing: w, pending, ...rest } = before;
  const confirmed: ArchiveLedgerEntry | undefined = rest.hash ? rest : undefined;
  if (!w) return pending && !before.hash ? settleOlderReceipt(engine, before, opts) : { row: confirmed };

  const slugs = attemptSlugs(w);
  const requests = await engine.executeRaw<{ slug: string; open: boolean }>(`SELECT slug, state <> 'committed' AS open FROM persistence_requests WHERE source_id = $1 AND slug = ANY($2::text[]) AND (state IN ('queued', 'deferred', 'running', 'recovering')
    OR (state = 'committed' AND operation = 'put_page' AND sequence > $3::bigint AND principal_kind NOT IN ('oauth_client', 'legacy_token') AND COALESCE(intent->>'ingested_via', $4) = $4))`,
    [place.sourceId, [...new Set([...slugs, ...w.stale.map(s => s.slug), ...holdsParts(rest)])], w.after ?? null, ARCHIVE_AUTHOR]);
  if (requests.some(r => r.open)) return { row: before, result: { action: 'wait', before } };

  const pages = await readDayPages(engine, place, slugs);
  const stale = await readDayPages(engine, place, w.stale.map(s => s.slug));
  const sumOf = (p: DayPage) => (p.body === null ? null : textSum(p.body));
  /** This part reached its page, whatever happened to the page since. Undefined for a checkout whose files were still being written. */
  const reached = (i: number) => (w.filed && w.filed === checkoutId(place.checkout) ? true : w.wrote !== undefined ? i < w.wrote : w.after !== undefined ? requests.some(r => r.slug === slugs[i]) : undefined);
  /** A page a person edited still holds one of the messages this part added. */
  const shows = (p: DayPage, ids: string[]) => { const text = pageTexts(opts, [p]).flatMap(textBlocks); return ids.some(id => !confirmed?.ids?.includes(id) && source.blocks(id).some(b => text.some(t => t === b || t.startsWith(b + ' ')))); };
  /** Pages the write did not reach and a person changed. */
  const changed = new Set<string>();
  const states = pages.map((p, i) => {
    const part = w.parts[i]!;
    if (!p.live) return part.was?.sum !== undefined || (p.deleted && p.deleted !== part.was?.deleted && reached(i) !== false) || reached(i) || w.deleted?.includes(p.slug) ? 'deleted' : 'absent';
    const sum = sumOf(p);
    // Where there was no page, the same text alone doesn't make it the archive's.
    if (!p.others && sum === part.sum && (part.was?.sum !== undefined || p.ours || p.marked || reached(i))) return 'new';
    // The write never got here, and there was no page: someone else put this one.
    if (part.was?.sum === undefined && !(reached(i) ?? (p.marked || shows(p, part.ids)))) return 'foreign';
    if (part.was?.sum && !(reached(i) ?? shows(p, part.ids))) {
      if (p.others || (!p.ours && sum !== part.was.sum)) changed.add(p.slug);
      return 'old';
    }
    // The write reached this page, so any other text is a person's, the one from before the write too.
    if (part.was?.sum) return p.ours && sum !== part.was.sum ? 'new' : 'edited';
    if (p.others) return 'edited';
    if (part.was?.sum === null) return p.ours ? 'old' : 'edited';
    return p.ours ? 'new' : 'edited';
  });
  const present = states.every(s => s === 'new' || s === 'edited');
  const staleGone = stale.some(p => !p.live);
  // The archive deletes only after it wrote every page; one gone earlier was deleted by a person, unless the coordinator dropped a write.
  if (states.includes('deleted') || (staleGone && !present && !pending)) {
    const deleted = slugs.filter((_, i) => states[i] === 'deleted');
    const row = { ...before, writing: { ...w, deleted: [...new Set([...(w.deleted ?? []), ...deleted])] } };
    if (deleted.some(slug => !w.deleted?.includes(slug))) await save?.(row);
    return { row, result: { action: 'leave', before: row, message: DELETED } };
  }

  const known = [...new Set([...(confirmed?.ids ?? []), ...(w.next.ids ?? [])])];
  const untouched = !states.includes('edited') && !states.includes('foreign') && !changed.size && stale.every((p, i) => !p.live || p.ours || (!p.others && sumOf(p) === w.stale[i]!.sum));
  // Only files that hold what the archive wrote are committed for it; one a person changed is theirs to commit.
  const own = dayPartSlugs(confirmed?.slug ?? '', 1, confirmed?.parts ?? 0);
  const owed = (await readDayPages(engine, place, w.again ?? [])).filter(p => p.live && !p.synced && sumOf(p) === confirmed?.sums?.[own.indexOf(p.slug)]).map(p => p.slug);
  const asBefore: Settled = { row: confirmed, ...(owed.length ? { commit: owed } : {}) };
  const again: Settled = { ...asBefore, stale: [...slugs, ...w.stale.map(s => s.slug)] };
  if (w.first === 1) again.result = { action: 'whole', before: confirmed, stale: again.stale };
  const redo = untouched && known.every(source.has);
  const written = present && stale.every(p => !p.live) && states.every((s, i) => s === 'new' || w.parts[i]!.was?.sum === undefined);
  // Files of a checkout may not be committed yet, so there the write is made again while the source has all of it.
  if (redo && (!written || place.checkout)) return again;
  const done = async (row: ArchiveLedgerEntry): Promise<Settled> => {
    const commit = [...new Set([...owed, ...pages.filter((p, i) => states[i] === 'new' && !p.synced).map(p => p.slug)])];
    if (!commit.length) await save?.(row);
    return { row, ...(commit.length ? { commit } : {}) };
  };
  const { source_id, harness, conversation_key_hash, day } = before;
  const keys = { source_id, harness, conversation_key_hash, day };
  if (written) {
    // The coordinator's receipt for this very text: archive.ts confirms it (voice links, embedding hold).
    if (pending?.requests.length && w.first === 1 && w.next.hash === opts.contentHash) return { row: { ...keys, ...w.next, hash: undefined, pending } };
    return done({ ...keys, ...w.next });
  }

  if (!staleGone && states.every(s => s === 'absent' || (confirmed && (s === 'old' || s === 'foreign')))) return asBefore;
  // Under another slug, the confirmed pages are still the day's while they are all there.
  if (w.first === 1 && confirmed && confirmed.slug !== w.next.slug && !staleGone) return asBefore;
  // Some pages are written, some are not, and the source or a person changed since: the pages stay as they are.
  const sameDay = w.first === 1 ? [...pages, ...stale.filter(p => p.live && confirmed?.slug === w.next.slug)] : [...await readDayPages(engine, place, dayPartSlugs(w.next.slug!, 1, w.first - 1)), ...pages];
  // Someone else's page can have one of the part numbers.
  const foreign = [...(w.next.holes ?? []), ...states.flatMap((s, i) => (s === 'foreign' ? [w.first + i] : []))];
  const live = sameDay.filter((p, i) => p.live && !foreign.includes(i + 1));
  if (!live.length && !foreign.length) return asBefore;
  const text = compareDayText(pageTexts(opts, live), known, source.blocks);
  const anyEdited = states.includes('edited') || changed.size > 0 || live.some(p => p.others);
  const on = (id: string, ok: (s: string) => boolean) => w.parts.map((p, i) => (p.ids.includes(id) ? states[i]! : null)).filter(s => s !== null).every(ok);
  const inAttempt = new Set(w.parts.flatMap(p => p.ids));
  const inConfirmed = new Set(confirmed?.ids ?? []);
  const held = known.filter(id => (inAttempt.has(id) && on(id, s => s === 'new' || s === 'edited'))
    || (inConfirmed.has(id) && (w.first > 1 || anyEdited)) || (!source.has(id) && (inConfirmed.has(id) || !inAttempt.has(id))) || text.holds(id));
  const numbers = live.map(p => sameDay.indexOf(p) + 1);
  const parts = Math.max(...numbers, ...foreign);
  const holes = Array.from({ length: parts }, (_, i) => i + 1).filter(n => !numbers.includes(n));
  return done({
    ...keys, slug: w.next.slug, hash: textSum(live.map(p => p.body ?? '').join('\n\n')), complete: false, parts, messages: held.length, ids: held, redaction: confirmed?.redaction ?? w.next.redaction, kept: true,
    sums: Array.from({ length: parts }, (_, i) => { const p = sameDay[i]; return p && live.includes(p) && !p.others && !changed.has(p.slug) && states[i - (w.first - 1)] !== 'edited' ? sumOf(p) : null; }),
    ...(holes.length ? { holes } : {}),
  });
}

/** A receipt recorded by a release without writing: published means confirmed, still queued means wait, anything else is written again. */
async function settleOlderReceipt(engine: BrainEngine, before: ArchiveLedgerEntry, opts: OpenClawDayOpts): Promise<Settled> {
  const { pending, ...rest } = before;
  if (pending!.hash === opts.contentHash) return { row: before };
  const rows = await engine.executeRaw<{ state: string }>('SELECT state FROM persistence_requests WHERE request_id::text = ANY($1::text[])', [pending!.requests]);
  if (rows.some(r => !isTerminalWriteState(r.state as WriteRequestState | 'deferred'))) return { row: before, result: { action: 'wait', before } };
  if (rows.length !== pending!.requests.length || rows.some(r => r.state !== 'committed')) return { row: undefined };
  const row = { ...rest, hash: pending!.hash, complete: pending!.complete };
  await opts.save?.(row);
  return { row };
}

const FINISHED = 'an interrupted write of this day was finished with the text it had written';
const DELETED = 'a page of this day was deleted, so the archive does not write the day again; restore the page to go on archiving it';

export async function planOpenClawDay(engine: BrainEngine, opts: OpenClawDayOpts): Promise<OpenClawDayPlan> {
  const source = daySource(opts);
  const settled = await settle(engine, opts, source);
  if (settled.result) return settled.result;
  const plan = await planSettledDay(engine, opts, source, settled);
  if (!settled.commit) return plan;
  if (plan.action === 'extend') return { ...plan, again: settled.commit };
  return { action: 'commit', before: plan.before, slugs: settled.commit, message: FINISHED };
}

async function planSettledDay(engine: BrainEngine, opts: OpenClawDayOpts, source: DaySource, { row: before, stale }: Settled): Promise<OpenClawDayPlan> {
  const { place, conv, dayInput, raw } = opts;
  if (!before?.slug || !before.hash) return { action: 'whole', before, stale };
  const slug = before.slug;
  const pages = await readDayPages(engine, place, holdsParts(before));
  if (pages.some(p => !p.live)) return { action: 'leave', before, message: DELETED };
  // A row from before the archive recorded which messages a day holds.
  if (!before.ids) {
    const fewer = (before.messages ?? 0) > dayInput.slice.messages.length;
    return fewer || changedWithoutIds(opts, before, pages, source) ? { action: 'leave', before, message: (fewer ? 'OpenClaw no longer shows every message of this day' : 'a page of this day was edited') + ', so its pages stay as they are' } : { action: 'whole', before, stale };
  }
  if (before.hash === opts.contentHash && !before.kept) {
    // The pages are there, edited or not, and there is nothing new: a hold that ended is no reason to write them again.
    const { held: _, ...same } = before;
    return { action: 'whole', before: same, stale };
  }

  const lost = before.ids.some(id => !source.has(id));
  const { edited, text } = dayEdited(opts, before, pages, source);
  // As a whole, the day would take the part numbers of pages the archive did not write.
  const last = before.parts ?? 1;
  const taken = !!before.holes?.length || (await readDayPages(engine, place, dayPartSlugs(slug, last + 1, opts.parts))).some(p => p.live && !p.ours && !stale?.includes(p.slug));
  if (!lost && !edited && !taken) return { action: 'whole', before, stale };

  const has = new Set(before.ids);
  const cut = new Set(conv.shortened?.cut ?? []);
  const copyOf = new Map([...source.copies.values()].filter(c => has.has(c.id)).map(c => [c.of, c.id]));
  const removed: string[] = [];
  const indexes = dayInput.slice.indexes.filter(i => {
    const id = archiveMessageId(raw[i]!);
    if (has.has(id)) return false;
    const copy = copyOf.get(id);
    if (copy) {
      if (edited && !text.holds(copy)) { removed.push(id); return false; }
      return true;
    }
    if (!cut.has(id)) return true;
    // OpenClaw returned this message cut. The archive may have had it whole: then a page still has it, or a person took
    // it out. Either way the shorter text is not written beside it.
    if (lost && edited) return false;
    const block = source.blocks(id)[0] ?? '';
    const shown = raw[i]!.text === OMITTED ? block.slice(0, block.indexOf(OMITTED)) : block.slice(0, CUT_OPENING);
    return !text.rest.some(r => r.startsWith(shown));
  });
  const message = (lost ? 'OpenClaw no longer shows every message of this day' : edited ? 'a page of this day was edited' : 'another page has one of the part numbers of this day')
    + ', so its pages stay as they are' + (indexes.length ? ' and newer messages follow in a further part' : '')
    + (removed.length ? '; ' + removed.length + ' long message(s) that were cut in the archive stay as edited' : '');
  if (!indexes.length) return { action: 'leave', before, message };
  const at = new Map(dayInput.slice.indexes.map((i, n) => [i, dayInput.slice.messages[n]!]));
  const slice = { day: dayInput.day, indexes, messages: indexes.map(i => at.get(i)!) };
  // A page nobody recorded is not written over: the next parts take the first numbers that are free for all of them,
  // and for a few more, because a longer number can take a part over its size.
  const room = renderArchiveDay({ ...dayInput, slice, after: { slug, first: last + 1 } }).parts.length + SPARE_PARTS;
  let first = last + 1;
  for (const n of (await livePartNumbers(engine, place, slug)).filter(n => n > last && !stale?.includes(archivePartSlug(slug, n)))) if (n < first + room) first = n + 1; else break;
  return { action: 'extend', before, stale, message, removed, after: { slug, first }, slice };
}

/** The run errors for text OpenClaw has and did not return: one per conversation, day and cause, none for a day whose page was deleted. */
export async function gapErrors(engine: BrainEngine, opts: {
  place: PagePlace;
  gaps: readonly ArchiveGap[];
  ledger: ReadonlyMap<string, ArchiveLedgerEntry>;
  dayOf: (ts: string) => string;
  /** The last day the run covers. */
  to: string;
  /** A run that reads only the newest days: sessions OpenClaw did not list are a note there, not a failure. */
  info?: string[];
  covers: (day: string) => boolean;
}): Promise<ArchiveRunError[]> {
  const groups = new Map<string, { gap: ArchiveGap; day: string; hash: string; count: number; retry?: true }>();
  for (const gap of opts.gaps) {
    if (!gap.conversationKey && opts.info) { opts.info.push(gap.message); continue; }
    const at = opts.dayOf(gap.at);
    // What is missing may be older than its day, so a run over older days reports it too.
    const day = gap.older && at > opts.to ? opts.to : at;
    if (!opts.covers(day)) continue;
    const hash = transcriptFullId(gap.conversationKey);
    const key = [hash, day, gap.code, gap.message].join('\u0000');
    const group = groups.get(key);
    if (group) Object.assign(group, { count: group.count + 1 }, gap.retry ? { retry: true } : {});
    else groups.set(key, { gap, day, hash, count: 1, ...(gap.retry ? { retry: true } : {}) });
  }
  const out: ArchiveRunError[] = [];
  for (const { gap, day, hash, count, retry } of groups.values()) {
    const row = opts.ledger.get('openclaw.' + hash + '.' + day);
    if (row && !gap.older && await dayDeleted(engine, opts.place, row)) continue;
    out.push({ harness: 'openclaw', reader: 'openclaw-gateway', day, ...(gap.conversationKey ? { conversation_key_hash: hash } : {}), code: gap.code, message: gap.message + (count > 1 ? ' (' + count + ' messages on ' + day + ')' : ' (' + day + ')'), ...(retry ? { retry } : {}) });
  }
  return out;
}
