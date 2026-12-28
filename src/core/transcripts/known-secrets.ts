/**
 * What gbrain redacted in a chat, so that the same message is redacted again when the words that gave the secret away are no
 * longer in the chat file (#13414). Most rules know a secret by its context: a label, a header, or another message that
 * names it. Tools shorten their chat files, and the message with that context can be the one that goes.
 *
 * One config row per chat and lane (import, archive) lists each message with such a secret: hashes that recognize it, and
 * where the secrets stand in it. No text and no secret is stored, and a message with a secret that can be guessed is
 * recognized by a salted scrypt hash. A row only says something true about a text, so it is written before the page and
 * stays right when that write fails. The rows live under the archive ledger's prefix, which bulk config reads leave out; a
 * source id cannot start with `~`.
 */
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { BULK_CONFIG_EXCLUDED_PREFIX } from '../config-snapshot.ts';
import type { BrainEngine } from '../engine.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { VENDOR_ECHO_PATTERNS } from '../secret-scan.ts';
import { LOGIN_RULE, setKnownSpans, speakerLabel, type RedactedSession, type RedactedSpan } from './render.ts';
import { fileHasTimes, filteredMessages, type ParsedSession, type TranscriptMessage } from './types.ts';

/** Whether a rule knows a secret by what stands around it. A vendor's key format is found wherever it stands, and a pattern the user removed no longer applies. */
export const namedByContext = (rule: string) => rule !== 'user-pattern' && (rule === 'password_manager_share_link' || !VENDOR_ECHO_PATTERNS.has(rule));
/** A text as it can be compared with what a page shows of it. */
export const stripped = (text: string) => neutralizeOutsideText(text).replace(/\s+/g, '');

interface KnownMessage {
  length: number;
  spans: RedactedSpan[];
  /** Hash of the text without its secrets, which the page shows too. */
  around: string;
  /** Hash of the whole text, `weak` when one of its secrets can be guessed. */
  whole: string;
  weak?: true;
  /** Hashes of the redacted forms a page can show. */
  shown: string[];
  /** The chat's last message then, which can have grown since. */
  last?: true;
  /** For a message that is only a word any message can be (`onlyAWord`): the minute of each one that was redacted. */
  minutes?: Array<number | null>;
}
interface KnownSecrets { salt: string; messages: KnownMessage[] }

export interface KnownSecretsKey { lane: 'import' | 'archive'; sourceId: string; harness: string; id: string }
const rowKey = (key: KnownSecretsKey) => `${BULK_CONFIG_EXCLUDED_PREFIX}~redacted.${key.lane}.${key.sourceId}.${key.harness}.${key.id}`;
const hashOf = (label: string, text: string) => createHash('sha256').update(`${label}\u0000${text}`).digest('hex').slice(0, 32);
const outside = (text: string, spans: readonly RedactedSpan[]) => {
  let [out, at] = ['', 0];
  for (const [from, to] of spans) { out += `${text.slice(at, from)}\u0000`; at = Math.max(at, to); }
  return out + text.slice(at);
};
/** `more` that no span of `spans` covers. */
const uncovered = (more: readonly RedactedSpan[], spans: readonly RedactedSpan[]) => more.filter(([from, to]) => !spans.some(other => other[0] <= from && to <= other[1]));
/** Whether the secret is the whole message and could be an ordinary word: said again, it need not be the secret. */
const onlyAWord = (text: string, spans: readonly RedactedSpan[]) =>
  spans.length === 1 && !/[^\s"'`\u0000]/.test(outside(text, spans)) && !(spans[0]![1] - spans[0]![0] >= 16 && /\d/.test(text));

export interface KnownRedaction {
  redacted: RedactedSession;
  /** Whether the page's redacted turn is one of the messages the row knows, so its message needs no other proof; `login`: and the row knows a login in it. */
  explains: (label: string, strippedText: string, login?: boolean) => boolean;
}

/** `redact(session)`, with every message redacted that gbrain redacted before, and the row brought up to date. */
export async function redactAgain(engine: BrainEngine, key: KnownSecretsKey, session: ParsedSession, redact: (session: ParsedSession) => RedactedSession, opts: { write: boolean }): Promise<KnownRedaction> {
  const stored = await engine.getConfig(rowKey(key));
  const row: KnownSecrets = stored ? JSON.parse(stored) as KnownSecrets : { salt: randomBytes(16).toString('hex'), messages: [] };
  let redacted = redact(session);
  const texts = new Map([...session.messages, ...filteredMessages(session)].map(m => [m, sanitizeForJsonb(m.text)]));
  const hashes = new Map<string, string>();
  const wholeOf = (role: string, text: string, weak?: true) => {
    if (!weak) return hashOf(role, text);
    const id = `${role}\u0000${text}`;
    if (!hashes.has(id)) hashes.set(id, scryptSync(id, row.salt, 16, { N: 4096 }).toString('hex'));
    return hashes.get(id)!;
  };
  const is = (known: KnownMessage, role: string, text: string) => known.length === text.length && known.around === hashOf(role, outside(text, known.spans)) && known.whole === wholeOf(role, text, known.weak);
  const byLength = Map.groupBy(row.messages, m => m.length);
  const growing = row.messages.filter(m => m.last && !m.minutes);
  const find = (role: string, text: string) => byLength.get(text.length)?.find(m => is(m, role, text));
  const spansOf = (role: string, text: string): RedactedSpan[] => {
    const start = growing.find(m => m.length < text.length && is(m, role, text.slice(0, m.length)));
    // A secret at the end can have been cut off in the middle.
    return start?.spans.map(([from, to, rule]) => [from, to === start.length ? to + /^\S*/.exec(text.slice(to))![0].length : to, rule]) ?? [];
  };

  if (row.messages.length) {
    const dated = fileHasTimes(session);
    // Without times, no more messages with the same word than were redacted, the ones redacted now included.
    const free = new Map(row.messages.map(m => [m, m.minutes?.length ?? 0]));
    session.messages.forEach((m, i) => { const known = redacted.spans?.[i]?.length ? find(m.role, texts.get(m)!) : undefined; if (known) free.set(known, free.get(known)! - 1); });
    let missing = false;
    const again = (m: TranscriptMessage, found: readonly RedactedSpan[]) => {
      const text = texts.get(m)!;
      const known = find(m.role, text);
      if (known?.minutes && !found.length) {
        const minute = dated && m.timestamp ? minuteOf(m) : null;
        if (minute !== null ? !known.minutes.some(at => at !== null && Math.abs(at - minute) <= 1) : free.get(known)! <= 0) return;
        free.set(known, free.get(known)! - 1);
      }
      const spans = uncovered(known?.spans ?? spansOf(m.role, text), found);
      if (!spans.length) return;
      setKnownSpans(m, spans);
      missing = true;
    };
    session.messages.forEach((m, i) => again(m, redacted.spans?.[i] ?? []));
    for (const m of filteredMessages(session)) again(m, []);
    if (missing) redacted = { ...redact(session), redactionCount: redacted.redactionCount };
  }

  const messages = new Map(row.messages.map(({ last: _last, ...m }, i) => [row.messages[i]!, m as KnownMessage]));
  const added: KnownMessage[] = [];
  const minutes = new Map<KnownMessage, Array<number | null>>();
  session.messages.forEach((m, i) => {
    const spans = (redacted.spans?.[i] ?? []).filter(span => namedByContext(span[2]));
    if (!spans.length) return;
    const text = texts.get(m)!;
    const shown = hashOf(speakerLabel(redacted.session.messages[i]!), stripped(redacted.session.messages[i]!.text));
    const before = find(m.role, text);
    let entry = before ? messages.get(before)! : added.find(a => is(a, m.role, text));
    if (!entry) added.push(entry = { length: text.length, spans: [], around: '', whole: '', shown: [] });
    // A later message can name one more secret of a message the row already has.
    if (uncovered(spans, entry.spans).length) {
      const all = [...spans, ...uncovered(entry.spans, spans)].sort((a, b) => a[0] - b[0]);
      const weak = all.some(([from, to]) => to - from < 20 || !/^\S*\d\S*$/.test(text.slice(from, to))) || undefined;
      entry.spans = all;
      entry.around = hashOf(m.role, outside(text, all));
      entry.whole = wholeOf(m.role, text, weak);
      entry.weak = weak;
    }
    if (!entry.shown.includes(shown)) entry.shown = [...entry.shown, shown];
    if (i === session.messages.length - 1) entry.last = true;
    if (onlyAWord(text, entry.spans)) minutes.set(entry, [...(minutes.get(entry) ?? []), fileHasTimes(session) && m.timestamp ? minuteOf(m) : null]);
  });
  for (const [entry, now] of minutes) {
    const undated = (list: Array<number | null>) => list.filter(minute => minute === null).length;
    const before = entry.minutes ?? [];
    entry.minutes = [...new Set([...before, ...now].filter(minute => minute !== null)), ...Array.from({ length: Math.max(undated(before), undated(now)) }, () => null)];
  }
  const next: KnownSecrets = { salt: row.salt, messages: [...messages.values(), ...added] };
  const value = JSON.stringify(next);
  if (opts.write && next.messages.length && value !== stored) await engine.setConfig(rowKey(key), value);
  const shown = new Set(next.messages.flatMap(m => m.shown));
  const logins = new Set(next.messages.flatMap(m => (m.spans.some(span => span[2] === LOGIN_RULE) ? m.shown : [])));
  return { redacted, explains: (label, text, login) => (login ? logins : shown).has(hashOf(label, text)) };
}

const minuteOf = (m: TranscriptMessage) => Math.floor(Date.parse(m.timestamp) / 60_000);
