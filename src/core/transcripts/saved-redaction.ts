/**
 * What the transcript lanes hide while saving, and how a page an earlier run redacted keeps what it hid.
 *
 * `secrets.on_write` decides (persistence/on-write-mode.ts). Off, the default: text is saved as it was given, and only the
 * user's own patterns (~/.gbrain/harvest-private-patterns.txt) are applied. On: the credential scan and the built-in
 * patterns (harvest-lint.ts) run too.
 *
 * A saved page is the record of what was hidden: rendering a chat again must neither bring a hidden value back nor hide
 * one that was saved in the clear. So each message takes the place of its stored block (same minute, same text around
 * whatever that block hides) and keeps exactly the markers that block has, secret-store ids included; a message the page
 * doesn't hold is new and follows the setting. Hidden text that no message accounts for means that the source changed:
 * a message that only got longer keeps its markers and the added words follow the setting; any other one the page
 * doesn't hold is hidden the way earlier versions did, except words the page shows.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { materializeSegmentedBody } from '../page-body/ingest.ts';
import { redactsWhileSaving } from '../persistence/on-write-mode.ts';
import { openSpooled } from '../secret-store/spool.ts';
import { entryRow, occurrencesOf, openEntry, recordOccurrence, STORE_MARKER } from '../secret-store/store.ts';
import { OVERLAP_MESSAGES, loadImportRedactionPatterns, loadUserRedactionPatterns, redactSession, speakerLabel, type ImportRedactionPattern, type RedactedSession } from './render.ts';
import type { ParsedSession } from './types.ts';

const HIDDEN = '<REDACTED:';
/** What a page has besides two equal messages, at most: their anchors and the breaks between them. */
const PAGE_ROOM = 1024;
const MARKER = /<REDACTED:[^<>\s]+>/g;
const ANCHOR = /^\*\*([^*]*)\*\* \((\d{4}-\d{2}-\d{2}) (\d{1,2}):(\d{2}) ([AP])M\): ?/;

export interface SaveRedaction {
  /** Whether credentials are hidden (secrets.on_write is on). */
  on: boolean;
  patterns: ImportRedactionPattern[];
  /** The session as this run saves it. */
  redact(session: ParsedSession): RedactedSession;
  /** The session as every version before the setting covered chats saved it. */
  hidden(session: ParsedSession): RedactedSession;
  hiddenPatterns: ImportRedactionPattern[];
}

/** Compiled once per run: the pattern file is read and compiled on every call. */
export function saveRedaction(userPatternsPath?: string): SaveRedaction {
  const on = redactsWhileSaving();
  const hiddenPatterns = loadImportRedactionPatterns(userPatternsPath);
  const patterns = on ? hiddenPatterns : loadUserRedactionPatterns(userPatternsPath);
  const earlier = new WeakMap<ParsedSession, RedactedSession>();
  return {
    on, patterns, hiddenPatterns,
    redact: session => redactSession(session, { patterns, credentials: on }),
    hidden: session => {
      let read = earlier.get(session);
      if (!read) earlier.set(session, read = redactSession(session, { patterns: hiddenPatterns, labeledEcho: true }));
      return read;
    },
  };
}

/**
 * The rules a day was saved under, for the archive ledger. `current` also takes the version the same rules had when
 * chats were always redacted: with the setting off, that alone is no reason to read or write a finished day again.
 */
export function redactionVersions(rules: string, save: SaveRedaction): { write: string; current(version: string | undefined): boolean } {
  const version = (patterns: ImportRedactionPattern[]) =>
    createHash('sha256').update(rules + '\u0000' + patterns.map(p => p.source).join('\u0000')).digest('hex');
  const redacting = version(save.hiddenPatterns);
  const write = save.on ? redacting : `plain:${version(save.patterns)}`;
  return { write, current: v => v === write || (!save.on && v === redacting) };
}

/** One stored message, or one piece of a message too long for a page. */
interface SavedBlock { at: number; speaker: string; text: string }
/** The first block of a page, equal to the last one (`of`) of the page before it. */
interface RepeatedBlock extends SavedBlock { of: SavedBlock }
/**
 * `minutes`: the blocks no message has taken yet, in page order. `repeats`: those a page may repeat from the end of the
 * page before it, or equal messages: only one that stands right after the message it repeats is. `original`: what a secret-store id stands
 * for, null when this host can't read it (throws instead when `must`).
 */
export interface SavedText { titles: string[]; minutes: Map<number, SavedBlock[]>; repeats: RepeatedBlock[]; original: (id: string, must?: boolean) => string | null; newest: number; cronJob: string | null }

/** The stored parts of the page at `slug`, or null when there are none or nothing in them is hidden. */
export async function readSavedText(engine: BrainEngine, sourceId: string, slug: string): Promise<SavedText | null> {
  const rows = await engine.executeRaw<{ id: number; title: string | null; segmented: boolean; body: string; cron_job: string | null; hides: boolean }>(
    `WITH parts AS (
       SELECT id, title, body_storage = 'segmented' AS segmented, concat_ws(E'\\n', compiled_truth, timeline) AS body, frontmatter FROM pages
        WHERE source_id = $1 AND deleted_at IS NULL AND (slug = $2 OR starts_with(slug, $2 || '-p'))),
     read AS (SELECT *, strpos(concat_ws(' ', title, body, frontmatter::text), $3) > 0 AS hides FROM parts)
     SELECT id, title, segmented, body, frontmatter->'transcript_archive'->>'cron_job' AS cron_job, hides FROM read
      WHERE EXISTS (SELECT 1 FROM read WHERE hides OR segmented) ORDER BY id`,
    [sourceId, slug, HIDDEN]);
  for (const row of rows) {
    if (!row.segmented) continue;
    const { compiled_truth, timeline } = await materializeSegmentedBody(engine, Number(row.id), sourceId);
    row.body = `${compiled_truth}\n${timeline}`;
  }
  if (!rows.some(row => row.hides || row.body.includes(HIDDEN))) return null;
  const saved: SavedText = { titles: rows.map(r => r.title ?? ''), minutes: new Map(), repeats: [], original: await originals(engine, rows.map(row => [row.title, row.cron_job, row.body].join('\n'))), newest: Number.NEGATIVE_INFINITY, cronJob: rows.find(r => r.cron_job)?.cron_job ?? null };
  // Two equal messages stand on either side of a page break only when both don't fit on one page (render.ts); two pairs never do.
  const largest = Math.max(...rows.map(row => Buffer.byteLength(row.body)));
  let previous: SavedBlock[] = [];
  for (const { body } of rows) {
    const blocks: SavedBlock[] = [];
    for (const line of body.split('\n')) {
      const anchor = ANCHOR.exec(line);
      if (anchor) {
        const [, speaker, day, hour, minute, half] = anchor;
        const at = Date.parse(`${day}T00:00:00Z`) + ((Number(hour) % 12 + (half === 'P' ? 12 : 0)) * 60 + Number(minute)) * 60_000;
        blocks.push({ at, speaker: speaker!, text: line.slice(anchor[0].length) });
      } else if (blocks.length) blocks[blocks.length - 1]!.text += `\n${line}`;
    }
    blocks.forEach((block, i) => { block.text = i < blocks.length - 1 ? block.text.replace(/\n$/, '') : block.text.trimEnd(); });
    const same = (a: SavedBlock, b: SavedBlock) => a.at === b.at && a.speaker === b.speaker && a.text.trimEnd() === b.text.trimEnd();
    let repeated = Math.min(previous.length, blocks.length, OVERLAP_MESSAGES);
    while (repeated > 0 && !blocks.slice(0, repeated).every((block, i) => same(block, previous[previous.length - repeated + i]!))) repeated--;
    for (const [i, block] of blocks.entries()) {
      if (i < repeated) {
        if (repeated === 1 && 2 * Buffer.byteLength(block.text) + PAGE_ROOM >= largest) saved.repeats.push(Object.assign(block, { of: previous[previous.length - 1]! }));
        continue;
      }
      const minute = saved.minutes.get(block.at);
      if (minute) minute.push(block);
      else saved.minutes.set(block.at, [block]);
      saved.newest = Math.max(saved.newest, block.at);
    }
    previous = blocks;
  }
  return saved;
}

/** Reads what the secret-store ids in `texts` stand for, one at a time and only when asked. */
export async function originals(engine: BrainEngine, texts: string[]): Promise<SavedText['original']> {
  const open = new Map<string, () => string>();
  for (const id of new Set(texts.flatMap(text => [...text.matchAll(STORE_MARKER)].map(marker => marker[2]!)))) {
    const row = await entryRow(engine, id).catch(error => { if (error?.code === 'not_found') return null; throw error; });
    open.set(id, () => (row ? openEntry(row) : openSpooled(id)?.value ?? ''));
  }
  return (id, must = false) => {
    try {
      return neutralizeOutsideText(open.get(id)?.() ?? '') || null;
    } catch (error) {
      if (must) throw error;
      return null;
    }
  };
}

const storeId = (marker: string) => /:(ss_[0-9a-f]{12})>$/.exec(marker)?.[1];

interface Span { from: number; to: number; marker: string }

/** What `read` hides of `text`, or null when the rest of them differs; `prefix`: `text` may go on after `read`. */
function hiddenSpans(text: string, read: string, prefix = false): Span[] | null {
  const around = read.split(MARKER);
  const markers = read.match(MARKER) ?? [];
  const spans: Span[] = [];
  let at = 0;
  for (const [i, piece] of around.entries()) {
    const last = i === around.length - 1 && !prefix;
    const found = i === 0 ? 0 : last ? text.length - piece.length : text.indexOf(piece, at + 1);
    if (found < (i === 0 ? 0 : at + 1) || !text.startsWith(piece, found)) return null;
    if (i > 0) spans.push({ from: at, to: found, marker: markers[i - 1]! });
    at = found + piece.length;
  }
  return prefix || at === text.length ? spans : null;
}

/**
 * What `stored` hides of `text`, or null when it wasn't saved from it. Each value must be the one its secret-store id
 * stands for, or something `earlier` (the text as earlier versions saved it) hides too: a message that grew at its source
 * isn't taken for a long hidden value.
 */
function storedSpans(text: string, stored: string, earlier: () => string | undefined, original: SavedText['original'] = () => null): Span[] | null {
  const spans = hiddenSpans(text, stored);
  if (!spans?.length) return spans;
  let known: Span[] | undefined;
  const right = ({ from, to, marker }: Span) => {
    const id = storeId(marker);
    const value = id ? original(id) : null;
    if (value !== null) return text.slice(from, to) === value;
    known ??= hiddenSpans(text, earlier() ?? '') ?? [];
    return known.some(k => k.from <= from && to <= k.to);
  };
  return spans.every(right) ? spans : null;
}

/** What `stored` hides of the start of `text`, when `text` is the same message with more after it; null when it isn't. */
function grownSpans(text: string, stored: string, earlier: () => string, original: SavedText['original']): Span[] | null {
  const start = stored.replace(/<REDACTED:[^<>\s]+>$/, '');
  const spans = hiddenSpans(text, start, true);
  if (!spans || !stored.includes(HIDDEN)) return null;
  let end = start.length + spans.reduce((n, { from, to, marker }) => n + to - from - marker.length, 0);
  if (start !== stored) {
    const marker = stored.slice(start.length);
    const id = storeId(marker);
    const value = id ? original(id) : null;
    const to = value !== null ? (text.startsWith(value, end) ? end + value.length : -1) : (hiddenSpans(text, earlier()) ?? []).find(k => k.from === end)?.to ?? -1;
    if (to < 0) return null;
    spans.push({ from: end, to, marker });
    end = to;
  }
  return storedSpans(text.slice(0, end), stored, () => hide(text.slice(0, end), [], (hiddenSpans(text, earlier()) ?? []).filter(s => s.to <= end)), original);
}

/** `text` with `spans` hidden, and the parts of `more` that none of them touches. */
function hide(text: string, spans: Span[], more: Span[]): string {
  let out = '';
  let at = 0;
  for (const { from, to, marker } of [...spans, ...more.filter(m => !spans.some(s => s.from < m.to && m.from < s.to))].sort((a, b) => a.from - b.from || b.to - a.to)) {
    if (from < at) continue;
    out += text.slice(at, from) + marker;
    at = to;
  }
  return out + text.slice(at);
}

/** A stored speaker with its markers as they were before speakerLabel took their colon. */
const storedSpeaker = (label: string) => label.replace(/<REDACTED ([^<>]+)>/g, (_, rule: string) => `<REDACTED:${rule.replaceAll(' ', ':')}>`);

/** Takes the block that holds `text`, or the run of pieces of a message too long for one page, out of `blocks`. */
function takeBlock(blocks: SavedBlock[], label: string, text: string, earlier: () => string, original: SavedText['original']): { spans: Span[]; speaker: string; block?: SavedBlock } | null {
  const spoken = (block: SavedBlock) => hiddenSpans(label, storedSpeaker(block.speaker)) !== null;
  for (const named of [true, false]) {
    for (const [i, block] of blocks.entries()) {
      const spans = named && !spoken(block) ? null : storedSpans(text, block.text.trimEnd(), earlier, original);
      if (!spans) continue;
      blocks.splice(i, 1);
      return { spans, speaker: storedSpeaker(block.speaker), block };
    }
  }
  for (let from = 0; from < blocks.length - 1; from++) {
    const { speaker, text: piece } = blocks[from]!;
    if (!piece || !spoken(blocks[from]!) || !hiddenSpans(text, piece, true)) continue;
    let joined = piece;
    for (let to = from + 1; blocks[to]?.speaker === speaker; to++) {
      const seam = [`${joined}\n${blocks[to]!.text}`, joined + blocks[to]!.text].find(run => hiddenSpans(text, run.trimEnd(), true));
      if (seam === undefined) break;
      joined = seam;
      const spans = storedSpans(text, joined.trimEnd(), earlier, original);
      if (!spans) continue;
      blocks.splice(from, to - from + 1);
      return { spans, speaker: storedSpeaker(speaker) };
    }
  }
  return null;
}

function occurrences(text: string, value: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) found.push(at);
  return found;
}

/** A title, speaker or metadata string: `saves`, or as `stored` hides it when it's the same text. New text follows the setting; when that can't be told, it's hidden the way earlier versions did. */
function keepHiddenField(saves: string, stored: string, earlier: () => string | undefined, original: SavedText['original']): string | undefined {
  const read = (id: string) => original(id, true);
  if (storedSpans(saves, stored, earlier, read)) return stored;
  const values = (stored.match(MARKER) ?? []).map(marker => storeId(marker)).map(id => (id ? read(id) : null));
  return values.every(value => value !== null && !saves.includes(value) && !neutralizeOutsideText(saves).includes(value)) ? saves : earlier();
}

const hiddenCount = (text: string | undefined) => (text ? text.split(HIDDEN).length - 1 : 0);

/**
 * `saves` (`session` as this run saves it), with what the stored page hides hidden as it is there. `earlier`: the session
 * as earlier versions saved it, read only where the page hides something. `only`: the messages the page holds. `added`:
 * whether a message is known to be new to the page; without it, one that matches a stored block is taken for that one.
 */
export function keepHidden(session: ParsedSession, saves: RedactedSession, earlier: () => RedactedSession, saved: SavedText, only: readonly number[] = saves.session.messages.map((_, i) => i), added: (i: number) => boolean = () => false): RedactedSession {
  let redactionCount = saves.redactionCount;
  const keep = <T extends string | undefined>(plain: T, hidden: T): T => {
    redactionCount += Math.max(0, hiddenCount(hidden) - hiddenCount(plain));
    return hidden;
  };
  const minuteOf: number[] = [];
  let carried = saves.session.meta.startedAt || saves.session.messages.find(m => m.timestamp)?.timestamp || '';
  for (const message of saves.session.messages) {
    carried = message.timestamp || carried;
    minuteOf.push(Math.floor(Date.parse(carried) / 60_000) * 60_000);
  }
  const messages = [...saves.session.messages];
  const texts = (i: number) => {
    const whole = neutralizeOutsideText(session.messages[i]!.text);
    const text = whole.trimEnd();
    return { text, rest: whole.slice(text.length), before: () => neutralizeOutsideText(earlier().session.messages[i]!.text).trimEnd(),
      now: () => hiddenSpans(text, neutralizeOutsideText(messages[i]!.text).trimEnd()) ?? [] };
  };
  const set = (i: number, text: string | null, speaker: string | undefined) => {
    const message = messages[i]!;
    messages[i] = { ...message, ...(text === null ? {} : { text: keep(message.text, text) }), ...(speaker === undefined ? {} : { speaker: keep(message.speaker, speaker) }) };
  };
  /** The speaker of message `i`, whose stored block (or one of the blocks it may have been) names `labels`. */
  const spoken = (i: number, labels: string[]) => {
    const hidden = labels.filter(label => label.includes(HIDDEN));
    if (!hidden.length) return undefined;
    const label = speakerLabel(messages[i]!);
    const before = () => storedSpeaker(speakerLabel(earlier().session.messages[i]!));
    const kept = keepHiddenField(label, hidden.find(stored => storedSpans(label, stored, before, id => saved.original(id, true))) ?? hidden[0]!, before, saved.original);
    return kept === label ? undefined : kept;
  };
  const missing: number[] = [];
  const takenBy = new Map<SavedBlock, number>();
  for (const [place, i] of only.entries()) {
    if (added(i)) continue;
    const { text, rest, before, now } = texts(i);
    const take = (from: SavedBlock[]) => takeBlock(from, speakerLabel(messages[i]!), text, before, saved.original);
    const block = take(saved.minutes.get(minuteOf[i]!) ?? [])
      ?? take(saved.repeats.filter(({ at, of }) => at === minuteOf[i] && takenBy.get(of) === place - 1));
    if (block?.block) takenBy.set(block.block, place);
    if (block) set(i, block.spans.length ? hide(text, block.spans, now()) + rest : null, spoken(i, [block.speaker]));
    else missing.push(i);
  }
  const hides = (block: SavedBlock) => block.text.includes(HIDDEN) || storedSpeaker(block.speaker).includes(HIDDEN);
  for (const i of missing) {
    const minute = saved.minutes.get(minuteOf[i]!);
    const left = minute ?? [...saved.minutes.values()].flat();
    if (!left.some(hides)) continue;
    const { text, rest, before, now } = texts(i);
    let grown: Span[] | null = null;
    const at = (minute ?? []).findIndex(block => hiddenSpans(speakerLabel(messages[i]!), storedSpeaker(block.speaker)) && (grown = grownSpans(text, block.text.trimEnd(), before, saved.original)) !== null);
    if (at >= 0) {
      const [block] = minute!.splice(at, 1);
      set(i, hide(text, grown!, now()) + rest, spoken(i, [storedSpeaker(block!.speaker)]));
      continue;
    }
    const other = earlier().session.messages[i]!;
    const speaker = spoken(i, left.map(block => storedSpeaker(block.speaker))) ?? (left.some(block => storedSpeaker(block.speaker).includes(HIDDEN)) ? undefined : other.speaker);
    const all = hiddenSpans(text, before());
    if (!all) { set(i, other.text, speaker); continue; }
    const stored = [...new Set(left.flatMap(block => block.text.match(MARKER) ?? []))].flatMap(marker => {
      const id = storeId(marker);
      const value = id ? saved.original(id, true) : null;
      return value === null ? [] : occurrences(text, value).map(from => ({ from, to: from + value.length, marker }));
    });
    const shown = left.flatMap(block => block.text.split(MARKER));
    const own = now();
    const more = all.filter(({ from, to }) => !own.some(s => s.from < to && from < s.to) && !shown.some(piece => piece.includes(text.slice(from, to))));
    set(i, hide(text, stored, [...own, ...more]) + rest, speaker);
  }
  const meta = { ...saves.session.meta };
  const hiddenTitles = saved.titles.map(stored => stored.replace(/ \(part \d+\)$/, '')).filter(stored => stored.includes(HIDDEN));
  if (meta.title !== undefined && hiddenTitles.length) meta.title = keep(meta.title, keepHiddenField(meta.title.trim(), hiddenTitles[0]!, () => earlier().session.meta.title?.trim(), saved.original)!);
  return { ...saves, session: { meta, messages }, redactionCount };
}

/** Session metadata as it goes beside the page: a value the stored copy hides stays hidden. */
export function keepHiddenRaw(saves: Record<string, unknown>, hides: () => Record<string, unknown> | undefined, stored: unknown, original: SavedText['original']): Record<string, unknown> {
  if (!stored || typeof stored !== 'object') return saves;
  const kept = Object.entries(stored).filter(([key, value]) => typeof value === 'string' && value.includes(HIDDEN) && value !== saves[key]);
  if (!kept.length) return saves;
  const value = (key: string, held: string) => (typeof saves[key] === 'string' ? keepHiddenField(saves[key], held, () => hides()?.[key] as string | undefined, original) : saves[key]);
  return { ...saves, ...Object.fromEntries(kept.filter(([key]) => key in saves).map(([key, held]) => [key, value(key, held as string)])) };
}

/**
 * Records where the secret-store markers of a transcript (stored at `baseSlug`) stand in `parts`, before they're written:
 * when a message moves to another page of it, `secrets restore` still finds the marker, and deleting the page it left
 * doesn't delete the original. A marker the store never recorded on this transcript is only text and gets no record.
 */
export async function recordMovedMarkers(engine: BrainEngine, sourceId: string, baseSlug: string, parts: readonly { slug: string; body: string; frontmatter: Record<string, unknown> }[]): Promise<void> {
  const places = new Map<string, Awaited<ReturnType<typeof occurrencesOf>>>();
  for (const { slug, body, frontmatter } of parts) {
    for (const id of new Set([...`${JSON.stringify(frontmatter)}\n${body}`.matchAll(STORE_MARKER)].map(marker => marker[2]!))) {
      if (!places.has(id)) places.set(id, (await occurrencesOf(engine, id)).filter(o => o.source_id === sourceId && !o.commit_sha && o.slug?.replace(/-p\d+$/, '') === baseSlug.replace(/-p\d+$/, '')));
      const known = places.get(id)!;
      if (known.length && !known.some(o => o.slug === slug)) await recordOccurrence(engine, { entryId: id, sourceId, slug, field: known[0]!.field, origin: known[0]!.origin, createdBy: 'transcript moved to another page' });
    }
  }
}

/**
 * One archive day as this run saves it: what its stored page (`slug`, from the ledger) hides stays hidden, in its
 * messages, its metadata and its cron job label. `cronHashLabel` is the label a hidden job name gets in the slug; `cronJob`
 * in the result is the name as the page hides it.
 */
export async function redactedDay(engine: BrainEngine, sourceId: string, save: SaveRedaction, session: ParsedSession, day: {
  redacted: RedactedSession; indexes: readonly number[]; slug?: string; source: string; cronJob?: string; cronHashLabel?: string; added?: (i: number) => boolean;
}): Promise<{ redacted: RedactedSession; messages: ParsedSession['messages']; redactionPatterns: ImportRedactionPattern[]; credentials: boolean; cronJob?: string }> {
  let redacted = day.redacted;
  const saved = day.slug ? await readSavedText(engine, sourceId, day.slug) : null;
  if (saved) redacted = keepHidden(session, redacted, () => save.hidden(session), saved, day.indexes, day.added);
  const hiddenJob = saved?.cronJob?.includes(HIDDEN) === true || (!!day.cronHashLabel && day.slug?.includes(`/${day.cronHashLabel}-`) === true);
  const cronJob = day.cronJob && saved?.cronJob && storedSpans(day.cronJob, saved.cronJob, () => undefined, id => saved.original(id, true))?.length ? saved.cronJob : day.cronJob;
  if (hiddenJob) redacted = { ...redacted, echoValues: save.hidden(session).echoValues };
  const { raw } = redacted.session.meta;
  if (raw && day.slug) {
    const [stored] = await engine.getRawData(day.slug, day.source, { sourceId });
    redacted = { ...redacted, session: { ...redacted.session, meta: { ...redacted.session.meta, raw: keepHiddenRaw(raw, () => save.hidden(session).session.meta.raw, stored?.data, await originals(engine, [JSON.stringify(stored?.data ?? '')])) } } };
  }
  return { redacted, messages: day.indexes.map(i => redacted.session.messages[i]!), redactionPatterns: hiddenJob ? save.hiddenPatterns : save.patterns, credentials: save.on || hiddenJob, cronJob };
}
