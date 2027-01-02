/**
 * The part pages of a saved chat, read back: which lines are a message, and which someone added on the page (#13821). The
 * importer writes messages and nothing else, each below an anchor line that chat text cannot forge. So these were added, by
 * a person, `append`, `timeline-add`, `link` or an agent: the text above the first message, the text under a message's own
 * words, gbrain's fences and the page's timeline. They are no turn of the chat, and writing the page again keeps them
 * (`keepAddedText`): above the first message, where no speaker is read, so a note never becomes something that was said.
 * How much of the text under an anchor is the message's own is recorded with every write (`readOwnText`).
 */
import { createHash } from 'node:crypto';
import { BULK_CONFIG_EXCLUDED_PREFIX } from '../config-snapshot.ts';
import type { BrainEngine } from '../engine.ts';
import { TRUSTED_IMPORTER_VIAS } from '../persistence/content-author-schema.ts';
import { SPEAKER_OWNER_KEY } from '../identity/speaker-owner.ts';
import { parseMarkdown } from '../markdown.ts';
import { bodyLines } from '../page-body/segment-lines.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { isDatedTimelineLine } from '../timeline-citations.ts';
import { MESSAGE_ANCHOR_RE } from '../outside-content.ts';
import { ESCAPE_BOUNDARY } from '../secret-scan.ts';
import { loadPatterns } from '../skillpack/harvest-lint.ts';
import { importerWroteLiveTextSql } from './importer-provenance.ts';
import { renderPartContent, type RenderedPart } from './render.ts';

export interface SavedTurn { label: string; timestamp: string; text: string }

/** One live part page. `edited`: someone else wrote its text after the importer did, or nobody knows who. */
export interface SavedPart {
  slug: string;
  part: number;
  revision: string;
  edited: boolean;
  ownerKnown: boolean;
  firstTime?: string;
  lastTime?: string;
  readableBy?: string[];
  /** The text above the first message. */
  above: string;
  turns: SavedTurn[];
  /** gbrain's own fences from below a message. */
  fences: string;
  /** Dated rows of the page's own. */
  timeline: string;
}

function anchorIso(m: RegExpExecArray): string {
  const hour = (Number(m[3]) % 12) + (m[5]?.toUpperCase() === 'PM' ? 12 : 0);
  return `${m[2]}T${String(m[5] ? hour : Number(m[3])).padStart(2, '0')}:${m[4]}:00.000Z`;
}

/** The lines without the fences gbrain itself added (`## Facts`, `## Takes`, `## Links`). A turn's text never has a live marker (`neutralizeOutsideText`). */
function splitFences(lines: readonly string[]): { rest: string[]; fences: string[] } {
  const rest: string[] = [];
  const fences: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const kind = /^<!--- gbrain:([a-z-]+):begin -->/.exec(lines[i]!)?.[1];
    const end = kind ? lines.indexOf(`<!--- gbrain:${kind}:end -->`, i) : -1;
    if (end < 0) { rest.push(lines[i]!); continue; }
    let heading = rest.length - 1;
    while (heading >= 0 && !rest[heading]!.trim()) heading--;
    const from = /^## (Facts|Takes|Links)\s*$/.test(rest[heading] ?? '') ? heading : rest.length;
    fences.push([...rest.splice(from), ...lines.slice(i, end + 1)].join('\n'));
    i = end;
  }
  return { rest, fences };
}

/** The text above the first message of a page, its messages with everything under them, and the fences under those. */
export function pageTurns(lines: readonly string[]): { above: string; turns: SavedTurn[]; fences: string } {
  let start = lines.findIndex(line => MESSAGE_ANCHOR_RE.test(line));
  if (start < 0) start = lines.length;
  const { rest, fences } = splitFences(lines.slice(start));
  const turns: Array<Omit<SavedTurn, 'text'> & { lines: string[] }> = [];
  for (const line of rest) {
    const m = MESSAGE_ANCHOR_RE.exec(line);
    if (m) turns.push({ label: m[1]!, timestamp: anchorIso(m), lines: [m[6]!] });
    else turns[turns.length - 1]?.lines.push(line);
  }
  return {
    above: lines.slice(0, start).join('\n').trim(), fences: fences.join('\n\n'),
    turns: turns.map(({ lines: text, ...turn }) => ({ ...turn, text: text.join('\n').trimEnd() })),
  };
}

type Texts = Pick<SavedPart, 'above' | 'turns' | 'fences' | 'timeline'>;
export function textsOf(lines: readonly string[], timeline: readonly string[]): Texts {
  // A `## Timeline` line in the text put what follows it into the page's timeline; dated rows alone are a timeline of the page's own.
  const said = timeline.some(line => MESSAGE_ANCHOR_RE.test(line)) || !timeline.some(isDatedTimelineLine);
  return { ...pageTurns(said ? [...lines, ...timeline] : lines), timeline: said ? '' : timeline.join('\n').trim() };
}

/** The live pages `baseSlug`, `baseSlug-p2`, ... with the ids `${idPrefix}1`, ..., in order. */
export async function readSavedParts(engine: BrainEngine, sourceId: string, baseSlug: string, idPrefix: string): Promise<SavedPart[]> {
  const wrote = (legacy: boolean) => TRUSTED_IMPORTER_VIAS.map((_, i) => importerWroteLiveTextSql('p', `$${i + 4}`, { legacy })).join(' OR ');
  const rows = await engine.executeRaw<{ id: number; slug: string; fid: string; revision: string; segmented: boolean; imported: boolean; owner_known: boolean; first_ts: string | null; last_ts: string | null; readable_by: unknown }>(
    `SELECT p.id, p.slug, p.frontmatter->>'id' AS fid, p.knowledge_revision::text AS revision, p.body_storage = 'segmented' AS segmented, COALESCE(${wrote(false)}, false) AS imported,
            ((p.frontmatter->'${SPEAKER_OWNER_KEY}') IS NOT NULL OR p.frontmatter->'transcript_import'->>'owner_turns' = '0') AND (${wrote(true)}) AS owner_known, p.frontmatter->'transcript_archive'->>'first_ts' AS first_ts, p.frontmatter->'transcript_archive'->>'last_ts' AS last_ts, p.frontmatter->'readable_by' AS readable_by
       FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND (p.slug = $2 OR starts_with(p.slug, $3))`,
    [sourceId, baseSlug, `${baseSlug}-p`, ...TRUSTED_IMPORTER_VIAS]);
  const partOf = (row: { fid: string }) => (row.fid?.startsWith(idPrefix) ? Number(row.fid.slice(idPrefix.length)) : NaN);
  const out: SavedPart[] = [];
  for (const row of rows.filter(one => Number.isSafeInteger(partOf(one))).sort((a, b) => partOf(a) - partOf(b))) {
    const [lines, timeline]: [string[], string[]] = [[], []];
    if (row.segmented) {
      const page = { id: Number(row.id), slug: row.slug, source_id: sourceId };
      for await (const block of bodyLines(engine, page, { regions: ['truth'] })) for (const line of block) lines.push(line);
      for await (const block of bodyLines(engine, page, { regions: ['timeline'] })) for (const line of block) timeline.push(line);
    } else {
      const regions = await inlineRegions(engine, Number(row.id));
      lines.push(...regions.truth.split('\n'));
      timeline.push(...regions.timeline.split('\n'));
    }
    out.push({
      slug: row.slug, part: partOf(row), revision: row.revision, edited: !row.imported, ownerKnown: row.owner_known === true,
      ...(row.first_ts ? { firstTime: row.first_ts } : {}), ...(row.last_ts ? { lastTime: row.last_ts } : {}), ...(Array.isArray(row.readable_by) ? { readableBy: row.readable_by.map(String) } : {}),
      ...textsOf(lines, timeline),
    });
  }
  return out;
}

/** Earlier versions of the import also masked these two, meant for published skills: an agent's name, email addresses. */
export const FORMERLY_MASKED = loadPatterns().slice(0, 2).map(pattern => pattern.regex);
export const USER_MARK = '<REDACTED:user-pattern>';

/** The marks that an earlier version also put over links and words. */
export const ORDINARY_MARK = '<REDACTED:voyage>';
const ORDINARY_MARKS = [ORDINARY_MARK, '<REDACTED:labeled_credential>', '<REDACTED:high_entropy_assignment>'];
const ADDRESS_PART = `(?:[\\w-]|${ORDINARY_MARKS.join('|')})+`;
// An address of which an earlier version hid a part, a link's or a password's word in it: a match with a mark. No lookahead for
// the mark here: from every `@example/…` of a long line without spaces it would read the rest of the line again.
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compile-time literal
const MASKED_IN_PART = new RegExp(`(?<![\\w.%+-]|${ORDINARY_MARKS.join('|')})(?:[\\w.%+-]|${ORDINARY_MARKS.join('|')})+@${ADDRESS_PART}(?:\\.${ADDRESS_PART})*(?:\\.[A-Za-z]{2,}|(?<=>))`, 'g');
/** A text with the mark of a whole address where a page hides a link's part of one. */
export const withNamesHidden = (text: string) => text.replace(MASKED_IN_PART, found => (found.includes(ORDINARY_MARK) ? USER_MARK : found));
/** Whether a page's text hides an address or a name. */
export const hidesName = (text: string) => withNamesHidden(text).includes(USER_MARK);

/**
 * A text in pieces: what was masked then has `was`. `partly`: an address of which a part has a mark of its own counts too, as it
 * has to where pages are compared by the rules that keep links (`RedactedSession.besideLabel`). The rust-next archive doesn't yet.
 */
export function maskedBefore(text: string, partly = false): Array<{ text: string; was?: string }> {
  let pieces: Array<{ text: string; was?: string }> = [{ text }];
  for (const pattern of text.includes('@') ? [...FORMERLY_MASKED, ...(partly && text.includes('<REDACTED:') ? [MASKED_IN_PART] : [])] : FORMERLY_MASKED.slice(0, 1)) {
    pieces = pieces.flatMap(piece => {
      if (piece.was) return [piece];
      const out: typeof pieces = [];
      let at = 0;
      for (const hit of piece.text.matchAll(pattern)) {
        if (pattern === MASKED_IN_PART && !hit[0].includes('<REDACTED:')) continue;
        out.push({ text: piece.text.slice(at, hit.index) }, { text: hit[0], was: USER_MARK });
        at = hit.index + hit[0].length;
      }
      return [...out, { text: piece.text.slice(at) }];
    });
  }
  return pieces;
}
/** A text as a page of then shows it. */
export const shownBefore = (text: string, partly = false) => maskedBefore(text, partly).map(piece => piece.was ?? piece.text).join('');
/** A speaker's label as a page of then shows it: `speakerLabel` takes the colon out of the mark. */
export const LABEL_MARK = USER_MARK.replace(':', ' ');
export const labelBefore = (label: string, partly = false) => maskedBefore(label, partly).map(piece => (piece.was ? LABEL_MARK : piece.text)).join('');

/** Earlier versions took every `pa-` at the start of a word with 20 characters behind it for a Voyage key, in links and page names too (#13744). */
const LINK_BEFORE = `(?:(?<![A-Za-z0-9_])|(?<=${ESCAPE_BOUNDARY}))pa-[A-Za-z0-9_-]{20,}`;
/** One value can have had several of them side by side. */
const ORDINARY_RE = new RegExp(`^(?:${ORDINARY_MARKS.join('|')})+$`);
export const isOrdinaryMark = (text: string) => ORDINARY_RE.test(text);
/** The marks that an earlier version also put over ordinary text. */
const FORMER_MARKS = [USER_MARK, ...ORDINARY_MARKS];
export const hasFormerMark = (text: string) => FORMER_MARKS.some(mark => text.includes(mark));

/**
 * A text in pieces, as `maskedBefore` gives them, for everything that an earlier version hid: names and addresses, links, and
 * `words` that stood after a password label somewhere in the chat (`RedactedSession.besideLabel`). A mark is such a piece too.
 * `was` is `ORDINARY_MARK` for links and words alike: what one version hid as a link can stand after a label in the next.
 */
export function piecesBefore(text: string, words: ReadonlyMap<string, string> = new Map()): ReturnType<typeof maskedBefore> {
  const said = [...words.keys()].sort((a, b) => b.length - a.length).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- every word is escaped
  const hidden = new RegExp(`${USER_MARK}|(?:${[...ORDINARY_MARKS, LINK_BEFORE, ...said].join('|')})+`, 'g');
  return maskedBefore(text, true).flatMap(piece => {
    if (piece.was) return [piece];
    const out: ReturnType<typeof maskedBefore> = [];
    let at = 0;
    for (const { 0: found, index } of piece.text.matchAll(hidden)) {
      out.push({ text: piece.text.slice(at, index) }, { text: found, was: found === USER_MARK ? USER_MARK : ORDINARY_MARK });
      at = index + found.length;
    }
    return [...out, { text: piece.text.slice(at) }];
  });
}
/** What stood after a password label in the chat (`RedactedSession.besideLabel`). */
export type Words = ReadonlyMap<string, string> | undefined;
/** A piece of `piecesBefore`. */
export type Piece = ReturnType<typeof maskedBefore>[number];
export const hiddenBefore = (text: string, words: Words) => piecesBefore(text, words).filter(piece => piece.was);
/** In the form in which a page and the chat are compared: which mark hid a piece makes no difference. */
export const BARE = '<REDACTED:former>';
export const bare = (piece: Piece) => (piece.was ? BARE : piece.text);
/**
 * Whether `saved`, a piece as a page shows it, is how an earlier version can have shown `now`, the piece of a message: the same
 * text, or with each mark only over what that mark was put over. `voyage` hid links; the two for passwords hid `words`.
 */
export function stoodFor(saved: Piece, now: Piece | undefined, words: Words): boolean {
  if (!now || saved.text === now.text) return !!now;
  if (saved.was !== now.was) return false;
  if (now.text === USER_MARK || isOrdinaryMark(now.text)) return saved.text.includes('<REDACTED:');
  if (saved.text === USER_MARK) return true;
  const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The longest word first and for good, as that version looked for them.
  const said = [...(words?.keys() ?? [])].sort((a, b) => b.length - a.length).map(escaped).join('|') || '(?!)';
  const was = saved.text.split(MARK_RE).map((part, k) => (k % 2 ? `(?=(?<m${k}>${`<REDACTED:${part}>` === ORDINARY_MARK ? LINK_BEFORE : said}))\\k<m${k}>` : escaped(part))).join('');
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- everything in it is escaped
  return saved.text.includes('<REDACTED:') && new RegExp(`^${was}$`).test(now.text);
}
/** `stoodFor` for two lists of pieces. */
export const allStoodFor = (saved: readonly Piece[], now: readonly Piece[], words: Words) => saved.length === now.length && saved.every((piece, k) => stoodFor(piece, now[k], words));
/** Whether `saved` is the start of `text` with links and words hidden that are ordinary text now. Names and addresses it hides have to be hidden in `text` too. */
export function startsAsBefore(text: string, saved: string, words: Words): boolean {
  if (!hasFormerMark(saved)) return false;
  const [now, then] = [piecesBefore(text, words), piecesBefore(saved, words)];
  const has = now.filter(piece => piece.was);
  const shown = (pieces: typeof now) => pieces.map(bare).join('');
  return shown(now).startsWith(shown(then)) && then.filter(piece => piece.was).every((piece, k) => piece.text === has[k]?.text || (piece.text !== USER_MARK && stoodFor(piece, has[k], words)));
}
/** What such a page shows of a message, with the message's own links and words where the page hides just those. Names and addresses stay hidden. */
export function withFormer(text: string, message: string, words: Words): string {
  const [shown, own] = [piecesBefore(text, words), hiddenBefore(message, words)];
  const gaps = shown.filter(piece => piece.was);
  if (!allStoodFor(gaps, own, words)) return text;
  const fills = new Map(gaps.map((piece, k) => [piece, own[k]!.text]));
  return shown.map(piece => (isOrdinaryMark(piece.text) ? fills.get(piece)! : piece.text)).join('');
}

// ── A page's marks on the words of a message ─────────────────────────────────

export const MARK_RE = /<REDACTED:([A-Za-z0-9_.-]+)>/g;
export const MAX_SECRET_CHARS = 4_096;

/** What a text has where the page has its marks. */
export interface Filler { rule: string; from: number; to: number }

/** The end of the word at `at`: up to the next space, or to the closing quote when it is quoted. */
function wordEnd(text: string, at: number): number {
  const part = text.slice(at, at + MAX_SECRET_CHARS);
  const quoted = /^(["'`])[^\n]*?\1\S*/.exec(part)?.[0] ?? (/["'`]/.test(text[at - 1] ?? '') ? part.slice(0, Math.max(0, part.indexOf(text[at - 1]!))) : '');
  return at + (quoted || (/^\S+/.exec(part)?.[0] ?? '')).length;
}

/** The end of a mark that stands at `at`, else 0. */
export const markEnd = (text: string, at: number) => (text.startsWith('<REDACTED:', at) ? text.indexOf('>', at) + 1 : 0);

/** What `text` has where `marked` has each of its marks, one word each; null when it is another text. */
export function fillWords(marked: string, text: string): Filler[] | null {
  const pieces = marked.split(MARK_RE);
  if (pieces.length < 2 || !text.startsWith(pieces[0]!)) return null;
  let at = pieces[0]!.length;
  const fillers: Filler[] = [];
  for (let k = 1; k < pieces.length; k += 2) {
    const next = pieces[k + 1]!;
    const word = markEnd(text, at) || wordEnd(text, at);
    const to = next === '' ? word : text.lastIndexOf(next, word);
    if (to <= at || !text.startsWith(next, to)) return null;
    fillers.push({ rule: pieces[k]!, from: at, to });
    at = to + next.length;
  }
  return at === text.length ? fillers : null;
}

/** Where the words of one of `messages` end in a turn that hides links and words of it: a mark hides no line break. 0 when it shows none of them. */
function ownEnd(text: string, messages: readonly string[], words: Words): number {
  const lines = text.split('\n');
  return Math.max(0, ...messages.map(message => {
    const one = piecesBefore(message.trimEnd(), words);
    const own = lines.slice(0, message.trimEnd().split('\n').length).join('\n').trimEnd();
    const then = piecesBefore(own, words);
    return then.map(bare).join('') === one.map(bare).join('') && allStoodFor(then.filter(piece => piece.was), one.filter(piece => piece.was), words) ? own.length : 0;
  }));
}

/** Where a turn stands; a message without a time of its own can stand anywhere. */
const place = (turn: SavedTurn) => `${turn.label}\u0000${turn.timestamp}`;
const hashOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 10);

/**
 * What the importer wrote on a session's pages, per place of a turn: length and hash of each text, no text. One config row
 * per session (by its first page). It is written before the pages and also names what they hold until then, so that a write
 * that fails or waits leaves both readable.
 */
type OwnText = Record<string, string[]>;
const ownKey = (sourceId: string, baseSlug: string) => `${BULK_CONFIG_EXCLUDED_PREFIX}~own.${sourceId}.${baseSlug}`;
export async function readOwnText(engine: BrainEngine, sourceId: string, baseSlug: string): Promise<OwnText> {
  const stored = await engine.getConfig(ownKey(sourceId, baseSlug));
  return stored ? JSON.parse(stored) as OwnText : {};
}

/**
 * How many characters of each of the page's turns are the message's own words; what follows, on a line of its own, was
 * added under it. They are what the importer recorded or what the chat's message says (`now`), whichever is more, also as an earlier version masked it. A turn
 * neither of them knows (a page of an older version whose chat was shortened since) stays whole.
 */
function ownLengths(part: Pick<SavedPart, 'edited' | 'turns'>, now: readonly SavedTurn[], own: OwnText, last: readonly string[] = [], words?: Words): number[] {
  const masked = part.edited && part.turns.some(turn => turn.text.includes(USER_MARK) || turn.label.includes(LABEL_MARK));
  const said = Map.groupBy(masked ? [...now, ...now.map(turn => ({ ...turn, label: labelBefore(turn.label, !!words), text: shownBefore(turn.text, !!words) }))] : now, place);
  return part.turns.map((turn, i) => {
    const { text } = turn;
    if (!part.edited) return text.length;
    // A page that hides a login shows the other addresses beside it.
    const shown = new Set(masked ? maskedBefore(text, !!words).filter(piece => piece.was).map(piece => piece.text) : []);
    const beside = (one: string) => (masked ? maskedBefore(one, !!words).map(piece => (shown.has(piece.text) ? piece.text : piece.was ?? piece.text)).join('') : one);
    const ends = (length: number) => length > 0 && (length === text.length || text[length] === '\n');
    const ones = [...[...(said.get(place(turn)) ?? []), ...(said.get(place({ ...turn, timestamp: '' })) ?? [])].map(one => one.text), ...(i === part.turns.length - 1 ? last : [])];
    const lengths = [
      ...ones.flatMap(one => [one, beside(one)]).map(one => one.trimEnd()).filter(one => text.startsWith(one)).map(one => one.length),
      ...(own[hashOf(place(turn))] ?? []).map(one => one.split('.')).filter(([length, hash]) => ends(Number(length)) && hashOf(text.slice(0, Number(length))) === hash).map(([length]) => Number(length)),
    ];
    return Math.max(0, ...lengths.filter(ends)) || (words && hasFormerMark(text) && ownEnd(text, ones, words)) || text.length;
  });
}

/** The part's turns without what someone added under them. `now`: the chat's messages as the page would show them. `last`: what its last turn can say whatever its time. */
export function withoutAddedText(part: Pick<SavedPart, 'edited' | 'turns'>, now: readonly SavedTurn[], own: OwnText, last: readonly string[] = [], words?: Words): SavedTurn[] {
  const lengths = ownLengths(part, now, own, last, words);
  return part.turns.map((turn, i) => ({ ...turn, text: turn.text.slice(0, lengths[i]) }));
}

/**
 * Puts what someone added on the saved pages `baseSlug`, `baseSlug-p2`, ... into the pages about to replace them, and
 * records what those say. A page that no longer has a part of its own gives its text to the last one. The revision goes
 * along, so that a write that checks it refuses when someone wrote on the page in between. `onDisk`: the text of a page's
 * file, where the archive writes files into a git checkout; someone may have edited one that no sync has read yet.
 * `baseSlugs` are several names after a rename that was written only in part: each can have pages, and what they all say is kept once.
 */
export async function keepAddedText(engine: BrainEngine, sourceId: string, baseSlugs: string | readonly string[], parts: readonly RenderedPart[],
  { undated = false, words, onDisk }: { undated?: boolean; words?: Words; onDisk?: (slug: string) => string | null } = {}): Promise<void> {
  const first = parts[0];
  if (!first) return;
  const written = parts.flatMap(part => pageTurns(part.body.split('\n')).turns);
  const now = undated ? written.map(turn => ({ ...turn, timestamp: '' })) : written;
  const names = typeof baseSlugs === 'string' ? [baseSlugs] : baseSlugs;
  const own: OwnText = {};
  for (const name of names) for (const [at, list] of Object.entries(await readOwnText(engine, sourceId, name))) own[at] = [...(own[at] ?? []), ...list];
  const texts = [...written];
  const found: Array<{ name: string; to: number; note: string }> = [];
  const rows = parts.map((): string[] => []);
  for (const name of names) for (const saved of await readSavedParts(engine, sourceId, name, first.frontmatterId.replace(/\d+$/, ''))) {
    const to = Math.min(saved.part, parts.length) - 1;
    if (parts[to]!.slug === saved.slug) parts[to]!.revision = saved.revision;
    const added = (page: Texts & { edited: boolean }) => {
      const lengths = ownLengths(page, now, own, [], words);
      texts.push(...page.turns.map((turn, i) => ({ ...turn, text: turn.text.slice(0, lengths[i]) })));
      return [page.above, ...page.turns.map((turn, i) => turn.text.slice(lengths[i]).trim()), page.fences].filter(Boolean);
    };
    const file = onDisk?.(saved.slug);
    const disk = file ? parseMarkdown(file) : undefined;
    const page = disk ? { ...textsOf(disk.compiled_truth.split('\n'), disk.timeline.split('\n')), edited: true } : saved;
    const mine = added(page);
    // What only the database has: a sync that has not run yet can be on either side.
    const all = page === saved ? mine : [...added({ ...saved, edited: true }).filter(note => !mine.some(one => one.includes(note))), ...mine];
    found.push(...all.map(note => ({ name, to, note })));
    const lines = page.timeline.split('\n');
    const before = name === names[0] ? [] : rows.flat().join('\n').split('\n');
    rows[to]!.push(...[...saved.timeline.split('\n').filter(line => page !== saved && !lines.includes(line)), before.length ? lines.filter(line => !before.includes(line)).join('\n') : page.timeline].filter(Boolean));
  }
  const holds = (note: string, other: string) => `\n${note}\n`.includes(`\n${other}\n`);
  const notes = parts.map((_, i) => found.filter((one, k) => one.to === i && !found.some((other, n) => other.name !== one.name && holds(other.note, one.note) && (other.note !== one.note || n < k))).map(one => one.note));
  const record = new Map<string, Set<string>>();
  for (const turn of texts) {
    const at = hashOf(place(turn));
    record.set(at, (record.get(at) ?? new Set()).add(`${turn.text.length}.${hashOf(turn.text)}`));
  }
  const value = JSON.stringify(Object.fromEntries([...record].sort(([a], [b]) => (a < b ? -1 : 1)).map(([at, list]) => [at, [...list].sort()])));
  const key = ownKey(sourceId, first.slug);
  if (value !== await engine.getConfig(key)) await engine.setConfig(key, value);
  parts.forEach((part, i) => {
    if (!notes[i]!.length && !rows[i]!.length) return;
    part.body = [...notes[i]!, part.body, ...(rows[i]!.length ? ['<!-- timeline -->', rows[i]!.join('\n')] : [])].join('\n\n');
    part.content = renderPartContent(part.frontmatter, part.body);
  });
}
