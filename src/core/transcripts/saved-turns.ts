/**
 * A turn already on a saved page stays there when the chat file no longer holds it (#13414). Tools shorten their own chat
 * files (Grok replaces the file when it compacts, a very large Codex rollout is read only at its start and end), and a
 * shorter file does not say that the user removed anything. Every path that writes a session's page passes its messages
 * through `keepSavedTurns` first: the import (ingest.ts) and the conversation archive (archive.ts), whatever the tool.
 *
 * The saved turns are read back from the page's own message anchors and lined up with the file's messages by speaker,
 * text and minute, in order. A file without message times (Grok restamps its chat) lines up by text alone, so there a
 * few short equal turns prove nothing. When it is not certain that two turns are one, both stay. What has no counterpart
 * in the file goes back between its neighbours. Three things are not kept:
 *   - a message the adapter names as taken back or as no message at all (`setFilteredMessages`);
 *   - the start of a message the file now holds in full;
 *   - text the redaction rules now remove: the saved turns pass through the same redaction as the file's.
 * A secret the page shows as a redaction mark stays redacted when the turn that gave it away is no longer in the file.
 */
import type { BrainEngine } from '../engine.ts';
import { SPEAKER_OWNER_KEY } from '../identity/speaker-owner.ts';
import { TRUSTED_IMPORTER_VIAS } from '../persistence/content-author-schema.ts';
import { bodyLines } from '../page-body/segment-lines.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { MESSAGE_ANCHOR_RE, neutralizeOutsideText } from '../outside-content.ts';
import { importerWroteLiveTextSql } from './importer-provenance.ts';
import { IMPERATIVE_RES, OVERLAP_MESSAGES, scanOnlyTurns, setScanOnlyTurns, speakerLabel, type RedactedSession } from './render.ts';
import { filteredMessages, type ParsedSession, type TranscriptMessage } from './types.ts';

export interface SavedTurn { label: string; timestamp: string; text: string }
export interface SavedTurns {
  turns: SavedTurn[];
  /** Every page's text is an importer's own and names the owner's speaker label; otherwise a kept turn proves no speaker. */
  ownerKnown: boolean;
  /** Part pages the session or day has now. */
  parts: number;
}

function anchorIso(m: RegExpExecArray): string {
  const hour = (Number(m[3]) % 12) + (m[5]?.toUpperCase() === 'PM' ? 12 : 0);
  return `${m[2]}T${String(m[5] ? hour : Number(m[3])).padStart(2, '0')}:${m[4]}:00.000Z`;
}

const same = (a: SavedTurn | undefined, b: SavedTurn | undefined) => !!a && !!b && a.label === b.label && a.timestamp === b.timestamp && a.text === b.text;

/** The turns of a session's part pages, in order; the messages a part repeats from the one before it count once. */
export function parseSavedTurns(pages: ReadonlyArray<readonly string[]>): SavedTurn[] {
  const out: SavedTurn[] = [];
  for (const lines of pages) {
    const own: Array<SavedTurn & { lines: string[] }> = [];
    for (const line of lines) {
      const m = MESSAGE_ANCHOR_RE.exec(line);
      if (m) own.push({ label: m[1]!, timestamp: anchorIso(m), text: '', lines: [m[6]!] });
      else own[own.length - 1]?.lines.push(line);
    }
    const turns = own.map(({ lines: text, ...turn }): SavedTurn => ({ ...turn, text: text.join('\n').trimEnd() }));
    let repeated = Math.min(OVERLAP_MESSAGES, turns.length, out.length);
    while (repeated && !turns.slice(0, repeated).every((turn, i) => same(turn, out[out.length - repeated + i]))) repeated--;
    // A continued message is never repeated, so the one before it can be.
    if (!repeated && out.length > 1 && same(turns[0], out[out.length - OVERLAP_MESSAGES])) repeated = 1;
    out.push(...turns.slice(repeated));
  }
  return out;
}

/** The saved turns of the session or day whose part pages are `baseSlug`, `baseSlug-p2`, ... and carry the ids `${idPrefix}1`, ...; null when none is live. */
export async function readSavedTurns(engine: BrainEngine, sourceId: string, baseSlug: string, idPrefix: string): Promise<SavedTurns | null> {
  const trusted = TRUSTED_IMPORTER_VIAS.map((_, i) => importerWroteLiveTextSql('p', `$${i + 4}`, { legacy: true })).join(' OR ');
  const rows = await engine.executeRaw<{ id: number; slug: string; fid: string; segmented: boolean; owner_known: boolean }>(
    `SELECT p.id, p.slug, p.frontmatter->>'id' AS fid, p.body_storage = 'segmented' AS segmented,
            (p.frontmatter->'${SPEAKER_OWNER_KEY}') IS NOT NULL AND (${trusted}) AS owner_known
       FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND (p.slug = $2 OR starts_with(p.slug, $3))`,
    [sourceId, baseSlug, `${baseSlug}-p`, ...TRUSTED_IMPORTER_VIAS]);
  const partOf = (row: { fid: string }) => (row.fid?.startsWith(idPrefix) ? Number(row.fid.slice(idPrefix.length)) : NaN);
  const parts = rows.filter(row => Number.isSafeInteger(partOf(row))).sort((a, b) => partOf(a) - partOf(b));
  if (!parts.length) return null;
  const pages: string[][] = [];
  for (const row of parts) {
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
    // A `## Timeline` line in the text put the turns after it into the page's timeline.
    pages.push(timeline.some(line => MESSAGE_ANCHOR_RE.test(line)) ? [...lines, ...timeline] : lines);
  }
  return { turns: parseSavedTurns(pages), ownerKnown: parts.every(row => row.owner_known === true), parts: partOf(parts[parts.length - 1]!) };
}

// ── Lining up the saved turns with the file's ────────────────────────────────

/** `free`: the file gives the message no time of its own. `chars`: its text without redaction marks. */
interface Line { label: string; minute: number; free: boolean; key: string; chars: number }

const MARK_RE = /<REDACTED:([A-Za-z0-9_.-]+)>/g;
/** Rules that know a secret by the words around it, so the same secret can pass elsewhere once those words are gone. */
const CONTEXT_RULES = new Set(['bearer', 'basic_auth', 'labeled_credential', 'high_entropy_assignment', 'db_url_credentials', 'url_credentials']);
const namesContextRule = (text: string) => [...text.matchAll(MARK_RE)].some(m => CONTEXT_RULES.has(m[1]!));
/** Whether a page with these messages can be the only place that knows one of their secrets (`keepMarks`). */
export const holdsContextMarks = (messages: readonly TranscriptMessage[]) => messages.some(m => namesContextRule(m.text));
const MIN_SECRET_CHARS = 6;
/** Equal text this long, in one turn or in several in a row, is the same also where no time proves it. */
const TELLING_CHARS = 20;
/** Above this many comparisons a stretch is lined up by its next equal turn only. */
const MAX_CELLS = 4_000_000;
/** A saved message shorter than this was never cut into continuation blocks. */
const CONTINUED_MIN_CHARS = 10_000;

const minuteOf = (timestamp: string) => Math.floor(Date.parse(timestamp) / 60_000);
function lineOf(label: string, timestamp: string, text: string, free = false): Line {
  const key = neutralizeOutsideText(text).replace(/\s+/g, '').replace(MARK_RE, '<REDACTED>');
  return { label, minute: minuteOf(timestamp), free, key, chars: key.replaceAll('<REDACTED>', '').length };
}

/** What `text` has where `marked` has each of its marks (up to the next space at most), or null. `whole`: nothing may follow. */
function markFillers(marked: string, text: string, whole: boolean): Array<{ rule: string; value: string }> | null {
  const pieces = marked.split(MARK_RE);
  if (!text.startsWith(pieces[0]!)) return null;
  let at = pieces[0]!.length;
  const out: Array<{ rule: string; value: string }> = [];
  for (let k = 1; k < pieces.length; k += 2) {
    const next = pieces[k + 1]!;
    const token = /^\S+/.exec(text.slice(at, at + 4_096))?.[0] ?? '';
    const end = next === '' ? at + token.length : text.lastIndexOf(next, at + token.length);
    if (end <= at || !text.startsWith(next, end)) return null;
    out.push({ rule: pieces[k]!, value: text.slice(at, end) });
    at = end + next.length;
  }
  return whole && at !== text.length ? null : out;
}

/**
 * The file's messages with every secret that the page already shows as a redaction mark redacted again. The page may be the
 * only place left that knows it was one: the turn with the words that gave it away can be gone from the file.
 */
function keepMarks(saved: readonly SavedTurn[], messages: readonly TranscriptMessage[], times: readonly string[], dated: boolean): { messages: TranscriptMessage[]; masked: number } {
  const marked = new Map<string, Array<{ minute: number; text: string; literal: boolean }>>();
  for (const turn of saved) {
    if (!namesContextRule(turn.text)) continue;
    const text = neutralizeOutsideText(turn.text);
    marked.set(turn.label, [...(marked.get(turn.label) ?? []), { minute: minuteOf(turn.timestamp), text, literal: text.replace(MARK_RE, '').trim() !== '' }]);
  }
  let masked = 0;
  const out = messages.map((m, i) => {
    const own = marked.get(speakerLabel(m));
    if (!own) return m;
    const before = neutralizeOutsideText(m.text);
    let text = before;
    for (const turn of own) {
      const sameMinute = dated && turn.minute === minuteOf(times[i]!);
      if (dated && !sameMinute && m.timestamp) continue;
      const fillers = markFillers(turn.text, text, false);
      const secret = (f: { rule: string; value: string }) => CONTEXT_RULES.has(f.rule) && f.value.length >= MIN_SECRET_CHARS
        && ((sameMinute && turn.literal) || (!/^https?:/.test(f.value) && (/\d/.test(f.value) || f.value.length >= 16)));
      if (!fillers?.every(f => f.value.startsWith('<REDACTED:') || secret(f))) continue;
      for (const f of fillers) if (!f.value.startsWith('<REDACTED:')) text = text.replaceAll(f.value, `<REDACTED:${f.rule}>`);
    }
    if (text === before) return m;
    masked++;
    return { ...m, text };
  });
  return { messages: out, masked };
}

/** How surely a saved turn is this message of the file: 0 it is not, 10 the same words, 11 at the same time too. */
function likeness(saved: Line, now: Line, dated: boolean): number {
  if (saved.label !== now.label || saved.key !== now.key) return 0;
  return saved.minute === now.minute ? 11 : !dated || now.free ? 10 : 0;
}

/** The pairs of the best common order of `a[a0..a1)` and `b[b0..b1)`, the latest where several are equally good. */
function alignStretch(a: readonly Line[], b: readonly Line[], dated: boolean, a0: number, a1: number, b0: number, b1: number, pairs: Array<[number, number]>): void {
  const n = a1 - a0;
  const m = b1 - b0;
  if (!n || !m) return;
  if (n * m > MAX_CELLS) {
    const found: Array<[number, number]> = [];
    let from = b1 - 1;
    for (let i = a1 - 1; i >= a0; i--) {
      let j = from;
      while (j >= b0 && !likeness(a[i]!, b[j]!, dated)) j--;
      if (j >= b0) { found.push([i, j]); from = j - 1; }
    }
    pairs.push(...found.reverse());
    return;
  }
  const width = m + 1;
  const best = new Float64Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const score = likeness(a[a0 + i]!, b[b0 + j]!, dated);
      best[i * width + j] = Math.max(best[(i + 1) * width + j]!, best[i * width + j + 1]!, score ? score + best[(i + 1) * width + j + 1]! : 0);
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (best[i * width + j] === best[(i + 1) * width + j]) i++;
    else if (best[i * width + j] === best[i * width + j + 1]) j++;
    else pairs.push([a0 + i++, b0 + j++]);
  }
}

/** The candidate pairs in one order. In a long chat, turns said once on both sides (at the same time, where the file has times) anchor the rest. */
function commonOrder(saved: readonly Line[], now: readonly Line[], dated: boolean): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  let start = 0;
  while (start < saved.length && start < now.length && likeness(saved[start]!, now[start]!, dated)) start++;
  // One or two equal first turns can as well be new ones after a shortened start.
  if (start < 3) start = 0;
  for (let k = 0; k < start; k++) pairs.push([k, k]);
  if ((saved.length - start) * (now.length - start) <= MAX_CELLS) { alignStretch(saved, now, dated, start, saved.length, start, now.length, pairs); return pairs; }
  const once = (lines: readonly Line[]) => {
    const at = new Map<string, number>();
    for (let i = start; i < lines.length; i++) { const id = `${lines[i]!.label}\u0000${lines[i]!.key}`; at.set(id, at.has(id) ? -1 : i); }
    return at;
  };
  const inNow = once(now);
  const candidates = [...once(saved)].flatMap(([id, i]): Array<[number, number]> => { const j = inNow.get(id); return i >= 0 && j !== undefined && j >= 0 && likeness(saved[i]!, now[j]!, dated) ? [[i, j]] : []; });
  // The longest run of anchors in one order on both sides (patience sorting over the file's positions).
  const tails: number[] = [];
  const previous = candidates.map(() => -1);
  candidates.forEach(([, j], k) => {
    let low = 0;
    let high = tails.length;
    while (low < high) { const mid = (low + high) >> 1; if (candidates[tails[mid]!]![1] < j) low = mid + 1; else high = mid; }
    if (low) previous[k] = tails[low - 1]!;
    tails[low] = k;
  });
  const anchors: Array<[number, number]> = [];
  for (let k = tails[tails.length - 1] ?? -1; k >= 0; k = previous[k]!) anchors.unshift(candidates[k]!);
  let [i, j] = [start, start];
  for (const [ai, aj] of [...anchors, [saved.length, now.length] as [number, number]]) {
    alignStretch(saved, now, dated, i, ai, j, aj, pairs);
    if (ai < saved.length) pairs.push([ai, aj]);
    [i, j] = [ai + 1, aj + 1];
  }
  return pairs;
}

/** Which saved turn is which message of the file, in order. */
function align(saved: readonly Line[], now: readonly Line[], texts: { saved: (i: number) => string; now: (j: number) => string }, dated: boolean): Array<[number, number]> {
  const words = (i: number, j: number) => saved[i]!.label === now[j]!.label && saved[i]!.key === now[j]!.key;
  // The file begins with everything the page has: nothing was cut, whatever times an earlier version wrote.
  if (saved.length <= now.length && (!dated || saved.length > 2) && saved.every((_, i) => words(i, i))) return saved.map((_, i) => [i, i]);
  const pairs: Array<[number, number]> = [];
  const found = commonOrder(saved, now, dated);
  // Nothing in the file is new, and it ends where the page ends: importing it once more adds nothing.
  if (found.length === now.length && found[found.length - 1]![0] === saved.length - 1) pairs.push(...found.splice(0));
  for (let from = 0, to = 0; from < found.length; from = to) {
    to = from + 1;
    while (to < found.length && found[to]![0] === found[to - 1]![0] + 1 && found[to]![1] === found[to - 1]![1] + 1) to++;
    const run = found.slice(from, to);
    const atStart = run[0]![0] === 0 && run[0]![1] === 0;
    if ((atStart && run.length >= saved.length - 1) || run.reduce((n, [i]) => n + saved[i]!.chars, 0) >= TELLING_CHARS
      || (dated && run.some(([i, j]) => likeness(saved[i]!, now[j]!, dated) === 11))) pairs.push(...run);
  }
  // Between two turns both sides have, as many turns on each side with the same words are the same turns, also when their
  // times moved or a redaction rule of then no longer applies.
  const out: Array<[number, number]> = [];
  let [i, j] = [0, 0];
  for (const [pi, pj] of [...pairs, [saved.length, now.length] as [number, number]]) {
    const inner = i > 0 && pi < saved.length;
    const one = (k: number) => {
      const [was, is] = [saved[i + k]!, now[j + k]!];
      if (was.label !== is.label || (!inner && !(dated && was.minute === is.minute && was.chars >= TELLING_CHARS))) return false;
      if (was.key === is.key) return true;
      const around = was.key.split('<REDACTED>');
      if (around.length < 2) return false;
      return markFillers(texts.saved(i + k), texts.now(j + k), true) !== null
        || (was.chars >= TELLING_CHARS && is.key.length >= was.chars && is.key.startsWith(around[0]!) && is.key.endsWith(around[around.length - 1]!));
    };
    const rows = Array.from({ length: pi - i }, (_, k) => k);
    if (rows.length && rows.length === pj - j && rows.every(one)) out.push(...rows.map((k): [number, number] => [i + k, j + k]));
    if (pi < saved.length) out.push([pi, pj]);
    [i, j] = [pi + 1, pj + 1];
  }
  return out;
}

interface Kept { turn: SavedTurn }
interface Merge {
  entries: Array<{ now: number; text?: string } | Kept>;
  kept: number;
  /** Messages written with the page's redaction instead of the file's text. */
  restored: number;
  removed: number;
  added: number;
  /** Saved turns the file now holds with more text. */
  grown: number;
}

function merge(saved: readonly SavedTurn[], messages: readonly TranscriptMessage[], times: readonly string[], filtered: readonly TranscriptMessage[], dated: boolean): Merge {
  const old = saved.map(turn => lineOf(turn.label, turn.timestamp, turn.text));
  const now = messages.map((m, i) => lineOf(speakerLabel(m), times[i]!, m.text, !m.timestamp));
  const pairs = align(old, now, { saved: i => neutralizeOutsideText(saved[i]!.text), now: j => neutralizeOutsideText(messages[j]!.text).trimEnd() }, dated);
  const out: Merge = { entries: [], kept: 0, restored: 0, removed: 0, added: messages.length - pairs.length, grown: 0 };
  const gone = filtered.map(m => lineOf(speakerLabel(m), m.timestamp, m.text));
  // A message without a time was saved under the chat's first one.
  const takenBack = (line: Line) => {
    const at = gone.findIndex(g => g.label === line.label && g.key === line.key && (Number.isNaN(g.minute) ? old[0]!.minute : g.minute) === line.minute);
    if (at < 0) return false;
    gone.splice(at, 1);
    out.removed++;
    return true;
  };
  const pair = (s: number, n: number) => {
    const fuller = old[s]!.key !== now[n]!.key;
    if (fuller) out.restored++;
    out.entries.push({ now: n, ...(fuller ? { text: saved[s]!.text } : {}) });
  };
  let i = 0;
  let j = 0;
  for (const [pi, pj] of [...pairs, [saved.length, messages.length] as [number, number]]) {
    const follows = i;
    const missing: number[] = [];
    for (; i < pi; i++) if (!takenBack(old[i]!)) missing.push(i);
    // A message still being written was saved with its text so far.
    const at = missing[missing.length - 1];
    const next = j < pj ? now[j]! : undefined;
    if (at !== undefined && next && old[at]!.label === next.label && old[at]!.key && next.key.startsWith(old[at]!.key)) {
      const [last, long, sameMinute] = [at === saved.length - 1, old[at]!.chars >= TELLING_CHARS, !dated || old[at]!.minute === next.minute];
      if ((long && sameMinute && (last || missing.length === 1)) || (last && at === follows && (long || sameMinute))) {
        for (const k of missing.slice(0, -1)) out.entries.push({ turn: saved[k]! });
        out.kept += missing.length - 1;
        out.added--;
        if (old[at]!.key !== next.key) out.grown++;
        out.entries.push({ now: j++ });
        missing.length = 0;
      }
    }
    out.kept += missing.length;
    // Between two turns both sides have, a message goes first only when the file dates it before the saved one.
    while (missing.length || j < pj) {
      if (missing.length && (j >= pj || !dated || !(now[j]!.minute < old[missing[0]!]!.minute))) out.entries.push({ turn: saved[missing.shift()!]! });
      else out.entries.push({ now: j++ });
    }
    if (pi === saved.length) break;
    pair(pi, pj);
    [i, j] = [pi + 1, pj + 1];
  }
  return out;
}

/** A message too long for its page was saved as blocks that repeat its anchor: joined again when the file holds the whole, or names it as taken back. */
function joinContinued(saved: readonly SavedTurn[], messages: readonly TranscriptMessage[]): SavedTurn[] {
  if (!saved.some(turn => turn.text.length >= CONTINUED_MIN_CHARS)) return [...saved];
  const strip = (text: string) => neutralizeOutsideText(text).replace(/\s+/g, '');
  const whole = new Map(messages.filter(m => m.text.length >= CONTINUED_MIN_CHARS).map(m => [`${speakerLabel(m)}\u0000${strip(m.text)}`, m]));
  const out: SavedTurn[] = [];
  for (let i = 0; i < saved.length; i++) {
    const first = saved[i]!;
    let text = strip(first.text);
    let end = i;
    let found: TranscriptMessage | undefined;
    if (whole.size && first.text.length >= CONTINUED_MIN_CHARS) {
      for (let k = i + 1; !found && k < saved.length && saved[k]!.label === first.label && saved[k]!.timestamp === first.timestamp; k++) {
        text += strip(saved[k]!.text);
        found = whole.get(`${first.label}\u0000${text}`);
        end = k;
      }
    }
    out.push(found ? { ...first, text: neutralizeOutsideText(found.text) } : first);
    if (found) i = end;
  }
  return out;
}

export interface KeptSession {
  redacted: RedactedSession;
  /** Per message: its index in the session it came from, or -1 for a turn only the page still had. */
  origin: number[];
  /** Turns only the page still had. */
  kept: number;
  /** Turns of the file the page did not have, or not in full. */
  added: number;
  /** Saved turns the adapter names as taken back. */
  removed: number;
}

/**
 * The session to write: the file's messages with the saved turns it no longer holds. Null when it holds every one of
 * them, so the page is rendered from the file alone, as before. `only` are the message indexes of the page when the
 * session has more than one (the archive's days).
 */
export function keepSavedTurns(saved: SavedTurns, session: ParsedSession, redacted: RedactedSession, redact: (session: ParsedSession) => RedactedSession, only?: readonly number[]): KeptSession | null {
  const pick = (r: RedactedSession, from = 0) => (only ?? r.session.messages.slice(from).map((_, i) => i)).map(i => r.session.messages[from + i]!);
  const dated = (session.meta.raw as { timestamp_source?: unknown } | undefined)?.timestamp_source === undefined;
  // As the renderer dates them: a message without a time carries the one before it.
  const timesOf = (messages: readonly TranscriptMessage[]) => {
    let last = (only ? undefined : session.meta.startedAt) || messages.find(m => m.timestamp)?.timestamp || '';
    return messages.map(m => last = m.timestamp || last);
  };
  const mine = pick(redacted);
  const times = timesOf(mine);
  const turns = joinContinued(saved.turns, mine);
  const safe = keepMarks(turns, mine, times, dated);
  const first = merge(turns, safe.messages, times, [], dated);
  if (!first.kept && !first.restored && !safe.masked) return null;
  // One redaction over the saved turns, what was taken back and the file: a secret any of them names is removed from all.
  const roles = new Map<string, TranscriptMessage['role']>();
  for (const m of session.messages) { const label = speakerLabel(m); roles.set(label, roles.get(label) === 'assistant' ? 'assistant' : m.role); }
  const roleOf = (label: string) => roles.get(label) ?? (label === 'User' ? 'user' : 'assistant');
  const stop: TranscriptMessage = { role: 'assistant', timestamp: '', text: '' };
  const removed = filteredMessages(session);
  const lead: TranscriptMessage[] = [
    ...turns.map((turn): TranscriptMessage => ({ role: roleOf(turn.label), speaker: turn.label, timestamp: turn.timestamp, text: turn.text })), stop,
    ...removed.flatMap(m => [m, stop]),
  ];
  const joined: ParsedSession = { meta: session.meta, messages: [...lead, ...session.messages] };
  setScanOnlyTurns(joined, scanOnlyTurns(session) ?? new Map());
  const all = redact(joined);
  const redactedTurns = turns.map((turn, i): SavedTurn => ({ ...turn, text: all.session.messages[i]!.text }));
  const file = keepMarks(redactedTurns, pick(all, lead.length), times, dated);
  const taken = removed.map((_, i) => all.session.messages[turns.length + 1 + 2 * i]!);
  const filtered = keepMarks(redactedTurns, taken, taken.map(m => m.timestamp || saved.turns[0]!.timestamp), dated).messages;
  const now = file.messages;
  const merged = merge(joinContinued(redactedTurns, [...now, ...filtered]), now, times, filtered, dated);
  if (!merged.kept && !merged.restored && !file.masked) return null;
  const messages: TranscriptMessage[] = [];
  const origin: number[] = [];
  const flags: boolean[] = [];
  for (const entry of merged.entries) {
    if ('turn' in entry) {
      const { label, timestamp, text } = entry.turn;
      const role = roleOf(label);
      messages.push({ role, timestamp, text, ...(label === (role === 'user' ? 'User' : 'Assistant') ? {} : { speaker: label }) });
      origin.push(-1);
    } else {
      messages.push(entry.text === undefined ? now[entry.now]! : { ...now[entry.now]!, text: entry.text });
      origin.push(only ? only[entry.now]! : entry.now);
    }
    flags.push(IMPERATIVE_RES.some(re => re.test(messages[messages.length - 1]!.text)));
  }
  const { ownerBasis, ...meta } = all.session.meta;
  return {
    redacted: {
      session: { meta: ownerBasis && (saved.ownerKnown || !merged.kept) ? { ...meta, ownerBasis } : meta, messages },
      redactionCount: redacted.redactionCount, imperativesFlagged: flags.filter(Boolean).length, imperativeFlags: flags,
      ...(all.echoValues ? { echoValues: all.echoValues } : {}),
    },
    origin, kept: merged.kept, added: merged.added + merged.grown, removed: merged.removed,
  };
}
