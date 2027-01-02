/**
 * What gbrain redacted in a chat, so that the same message is redacted again when the words that gave the secret away are no
 * longer in the chat file (#13414). Most rules know a secret by its context: a label, a header, or another message that
 * names it. Tools shorten their chat files, and the message with that context can be the one that goes.
 *
 * A login with the shape of an address is also recognized by itself, in any message: said again without what gave it away, it
 * looks like anybody's address. The row has the length and the salted scrypt hash of each. Earlier versions recorded only
 * where it stood in its message: an address of that length is tried in the message's place on the page.
 *
 * That record is all that decides once it is `complete`: a login is recorded when its message is saved, and an address whose
 * hash isn't there is an ordinary one, whatever the chat file loses later. A chat gets there when its file still has all
 * that was saved of it. One that an earlier version saved and the tool shortened before that stays without: what its pages
 * hide is weighed against what they still say (`hasLostLogin`, saved-turns.ts).
 *
 * One config row per chat and lane (import, archive) lists each message with such a secret: hashes that recognize it, and
 * where the secrets stand in it. No text and no secret is stored, and a message with a secret that can be guessed is
 * recognized by a salted scrypt hash. A row only says something true about a text, so it is written before the page and
 * stays right when that write fails. The rows live under the archive ledger's prefix, which bulk config reads leave out; a
 * source id cannot start with `~`.
 */
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { aboveNext, addressShapes, isAddressShape, namesLogin } from '../address-logins.ts';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { BULK_CONFIG_EXCLUDED_PREFIX } from '../config-snapshot.ts';
import type { BrainEngine } from '../engine.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { VENDOR_ECHO_PATTERNS } from '../secret-scan.ts';
import { LOGIN_RULE, setKnownSpans, setLoginsKnown, speakerLabel, type RedactedSession, type RedactedSpan } from './render.ts';
import { shownBefore, USER_MARK } from './saved-page.ts';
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
  /** Its logins are in the row's `logins`: an earlier version recorded where they stood, not which they were. */
  logins?: true;
  /** When it was recorded, the pages had one more turn that reads the same, of a message the chat had lost: the row doesn't know that one's login. */
  twin?: true;
  /** For a message that is only a word any message can be (`onlyAWord`): the minute of each one that was redacted. */
  minutes?: Array<number | null>;
}
interface KnownLogin { length: number; hash: string }
interface KnownSecrets {
  salt: string;
  messages: KnownMessage[];
  logins?: KnownLogin[];
  /** `logins` has every login that is hidden on a page of the chat. A version that doesn't know this drops it. */
  complete?: true;
}

interface ShownTurn { label: string; text: string; timestamp: string }

export interface KnownSecretsKey { lane: 'import' | 'archive'; sourceId: string; harness: string; id: string }
const rowKey = (key: KnownSecretsKey) => `${BULK_CONFIG_EXCLUDED_PREFIX}~redacted.${key.lane}.${key.sourceId}.${key.harness}.${key.id}`;
/** What the archive's rows begin with. */
export const ARCHIVE_RECORDS = `${BULK_CONFIG_EXCLUDED_PREFIX}~redacted.archive.`;
/** Where the rows are: the brain, or files beside one of the rust-next engine (rust-next/chat-records.ts). */
export type KnownSecretsStore = Pick<BrainEngine, 'getConfig' | 'setConfig'>;
const hashOf = (label: string, text: string) => createHash('sha256').update(`${label}\u0000${text}`).digest('hex').slice(0, 32);
const outside = (text: string, spans: readonly RedactedSpan[]) => {
  let [out, at] = ['', 0];
  for (const [from, to] of spans) { out += `${text.slice(at, from)}\u0000`; at = Math.max(at, to); }
  return out + text.slice(at);
};
const MARK_RE = /<REDACTED:[A-Za-z0-9_.-]+>/;
const MARKS_RE = new RegExp(MARK_RE, 'g');
const marksIn = (text: string) => text.split(MARK_RE).length - 1;
/** `more` that no span of `spans` covers. */
const uncovered = (more: readonly RedactedSpan[], spans: readonly RedactedSpan[]) => more.filter(([from, to]) => !spans.some(other => other[0] <= from && to <= other[1]));
/** Too short or too plain a secret for a fast hash. */
const canBeGuessed = (secret: string) => secret.length < 20 || !/^\S*\d\S*$/.test(secret);
/** Whether the secret is the whole message and could be an ordinary word: said again, it need not be the secret. */
const onlyAWord = (text: string, spans: readonly RedactedSpan[]) =>
  spans.length === 1 && !/[^\s"'`\u0000]/.test(outside(text, spans)) && !(spans[0]![1] - spans[0]![0] >= 16 && /\d/.test(text));

export interface KnownRedaction {
  redacted: RedactedSession;
  /** Whether the page's redacted turn is one of the messages the row knows, so its message needs no other proof; `login`: and which logins it gave away. */
  explains: (label: string, strippedText: string, login?: boolean) => boolean;
  /** Whether an address that the row doesn't have is an ordinary one, on the chat's pages too. */
  complete: boolean;
}

/** `redact(session)`, with every message redacted that gbrain redacted before, and the row brought up to date. */
export async function redactAgain(engine: KnownSecretsStore, key: KnownSecretsKey, session: ParsedSession, redact: (session: ParsedSession) => RedactedSession, opts: { write: boolean; /** The turns of the chat's pages that can have a message it lost, day by day. */ pages?: () => Promise<ReadonlyArray<ReadonlyArray<ShownTurn>>>; /** Whether the chat still has every message its pages were saved from. */ whole?: (redacted: RedactedSession) => Promise<boolean> }): Promise<KnownRedaction> {
  const stored = await engine.getConfig(rowKey(key));
  const row: KnownSecrets = stored ? JSON.parse(stored) as KnownSecrets : { salt: randomBytes(16).toString('hex'), messages: [] };
  let saved: ReadonlyArray<ReadonlyArray<ShownTurn>> | undefined;
  const pagesOf = async () => saved ??= await opts.pages?.() ?? [];
  // A row without the list had no login, or a version that knows none dropped it and left the note on the messages. The page tells.
  const noted = row.logins ? [] : row.messages.filter(m => m.logins && m.spans.some(span => span[2] === LOGIN_RULE));
  if (noted.length) {
    const turns = (await pagesOf()).flat();
    const naming = new Set(turns.flatMap((turn, i) => (namesLogin(turn.text, USER_MARK, aboveNext(turns[i - 1]?.text ?? '')) ? [hashOf(turn.label, stripped(turn.text))] : [])));
    for (const m of noted) if (m.shown.some(shown => naming.has(shown))) delete m.logins;
  }
  let redacted = redact(session);
  const texts = new Map([...session.messages, ...filteredMessages(session)].map(m => [m, sanitizeForJsonb(m.text)]));
  const hashes = new Map<string, string>();
  const wholeOf = (role: string, text: string, weak?: true) => (weak ? saltedOf(`${role}\u0000${text}`) : hashOf(role, text));
  const saltedOf = (id: string) => {
    if (!hashes.has(id)) hashes.set(id, scryptSync(id, row.salt, 16, { N: 4096 }).toString('hex'));
    return hashes.get(id)!;
  };
  const is = (known: KnownMessage, role: string, text: string) => known.length === text.length && known.around === hashOf(role, outside(text, known.spans)) && known.whole === wholeOf(role, text, known.weak);
  const byLength = Map.groupBy(row.messages, m => m.length);
  const growing = row.messages.filter(m => m.last && !m.minutes);
  const find = (role: string, text: string) => byLength.get(text.length)?.find(m => is(m, role, text));
  const startOf = (role: string, text: string) => growing.find(m => m.length < text.length && is(m, role, text.slice(0, m.length)));
  const spansOf = (start: KnownMessage | undefined, text: string): RedactedSpan[] => {
    // A secret at the end can have been cut off in the middle.
    return start?.spans.map(([from, to, rule]) => [from, to === start.length ? to + /^\S*/.exec(text.slice(to))![0].length : to, rule]) ?? [];
  };

  const loginOf = (login: string): KnownLogin => ({ length: login.length, hash: saltedOf(`login\u0000${login}`) });
  const saidNow = () => {
    const said = [...redacted.logins ?? []].map(loginOf);
    return { said, gone: (row.logins ?? []).filter(login => !said.some(one => one.hash === login.hash)) };
  };
  /**
   * The logins of `unsure` that a page shows right below what named them. Many messages can look the same there, and nothing
   * tells which one the chat lost: each that can have stood in the place is tried, by its minutes when they are known. A
   * place that the file still has, with the words above it, needs no try: the rules see it themselves.
   */
  const namedAbove = (days: ReadonlyArray<ReadonlyArray<ShownTurn>>): Set<string> => {
    const dated = fileHasTimes(session);
    const named = new Set<string>();
    const tried = new Set<string>();
    const open = new Map(unsure.map(m => [find(m.role, texts.get(m)!)!, m]));
    const place = (shown: string, one: { timestamp: string }, above: string) => `${shown}${dated ? minuteOf(one) : ''} ${stripped(shownBefore(above, !!redacted.besideLabel))}`;
    const held = new Map<string, number>();
    session.messages.forEach((m, i) => {
      for (const shown of (i && find(m.role, texts.get(m)!)?.shown) || []) {
        const id = place(shown, m, redacted.session.messages[i - 1]!.text);
        held.set(id, (held.get(id) ?? 0) + 1);
      }
    });
    days.forEach((turns, day) => turns.forEach((turn, i) => {
      const above = (turns[i - 1] ?? days[day - 1]?.at(-1))?.text;
      if (!above || !turn.text.includes('<REDACTED:')) return;
      const shown = hashOf(turn.label, stripped(turn.text));
      const at = place(shown, turn, above);
      const left = held.get(at) ?? 0;
      held.set(at, left - 1);
      if (left > 0) return;
      for (const [known, m] of open) {
        const id = `${known.around}${known.whole}${above}`;
        if (!known.shown.includes(shown) || tried.has(id) || (dated && known.minutes?.every(at => at !== null && at !== minuteOf(turn)))) continue;
        tried.add(id);
        const { logins } = redact({ meta: { ...session.meta, title: undefined, raw: undefined }, messages: [{ role: 'user', timestamp: '', text: above.replaceAll(MARKS_RE, 'x@example.invalid') }, { ...m }] });
        for (const text of addressShapes(texts.get(m)!)) if (logins?.has(text)) named.add(text);
      }
    }));
    return named;
  };
  const { gone } = saidNow();
  const dated = fileHasTimes(session);
  const said = Map.groupBy(session.messages, m => find(m.role, texts.get(m)!));
  // The one word said again at another time is not the message that was noted.
  const inChat = new Set(row.messages.filter(m => {
    const now = said.get(m) ?? [], noted = m.minutes ?? [];
    const near = (at: number | null) => now.some(one => !one.timestamp || (at !== null && Math.abs(minuteOf(one) - at) <= 1));
    return now.length >= Math.max(1, noted.length) && (!dated || noted.every(near));
  }));
  // `logins` too: an earlier version can have dropped it.
  const already = row.complete === true && row.logins !== undefined;
  const hasAddress = !already && [...texts.values()].some(text => addressShapes(text).length > 0);
  // Nothing that gbrain ever noted of the chat may be missing: a message of this row, or one of the ledger or the pages (`whole`).
  const holdsRow = () => row.messages.every(m => !m.twin && ((m.logins && row.logins) || inChat.has(m)));
  const complete = already || ((hasAddress || row.messages.length > 0) && holdsRow() && await opts.whole?.(redacted) === true);
  const lost = complete ? [] : row.messages.filter(m => !m.logins && !inChat.has(m));
  // The chat still has the message, but only the one above it named its login, and that one can be gone: the page has it.
  const unsure = complete ? [] : session.messages.filter(m => {
    const known = find(m.role, texts.get(m)!);
    return known && !known.logins && known.spans.some(([from, to]) => { const text = texts.get(m)!.slice(from, to); return isAddressShape(text) && !redacted.logins?.has(text); });
  });
  const named = unsure.length ? namedAbove(await pagesOf()) : new Set<string>();
  // A login of the row that was cut off then, and is whole now.
  for (const m of session.messages) {
    const text = texts.get(m)!;
    const start = find(m.role, text) ? undefined : startOf(m.role, text);
    for (const [from, to] of start?.spans ?? []) if (to === start!.length && row.logins?.some(login => login.hash === loginOf(text.slice(from, to)).hash))
      for (const login of addressShapes(text)) if (text.startsWith(login, from)) named.add(login);
  }
  if (gone.length || lost.length || named.size) {
    const everywhere = [...session.messages.flatMap(m => [m.text, m.speaker]), session.meta.title, ...Object.values(session.meta.raw ?? {})];
    const addresses = [...new Set(everywhere.flatMap(text => (typeof text === 'string' ? addressShapes(sanitizeForJsonb(text)) : [])))].filter(text => !redacted.logins?.has(text));
    const again = new Set(addresses.filter(text => gone.some(login => login.length === text.length && login.hash === loginOf(text).hash) || named.has(text)));
    const fits = (m: KnownMessage, text: string) => (m.weak || !canBeGuessed(text)) && m.spans.some(([from, to]) => to - from === text.length);
    // `-pP@SS.WORD`: the place has the option's letter too.
    const fitsOption = (m: KnownMessage, text: string) => m.spans.some(([from, to, rule]) => rule === LOGIN_RULE && to - from === text.length + 1);
    const open = lost.filter(m => addresses.some(text => fits(m, text) || fitsOption(m, text)));
    const pages = open.length ? (await pagesOf()).flat() : [];
    for (const m of open) {
      // The message without its one secret, as the page has it: then the whole hash tells whether an address is that secret.
      const turns = pages.filter(turn => m.shown.includes(hashOf(turn.label, stripped(turn.text))));
      const option = !turns.length || turns.some(turn => /\s-<REDACTED:/.test(turn.text));
      const around = m.spans.length !== 1 ? undefined : turns.map(turn => turn.text.split(MARK_RE))
        .flatMap(([before, after]) => ['', '\n'].flatMap(end => ['user', 'assistant'].map(role => ({ role, before, after: after + end })))).find(one => m.around === hashOf(one.role, `${one.before}\u0000${one.after}`));
      const whole = (text: string) => around && m.whole === wholeOf(around.role, around.before + text + around.after, m.weak);
      for (const text of addresses) if ((fits(m, text) && (!around || whole(text))) || (option && fitsOption(m, text) && (!around || whole(`p${text}`) || whole(`P${text}`)))) again.add(text);
    }
    setLoginsKnown(session, again);
    if (again.size) redacted = redact(session);
  }

  if (row.messages.length) {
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
      const start = known ? undefined : startOf(m.role, text);
      const spans = uncovered(known?.spans ?? spansOf(start, text), found);
      if (!spans.length) return;
      setKnownSpans(m, spans, (known ?? start)?.logins);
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
      const weak = all.some(([from, to]) => canBeGuessed(text.slice(from, to))) || undefined;
      entry.spans = all;
      entry.around = hashOf(m.role, outside(text, all));
      entry.whole = wholeOf(m.role, text, weak);
      entry.weak = weak;
    }
    // An address it shows can be one that an earlier version hid, and the message that named it can be gone.
    if (complete || !before || before.logins || !addressShapes(redacted.session.messages[i]!.text).length) entry.logins = true;
    if (!entry.shown.includes(shown)) entry.shown = [...entry.shown, shown];
    if (i === session.messages.length - 1) entry.last = true;
    if (onlyAWord(text, entry.spans)) minutes.set(entry, [...(minutes.get(entry) ?? []), fileHasTimes(session) && m.timestamp ? minuteOf(m) : null]);
  });
  const fresh = added.filter(entry => entry.spans.some(span => span[2] === LOGIN_RULE));
  if (fresh.length && !complete) {
    const onPages = Map.groupBy((await pagesOf()).flat(), turn => hashOf(turn.label, stripped(turn.text)));
    const inFile = Map.groupBy(redacted.session.messages, m => hashOf(speakerLabel(m), stripped(m.text)));
    for (const entry of fresh) if (entry.shown.some(shown => (onPages.get(shown)?.length ?? 0) > (inFile.get(shown)?.length ?? 0) + row.messages.filter(m => !inChat.has(m) && m.shown.includes(shown)).length)) entry.twin = true;
  }
  for (const [entry, now] of minutes) {
    const undated = (list: Array<number | null>) => list.filter(minute => minute === null).length;
    const before = entry.minutes ?? [];
    entry.minutes = [...new Set([...before, ...now].filter(minute => minute !== null)), ...Array.from({ length: Math.max(undated(before), undated(now)) }, () => null)];
  }
  const now = saidNow();
  const logins = [...now.gone, ...now.said].sort((a, b) => (a.hash < b.hash ? -1 : 1));
  const next: KnownSecrets = { salt: row.salt, messages: [...messages.values(), ...added], logins, ...(complete ? { complete } : {}) };
  const value = JSON.stringify(next);
  if (opts.write && (next.messages.length || logins.length || (complete && (already || hasAddress))) && value !== stored) await engine.setConfig(rowKey(key), value);
  const shown = new Set(next.messages.flatMap(m => m.shown));
  // An address that an earlier version masked is in no span.
  const whole = new Map<string, number>();
  for (const m of next.messages) for (const hash of m.shown) whole.set(hash, Math.min(whole.get(hash) ?? Infinity, m.twin ? -1 : m.logins ? Infinity : m.spans.length));
  return { redacted, complete, explains: (label, text, login) => (login ? complete || (whole.get(hashOf(label, text)) ?? -1) >= marksIn(text) : shown.has(hashOf(label, text))) };
}

const minuteOf = (m: { timestamp: string }) => Math.floor(Date.parse(m.timestamp) / 60_000);
