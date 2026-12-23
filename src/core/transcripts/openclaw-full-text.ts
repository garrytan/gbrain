/**
 * openclaw-full-text.ts — what OpenClaw's chat.history leaves out, and how the archive gets it (#13413, #13415).
 *
 * chat.history is made for a chat window. Two things are missing from its answer, and OpenClaw still has both.
 * Checked against real Gateways, OpenClaw 2026.10.9, 2026.11.3 and 2026.12.17:
 *
 *   - Long messages. Every text is cut at 8,000 characters unless the call names maxChars (500,000 at most), and a
 *     message over 128 KiB is only named. Both carry __openclaw.truncated. chat.message.get {sessionKey, messageId,
 *     maxChars} returns the message whole, up to 8,000,000 characters a text.
 *   - What was said before a reset. /new and /reset keep the session id, and chat.history starts at the new
 *     {kind: reset} row. With a messageId from an earlier stretch it returns that stretch, up to and including the
 *     reset row that ended it. sessions.usage.logs lists the session's newest 1,000 messages across resets (role,
 *     timestamp and a preview, no id), and sessions.search turns a preview's words into the id.
 *
 * Nothing is dropped in silence: a message that stays cut and a message that stays out of reach are both reported as
 * a gap, and the archive run that met one does not succeed.
 */

import { archiveMessageId } from './archive-message-id.ts';
import { redactSession } from './render.ts';
import type { ParsedSession } from './types.ts';

export type GatewayRow = Record<string, unknown>;
export type GatewayCall = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** Text OpenClaw has that a read could not get, at the time it was said. */
export interface ArchiveGap {
  /** Empty when the gap is about sessions OpenClaw did not list. */
  conversationKey: string;
  at: string;
  code: 'archive_message_cut' | 'archive_messages_unread';
  message: string;
  /** What is missing may be older than at. */
  older?: true;
  /** A call was refused or failed, so a later read may get the text. */
  retry?: true;
}

export const HISTORY_MAX_CHARS = 500_000;
const MESSAGE_MAX_CHARS = 8_000_000;
const LOG_LIMIT = 1000;
/** A listed text shorter than this is the whole message; a longer one can be only its opening. */
const SHORT_PREVIEW = 200;
const SEARCH_LIMIT = 25;
/** A row OpenClaw shows in no chat is stored at most this long after the time it carries. */
const STORED_WITHIN_MS = 5_000;
/** Searches one session read may spend on messages that no search finds; whatever is left is reported. */
const MAX_FAILED_SEARCHES = 20;
/** Where a cut copy may end: chat.history's default, which every earlier release archived, and the most a call may ask for. */
const CUT_LENGTHS = [8_000, HISTORY_MAX_CHARS];
const CUT_MARK = '\n...(truncated)...';
export const OMITTED = '[chat.history omitted: message too large]';

export const asRecord = (v: unknown): GatewayRow => (v && typeof v === 'object' ? v as GatewayRow : {});
const marks = (row: GatewayRow) => asRecord(row.__openclaw);
const idOf = (row: GatewayRow): string | null => { const id = marks(row).id; return typeof id === 'string' ? id : null; };
const timeOf = (row: GatewayRow): number => (typeof row.timestamp === 'number' ? row.timestamp : Date.parse(String(row.timestamp)));
export const isReset = (row: GatewayRow) => marks(row).kind === 'reset';

/** A Gateway that is down or refuses the credential fails the whole read; any other refusal concerns this one call. */
export function rethrowConnection(err: unknown): void {
  const code = (err as { code?: string } | null)?.code;
  if (code === 'archive_gateway_unreachable' || code === 'archive_gateway_auth') throw err;
}

export function messageText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  return textBlocks(content).filter(t => t.trim()).join('\n').trim();
}

function textBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.map(asRecord).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => String(b.text));
}

/** The Gateway shortened this row's text, or named the row only. A tool payload shortened beside the text names its field. */
const isShortened = (row: GatewayRow) => marks(row).truncated === true && marks(row).truncatedField === undefined;

/** The row as OpenClaw stores it: read again with chat.message.get when chat.history shortened it. whole is false when some of its text stays missing, retry when the call for it failed. */
export async function wholeRow(call: GatewayCall, sessionKey: string, row: GatewayRow): Promise<{ row: GatewayRow; whole: boolean; retry?: true }> {
  if (!isShortened(row)) return { row, whole: true };
  const messageId = idOf(row);
  try {
    const answer = messageId ? asRecord(await call('chat.message.get', { sessionKey, messageId, maxChars: MESSAGE_MAX_CHARS })) : {};
    if (answer.ok === true && answer.message) {
      const message = asRecord(answer.message);
      const whole = !(isShortened(message) && textBlocks(message.content).some(t => t.endsWith(CUT_MARK)));
      return { row: { ...row, ...message, timestamp: row.timestamp, role: row.role, __openclaw: row.__openclaw }, whole };
    }
  } catch (err) {
    rethrowConnection(err);
    return { row, whole: false, retry: true };
  }
  return { row, whole: false };
}

/** A message as a release that read the shortened text archived it: its id and text there, and the id of the message as it is read now. */
export interface CutCopy { id: string; text: string; of: string }

/** The cut copies earlier releases may have archived of this message, so that the whole text may replace them. */
export function cutCopies(role: string, timestamp: string, content: unknown): CutCopy[] {
  const texts = CUT_LENGTHS.flatMap(max => {
    if (!textBlocks(content).some(t => t.length > max)) return [];
    const cut = (t: string) => (t.length <= max ? t : t.slice(0, /[\uD800-\uDBFF]/.test(t[max - 1]!) ? max - 1 : max) + CUT_MARK);
    return [messageText(typeof content === 'string' ? cut(content)
      : (content as unknown[]).map(b => (typeof asRecord(b).text === 'string' ? { ...asRecord(b), text: cut(String(asRecord(b).text)) } : b)))];
  });
  if (!texts.length && Buffer.byteLength(JSON.stringify(content) ?? '', 'utf8') < 100_000) return [];
  const of = archiveMessageId({ role, timestamp, text: messageText(content) });
  return [...new Set([...texts, OMITTED])].map(text => ({ id: archiveMessageId({ role, timestamp, text }), text, of })).filter(c => c.id !== of);
}

interface LogEntry { at: number; role: string; text: string }

function logEntries(answer: unknown): LogEntry[] {
  const logs = asRecord(answer).logs;
  return (Array.isArray(logs) ? logs : []).map(asRecord)
    .filter(l => (l.role === 'user' || l.role === 'assistant') && typeof l.timestamp === 'number' && l.timestamp > 0 && typeof l.content === 'string')
    .map(l => ({ at: l.timestamp as number, role: String(l.role), text: String(l.content).replace(/\[Tool(?:: [^\]\n]*| Result)\]/g, ' ').trim() }))
    // A tool call without text and the two silent replies OpenClaw never shows are no messages of the conversation.
    .filter(l => l.text && !/^(NO_REPLY|HEARTBEAT_OK)$/i.test(l.text));
}

/** The first words of a preview, as a literal search; a word the slice cut in two is left out. The search is an argument of the openclaw command, which other programs on the machine can see, so nothing secret goes in: it holds the longest stretch of words without any. */
function searchWords(preview: string): string {
  const { session } = redactSession({ sessionId: 'search', messages: [{ role: 'user', timestamp: new Date(0).toISOString(), text: preview }], meta: {} } as unknown as ParsedSession);
  const text = session.messages[0]!.text.split(/\S*<REDACTED[^>]*>\S*/).map(t => t.trim()).sort((a, b) => Math.min(b.length, 240) - Math.min(a.length, 240))[0] ?? '';
  const slice = text.slice(0, 240).replace(/…$/, '');
  const words = slice.split(/\s+/).filter(Boolean);
  if (text.length > slice.length && words.length > 1) words.pop();
  return words.slice(0, 12).join(' ').slice(0, 240);
}

/** A stretch, or part of one, that stayed out of reach (ArchiveGap). */
export interface UnreadStretch { at: number; why: string; older?: true; retry?: true }

/** What was read of one conversation between two resets, oldest first. fromStart is false when rows from before these may be missing. */
export interface Stretch { rows: GatewayRow[]; fromStart: boolean }

/**
 * The messages from before the resets of a session, oldest first, and when the ones out of reach were said. Costs
 * nothing for a session whose view holds no reset row. A stretch that ended before sinceMs is left out.
 */
export async function readEarlierStretches(opts: {
  call: GatewayCall;
  /** chat.history around one message id, and whether OpenClaw says there is more before it. */
  around: (messageId: string) => Promise<{ rows: GatewayRow[]; older: boolean }>;
  sessionKey: string;
  view: GatewayRow[];
  sinceMs?: number;
  /** What was said before this and after sinceMs is archived already. */
  archivedUntilMs?: number;
}): Promise<{ stretches: Stretch[]; unread: UnreadStretch[] }> {
  const { call, around, sessionKey, view } = opts;
  const since = opts.sinceMs ?? -Infinity;
  const reset = view.find(isReset);
  if (!reset || timeOf(reset) < since) return { stretches: [], unread: [] };

  let listed: LogEntry[];
  let full = false;
  try {
    const answer = await call('sessions.usage.logs', { key: sessionKey, limit: LOG_LIMIT });
    listed = logEntries(answer);
    full = ((asRecord(answer).logs as unknown[] | undefined)?.length ?? 0) >= LOG_LIMIT;
  } catch (err) {
    rethrowConnection(err);
    return { stretches: [], unread: [{ at: timeOf(reset), why: 'OpenClaw did not list the messages from before the reset (' + String((err as Error)?.message ?? err).slice(0, 200) + ')', older: true, retry: true }] };
  }

  const known = new Map(view.map(r => [idOf(r), r]));
  const spoken = (r: GatewayRow) => r.role === 'user' || r.role === 'assistant';
  const at = (m: { role?: unknown; at: number }) => m.role + ' ' + m.at;
  const said = new Map<string, number>();
  const heard = (rows: GatewayRow[]) => { for (const r of rows.filter(spoken)) { const key = at({ role: r.role, at: timeOf(r) }); said.set(key, (said.get(key) ?? 0) + 1); } };
  heard(view);
  /** The different messages listed with one role and time: a reset can stand between two of them. Two long ones can share their preview. */
  const listedAt = new Map<string, Set<string>>();
  listed.forEach((e, i) => listedAt.set(at(e), (listedAt.get(at(e)) ?? new Set()).add(e.text.length < SHORT_PREVIEW ? 'text ' + e.text : 'entry ' + i)));
  const spans = view.length ? [view] : [];
  const stretches: Stretch[] = [];
  const hidden = new Set<LogEntry>();
  /** Its row was read; or it lies between rows that were, and OpenClaw leaves it out of the chat on purpose. */
  const isRead = (e: LogEntry) => (said.get(at(e)) ?? 0) >= listedAt.get(at(e))!.size || hidden.has(e) || spans.some(s => e.at > timeOf(s[0]!) && e.at < timeOf(s[s.length - 1]!));

  const readStretch = async (messageId: string): Promise<Stretch> => {
    let { rows } = await around(messageId);
    let fromStart = false;
    const seen = new Set(rows.map(idOf));
    // A long stretch comes in windows: read on from each end until it stops growing.
    for (const older of [true, false]) {
      for (;;) {
        const edge = older ? rows[0] : rows[rows.length - 1];
        const edgeId = edge && idOf(edge);
        // Up to its start, also before sinceMs: what a tool returned there decides whether later replies are kept.
        if (older && edge && marks(edge).seq === 1) fromStart = true;
        if (!edge || !edgeId || (older ? fromStart || (timeOf(edge) < since && isReset(edge)) : isReset(edge))) break;
        const answer = await around(edgeId);
        const window = answer.rows;
        const i = window.findIndex(r => idOf(r) === edgeId);
        const more = (i < 0 ? [] : older ? window.slice(0, i) : window.slice(i + 1)).filter(r => !idOf(r) || !seen.has(idOf(r)));
        if (older && i === 0 && !answer.older) fromStart = true;
        if (!more.length) break;
        for (const r of more) seen.add(idOf(r));
        rows = older ? [...more, ...rows] : [...rows, ...more];
      }
    }
    return { rows, fromStart };
  };

  const inRange = listed.filter(e => e.at >= since);
  const failed = new Map<LogEntry, { retry?: true }>();
  const search = async (entry: LogEntry): Promise<void> => {
    const query = searchWords(entry.text);
    if (!query) return;
    const hits = asRecord(await call('sessions.search', { query, sessionKeys: [sessionKey], limit: SEARCH_LIMIT })).results;
    const near = (Array.isArray(hits) ? hits : []).map(asRecord)
      // A hit already read is another message: this one's time is not among the ones read.
      .filter(h => typeof h.messageId === 'string' && h.role === entry.role && !known.has(h.messageId))
      .sort((a, b) => Math.abs(Number(a.timestamp) - entry.at) - Math.abs(Number(b.timestamp) - entry.at));
    for (const hit of near.slice(0, 3)) {
      const stretch = await readStretch(String(hit.messageId));
      const { rows } = stretch;
      const fresh = rows.filter(r => !known.has(idOf(r)));
      if (fresh.length) stretches.push(stretch);
      if (rows.length) spans.push(rows);
      for (const r of fresh) known.set(idOf(r), r);
      heard(fresh);
      // The hit is the entry itself, and not a hidden message soon after it, when no entry in between fits it better.
      const stored = Number(hit.timestamp);
      const later = stored - entry.at;
      const closest = !listed.some(e => e !== entry && e.role === entry.role && e.at >= entry.at && e.at <= stored);
      if (closest && rows.length && !rows.some(r => idOf(r) === hit.messageId) && later >= 0 && later <= STORED_WITHIN_MS) hidden.add(entry);
      if (isRead(entry)) break;
    }
  };
  // A user's words are the surest to be found again, so an assistant's are only searched for a stretch without any.
  for (const role of ['user', 'assistant']) {
    for (const entry of inRange.filter(e => e.role === role).reverse()) {
      if (isRead(entry) || failed.size >= MAX_FAILED_SEARCHES) continue;
      let retry: { retry?: true } = {};
      try {
        await search(entry);
      } catch (err) { // silent-read-ok: the entry stays unread and is reported as a gap below
        rethrowConnection(err);
        retry = { retry: true };
      }
      if (!isRead(entry)) failed.set(entry, retry);
    }
  }
  const failing = [...failed.values()].some(f => f.retry) ? { retry: true as const } : {};
  const unread: UnreadStretch[] = inRange.filter(e => !isRead(e)).map(e => ({ at: e.at, why: 'a message from before a reset is in OpenClaw, but OpenClaw did not return it', ...(failed.get(e) ?? failing) }));
  const oldest = listed.length ? Math.min(...listed.map(e => e.at)) : 0;
  if (full && oldest > since && oldest > (opts.archivedUntilMs ?? -Infinity)) unread.push({ at: oldest, why: 'OpenClaw lists only the newest ' + LOG_LIMIT + ' messages of a session, so messages from before this one and before a reset could not be checked', older: true });
  stretches.sort((a, b) => timeOf(a.rows[0]!) - timeOf(b.rows[0]!));
  return { stretches, unread };
}
