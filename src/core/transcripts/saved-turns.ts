/**
 * A turn already on a saved page stays there when the chat file no longer holds it (#13414). Tools shorten their own chat
 * files (Grok replaces the file when it compacts, a very large Codex rollout is read only at its start and end), and a
 * shorter file does not say that the user removed anything. Every path that writes a session's page passes its messages
 * through `keepSavedTurns` first: the import (ingest.ts) and the conversation archive (archive.ts), whatever the tool.
 *
 * The saved turns are read back from the page's own message anchors and lined up with the file's messages by speaker and
 * text, in order. Times only settle ties, because some tools (Grok) restamp a message when the chat goes on. What has no
 * counterpart in the file goes back between its neighbours. Three things are not kept:
 *   - a message the adapter names as taken back or as no message at all (`setFilteredMessages`);
 *   - the start of a message the file now holds in full;
 *   - text the redaction rules now remove: the saved turns pass through the same redaction as the file's.
 * A turn the file holds in a shorter or less redacted form keeps the saved text.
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
    if (!row.segmented) { pages.push((await inlineRegions(engine, Number(row.id))).truth.split('\n')); continue; }
    const lines: string[] = [];
    for await (const block of bodyLines(engine, { id: Number(row.id), slug: row.slug, source_id: sourceId }, { regions: ['truth'] })) for (const line of block) lines.push(line);
    pages.push(lines);
  }
  return { turns: parseSavedTurns(pages), ownerKnown: parts.every(row => row.owner_known === true), parts: partOf(parts[parts.length - 1]!) };
}

// ── Lining up the saved turns with the file's ────────────────────────────────

interface Line { label: string; minute: number; key: string; marks: number }

const MARK_RE = /<REDACTED:[A-Za-z0-9_.-]+>/g;
/** A literal this long tells two redacted texts apart without the time. */
const MARKED_LITERAL_CHARS = 20;
/** Above this many comparisons a stretch is lined up by its next equal turn only. */
const MAX_CELLS = 4_000_000;
/** A saved message shorter than this was never cut into continuation blocks. */
const CONTINUED_MIN_CHARS = 10_000;

const lineOf = (label: string, timestamp: string, text: string): Line =>
  ({ label, minute: Math.floor(Date.parse(timestamp) / 60_000), key: neutralizeOutsideText(text).replace(/\s+/g, ''), marks: text.match(MARK_RE)?.length ?? 0 });

/** Whether `text` is `marked` with something in place of each of its redaction marks. */
function fillsMarks(marked: string, text: string): boolean {
  const pieces = marked.split(MARK_RE);
  const last = pieces.pop()!;
  if (!text.startsWith(pieces[0]!) || !text.endsWith(last)) return false;
  let at = pieces[0]!.length;
  for (const piece of pieces.slice(1)) {
    const found = text.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return at <= text.length - last.length;
}

/** How surely a saved turn is this message of the file: 0 it is not. */
function likeness(saved: Line, now: Line): number {
  if (saved.label !== now.label) return 0;
  const sameMinute = saved.minute === now.minute;
  if (saved.key === now.key) return sameMinute ? 11 : 10;
  if (saved.marks || now.marks) {
    const [more, less] = saved.marks > now.marks ? [saved, now] : [now, saved];
    if ((sameMinute || more.key.replace(MARK_RE, '').length >= MARKED_LITERAL_CHARS) && fillsMarks(more.key, less.key)) return 9;
  }
  return 0;
}

/** The pairs of the best common order of `a[a0..a1)` and `b[b0..b1)`. */
function alignStretch(a: readonly Line[], b: readonly Line[], a0: number, a1: number, b0: number, b1: number, pairs: Array<[number, number]>): void {
  const n = a1 - a0;
  const m = b1 - b0;
  if (!n || !m) return;
  if (n * m > MAX_CELLS) {
    let from = b0;
    for (let i = a0; i < a1; i++) {
      let j = from;
      while (j < b1 && likeness(a[i]!, b[j]!) < 10) j++;
      if (j < b1) { pairs.push([i, j]); from = j + 1; }
    }
    return;
  }
  const width = m + 1;
  const best = new Float64Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const score = likeness(a[a0 + i]!, b[b0 + j]!);
      best[i * width + j] = Math.max(best[(i + 1) * width + j]!, best[i * width + j + 1]!, score ? score + best[(i + 1) * width + j + 1]! : 0);
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    const score = likeness(a[a0 + i]!, b[b0 + j]!);
    if (score && best[i * width + j] === score + best[(i + 1) * width + j + 1]!) pairs.push([a0 + i++, b0 + j++]);
    else if (best[i * width + j] === best[(i + 1) * width + j]) i++;
    else j++;
  }
}

/** Which saved turn is which message of the file, in order. In a long chat, turns said once on both sides (at the same time, where the file has times) anchor the rest. */
function align(saved: readonly Line[], now: readonly Line[], dated: boolean): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  let start = 0;
  while (start < saved.length && start < now.length && likeness(saved[start]!, now[start]!) >= 10) { pairs.push([start, start]); start++; }
  if ((saved.length - start) * (now.length - start) <= MAX_CELLS) { alignStretch(saved, now, start, saved.length, start, now.length, pairs); return pairs; }
  const once = (lines: readonly Line[]) => {
    const at = new Map<string, number>();
    for (let i = start; i < lines.length; i++) { const id = `${lines[i]!.label}\u0000${lines[i]!.key}`; at.set(id, at.has(id) ? -1 : i); }
    return at;
  };
  const inNow = once(now);
  const candidates = [...once(saved)].flatMap(([id, i]): Array<[number, number]> => { const j = inNow.get(id); return i >= 0 && j !== undefined && j >= 0 && (!dated || saved[i]!.minute === now[j]!.minute) ? [[i, j]] : []; });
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
    alignStretch(saved, now, i, ai, j, aj, pairs);
    if (ai < saved.length) pairs.push([ai, aj]);
    [i, j] = [ai + 1, aj + 1];
  }
  return pairs;
}

interface Kept { turn: SavedTurn }
interface Merge { entries: Array<{ now: number; text?: string } | Kept>; kept: number; restored: number; removed: number; added: number }

function merge(saved: readonly SavedTurn[], messages: readonly TranscriptMessage[], filtered: readonly TranscriptMessage[], dated: boolean): Merge {
  const old = saved.map(turn => lineOf(turn.label, turn.timestamp, turn.text));
  let last = '';
  const now = messages.map(m => lineOf(speakerLabel(m), last = m.timestamp || last, m.text));
  const pairs = align(old, now, dated);
  const out: Merge = { entries: [], kept: 0, restored: 0, removed: 0, added: messages.length - pairs.length };
  const gone = filtered.map(m => lineOf(speakerLabel(m), m.timestamp, m.text));
  const takenBack = (line: Line) => {
    const at = gone.findIndex(g => (g.minute === line.minute || Number.isNaN(g.minute)) && likeness(line, g) >= 9);
    if (at < 0) return false;
    gone.splice(at, 1);
    out.removed++;
    return true;
  };
  const pair = (s: number, n: number) => {
    const [was, is] = [old[s]!, now[n]!];
    const fuller = was.key !== is.key && (was.marks !== is.marks ? was.marks > is.marks : was.key.length > is.key.length);
    if (fuller) out.restored++;
    out.entries.push({ now: n, ...(fuller ? { text: saved[s]!.text } : {}) });
  };
  let i = 0;
  let j = 0;
  for (const [pi, pj] of [...pairs, [saved.length, messages.length] as [number, number]]) {
    const missing: number[] = [];
    for (; i < pi; i++) if (!takenBack(old[i]!)) missing.push(i);
    // The one saved turn missing here, or the last one saved, and the next message can be one turn at two lengths.
    const at = missing[missing.length - 1];
    const next = j < pj ? now[j]! : undefined;
    if (at !== undefined && next && old[at]!.label === next.label && old[at]!.minute === next.minute && old[at]!.key && next.key
      && ((missing.length === 1 && old[at]!.key.startsWith(next.key)) || ((missing.length === 1 || at === saved.length - 1) && next.key.startsWith(old[at]!.key)))) {
      missing.pop();
      for (const k of missing) out.entries.push({ turn: saved[k]! });
      out.kept += missing.length;
      out.added--;
      pair(at, j++);
      missing.length = 0;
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

/** A message too long for its page was saved as blocks that repeat its anchor: joined again when the file holds the whole. */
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
  /** Turns of the file the page did not have. */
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
  const mine = pick(redacted);
  const turns = joinContinued(saved.turns, mine);
  const first = merge(turns, mine, [], dated);
  if (!first.kept && !first.restored) return null;
  // One redaction over the saved turns, what was taken back and the file: a secret any of them names is removed from all.
  const roles = new Map<string, TranscriptMessage['role']>();
  for (const m of session.messages) { const label = speakerLabel(m); roles.set(label, roles.get(label) === 'assistant' ? 'assistant' : m.role); }
  const stop: TranscriptMessage = { role: 'assistant', timestamp: '', text: '' };
  const removed = filteredMessages(session);
  const lead: TranscriptMessage[] = [
    ...turns.map((turn): TranscriptMessage => ({ role: roles.get(turn.label) ?? (turn.label === 'User' ? 'user' : 'assistant'), speaker: turn.label, timestamp: turn.timestamp, text: turn.text })), stop,
    ...removed.flatMap(m => [m, stop]),
  ];
  const joined: ParsedSession = { meta: session.meta, messages: [...lead, ...session.messages] };
  setScanOnlyTurns(joined, scanOnlyTurns(session) ?? new Map());
  const all = redact(joined);
  const now = pick(all, lead.length);
  const old = turns.map((turn, i): SavedTurn => ({ ...turn, text: all.session.messages[i]!.text }));
  const filtered = removed.map((_, i) => all.session.messages[turns.length + 1 + 2 * i]!);
  const merged = merge(old, now, filtered, dated);
  if (!merged.kept && !merged.restored) return null;
  const index = new Map(turns.map((turn, i) => [old[i]!, i]));
  const messages: TranscriptMessage[] = [];
  const origin: number[] = [];
  const flags: boolean[] = [];
  for (const entry of merged.entries) {
    if ('turn' in entry) {
      const { speaker, ...m } = all.session.messages[index.get(entry.turn)!]!;
      messages.push(speaker === (m.role === 'user' ? 'User' : 'Assistant') ? m : { ...m, speaker });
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
    origin, kept: merged.kept, added: merged.added, removed: merged.removed,
  };
}
