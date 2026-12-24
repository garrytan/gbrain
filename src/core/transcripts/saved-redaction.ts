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
 * doesn't hold is new and follows the setting. A message that only got longer at its source keeps its markers. One that
 * changed otherwise is a new text: only a value the secret store holds keeps its marker there, found by the value itself,
 * as does one this run would hide anyway.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { materializeSegmentedBody } from '../page-body/ingest.ts';
import { redactsWhileSaving } from '../persistence/on-write-mode.ts';
import { openSpooled } from '../secret-store/spool.ts';
import { entryRow, occurrencesOf, openEntry, recordOccurrence, STORE_MARKER } from '../secret-store/store.ts';
import { OVERLAP_MESSAGES, loadImportRedactionPatterns, loadUserRedactionPatterns, messageTimes, redactSession, speakerLabel, type ImportRedactionPattern, type RedactedSession } from './render.ts';
import type { ParsedSession } from './types.ts';

const HIDDEN = '<REDACTED:';
/** What a page has besides two equal messages, at most: their anchors and the breaks between them. */
const PAGE_ROOM = 1024;
const MARKER = /<REDACTED:[^<>\s]+>/g;
/** Markers with nothing between them: where one value ends and the next begins can't be seen. */
const MARKERS = /(?:<REDACTED:[^<>\s]+>)+/g;
/** A marker that a page break or the cut of a long title (…) goes through. */
const CUT_MARKER = /<(?:R|RE|RED|REDA|REDAC|REDACT|REDACTE|REDACTED|REDACTED:[^<>\s]*)?(?:…)?$/;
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
export function saveRedaction(userPatternsPath?: string, redact?: SaveRedaction['redact']): SaveRedaction {
  const on = redactsWhileSaving();
  const hiddenPatterns = loadImportRedactionPatterns(userPatternsPath);
  const patterns = on ? hiddenPatterns : loadUserRedactionPatterns(userPatternsPath);
  const earlier = new WeakMap<ParsedSession, RedactedSession>();
  return {
    on, patterns, hiddenPatterns,
    redact: redact ?? (session => redactSession(session, { patterns, credentials: on })),
    hidden: redact ?? (session => {
      let read = earlier.get(session);
      if (!read) earlier.set(session, read = redactSession(session, { patterns: hiddenPatterns, labeledEcho: true }));
      return read;
    }),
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

/**
 * One stored message, or one piece of a message too long for a page. `of`: the last block of the page before, when this
 * one starts a page and may only repeat what that page ends with; a message takes it only right after the one that took `of`.
 */
interface SavedBlock { at: number; speaker: string; text: string; of?: SavedBlock }
/**
 * `minutes`: the blocks no message has taken yet, in page order. `markers`: every marker of the page. `original`: what a
 * secret-store id stands for, null when the store no longer has it; throws when this host can't read it.
 */
export interface SavedText { titles: string[]; markers: string; minutes: Map<number, SavedBlock[]>; original: (id: string) => string | null; cronJob: string | null }

/**
 * The stored parts of the page at `slug`, or null when there are none or nothing in them is hidden. Of a day that stands on
 * several pages, a message that a page before has the same counts once.
 */
export async function readSavedText(engine: BrainEngine, sourceId: string, ...slugs: string[]): Promise<SavedText | null> {
  const rows = await engine.executeRaw<{ id: number; place: number; title: string | null; segmented: boolean; body: string; cron_job: string | null; hides: boolean }>(
    `WITH parts AS (
       SELECT id, place, title, body_storage = 'segmented' AS segmented, concat_ws(E'\\n', compiled_truth, timeline) AS body, frontmatter
         FROM pages JOIN unnest($2::text[]) WITH ORDINALITY AS base(base, place)
           ON slug = base OR (starts_with(slug, base || '-p') AND substr(slug, length(base) + 3) ~ '^[0-9]+$')
        WHERE source_id = $1 AND deleted_at IS NULL),
     read AS (SELECT *, strpos(concat_ws(' ', title, body, frontmatter::text), $3) > 0 AS hides FROM parts)
     SELECT id, place, title, segmented, body, frontmatter->'transcript_archive'->>'cron_job' AS cron_job, hides FROM read
      WHERE EXISTS (SELECT 1 FROM read WHERE hides OR segmented) ORDER BY place, id`,
    [sourceId, slugs, HIDDEN]);
  for (const row of rows) {
    if (!row.segmented) continue;
    const { compiled_truth, timeline } = await materializeSegmentedBody(engine, Number(row.id), sourceId);
    row.body = `${compiled_truth}\n${timeline}`;
  }
  if (!rows.some(row => row.hides || row.body.includes(HIDDEN))) return null;
  const saved: SavedText = { titles: rows.map(r => r.title ?? ''), markers: rows.flatMap(row => row.body.match(MARKER) ?? []).join('\n'), minutes: new Map(), original: await originals(engine, rows.map(row => [row.title, row.cron_job, row.body].join('\n'))), cronJob: rows.find(r => r.cron_job)?.cron_job ?? null };
  // Two equal messages stand on either side of a page break only when both don't fit on one page (render.ts); two pairs never do.
  const largest = Math.max(...rows.map(row => Buffer.byteLength(row.body)));
  let previous: SavedBlock[] = [];
  let before = new Map<number, SavedBlock[]>();
  for (const [n, { body, place }] of rows.entries()) {
    if (n && place !== rows[n - 1]!.place) {
      previous = [];
      before = new Map([...saved.minutes].map(([at, blocks]) => [at, [...blocks]]));
    }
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
    // A page repeats the end of the one before it, never all of it: then the next message would have fit there too.
    let repeated = Math.min(previous.length - 1, blocks.length, OVERLAP_MESSAGES);
    while (repeated > 0 && !blocks.slice(0, repeated).every((block, i) => same(block, previous[previous.length - repeated + i]!))) repeated--;
    // Between two pieces of one message, a page repeats the message before the first piece.
    const [first, last] = previous.slice(-2);
    const between = !repeated && last && blocks.length > 1 && same(blocks[0]!, first!) && blocks[1]!.at === last.at && blocks[1]!.speaker === last.speaker;
    for (const [i, block] of blocks.entries()) {
      if (i < repeated || (between && !i)) {
        if (repeated > 1 || (repeated && 2 * Buffer.byteLength(block.text) + PAGE_ROOM < largest)) continue;
        block.of = previous[previous.length - 1]!;
      }
      const known = before.get(block.at)?.findIndex(other => same(block, other)) ?? -1;
      if (known >= 0) { before.get(block.at)!.splice(known, 1); continue; }
      const minute = saved.minutes.get(block.at);
      if (minute) minute.push(block);
      else saved.minutes.set(block.at, [block]);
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
  return id => open.get(id)?.() || null;
}

/** A stored value as it may stand in a text: as it is, or as it's written into a page body. */
const written = (value: string) => [...new Set([value, neutralizeOutsideText(value)])];
const storeId = (marker: string) => /:(ss_[0-9a-f]{12})>$/.exec(marker)?.[1];

/** What the markers of a span stand for, in order; null for one that says nothing about its value. */
const valuesOf = (markers: string, original: SavedText['original']) => (markers.match(MARKER) ?? []).map(marker => storeId(marker)).map(id => (id ? original(id) : null));

interface Span { from: number; to: number; marker: string }

/** What `read` hides of `text`, or null when the rest of them differs; `prefix`: `text` may go on after `read`. */
function hiddenSpans(text: string, read: string, prefix = false): Span[] | null {
  if (prefix) read = read.replace(CUT_MARKER, '');
  const around = read.split(MARKERS);
  const markers = read.match(MARKERS) ?? [];
  const spans: Span[] = [];
  let at = 0;
  for (const [i, piece] of around.entries()) {
    const last = i === around.length - 1 && !prefix;
    // A private key holds spaces and line breaks of its own, and ends where it says so.
    const least = i > 0 && markers[i - 1]!.includes('private_key') ? at + (/^[^]*?-----END[^-]*-----/.exec(text.slice(at))?.[0].length ?? 1) : at + 1;
    const found = i === 0 ? 0 : last ? text.length - piece.length : text.indexOf(piece, least);
    if (found < (i === 0 ? 0 : at + 1) || !text.startsWith(piece, found)) return null;
    if (i > 0) spans.push({ from: at, to: found, marker: markers[i - 1]! });
    at = found + piece.length;
  }
  return prefix || at === text.length ? spans : null;
}

/**
 * What `stored` hides of `text`, or null when it wasn't saved from it. Each value must be the one its secret-store id
 * stands for, or something `earlier` (the text as earlier versions saved it) hides too: a message that grew at its source
 * isn't taken for a long hidden value. Where a marker with an id touches one without, only the stored value stays hidden:
 * what the other one stood for can't be told from text added to either.
 */
function storedSpans(text: string, stored: string, earlier: () => string | undefined, original: SavedText['original']): Span[] | null {
  const spans = hiddenSpans(text, stored);
  if (!spans?.length) return spans;
  let known: Span[] | undefined;
  const kept: Span[] = [];
  for (const { from, to, marker } of spans) {
    const values = valuesOf(marker, original);
    if (!values.includes(null)) {
      if (!written(values.join('')).includes(text.slice(from, to))) return null;
      kept.push({ from, to, marker });
      continue;
    }
    known ??= hiddenSpans(text, earlier() ?? '') ?? [];
    // Hidden there as another number of values, it isn't the same text; only a part of it can be fewer.
    if (!known.some(k => {
      const more = k.marker.split(HIDDEN).length - 1 - values.length;
      return k.from <= from && to <= k.to && (more === 0 || (more > 0 && to - from < k.to - k.from));
    })) return null;
    if (values.every(value => value === null)) kept.push({ from, to, marker });
    let at = from;
    for (const [i, value] of values.entries()) {
      if (value === null) continue;
      const form = written(value).find(form => text.slice(at, to).includes(form));
      if (form === undefined) return null;
      const start = text.indexOf(form, at);
      at = start + form.length;
      kept.push({ from: start, to: at, marker: marker.match(MARKER)![i]! });
    }
  }
  return kept;
}

/** What `stored` hides of the start of `text`, up to `end`, when `text` is the same with more after it; null when it isn't. */
function grownSpans(text: string, stored: string, earlier: () => string, original: SavedText['original']): { spans: Span[]; end: number } | null {
  const start = stored.replace(/(?:<REDACTED:[^<>\s]+>)+$/, '');
  const spans = hiddenSpans(text, start, true);
  if (!spans || !stored.includes(HIDDEN)) return null;
  let end = start.length + spans.reduce((n, { from, to, marker }) => n + to - from - marker.length, 0);
  if (start !== stored) {
    const marker = stored.slice(start.length);
    const values = valuesOf(marker, original);
    const to = !values.includes(null) ? end + (written(values.join('')).find(form => text.startsWith(form, end))?.length ?? Number.NaN) : (hiddenSpans(text, earlier()) ?? []).find(k => k.from === end)?.to ?? -1;
    if (!(to > end)) return null;
    spans.push({ from: end, to, marker });
    end = to;
  }
  const same = storedSpans(text.slice(0, end), stored, () => hide(text.slice(0, end), [], (hiddenSpans(text, earlier()) ?? []).filter(s => s.to <= end)), original);
  return same && { spans: same, end };
}

/** `text` with `spans` hidden, and whatever they leave of `more`. */
function hide(text: string, spans: Span[], more: Span[]): string {
  const outer = (of: Span[]) => {
    let at = 0;
    return of.sort((a, b) => a.from - b.from || b.to - a.to).filter(s => s.from >= at && (at = s.to));
  };
  const kept = outer([...spans]);
  const others = more.flatMap(m => {
    const within = kept.filter(s => s.from < m.to && m.from < s.to);
    const markers = m.marker.match(MARKER) ?? [];
    if (!within.length) return [m];
    return [...within, null].map((s, i) => ({ from: i ? within[i - 1]!.to : m.from, to: s ? s.from : m.to, marker: markers.at(i ? -1 : 0)! })).filter(gap => gap.from < gap.to);
  });
  let out = '';
  let at = 0;
  for (const { from, to, marker } of outer([...kept, ...others])) {
    out += text.slice(at, from) + marker;
    at = to;
  }
  return out + text.slice(at);
}

/** A stored speaker with its markers as they were before speakerLabel took their colon. */
const storedSpeaker = (label: string) => label.replace(/<REDACTED ([^<>]+)>/g, (_, rule: string) => `<REDACTED:${rule.replaceAll(' ', ':')}>`);

/** The blocks that `text` starts with, and runs of them that are pieces of one message too long for a page, joined as they were in it. */
function* startsOf(blocks: SavedBlock[], label: string, text: string): Generator<{ run: SavedBlock[]; joined: string }> {
  const gaps = [...new Set(['\n', '', ...text.match(/\s+/g) ?? []])];
  for (const pieces of [blocks.filter(block => !block.of), blocks]) {
    for (const [from, first] of pieces.entries()) {
      let run = [first];
      let joined = first.text.trimEnd();
      if (!hiddenSpans(label, storedSpeaker(first.speaker)) || !hiddenSpans(text, joined, true)) continue;
      if (!first.of) yield { run, joined };
      for (const block of pieces.slice(from + 1)) {
        // A page's last piece lost the white space it ended with.
        const end = joined.length + hiddenSpans(text, joined, true)!.reduce((n, span) => n + span.to - span.from - span.marker.length, 0);
        const space = /^\s*/.exec(text.slice(end))![0];
        const seams = block.speaker === first.speaker ? [...gaps, ...Array.from(space, (_, i) => space.slice(0, i + 1))].sort((a, b) => b.length - a.length) : [];
        const longer = seams.map(gap => (joined + gap + block.text).trimEnd()).find(read => hiddenSpans(text, read, true));
        if (longer === undefined) { if (block.of) continue; break; }
        joined = longer;
        run = [...run, block];
        yield { run, joined };
      }
    }
  }
}

/** Takes the block that holds `text`, or the run of pieces of a message too long for one page, out of `blocks`. `follows`: the block the message before took. */
function takeBlock(blocks: SavedBlock[], follows: SavedBlock | undefined, label: string, text: string, earlier: () => string, original: SavedText['original']): { spans: Span[]; speaker: string; block?: SavedBlock } | null {
  const spoken = (block: SavedBlock) => hiddenSpans(label, storedSpeaker(block.speaker)) !== null;
  const single = [...blocks.filter(block => block.of && block.of === follows), ...blocks.filter(block => !block.of)];
  for (const named of [true, false]) {
    for (const block of single) {
      // Under another speaker, a block that shows nothing but markers without ids says nothing about whose it is.
      if (named ? !spoken(block) : !block.text.replace(MARKER, marker => storeId(marker) ?? '').trim()) continue;
      const spans = storedSpans(text, block.text.trimEnd(), earlier, original);
      if (!spans) continue;
      blocks.splice(blocks.indexOf(block), 1);
      return { spans, speaker: storedSpeaker(block.speaker), block };
    }
  }
  if (blocks.length < 2) return null;
  for (const { run, joined } of startsOf(blocks, label, text)) {
    const spans = run.length > 1 ? storedSpans(text, joined, earlier, original) : null;
    if (!spans) continue;
    for (const piece of run) blocks.splice(blocks.indexOf(piece), 1);
    return { spans, speaker: storedSpeaker(run[0]!.speaker) };
  }
  return null;
}

/** Where `text` holds a value that a store-backed marker in `markers` stands for. */
function storedValues(text: string, markers: string, original: SavedText['original']): Span[] {
  const spans: Span[] = [];
  for (const marker of new Set(markers.match(MARKER))) {
    const id = storeId(marker);
    const value = id ? original(id) : null;
    for (const form of value === null ? [] : written(value)) {
      for (let from = text.indexOf(form); from >= 0; from = text.indexOf(form, from + form.length)) spans.push({ from, to: from + form.length, marker });
    }
  }
  return spans;
}

/** A title, speaker or metadata string `given`, saved as `saves`, with what its `stored` copy hides hidden as it is there. */
function keepHiddenField(given: string, saves: string, stored: string, earlier: () => string | undefined, original: SavedText['original']): string {
  const own = hiddenSpans(given, saves) ?? [];
  const spans = storedSpans(given, stored, earlier, original);
  if (spans) return spans.length ? hide(given, spans, own) : saves;
  // The renderer cuts a long title, maybe inside a marker; what it cuts there again is the same.
  const before = earlier() ?? '';
  const cut = stored.endsWith('…') ? CUT_MARKER.exec(stored) : null;
  const start = cut && before.startsWith(stored.slice(0, -1)) ? stored.slice(0, cut.index) + (/^<REDACTED:[^<>\s]+>/.exec(before.slice(cut.index))?.[0] ?? '') : stored.replace(/…$/, '');
  const grown = grownSpans(given, start, () => before, original);
  if (grown) return hide(given, grown.spans, own);
  const known = storedValues(given, stored, original);
  return known.length ? hide(given, known, own) : saves;
}

const hiddenCount = (text: string | undefined) => (text ? text.split(HIDDEN).length - 1 : 0);

/** The session with nothing hidden, as it's stored when nothing is; of its messages, only those at `held`. */
function asGiven(session: ParsedSession, held: readonly number[]): ParsedSession {
  const { session: given } = redactSession({ ...session, messages: held.map(i => session.messages[i]!) }, { patterns: [], credentials: false });
  const messages: ParsedSession['messages'] = [];
  held.forEach((i, place) => { messages[i] = given.messages[place]!; });
  return { ...given, messages };
}

/**
 * `saves` (`session` as this run saves it), with what the stored page hides hidden as it is there. `earlier`: the session
 * as earlier versions saved it, read only where the page hides something. `only`: the messages an archived day's page holds. `added`:
 * whether a message is known to be new to the page; without it, one that matches a stored block is taken for that one, and
 * one that is 'maybe' new only for a block that no message known to be there takes.
 */
export function keepHidden(session: ParsedSession, saves: RedactedSession, earlier: () => RedactedSession, saved: SavedText, only?: readonly number[], added: (i: number) => boolean | 'maybe' = () => false): RedactedSession {
  let redactionCount = saves.redactionCount;
  const held = only ?? saves.session.messages.map((_, i) => i);
  const given = asGiven(session, held);
  const keep = <T extends string | undefined>(plain: T, hidden: T): T => {
    redactionCount += Math.max(0, hiddenCount(hidden) - hiddenCount(plain));
    return hidden;
  };
  // The minutes the page's anchors have: an archived day's page starts at its own first time (renderArchiveDay).
  const times = messageTimes(only ? undefined : saves.session.meta.startedAt, held.map(i => saves.session.messages[i]!));
  const minuteOf = new Map(held.map((i, place) => [i, Math.floor(Date.parse(times[place]!) / 60_000) * 60_000]));
  const messages = [...saves.session.messages];
  const texts = (i: number) => {
    const whole = neutralizeOutsideText(given.messages[i]!.text);
    const text = whole.trimEnd();
    return { text, rest: whole.slice(text.length), before: () => neutralizeOutsideText(earlier().session.messages[i]!.text).trimEnd(),
      now: () => hiddenSpans(text, neutralizeOutsideText(messages[i]!.text).trimEnd()) ?? [] };
  };
  const set = (i: number, text: string | null, speaker: string | undefined) => {
    const message = messages[i]!;
    messages[i] = { ...message, ...(text === null ? {} : { text: keep(message.text, text) }), ...(speaker === undefined ? {} : { speaker: keep(message.speaker, speaker) }) };
  };
  const label = (from: ParsedSession, i: number) => storedSpeaker(speakerLabel(from.messages[i]!));
  /** The speaker of message `i`, whose stored block names `stored`; undefined when that hides nothing. */
  const spoken = (i: number, stored: string) => (stored.includes(HIDDEN)
    ? keepHiddenField(label(given, i), label({ ...saves.session, messages }, i), stored, () => label(earlier().session, i), saved.original) : undefined);
  /** What each message takes from the page; `missing`: those that take no whole block. */
  const taken = new Map<number, Span[]>();
  const missing = new Set<number>();
  const unread = (i: number) => saved.minutes.get(minuteOf.get(i)!) ?? [];
  let follows: SavedBlock | undefined;
  const places = held.map((_, place) => place);
  const there = [...places.filter(place => !added(held[place]!)), ...places.filter(place => added(held[place]!) === 'maybe')];
  for (const [n, place] of there.entries()) {
    const i = held[place]!;
    if (n && there[n - 1] !== place - 1) follows = undefined;
    const { text, before } = texts(i);
    const block = takeBlock(unread(i), follows, label(given, i), text, before, saved.original);
    follows = block?.block;
    taken.set(i, block?.spans ?? []);
    if (block) set(i, null, spoken(i, block.speaker));
    else missing.add(i);
  }
  for (const i of missing) {
    const { text, before } = texts(i);
    let grown: { spans: Span[]; end: number; run: SavedBlock[] } | undefined;
    for (const { run, joined } of startsOf(unread(i), label(given, i), text)) {
      const start = grownSpans(text, joined, before, saved.original);
      if (start && start.end > (grown?.end ?? 0)) grown = { ...start, run };
    }
    if (!grown) continue;
    for (const piece of grown.run) unread(i).splice(unread(i).indexOf(piece), 1);
    taken.set(i, grown.spans);
    set(i, null, spoken(i, storedSpeaker(grown.run[0]!.speaker)));
  }
  // A value that a block no message took holds with an id keeps it: anywhere in a text that changed, elsewhere only where
  // a marker without an id would hide it, because that marker was another message's.
  for (const [i, spans] of taken) {
    const { text, rest, now } = texts(i);
    const own = now();
    const left = unread(i).filter(block => !block.of);
    const values = (of: string, hidden: Span[], here: string[]) => [...storedValues(of, here.join('\n'), saved.original),
      ...(hidden.length ? storedValues(of, saved.markers, saved.original).filter(v => hidden.some(s => s.from < v.to && v.from < s.to)) : [])];
    const within = (v: Span, s: Span) => !storeId(s.marker) && s.from <= v.from && v.to <= s.to;
    const known = missing.has(i) ? values(text, own, left.map(block => block.text)) : storedValues(text, left.map(block => block.text).join('\n'), saved.original).filter(v => spans.some(s => within(v, s)));
    const hidden = [...spans.filter(s => !known.some(v => within(v, s))), ...known];
    let speaker: string | undefined;
    if (missing.has(i) && !spans.length) {
      const name = label(given, i);
      const ownName = hiddenSpans(name, label({ ...saves.session, messages }, i)) ?? [];
      const names = values(name, ownName, left.map(block => storedSpeaker(block.speaker)));
      if (names.length) speaker = hide(name, names, ownName);
    }
    set(i, hidden.length ? hide(text, hidden, own) + rest : null, speaker);
  }
  const meta = { ...saves.session.meta };
  const hiddenTitles = saved.titles.map(stored => stored.replace(/ \(part \d+\)$/, '')).filter(stored => stored.includes(HIDDEN) || (stored.endsWith('…') && CUT_MARKER.test(stored)));
  if (meta.title !== undefined && hiddenTitles.length) {
    meta.title = keep(meta.title, keepHiddenField(given.meta.title!.trim(), meta.title.trim(), hiddenTitles[0]!, () => earlier().session.meta.title?.trim(), saved.original));
  }
  return { ...saves, session: { meta, messages }, redactionCount };
}

/** Session metadata as it goes beside the page: a value the stored copy hides stays hidden. */
export function keepHiddenRaw(session: ParsedSession, saves: Record<string, unknown>, earlier: () => RedactedSession, stored: unknown, original: SavedText['original']): Record<string, unknown> {
  const raw = { ...saves };
  const given = asGiven(session, []).meta.raw ?? {};
  for (const [key, held] of Object.entries(stored ?? {})) {
    if (typeof held !== 'string' || !held.includes(HIDDEN) || typeof given[key] !== 'string' || typeof raw[key] !== 'string') continue;
    raw[key] = keepHiddenField(given[key], raw[key], held, () => earlier().session.meta.raw?.[key] as string | undefined, original);
  }
  return raw;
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
 * One archive day as this run saves it: what its stored pages (`slugs`, from the ledger) hide stays hidden, in its
 * messages, its metadata and its cron job label. `cronHashLabel` is the label a hidden job name gets in the slug; `cronJob`
 * in the result is the name as the page hides it.
 */
export async function redactedDay(engine: BrainEngine, sourceId: string, save: SaveRedaction, session: ParsedSession, day: {
  redacted: RedactedSession; indexes: readonly number[]; slugs: readonly string[]; source: string; cronJob?: string; cronHashLabel?: string; added?: (i: number) => boolean | 'maybe';
}): Promise<{ redacted: RedactedSession; messages: ParsedSession['messages']; redactionPatterns: ImportRedactionPattern[]; credentials: boolean; cronJob?: string }> {
  let redacted = day.redacted;
  const saved = day.slugs.length ? await readSavedText(engine, sourceId, ...day.slugs) : null;
  if (saved) redacted = keepHidden(session, redacted, () => save.hidden(session), saved, day.indexes, day.added);
  const hiddenJob = saved?.cronJob?.includes(HIDDEN) === true || (!!day.cronHashLabel && day.slugs.some(slug => slug.includes(`/${day.cronHashLabel}-`)));
  const cronJob = day.cronJob && saved?.cronJob && storedSpans(day.cronJob, saved.cronJob, () => undefined, saved.original)?.length ? saved.cronJob : day.cronJob;
  if (hiddenJob) redacted = { ...redacted, echoValues: save.hidden(session).echoValues };
  const { raw } = redacted.session.meta;
  if (raw && day.slugs.length) {
    let stored: Awaited<ReturnType<BrainEngine['getRawData']>>[number] | undefined;
    for (const slug of day.slugs) stored ??= (await engine.getRawData(slug, day.source, { sourceId }))[0];
    redacted = { ...redacted, session: { ...redacted.session, meta: { ...redacted.session.meta, raw: keepHiddenRaw(session, raw, () => save.hidden(session), stored?.data, await originals(engine, [JSON.stringify(stored?.data ?? '')])) } } };
  }
  return { redacted, messages: day.indexes.map(i => redacted.session.messages[i]!), redactionPatterns: hiddenJob ? save.hiddenPatterns : save.patterns, credentials: save.on || hiddenJob, cronJob };
}
