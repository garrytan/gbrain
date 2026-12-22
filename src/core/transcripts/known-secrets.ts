/**
 * What gbrain redacted in a chat, so that the same message is redacted again when the words that gave the secret away are no
 * longer in the chat file (#13414). Most rules know a secret by its context: a label, a header, or another message that
 * names it. Tools shorten their chat files, and the message with that context can be the one that goes.
 *
 * One config row per chat and lane (import, archive) holds, for each message with such a secret, a hash of its text and
 * where the secrets stand in it. No text and no secret is stored. A row only says something true about a text, so it is
 * written before the page and stays right when that write fails. The rows live under the archive ledger's prefix, which bulk
 * config reads leave out; a source id cannot start with `~`.
 */
import { createHash } from 'node:crypto';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { BULK_CONFIG_EXCLUDED_PREFIX } from '../config-snapshot.ts';
import type { BrainEngine } from '../engine.ts';
import { VENDOR_ECHO_PATTERNS } from '../secret-scan.ts';
import { scanOnlyTurns, setScanOnlyTurns, type RedactedSession, type RedactedSpan } from './render.ts';
import { fileHasTimes, filteredMessages, setFilteredMessages, type ParsedSession, type TranscriptMessage } from './types.ts';

/** Whether a rule knows a secret by what stands around it. A vendor's key format is found wherever it stands, and a pattern the user removed no longer applies. */
export const namedByContext = (rule: string) => rule !== 'user-pattern' && (rule === 'password_manager_share_link' || !VENDOR_ECHO_PATTERNS.has(rule));

interface KnownMessage {
  length: number;
  spans: RedactedSpan[];
  /** The chat's last message then, which can have grown since. */
  last?: true;
  /** For a message that is only a word any message can be (`onlyAWord`): the minute of each one that was redacted. */
  minutes?: Array<number | null>;
}
interface KnownSecrets {
  /** The chat was saved before gbrain kept this row, so a page can show redactions the row does not know. */
  older?: true;
  messages: Record<string, KnownMessage>;
}

export interface KnownSecretsKey { lane: 'import' | 'archive'; sourceId: string; harness: string; id: string }
const rowKey = (key: KnownSecretsKey) => `${BULK_CONFIG_EXCLUDED_PREFIX}~redacted.${key.lane}.${key.sourceId}.${key.harness}.${key.id}`;
const hashOf = (role: string, text: string) => createHash('sha256').update(`${role}\u0000${text}`).digest('hex').slice(0, 32);
/** Whether the secret is the whole message and could be an ordinary word: said again, it need not be the secret. */
const onlyAWord = (text: string, spans: readonly RedactedSpan[]) =>
  spans.length === 1 && !/[^\s"'`]/.test(text.slice(0, spans[0]![0]) + text.slice(spans[0]![1])) && !(spans[0]![1] - spans[0]![0] >= 16 && /\d/.test(text));
const overlaps = (a: RedactedSpan, b: RedactedSpan) => a[0] < b[1] && b[0] < a[1];

export interface KnownRedaction {
  /** The chat with the secrets only the row knows already replaced. */
  session: ParsedSession;
  redacted: RedactedSession;
  older: boolean;
  /** The message as the chat file has it. */
  original: (message: TranscriptMessage) => TranscriptMessage;
}

/** `redact(session)`, with every message redacted that gbrain redacted before, and the row brought up to date. */
export async function redactAgain(engine: BrainEngine, key: KnownSecretsKey, session: ParsedSession, redact: (session: ParsedSession) => RedactedSession,
  opts: { write: boolean; savedBefore: () => boolean }): Promise<KnownRedaction> {
  const stored = await engine.getConfig(rowKey(key));
  const row: KnownSecrets = stored ? JSON.parse(stored) as KnownSecrets : { ...(opts.savedBefore() ? { older: true } : {}), messages: {} };
  const older = row.older === true;
  const redacted = redact(session);
  const growing = Object.entries(row.messages).filter(([, m]) => m.last && !m.minutes);
  const known = (role: string, text: string): RedactedSpan[] => {
    const whole = row.messages[hashOf(role, text)];
    if (whole) return whole.spans;
    const start = growing.find(([hash, m]) => m.length < text.length && hashOf(role, text.slice(0, m.length)) === hash)?.[1];
    // A secret at the end can have been cut off in the middle.
    return start?.spans.map(([from, to, rule]) => [from, to === start.length ? to + /^\S*/.exec(text.slice(to))![0].length : to, rule]) ?? [];
  };
  const dated = fileHasTimes(session);
  const minuteOf = (m: TranscriptMessage) => (dated && m.timestamp ? Math.floor(Date.parse(m.timestamp) / 60_000) : null);
  // Without times, no more messages with the same word than were redacted, the ones redacted now included.
  const free = new Map(Object.entries(row.messages).map(([hash, m]) => [hash, m.minutes?.length ?? 0]));
  const take = (hash: string) => { const n = free.get(hash) ?? 0; free.set(hash, n - 1); return n > 0; };
  if (free.size) session.messages.forEach((m, i) => { if (redacted.spans?.[i]?.length) take(hashOf(m.role, sanitizeForJsonb(m.text))); });
  const originals = new Map<TranscriptMessage, TranscriptMessage>();
  const recorded = Object.keys(row.messages).length > 0;
  const masked = (m: TranscriptMessage, found: readonly RedactedSpan[]): TranscriptMessage => {
    if (!recorded) return m;
    const text = sanitizeForJsonb(m.text);
    const minutes = row.messages[hashOf(m.role, text)]?.minutes;
    if (minutes && !found.length) {
      const minute = minuteOf(m);
      if (minute !== null) { if (!minutes.some(at => at !== null && Math.abs(at - minute) <= 1)) return m; }
      else if (!take(hashOf(m.role, text))) return m;
    }
    const missing = known(m.role, text).filter(span => !found.some(other => overlaps(span, other)));
    if (!missing.length) return m;
    let [out, at] = ['', 0];
    for (const [from, to, rule] of missing) { out += `${text.slice(at, from)}<REDACTED:${rule}>`; at = to; }
    const again = { ...m, text: out + text.slice(at) };
    originals.set(again, m);
    return again;
  };
  const messages = session.messages.map((m, i) => masked(m, redacted.spans?.[i] ?? []));
  const filtered = filteredMessages(session).map(m => masked(m, []));

  const next: KnownSecrets = { ...(older ? { older } : {}), messages: Object.fromEntries(Object.entries(row.messages).map(([hash, { last: _last, ...m }]) => [hash, m])) };
  const words = new Map<string, Array<number | null>>();
  session.messages.forEach((m, i) => {
    const found = (redacted.spans?.[i] ?? []).filter(span => namedByContext(span[2]));
    if (!found.length && messages[i] === m) return;
    const text = sanitizeForJsonb(m.text);
    const spans = [...found, ...(messages[i] === m ? [] : known(m.role, text))];
    const all = [...spans, ...(row.messages[hashOf(m.role, text)]?.spans ?? [])].sort((a, b) => a[0] - b[0]);
    const hash = hashOf(m.role, text);
    const kept = all.filter((span, k) => !all.slice(0, k).some(other => overlaps(span, other)));
    next.messages[hash] = { length: text.length, spans: kept, ...(i === session.messages.length - 1 ? { last: true } : {}) };
    if (onlyAWord(text, kept)) words.set(hash, [...(words.get(hash) ?? []), minuteOf(m)]);
  });
  for (const [hash, now] of words) {
    const before = row.messages[hash]?.minutes ?? [];
    const undated = (list: Array<number | null>) => list.filter(minute => minute === null).length;
    next.messages[hash]!.minutes = [...new Set([...before, ...now].filter(minute => minute !== null)), ...Array.from({ length: Math.max(undated(before), undated(now)) }, () => null)];
  }
  const value = JSON.stringify(next);
  if (opts.write && Object.keys(next.messages).length && value !== stored) await engine.setConfig(rowKey(key), value);

  const original = (m: TranscriptMessage) => originals.get(m) ?? m;
  if (!originals.size) return { session, redacted, older, original };
  const again: ParsedSession = { ...session, messages };
  setFilteredMessages(again, filtered);
  const scanOnly = scanOnlyTurns(session);
  if (scanOnly) setScanOnlyTurns(again, new Map([...scanOnly].map(([m, texts]) => [m && messages[session.messages.indexOf(m)], texts])));
  return { session: again, redacted: { ...redact(again), redactionCount: redacted.redactionCount }, older, original };
}
