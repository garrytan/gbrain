/**
 * What the transcript lanes hide while saving, and how a page an earlier run redacted keeps what it hid.
 *
 * `secrets.on_write` decides (persistence/on-write-mode.ts). Off, the default: text is saved as it was given, and only the
 * user's own patterns (~/.gbrain/harvest-private-patterns.txt) are applied. On: the credential scan and the built-in
 * patterns (harvest-lint.ts) run too.
 *
 * A saved page is the record of what was hidden: rendering a chat again must neither bring a hidden value back nor hide
 * one that was saved in the clear. So for each message (and speaker, title and metadata string) that reads differently
 * the two ways, the stored page decides, matched by the message's own minute; a message it doesn't hold yet is new and
 * follows the setting. When neither reading is there, a page that hides something keeps hiding it.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { materializeSegmentedBody } from '../page-body/ingest.ts';
import { redactsWhileSaving } from '../persistence/on-write-mode.ts';
import { loadImportRedactionPatterns, loadUserRedactionPatterns, redactSession, speakerLabel, type ImportRedactionPattern, type RedactedSession } from './render.ts';
import type { ParsedSession } from './types.ts';

const HIDDEN = '<REDACTED:';
const ANCHOR = /^\*\*([^*]*)\*\* \((\d{4}-\d{2}-\d{2}) (\d{1,2}):(\d{2}) ([AP])M\): /;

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
  return {
    on, patterns, hiddenPatterns,
    redact: session => redactSession(session, { patterns, credentials: on }),
    hidden: session => redactSession(session, { patterns: hiddenPatterns, labeledEcho: true }),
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

export interface SavedText { titles: string[]; minutes: Map<number, { speakers: Set<string>; lines: Set<string> }>; newest: number; cronJob: string | null }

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
  const saved: SavedText = { titles: rows.map(r => r.title ?? ''), minutes: new Map(), newest: Number.NEGATIVE_INFINITY, cronJob: rows.find(r => r.cron_job)?.cron_job ?? null };
  for (const { body } of rows) {
    let lines: Set<string> | undefined;
    for (const line of body.split('\n')) {
      const anchor = ANCHOR.exec(line);
      if (anchor) {
        const [, speaker, day, hour, minute, half] = anchor;
        const at = Date.parse(`${day}T00:00:00Z`) + ((Number(hour) % 12 + (half === 'P' ? 12 : 0)) * 60 + Number(minute)) * 60_000;
        let entry = saved.minutes.get(at);
        if (!entry) saved.minutes.set(at, entry = { speakers: new Set(), lines: new Set() });
        entry.speakers.add(speaker!);
        lines = entry.lines;
        saved.newest = Math.max(saved.newest, at);
      }
      lines?.add(anchor ? line.slice(anchor[0].length) : line);
    }
  }
  return saved;
}

/** Whether `stored` (every line of one page or minute) holds the hidden reading rather than the plain one; null when neither. */
function holdsHidden(stored: Set<string>, plain: string, hidden: string): boolean | null {
  const [plainLines, hiddenLines] = [plain, hidden].map(text => text.split('\n')) as [string[], string[]];
  const [inPlain, inHidden] = [new Set(plainLines), new Set(hiddenLines)];
  if (hiddenLines.some(line => !inPlain.has(line) && stored.has(line))) return true;
  return plainLines.some(line => !inHidden.has(line) && stored.has(line)) ? false : null;
}

const hiddenCount = (text: string | undefined) => (text ? text.split(HIDDEN).length - 1 : 0);

/** `saves` (as this run saves the session), except where the stored page already hides something: there `hides`. */
export function keepHidden(saves: RedactedSession, hides: RedactedSession, saved: SavedText): RedactedSession {
  let redactionCount = saves.redactionCount;
  let carried = saves.session.meta.startedAt || saves.session.messages.find(m => m.timestamp)?.timestamp || '';
  const pick = <T extends string | undefined>(plain: T, hidden: T, keep: () => boolean): T => {
    if (plain === hidden || !keep()) return plain;
    redactionCount += Math.max(0, hiddenCount(hidden) - hiddenCount(plain));
    return hidden;
  };
  const messages = saves.session.messages.map((message, i) => {
    carried = message.timestamp || carried;
    const other = hides.session.messages[i]!;
    if (message.text === other.text && message.speaker === other.speaker) return message;
    const at = Math.floor(Date.parse(carried) / 60_000) * 60_000;
    const minute = saved.minutes.get(at);
    const unmatched = () => (minute ? [...minute.lines].some(line => line.includes(HIDDEN)) : !(at > saved.newest));
    const text = pick(message.text, other.text, () => (minute ? holdsHidden(minute.lines, neutralizeOutsideText(message.text), neutralizeOutsideText(other.text)) : null) ?? unmatched());
    const speaker = pick(message.speaker, other.speaker, () => {
      if (minute?.speakers.has(speakerLabel(other))) return true;
      return minute?.speakers.has(speakerLabel(message)) ? false : unmatched();
    });
    return { ...message, text, ...(speaker !== undefined ? { speaker } : {}) };
  });
  const meta = { ...saves.session.meta };
  meta.title = pick(meta.title, hides.session.meta.title, () => saved.titles.some(title => title.includes(HIDDEN)));
  if (meta.title === undefined) delete meta.title;
  return { ...saves, session: { meta, messages }, redactionCount };
}

/** Session metadata as it goes beside the page: a value the stored copy hides stays hidden. */
export function keepHiddenRaw(saves: Record<string, unknown>, hides: () => Record<string, unknown> | undefined, stored: unknown): Record<string, unknown> {
  if (!stored || typeof stored !== 'object') return saves;
  const kept = Object.entries(stored).filter(([key, value]) => typeof value === 'string' && value.includes(HIDDEN) && value !== saves[key]);
  if (!kept.length) return saves;
  const other = hides();
  return { ...saves, ...Object.fromEntries(kept.filter(([key]) => other && key in saves).map(([key]) => [key, other![key]])) };
}

/**
 * One archive day as this run saves it: what its stored page (`slug`, from the ledger) hides stays hidden, in its
 * messages, its metadata and its cron job label. `cronHashLabel` is the label a hidden job name gets in the slug.
 */
export async function redactedDay(engine: BrainEngine, sourceId: string, save: SaveRedaction, session: ParsedSession, day: {
  redacted: RedactedSession; indexes: readonly number[]; slug?: string; source: string; cronHashLabel?: string;
}): Promise<{ redacted: RedactedSession; messages: ParsedSession['messages']; redactionPatterns: ImportRedactionPattern[]; credentials: boolean }> {
  let redacted = day.redacted;
  let hidden: RedactedSession | undefined;
  const hides = () => hidden ??= save.hidden(session);
  const saved = day.slug ? await readSavedText(engine, sourceId, day.slug) : null;
  if (saved) redacted = keepHidden(redacted, hides(), saved);
  const hiddenJob = saved?.cronJob?.includes(HIDDEN) === true || (!!day.cronHashLabel && day.slug?.includes(`/${day.cronHashLabel}-`) === true);
  if (hiddenJob) redacted = { ...redacted, echoValues: hides().echoValues };
  const { raw } = redacted.session.meta;
  if (raw && day.slug) {
    const [stored] = await engine.getRawData(day.slug, day.source, { sourceId });
    redacted = { ...redacted, session: { ...redacted.session, meta: { ...redacted.session.meta, raw: keepHiddenRaw(raw, () => hides().session.meta.raw, stored?.data) } } };
  }
  return { redacted, messages: day.indexes.map(i => redacted.session.messages[i]!), redactionPatterns: hiddenJob ? save.hiddenPatterns : save.patterns, credentials: save.on || hiddenJob };
}
