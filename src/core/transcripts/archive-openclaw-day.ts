/**
 * archive-openclaw-day.ts — how the archive writes an OpenClaw day whose pages it can't simply write again.
 *
 * The archive renders a day from what the source shows now. For OpenClaw that can lack something the day's pages have:
 * OpenClaw dropped messages (a reset it can't read past, a deletion), or a person edited a page or deleted one. Writing
 * the day again would then lose the old text, or bring back what the person removed. So:
 *
 *   - a page of the day was deleted: the day is left alone;
 *   - messages are missing from the source, or a page was edited: the pages stay as they are, and what was said since
 *     is written after them as further parts of the same day (the ledger row's kept names those pages);
 *   - everything is there and nothing was edited: the day is written again as a whole, like any other.
 *
 * Also here: a Gateway conversation merged with the session files of the same session, and the run errors for text the
 * Gateway has but did not return (openclaw-full-text.ts).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { LEGACY_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';
import { archiveMessageId } from './archive-message-id.ts';
import { dayPartSlugs, renderArchiveDay, type ArchiveDayInput, type DaySlice } from './archive-day.ts';
import { OMITTED, type ArchiveGap } from './openclaw-full-text.ts';
import type { RedactedSession } from './render.ts';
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

/** The author of a page the archive wrote and nobody changed since (pages.content_author). */
const ARCHIVE_AUTHOR = 'cli:transcripts-archive';

/** This much of a cut message's opening tells it apart from any other. */
const CUT_OPENING = 2_000;

interface LivePage { slug: string; author: string | null; body: string }

/** Where the archive's pages are: a source, and the checkout when git is their parent (a page there can be ahead of its row, or not synced yet). */
export interface PagePlace { sourceId: string; checkout?: string }

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();
const fileOf = (checkout: string, slug: string) => join(checkout, slug + '.md');

/** Which of these pages are live, and who the row says wrote their text. In a checkout the file decides; only a page written before there was a checkout has no file to look for. */
async function liveAuthors(engine: BrainEngine, { sourceId, checkout }: PagePlace, slugs: string[]): Promise<Map<string, string | null>> {
  const rows = await engine.executeRaw<{ slug: string; author: string | null; source_path: string | null }>(
    'SELECT slug, source_path, CASE WHEN content_author_hash = content_hash THEN content_author END AS author FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL', [sourceId, slugs]);
  const stored = new Map(rows.filter(r => !checkout || !r.source_path).map(r => [r.slug, r.author]));
  return new Map(slugs.flatMap(slug => (checkout && existsSync(fileOf(checkout, slug)) ? [[slug, null] as const] : stored.has(slug) ? [[slug, stored.get(slug) ?? null] as const] : [])));
}

/** Those of these pages that are live, in order. */
async function livePages(engine: BrainEngine, place: PagePlace, slugs: string[]): Promise<LivePage[]> {
  const out: LivePage[] = [];
  for (const [slug, author] of await liveAuthors(engine, place, slugs)) {
    const file = place.checkout && fileOf(place.checkout, slug);
    const page = file && existsSync(file) ? null : await engine.getPage(slug, { sourceId: place.sourceId });
    out.push({ slug, author, body: squash(page ? (page.compiled_truth ?? '') + ' ' + (page.timeline ?? '') : file ? readFileSync(file, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '') : '') });
  }
  return out;
}

/** The pages the ledger says hold this day: all of them once a write is confirmed, else those of an earlier confirmed write. */
const confirmedParts = (row: ArchiveLedgerEntry): number => (row.hash ? row.parts ?? 1 : row.kept?.parts ?? 0);

/** Whether a page the archive wrote for this day is gone: someone deleted it, and the day is not written again. */
export async function archiveDayDeleted(engine: BrainEngine, place: PagePlace, row: ArchiveLedgerEntry | undefined): Promise<boolean> {
  const parts = row ? confirmedParts(row) : 0;
  return !!row?.slug && parts > 0 && (await liveAuthors(engine, place, dayPartSlugs(row.slug, 1, parts))).size < parts;
}

export type OpenClawDayPlan =
  /** Write the day as a whole. */
  | { action: 'whole' }
  /** Write nothing; the pages stay as they are. */
  | { action: 'leave'; message: string }
  /** Keep the pages and write these messages after them. */
  | { action: 'extend'; message: string; slice: DaySlice; after: { slug: string; first: number }; kept: NonNullable<ArchiveLedgerEntry['kept']> };

export async function planOpenClawDay(engine: BrainEngine, opts: {
  place: PagePlace;
  conv: ArchiveConversation;
  before: ArchiveLedgerEntry | undefined;
  /** The day rendered as a whole hashes to this. */
  contentHash: string;
  dayInput: ArchiveDayInput;
  /** The session's messages before redaction, index for index with the redacted ones. */
  raw: readonly TranscriptMessage[];
  redactionVersion: string;
  redact: (session: ParsedSession) => RedactedSession;
}): Promise<OpenClawDayPlan> {
  const { place, conv, before, dayInput, raw } = opts;
  if (!before?.slug || !confirmedParts(before)) return { action: 'whole' };
  if (await archiveDayDeleted(engine, place, before)) return { action: 'leave', message: 'a page of this day was deleted, so the archive does not write the day again; restore the page to go on archiving it' };
  if (before.hash === opts.contentHash || !before.ids) return { action: 'whole' };

  const slug = before.slug;
  const indexOf = new Map(dayInput.slice.indexes.map(i => [archiveMessageId(raw[i]!), i]));
  const copies = new Map((conv.shortened?.copies ?? []).map(c => [c.id, c]));
  const inSource = (id: string) => indexOf.has(id) || copies.has(id);

  let cutSession: RedactedSession | undefined;
  /** The blocks a message was written as: the page text that shows whether someone removed or changed it. */
  const blocks = (id: string): string[] => {
    const copy = copies.get(id);
    const index = indexOf.get(copy && !indexOf.has(id) ? copy.of : id);
    if (index === undefined) return [];
    let redacted = dayInput.redacted;
    if (copy && !indexOf.has(id)) {
      const texts = new Map(before.ids!.flatMap(old => { const c = copies.get(old); return c ? [[c.of, c.text] as const] : []; }));
      redacted = cutSession ??= opts.redact({ ...conv.session, messages: raw.map(m => { const text = texts.get(archiveMessageId(m)); return text === undefined ? m : { ...m, text }; }) });
    }
    const slice = { day: dayInput.day, messages: [redacted.session.messages[index]!], indexes: [index] };
    return renderArchiveDay({ ...dayInput, redacted, slice }).parts.map(p => squash(p.body));
  };
  const holds = (pages: LivePage[], id: string) => { const found = blocks(id); return found.length > 0 && found.every(b => pages.some(p => p.body.includes(b))); };
  /** Text the archive verifiably wrote is as it was written. Text nobody vouches for (a git checkout, an edit without a name) is compared: something is gone from it, or something was added. */
  const edited = (pages: LivePage[], ids: string[]): boolean => {
    if (pages.some(p => p.author && p.author !== ARCHIVE_AUTHOR && !p.author.startsWith(LEGACY_AUTHOR_PREFIX))) return true;
    if (pages.every(p => p.author === ARCHIVE_AUTHOR) || before.redaction !== opts.redactionVersion) return false;
    const written = ids.flatMap(blocks).sort((a, b) => b.length - a.length);
    return ids.some(id => inSource(id) && !holds(pages, id)) || pages.some(p => written.reduce((rest, block) => rest.replaceAll(block, ''), p.body).trim() !== '');
  };

  const pages = await livePages(engine, place, dayPartSlugs(slug, 1, confirmedParts(before)));
  const lost = before.ids.some(id => !inSource(id));
  const wasEdited = edited(pages, before.hash ? before.ids : before.kept!.ids);
  if (!lost && !wasEdited) return { action: 'whole' };

  // The parts written after kept pages may be written again while they are whole and unedited; otherwise they are kept too.
  let kept = before.kept;
  if (kept && before.hash) {
    const first = new Set(kept.ids);
    const later = before.ids.filter(id => !first.has(id));
    if (later.some(id => !inSource(id)) || edited(pages.slice(kept.parts), later)) kept = undefined;
  }
  kept ??= { parts: before.parts ?? 1, messages: before.messages ?? before.ids.length, ids: before.ids };

  const keptPages = pages.slice(0, kept.parts);
  const keptEdited = edited(keptPages, kept.ids);
  const has = new Set(kept.ids);
  const cut = new Set(conv.shortened?.cut ?? []);
  const copyOf = new Map<string, string>();
  for (const c of copies.values()) if (has.has(c.id)) copyOf.set(c.of, c.id);
  let removed = 0;
  const indexes = dayInput.slice.indexes.filter(i => {
    const id = archiveMessageId(raw[i]!);
    if (has.has(id)) return false;
    const copy = copyOf.get(id);
    if (copy && keptEdited && !holds(keptPages, copy)) { removed++; return false; }
    // OpenClaw returned this message cut: never write the shorter text beside a page that already has it. A row that
    // only names the message holds no text to keep.
    if (!copy && cut.has(id)) {
      const block = blocks(id)[0] ?? '';
      const shown = raw[i]!.text === OMITTED ? block.slice(0, block.indexOf(OMITTED)) : block.slice(0, CUT_OPENING);
      return !keptPages.some(p => p.body.includes(shown));
    }
    return true;
  });
  const message = (lost ? 'OpenClaw no longer shows every message of this day' : 'a page of this day was edited')
    + ', so its pages stay as they are' + (indexes.length ? ' and newer messages follow in further parts' : '')
    + (removed ? '; ' + removed + ' long message(s) that were cut in the archive stay as edited' : '');
  if (!indexes.length) return { action: 'leave', message };
  const at = new Map(dayInput.slice.indexes.map((i, n) => [i, dayInput.slice.messages[n]!]));
  return { action: 'extend', message, kept, after: { slug, first: kept.parts + 1 }, slice: { day: dayInput.day, indexes, messages: indexes.map(i => at.get(i)!) } };
}

/** The run errors for text OpenClaw has and did not return: one per conversation, day and cause, none for a day whose page was deleted. */
export async function gapErrors(engine: BrainEngine, opts: {
  place: PagePlace;
  gaps: readonly ArchiveGap[];
  ledger: ReadonlyMap<string, ArchiveLedgerEntry>;
  dayOf: (ts: string) => string;
  covers: (day: string) => boolean;
}): Promise<ArchiveRunError[]> {
  const groups = new Map<string, { gap: ArchiveGap; day: string; hash: string; count: number }>();
  for (const gap of opts.gaps) {
    const day = opts.dayOf(gap.at);
    if (!opts.covers(day)) continue;
    const hash = transcriptFullId(gap.conversationKey);
    const key = [hash, day, gap.code, gap.message].join('\u0000');
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { gap, day, hash, count: 1 });
  }
  const out: ArchiveRunError[] = [];
  for (const { gap, day, hash, count } of groups.values()) {
    if (await archiveDayDeleted(engine, opts.place, opts.ledger.get('openclaw.' + hash + '.' + day))) continue;
    out.push({ harness: 'openclaw', reader: 'openclaw-gateway', day, conversation_key_hash: hash, code: gap.code, message: gap.message + (count > 1 ? ' (' + count + ' messages on ' + day + ')' : ' (' + day + ')') });
  }
  return out;
}
