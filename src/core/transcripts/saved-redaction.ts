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
 * doesn't hold is new and follows the setting. Hidden text in that minute that no message accounts for means that the
 * source changed: then a message the page doesn't hold is hidden the way earlier versions did.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { materializeSegmentedBody } from '../page-body/ingest.ts';
import { redactsWhileSaving } from '../persistence/on-write-mode.ts';
import { OVERLAP_MESSAGES, loadImportRedactionPatterns, loadUserRedactionPatterns, redactSession, speakerLabel, type ImportRedactionPattern, type RedactedSession } from './render.ts';
import type { ParsedSession } from './types.ts';

const HIDDEN = '<REDACTED:';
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
/** `minutes`: the blocks no message has taken yet, in page order. `repeats`: those a page repeats from the end of the page before it, or an equal message. */
export interface SavedText { titles: string[]; minutes: Map<number, SavedBlock[]>; repeats: Map<number, SavedBlock[]>; newest: number; cronJob: string | null }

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
  const saved: SavedText = { titles: rows.map(r => r.title ?? ''), minutes: new Map(), repeats: new Map(), newest: Number.NEGATIVE_INFINITY, cronJob: rows.find(r => r.cron_job)?.cron_job ?? null };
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
    const same = (a: SavedBlock, b: SavedBlock) => a.at === b.at && a.speaker === b.speaker && a.text === b.text;
    let repeated = Math.min(previous.length, blocks.length, OVERLAP_MESSAGES);
    while (repeated > 0 && !blocks.slice(0, repeated).every((block, i) => same(block, previous[previous.length - repeated + i]!))) repeated--;
    for (const [i, block] of blocks.entries()) {
      const into = i < repeated ? saved.repeats : saved.minutes;
      const minute = into.get(block.at);
      if (minute) minute.push(block);
      else into.set(block.at, [block]);
      saved.newest = Math.max(saved.newest, block.at);
    }
    previous = blocks;
  }
  return saved;
}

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
 * What `stored` hides of `text`, or null when it wasn't saved from it. All of it must be something `earlier` (the text as
 * earlier versions saved it) hides too: a message that grew at its source isn't taken for a long hidden value.
 */
function storedSpans(text: string, stored: string, earlier: () => string | undefined): Span[] | null {
  const spans = hiddenSpans(text, stored);
  if (!spans?.length) return spans;
  const known = hiddenSpans(text, earlier() ?? '') ?? [];
  return spans.every(({ from, to }) => known.some(k => k.from <= from && to <= k.to)) ? spans : null;
}

/** `text` with `spans` hidden, and the parts of `more` that none of them touches. */
function hide(text: string, spans: Span[], more: Span[]): string {
  let out = '';
  let at = 0;
  for (const { from, to, marker } of [...spans, ...more.filter(m => !spans.some(s => s.from < m.to && m.from < s.to))].sort((a, b) => a.from - b.from)) {
    out += text.slice(at, from) + marker;
    at = to;
  }
  return out + text.slice(at);
}

/** A stored speaker with its markers as they were before speakerLabel took their colon. */
const storedSpeaker = (label: string) => label.replace(/<REDACTED ([^<>]+)>/g, (_, rule: string) => `<REDACTED:${rule.replaceAll(' ', ':')}>`);

/** Takes the block that holds `text`, or the run of pieces of a message too long for one page, out of `blocks`. */
function takeBlock(blocks: SavedBlock[], label: string, text: string, earlier: () => string): { spans: Span[]; speaker: string } | null {
  const spoken = (block: SavedBlock) => hiddenSpans(label, storedSpeaker(block.speaker)) !== null;
  for (const named of [true, false]) {
    for (const [i, block] of blocks.entries()) {
      const spans = named && !spoken(block) ? null : storedSpans(text, block.text.trimEnd(), earlier);
      if (!spans) continue;
      blocks.splice(i, 1);
      return { spans, speaker: storedSpeaker(block.speaker) };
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
      const spans = storedSpans(text, joined.trimEnd(), earlier);
      if (!spans) continue;
      blocks.splice(from, to - from + 1);
      return { spans, speaker: storedSpeaker(speaker) };
    }
  }
  return null;
}

const hiddenCount = (text: string | undefined) => (text ? text.split(HIDDEN).length - 1 : 0);

/**
 * `saves` (`session` as this run saves it), with what the stored page hides hidden as it is there. `earlier`: the session
 * as earlier versions saved it, read only where the page hides something. `only`: the messages the page holds.
 */
export function keepHidden(session: ParsedSession, saves: RedactedSession, earlier: () => RedactedSession, saved: SavedText, only: readonly number[] = saves.session.messages.map((_, i) => i)): RedactedSession {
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
  const missing: number[] = [];
  for (const i of only) {
    const message = messages[i]!;
    const whole = neutralizeOutsideText(session.messages[i]!.text);
    const text = whole.trimEnd();
    const before = () => neutralizeOutsideText(earlier().session.messages[i]!.text).trimEnd();
    const take = (from: SavedText['minutes']) => takeBlock(from.get(minuteOf[i]!) ?? [], speakerLabel(message), text, before);
    const block = take(saved.minutes) ?? take(saved.repeats);
    if (!block) missing.push(i);
    else {
      const now = hiddenSpans(text, neutralizeOutsideText(message.text).trimEnd()) ?? [];
      messages[i] = { ...message, ...(block.spans.length ? { text: keep(message.text, hide(text, block.spans, now) + whole.slice(text.length)) } : {}),
        ...(block.speaker.includes(HIDDEN) ? { speaker: keep(message.speaker, block.speaker) } : {}) };
    }
  }
  for (const i of missing) {
    const minute = saved.minutes.get(minuteOf[i]!);
    if (minute ? !minute.some(({ text, speaker }) => text.includes(HIDDEN) || storedSpeaker(speaker).includes(HIDDEN)) : minuteOf[i]! > saved.newest) continue;
    const [message, other] = [messages[i]!, earlier().session.messages[i]!];
    messages[i] = { ...message, text: keep(message.text, other.text), ...(other.speaker !== undefined ? { speaker: keep(message.speaker, other.speaker) } : {}) };
  }
  const meta = { ...saves.session.meta };
  if (meta.title !== undefined && saved.titles.some(title => title.includes(HIDDEN))) {
    const title = saved.titles.map(stored => stored.replace(/ \(part \d+\)$/, '')).find(stored => stored.includes(HIDDEN) && storedSpans(meta.title!.trim(), stored, () => earlier().session.meta.title?.trim()));
    meta.title = keep(meta.title, title ?? earlier().session.meta.title!);
  }
  return { ...saves, session: { meta, messages }, redactionCount };
}

/** Session metadata as it goes beside the page: a value the stored copy hides stays hidden. */
export function keepHiddenRaw(saves: Record<string, unknown>, hides: () => Record<string, unknown> | undefined, stored: unknown): Record<string, unknown> {
  if (!stored || typeof stored !== 'object') return saves;
  const kept = Object.entries(stored).filter(([key, value]) => typeof value === 'string' && value.includes(HIDDEN) && value !== saves[key]);
  if (!kept.length) return saves;
  const other = hides();
  const value = (key: string, held: string) => (typeof saves[key] === 'string' && storedSpans(saves[key], held, () => other?.[key] as string | undefined) ? held : other?.[key]);
  return { ...saves, ...Object.fromEntries(kept.filter(([key]) => key in saves).map(([key, held]) => [key, value(key, held as string)])) };
}

/**
 * One archive day as this run saves it: what its stored page (`slug`, from the ledger) hides stays hidden, in its
 * messages, its metadata and its cron job label. `cronHashLabel` is the label a hidden job name gets in the slug.
 */
export async function redactedDay(engine: BrainEngine, sourceId: string, save: SaveRedaction, session: ParsedSession, day: {
  redacted: RedactedSession; indexes: readonly number[]; slug?: string; source: string; cronHashLabel?: string;
}): Promise<{ redacted: RedactedSession; messages: ParsedSession['messages']; redactionPatterns: ImportRedactionPattern[]; credentials: boolean }> {
  let redacted = day.redacted;
  const saved = day.slug ? await readSavedText(engine, sourceId, day.slug) : null;
  if (saved) redacted = keepHidden(session, redacted, () => save.hidden(session), saved, day.indexes);
  const hiddenJob = saved?.cronJob?.includes(HIDDEN) === true || (!!day.cronHashLabel && day.slug?.includes(`/${day.cronHashLabel}-`) === true);
  if (hiddenJob) redacted = { ...redacted, echoValues: save.hidden(session).echoValues };
  const { raw } = redacted.session.meta;
  if (raw && day.slug) {
    const [stored] = await engine.getRawData(day.slug, day.source, { sourceId });
    redacted = { ...redacted, session: { ...redacted.session, meta: { ...redacted.session.meta, raw: keepHiddenRaw(raw, () => save.hidden(session).session.meta.raw, stored?.data) } } };
  }
  return { redacted, messages: day.indexes.map(i => redacted.session.messages[i]!), redactionPatterns: hiddenJob ? save.hiddenPatterns : save.patterns, credentials: save.on || hiddenJob };
}
