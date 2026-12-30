/**
 * openclaw-before-reset.ts — what was said to OpenClaw before /new or /reset (#13415).
 *
 * A reset keeps the session id, and chat.history then starts at the new {kind: reset} row, so text said after the
 * last archive run and before the reset was never read. OpenClaw still has it: sessions.usage.logs lists the
 * session's newest 1,000 messages across resets (role, timestamp and a preview, no id), sessions.search turns a
 * preview's words into an id, and chat.history around that id returns its stretch, up to and including the reset row
 * that ended it. Checked against real Gateways, OpenClaw 2026.10.9, 2026.11.3 and 2026.12.17.
 *
 * A session without a reset row costs no further call. A stretch whose start OpenClaw does not return is left out:
 * a tool result there decides whether later replies quote a reference library.
 */
import { TRANSCRIPT_LANE_SCAN_OPTS, applyRedaction, planRedaction, trailingDanglingLabel } from '../secret-scan.ts';

type Row = Record<string, unknown>;
export type HistoryAround = (messageId: string) => Promise<Row[]>;

const LOG_LIMIT = 1000;
const SEARCH_LIMIT = 25;
/** Searches one session may spend on messages that no search finds. */
const MAX_FAILED = 20;

const asRecord = (v: unknown): Row => (v && typeof v === 'object' ? v as Row : {});
const rowId = (row: Row | undefined): string | null => { const id = asRecord(row?.__openclaw).id; return typeof id === 'string' ? id : null; };
const timeOf = (row: Row): number => (typeof row.timestamp === 'number' ? row.timestamp : Date.parse(String(row.timestamp)));
export const isResetRow = (row: Row): boolean => asRecord(row.__openclaw).kind === 'reset';

/** A Gateway that is down or refuses the credential fails the whole read; any other refusal leaves this stretch unread. */
function rethrowConnection(err: unknown): void {
  if (['archive_gateway_unreachable', 'archive_gateway_auth'].includes(String((err as { code?: string } | null)?.code))) throw err;
}

/**
 * Up to 12 words of a preview, from its longest run of plain words. They become an argument of the openclaw command, which
 * other programs on the machine can see, so nothing that looks like a secret goes in, and no word with a digit or a sign.
 * `before` is the message before it, which can end in the label of a password that is this whole message.
 */
function searchWords(preview: string, before: string): string {
  const clean = applyRedaction(planRedaction(preview, { ...TRANSCRIPT_LANE_SCAN_OPTS, leadingDangling: trailingDanglingLabel(before, TRANSCRIPT_LANE_SCAN_OPTS) }));
  const runs: string[][] = [[]];
  for (const word of clean.replace(/\S*<REDACTED[^>]*>\S*/g, ' 0 ').replace(/[\u3000-\u303f\uff01-\uff20]/g, ' ').replace(/\S*…$/, '').split(/\s+/)) {
    if (!/^\p{P}*[\p{L}\p{M}\p{Cf}'’]+\p{P}*$/u.test(word)) runs.push([]);
    else if (runs.at(-1)!.length < 12) runs.at(-1)!.push(word);
  }
  return runs.map(run => run.join(' ')).reduce((best, run) => (run.length > best.length ? run : best)).slice(0, 200);
}

/** The whole stretch around a message, or null when OpenClaw does not return its start. */
async function readStretch(around: HistoryAround, messageId: string): Promise<Row[] | null> {
  let rows = await around(messageId);
  const seen = new Set(rows.map(rowId));
  for (const older of [true, false]) {
    for (;;) {
      const edge = older ? rows[0] : rows[rows.length - 1];
      const id = rowId(edge);
      if (!edge || !id) return null;
      if (older ? asRecord(edge.__openclaw).seq === 1 || isResetRow(edge) : isResetRow(edge)) break;
      const more = (await around(id)).filter(r => !seen.has(rowId(r)));
      if (!more.length) { if (older) return null; break; }
      for (const r of more) seen.add(rowId(r));
      rows = [...rows, ...more].sort((a, b) => Number(asRecord(a.__openclaw).seq) - Number(asRecord(b.__openclaw).seq));
    }
  }
  return rows;
}

/** The rows from before the reset that `view` starts with, oldest first, back to `sinceMs`. unread: OpenClaw lists a message from there that it did not return. */
export async function readBeforeReset(o: {
  call: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  around: HistoryAround;
  sessionKey: string;
  view: Row[];
  sinceMs?: number;
}): Promise<{ rows: Row[]; unread: boolean }> {
  const since = o.sinceMs ?? -Infinity;
  const reset = o.view.find(isResetRow);
  if (!reset || timeOf(reset) < since) return { rows: [], unread: false };
  let listed: Array<{ at: number; role: string; text: string }>;
  try {
    const { logs } = asRecord(await o.call('sessions.usage.logs', { key: o.sessionKey, limit: LOG_LIMIT }));
    listed = (Array.isArray(logs) ? logs : []).map(asRecord).filter(l => typeof l.timestamp === 'number' && typeof l.content === 'string')
      .map(l => ({ at: l.timestamp as number, role: String(l.role), text: String(l.content).trim() }))
      .filter(l => l.at >= since && l.at < timeOf(reset) && l.text);
  } catch (err) {
    rethrowConnection(err);
    return { rows: [], unread: true };
  }
  const stretches: Row[][] = [];
  const isRead = (e: { at: number }) => stretches.some(s => e.at >= timeOf(s[0]!) && e.at <= timeOf(s[s.length - 1]!));
  const known = new Set(o.view.map(rowId));
  let failed = 0;
  // The user's own words are the surest to be found again, and most answers lie in a stretch with one of them.
  for (const entry of [...listed.filter(l => l.role === 'user').reverse(), ...listed.filter(l => l.role === 'assistant').reverse()]) {
    if (isRead(entry)) continue;
    if (failed >= MAX_FAILED) break;
    try {
      const query = searchWords(entry.text, listed[listed.indexOf(entry) - 1]?.text ?? '');
      const { results } = query ? asRecord(await o.call('sessions.search', { query, sessionKeys: [o.sessionKey], limit: SEARCH_LIMIT })) : { results: [] };
      const hits = (Array.isArray(results) ? results : []).map(asRecord)
        .filter(h => typeof h.messageId === 'string' && h.role === entry.role && !known.has(h.messageId))
        .sort((a, b) => Math.abs(Number(a.timestamp) - entry.at) - Math.abs(Number(b.timestamp) - entry.at));
      for (const hit of hits.slice(0, 3)) {
        const stretch = await readStretch(o.around, String(hit.messageId));
        if (!stretch || stretch.some(r => !isResetRow(r) && known.has(rowId(r)))) continue;
        const rows = stretch.filter(r => !known.has(rowId(r)));
        if (!rows.length) continue;
        for (const r of rows) known.add(rowId(r));
        stretches.push(rows);
        if (isRead(entry)) break;
      }
    } catch (err) { // silent-read-ok: a message that is not read is counted below, and `unread` reports the session
      rethrowConnection(err);
    }
    if (!isRead(entry)) failed++;
  }
  stretches.sort((a, b) => timeOf(a[0]!) - timeOf(b[0]!));
  return { rows: stretches.flat(), unread: listed.some(e => !isRead(e)) };
}
