/**
 * Reads show `<REDACTED:rule>` where a page holds a secret. A page write that sends that placeholder back keeps the stored
 * secret; one whose placeholder could stand for more than one of them, or for none, is refused and saves nothing.
 *
 * A placeholder is matched to a stored secret of its rule by the text around both, up to the next secret on each side.
 * A text without the placeholder deletes the secret, and any other text in its place replaces it.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { redactFields, resolveSecretRules } from '../secret-spans.ts';
import { NAMED_SECRET_RULES } from '../secret-scan.ts';
import { scanTextStream } from '../secret-scan-stream.ts';
import { readSegmentedBody } from '../page-body/ingest.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import type { BodyReplacement } from '../page-body/splice.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { WriteRequest } from './model.ts';
import { authorizePageVisibility } from './page-visibility.ts';
import { isQuarantined } from '../quarantine.ts';
import { hasScope } from '../scope.ts';
import { storedMarkdown, writerView } from './hidden-text.ts';
import type { SecretsRedacted } from './write-secrets.ts';

/** Admission's mark on a write whose text an agent or a person sent. */
export const SENT_TEXT_INTENT_KEY = 'sent_text';
export interface SentText {
  /** The rules of every placeholder secrets.on_write put into the text. */
  redacted?: string[];
  /** Those of them whose placeholder the sent text had too, and the lines that hold a new one; no lines when they can't be told apart. */
  mixed?: string[];
  lines?: string[];
  /** The server rebuilt the text from the stored page, secrets included. */
  composed?: true;
}

const PLACEHOLDER = /<REDACTED:([A-Za-z0-9_-]{1,64})>/g;
const PLACEHOLDER_MAX_CHARS = 96;
const RULES = resolveSecretRules([...NAMED_SECRET_RULES, 'high_entropy_assignment']);
const KNOWN_RULES = new Set([...RULES.rules, 'labeled_credential']);
/** A label such as `token:` makes the scanner claim the placeholder after it; that claim is no secret. */
const PLACEHOLDER_FINGERPRINTS = new Set([...KNOWN_RULES].map(rule => `sha256:${createHash('sha256').update(`<REDACTED:${rule}>`).digest('hex').slice(0, 16)}`));
const CONTEXT_LINES = 512;
const CONTEXT_CHARS = 262_144;
/** How many lines only one secret has next to it are looked for again next to its placeholder. */
const OWN_LINES = 64;
/** The shortest piece of a stored secret an edit's old_text can name it by. */
const NAMED_PIECE_MIN_CHARS = 12;

interface Mark { rule: string; start: number; end: number; value: string; literal: boolean; label: string; before: string[]; after: string[] }
interface Purpose {
  names: (value: string) => boolean;
  extra: Map<string, number>;
  /** Placeholders secrets.on_write put in place of new secrets, which stand for no stored one. */
  isNew: (rule: string, line: string) => boolean | 'unclear';
  /** The secrets a read shows this writer; null when that is all of them. */
  shown: ReadonlySet<string> | null;
}

export class UnclearPlaceholder extends Error {
  constructor(readonly rule: string) { super(rule); }
}

const add = (counts: Map<string, number>, rule: string, n = 1) => { counts.set(rule, (counts.get(rule) ?? 0) + n); };

function placeholders(text: string): Array<{ rule: string; start: number; end: number }> {
  return [...text.matchAll(PLACEHOLDER)].filter(m => KNOWN_RULES.has(m[1]!)).map(m => ({ rule: m[1]!, start: m.index, end: m.index + m[0].length }));
}

export const holdsPlaceholder = (text: string): boolean => text.includes('<REDACTED:') && placeholders(text).length > 0;

const secretSpans = (text: string) => redactFields([{ key: 'page', text }], RULES)[0]!.spans;

type Side = 'before' | 'after';
const SIDES: Side[] = ['before', 'after'];
const HEADING = /^#{1,6}\s/;

/**
 * The lines next to a mark, nearest first; blank lines, code fences and lines without a letter or digit say nothing. A
 * section heading below a mark starts what follows and says nothing about the mark; one `#` may be a comment.
 */
function nearLines(text: string, backwards: boolean): string[] {
  const window = (backwards ? text.slice(-CONTEXT_CHARS) : text.slice(0, CONTEXT_CHARS)).split('\n').map(line => line.trim());
  const next = backwards ? -1 : window.findIndex((line, i) => i > 0 && /^#{2,6}\s/.test(line));
  const lines = (next === -1 ? window : window.slice(0, next)).filter(line => /[\p{L}\p{N}]/u.test(line) && !/^(?:```|~~~)/.test(line));
  return (backwards ? lines.reverse() : lines).slice(0, CONTEXT_LINES);
}

/** `kind` is the rule of a secret sent as itself, whose own `rule` is empty. */
function marksOf(text: string, spans: Array<{ rule: string; start: number; end: number; literal: boolean; kind?: string }>): Mark[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const kind = (span: { rule: string; kind?: string }) => span.kind ?? span.rule;
  /**
   * The text from mark `i` to the next one of its kind on that side, with other marks left out: words on a mark's own line
   * belong to that mark alone, and to the later of two on one line.
   */
  const beside = (i: number, step: 1 | -1) => {
    let [out, at] = ['', i];
    for (;;) {
      const next = sorted[at + step];
      const part = step === 1 ? text.slice(sorted[at]!.end, next?.start ?? text.length) : text.slice(next?.end ?? 0, sorted[at]!.start);
      out = step === 1 ? `${out}${part}` : `${part}${out}`;
      if (!next || out.length > CONTEXT_CHARS) return out;
      if (kind(next) === kind(sorted[i]!)) return step === 1 ? out.slice(0, out.lastIndexOf('\n') + 1) : out.includes('\n') ? out.slice(out.indexOf('\n')) : out;
      out = step === 1 ? `${out} ` : ` ${out}`;
      at += step;
    }
  };
  /** The words on the mark's own line, with every mark on it left out. */
  const label = (i: number) => {
    let line = '';
    for (const step of [-1, 1] as const) {
      for (let at = i; ; at += step) {
        const next = sorted[at + step];
        const part = step === 1 ? text.slice(sorted[at]!.end, next?.start ?? text.length) : text.slice(next?.end ?? 0, sorted[at]!.start);
        const cut = step === 1 ? part.indexOf('\n') : part.lastIndexOf('\n');
        const words = cut === -1 ? part : step === 1 ? part.slice(0, cut) : part.slice(cut + 1);
        line = step === 1 ? `${line} ${words}` : `${words} ${line}`;
        if (!next || cut !== -1) break;
      }
    }
    return /\p{L}/u.test(line) ? line.replace(/\s+/g, ' ').trim() : '';
  };
  return sorted.map((span, i) => ({ ...span, value: text.slice(span.start, span.end), label: label(i),
    before: nearLines(beside(i, -1), true), after: nearLines(beside(i, 1), false) }));
}

function occurrences(text: string, value: string): number[] {
  const out: number[] = [];
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length)) out.push(at);
  return out;
}

const shared = (a: string[], b: string[]) => { let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n; };
const likeness = (a: Mark, b: Mark) => ({ before: shared(a.before, b.before), after: shared(a.after, b.after) });
const score = (a: Mark, b: Mark) => { const { before, after } = likeness(a, b); return before + after; };

/** True when `mark` looks like `one` on both sides at least as much as like any of the others, and more on one. */
function clearlyLike(mark: Mark, one: Mark, others: Mark[], skip: (other: Mark) => boolean): boolean {
  const mine = likeness(mark, one);
  return mine.before + mine.after > 0 && others.every(other => {
    if (skip(other)) return true;
    const theirs = likeness(mark, other);
    return mine.before >= theirs.before && mine.after >= theirs.after && mine.before + mine.after > theirs.before + theirs.after;
  });
}

/** A secret the text leaves out is known to be the one left out only when a line next to it is next to no other. */
const recognizable = (mark: Mark, others: Mark[]) => (['before', 'after'] as const)
  .some(side => mark[side].slice(0, OWN_LINES).some(line => others.every(other => !other[side].includes(line))));

/**
 * Pairs one rule's placeholders with its stored secrets; `left` are the placeholders that stand for none of them. Equal
 * numbers pair in order when nothing speaks against it. At most one pair may rest on its place alone.
 */
function likelyPairs(sent: Mark[], stored: Mark[]): { pairs: Array<[Mark, Mark]>; left: Mark[] } {
  const same = (a: Mark, b: Mark) => a.value === b.value;
  const bare = (mark: Mark) => mark.before.length + mark.after.length === 0;
  if (sent.length <= stored.length && stored.every(mark => same(mark, stored[0]!))) return { pairs: sent.map((mark, i) => [mark, stored[i]!]), left: [] };
  if (sent.length === stored.length && sent.every((mark, i) => stored.every(other => score(mark, other) <= score(mark, stored[i]!)))
    && sent.filter((mark, i) => score(mark, stored[i]!) === 0 && !(bare(mark) && bare(stored[i]!))).length <= 1) {
    return { pairs: sent.map((mark, i) => [mark, stored[i]!]), left: [] };
  }
  const pairs: Array<[Mark, Mark]> = [];
  for (const mark of sent) {
    const one = stored.find(candidate => clearlyLike(mark, candidate, stored, other => same(other, candidate))
      && clearlyLike(candidate, mark, sent, other => other === mark));
    if (one && !pairs.some(([, taken]) => taken === one)) pairs.push([mark, one]);
  }
  const left = sent.filter(mark => !pairs.some(([taken]) => taken === mark));
  const missing = stored.filter(mark => !pairs.some(([, taken]) => taken === mark));
  const [mark, one] = [left[0], missing[0]];
  if (left.length === 1 && missing.length === 1 && pairs.every(([m, o]) => (m.start < mark!.start) === (o.start < one!.start))) return { pairs: [...pairs, [mark!, one!]], left: [] };
  const secrets = missing.filter(m => !m.literal);
  if (secrets.length && (left.length || !secrets.every(m => recognizable(m, stored.filter(other => !same(other, m)))))) throw new UnclearPlaceholder(sent[0]!.rule);
  return { pairs, left: left.slice(missing.length - secrets.length) };
}

/** Every line without a placeholder that stands once in `text`, with where it starts. */
function singleLines(text: string): Map<string, number> {
  const lines = new Map<string, number>();
  for (let at = 0; at <= text.length;) {
    const end = text.indexOf('\n', at) === -1 ? text.length : text.indexOf('\n', at);
    const line = text.slice(at, end).trim();
    if (/[\p{L}\p{N}]/u.test(line) && !line.includes('<REDACTED:')) lines.set(line, lines.has(line) ? -1 : at);
    at = end + 1;
  }
  return lines;
}

/**
 * Whether each line that stands once in both texts still stands between the same two secrets, or next to one of them when
 * secrets moved. `pairs` are the marks of one kind and the secrets they stand for; words on a secret's own line decide
 * alone when secrets moved.
 */
function linesStay(pairs: Array<[Mark, Mark]>, sent: Map<string, number>, stored: Map<string, number>): boolean {
  const [now, then] = [[...pairs].sort(([a], [b]) => a.start - b.start), [...pairs].sort(([, a], [, b]) => a.start - b.start)];
  const moved = now.some((pair, i) => pair !== then[i]);
  const labels = new Set(pairs.map(([, one]) => one.label));
  if (labels.size === pairs.length && moved && pairs.every(([mark, one]) => one.label !== '' && mark.label === one.label)) return true;
  const around = (list: Array<[Mark, Mark]>, side: 0 | 1, at: number) => {
    let [low, high] = [0, list.length];
    while (low < high) { const middle = (low + high) >> 1; if (list[middle]![side].start < at) low = middle + 1; else high = middle; }
    return [list[low - 1]?.[1], list[low]?.[1]];
  };
  for (const [line, at] of sent) {
    const from = stored.get(line) ?? -1;
    if (at === -1 || from === -1) continue;
    const [[above, below], [wasAbove, wasBelow]] = [around(now, 0, at), around(then, 1, from)];
    if (!(above === wasAbove && below === wasBelow) && !(moved && ((above && above.value === wasAbove?.value) || (below && below.value === wasBelow?.value)))) return false;
  }
  return true;
}

/**
 * likelyPairs, refused when the text speaks for another pairing. A secret is known by the words on its own line, or else by
 * the lines next to it that no other secret has there; `kept` are the secrets the text holds as themselves. It is refused
 * when a placeholder now has what another secret is known by, and when two pairs or more lost such words or lines: labels
 * rewritten in place can't be told from labels that changed places. The lines next to secrets without own words may
 * change while all of them but one keep their own heading of one level, and those below also while all above stays.
 */
function pair(sent: Mark[], candidates: Mark[], kept: Mark[]): ReturnType<typeof likelyPairs> {
  const found = likelyPairs(sent, candidates);
  const stored = [...candidates, ...kept];
  const several = stored.some(mark => mark.value !== stored[0]!.value);
  /** The secret each line, or each mark's own words, belongs to; null when it is next to more than one. */
  const holders = { before: new Map<string, string | null>(), after: new Map<string, string | null>(), label: new Map<string, string | null>() };
  const hold = (of: Map<string, string | null>, line: string, value: string) => of.set(line, (of.get(line) ?? value) === value && of.get(line) !== null ? value : null);
  for (const mark of stored) {
    for (const side of SIDES) for (const line of mark[side]) hold(holders[side], line, mark.value);
    hold(holders.label, mark.label, mark.value);
  }
  const owned = new Map(stored.map(one => [one, Object.fromEntries(SIDES.map(side => [side, one[side].filter(line => holders[side].get(line) === one.value).slice(0, OWN_LINES)])) as Pick<Mark, Side>]));
  const own = (one: Mark, side: Side) => owned.get(one)![side];
  const labelled = (one: Mark) => one.label !== '' && holders.label.get(one.label) === one.value;
  const keeps = (mark: Mark, one: Mark, side: Side) => own(one, side).length > 0 && mark[side].includes(own(one, side)[0]!);
  const lost = (mark: Mark, one: Mark, side: Side) => own(one, side).some(line => !mark[side].includes(line));
  const heading = (mark: Mark) => mark.before.find(line => HEADING.test(line));
  const headings = new Map(stored.map(one => [one, one.before.filter(line => HEADING.test(line) && holders.before.get(line) === one.value)]));
  const pairs = found.pairs.filter(([mark, one]) => several && !(labelled(one) && mark.label === one.label));
  const changedHeading = (mark: Mark, one: Mark, mate: Mark) => headings.get(mate)!.some(line => mark.before.includes(line)) && headings.get(one)!.some(line => !mark.before.includes(line));
  const gone = new Set(candidates.filter(one => !found.pairs.some(([, paired]) => paired === one)));
  const taken = found.pairs.some(([mark, one]) => [...gone].some(mate => mate.value !== one.value && changedHeading(mark, one, mate))) || pairs.some(([mark, one]) => {
    const [above, below, title] = [keeps(mark, one, 'before'), keeps(mark, one, 'after'), heading(mark)];
    const without = SIDES.filter(side => lost(mark, one, side));
    return stored.some(mate => mate.value !== one.value && ((labelled(mate) && mark.label === mate.label)
      || (title !== undefined && heading(one) !== undefined && title !== heading(one) && own(mate, 'before').includes(title))
      || changedHeading(mark, one, mate)
      || without.some(side => own(mate, side).some(line => mark[side].includes(line)))
      || (!above && (keeps(mark, mate, 'before') || (!below && keeps(mark, mate, 'after'))))));
  });
  const unsure = SIDES.some(side => {
    const changed = pairs.filter(([mark, one]) => labelled(one) || (own(one, side).length ? lost(mark, one, side) : mark[side][0] !== one[side][0]));
    const levels = new Set(changed.map(([, one]) => heading(one)?.indexOf(' ')));
    const sure = ([mark, one]: [Mark, Mark]) => !labelled(one) && ((levels.size === 1 && heading(one) !== undefined && heading(mark) === heading(one) && own(one, 'before').includes(heading(one)!))
      || (side === 'after' && one.before[0] !== undefined && own(one, 'before')[0] === one.before[0] && !lost(mark, one, 'before')));
    return changed.length > 1 && changed.filter(changedPair => !sure(changedPair)).length > 1;
  });
  if (taken || unsure) throw new UnclearPlaceholder(sent[0]!.rule);
  return found;
}

/** The whole line a placeholder stands on. */
const lineAt = (text: string, { start, end }: { start: number; end: number }) => text.slice(text.lastIndexOf('\n', start - 1) + 1, text.indexOf('\n', end) === -1 ? text.length : text.indexOf('\n', end)).trim();

/** The end of the padding a page read adds after a multi-line secret's placeholder so that line numbers stay the same. */
function paddingEnd(text: string, end: number, stored: string, secret: Mark): number {
  const run = (value: string, from: number) => { let at = from; while (value[at] === '\n') at++; return at - from; };
  const sent = run(text, end);
  const added = secret.value.split('\n').length - 1;
  const own = run(stored, secret.end);
  const keep = sent === own ? sent : sent > added ? sent - added : Math.min(sent, Math.max(own, 1));
  return end + sent - keep;
}

/**
 * `text` with every placeholder that stands for a secret of `stored` replaced by that secret. `leftover` are the rules of
 * placeholders the stored text does not account for; `missing` is whether it holds a secret that `text` leaves out.
 */
export function restoreSecrets(stored: string, text: string, purpose?: Purpose): { text: string; kept: SecretsRedacted | null; leftover: Set<string>; rules: Set<string>; missing: boolean } {
  const sentTokens = placeholders(text);
  const secrets = secretSpans(stored).filter(span => purpose?.shown?.has(stored.slice(span.start, span.end)) ?? true)
    .map(span => ({ rule: span.rule, start: span.start, end: span.end, literal: false }));
  const rules = new Set(secrets.map(secret => secret.rule));
  const storedMarks = marksOf(stored, [...secrets, ...placeholders(stored).filter(token => !secrets.some(s => s.start < token.end && token.start < s.end)).map(token => ({ ...token, literal: true }))]);
  const values = [...new Set(secrets.map(secret => stored.slice(secret.start, secret.end)))].sort((a, b) => b.length - a.length);
  const raw: Array<{ rule: string; start: number; end: number; literal: boolean; kind?: string }> = [];
  for (const value of values) {
    for (const start of occurrences(text, value)) {
      if (!raw.some(other => other.start < start + value.length && start < other.end)) raw.push({ rule: '', kind: storedMarks.find(mark => mark.value === value)!.rule, start, end: start + value.length, literal: false });
    }
  }
  const sentMarks = marksOf(text, [...sentTokens.map(token => ({ ...token, literal: true })), ...raw]);
  const absent = new Set(storedMarks);
  const raws: Array<[Mark, Mark]> = [];
  for (const mark of sentMarks.filter(m => m.rule === '')) {
    const [match] = [...absent].filter(other => other.value === mark.value).sort((a, b) => score(mark, b) - score(mark, a));
    if (!match) continue;
    absent.delete(match);
    raws.push([mark, match]);
  }
  for (const mark of absent) if (!mark.literal && purpose?.names(mark.value)) absent.delete(mark);
  const leftover = new Set<string>();
  const pairs: Array<[Mark, Mark]> = [];
  let lines: [Map<string, number>, Map<string, number>] | undefined;
  for (const rule of new Set(sentTokens.map(token => token.rule))) {
    const candidates = [...absent].filter(mark => mark.rule === rule);
    const marks = sentMarks.filter(mark => mark.rule === rule).map(mark => ({ mark, isNew: purpose?.isNew(rule, lineAt(text, mark)) ?? false }));
    if (marks.some(({ isNew }) => isNew === 'unclear')) {
      if (candidates.some(mark => !mark.literal)) throw new UnclearPlaceholder(rule);
      continue;
    }
    const sent = marks.filter(({ isNew }) => !isNew).map(({ mark }) => mark);
    if (!sent.length) {
      for (const mark of candidates) absent.delete(mark);
      continue;
    }
    const kept = raws.filter(([, secret]) => secret.rule === rule);
    const found = candidates.length ? pair(sent, candidates, kept.map(([, secret]) => secret)) : { pairs: [], left: sent };
    const placed = [...found.pairs, ...kept].filter(([, secret]) => !secret.literal);
    if (placed.length > kept.length && storedMarks.some(secret => secret.rule === rule && secret.value !== placed[0]![1].value) && !linesStay(placed, ...(lines ??= [singleLines(text), singleLines(stored)]))) throw new UnclearPlaceholder(rule);
    for (const [, secret] of found.pairs) absent.delete(secret);
    pairs.push(...found.pairs.filter(([, secret]) => !secret.literal));
    if (found.left.length > (purpose?.extra.get(rule) ?? 0)) leftover.add(rule);
  }
  const missing = [...absent].some(mark => !mark.literal);
  if (!pairs.length) return { text, kept: null, leftover, rules, missing };
  const parts: string[] = [];
  const placed: Array<{ start: number; end: number; rule: string }> = [];
  let at = 0;
  let length = 0;
  for (const [mark, secret] of pairs.sort(([a], [b]) => a.start - b.start)) {
    const between = text.slice(at, mark.start);
    parts.push(between, secret.value);
    length += between.length;
    placed.push({ start: length, end: length + secret.value.length, rule: secret.rule });
    length += secret.value.length;
    at = paddingEnd(text, mark.end, stored, secret);
  }
  parts.push(text.slice(at));
  const restored = parts.join('');
  const covered = secretSpans(restored);
  const shown = placed.find(({ start, end }) => !covered.some(span => span.start <= start && end <= span.end));
  if (shown) throw new UnclearPlaceholder(shown.rule);
  return { text: restored, kept: { count: placed.length, patterns: [...new Set(placed.map(secret => secret.rule))].sort() }, leftover, rules, missing };
}

/**
 * Admission's mark for the text `sent`, stored as `kept` once secrets.on_write replaced the secrets of `redacted` in it.
 * A placeholder it put in is told from one the sender copied from a read by its line; an edit's text has no whole lines.
 */
export function sentTextMark(sent: Record<string, unknown>, kept: Record<string, unknown>, redacted: string[]): SentText {
  const texts = (from: Record<string, unknown>) => [from.content, from.text, (from.section as { content?: unknown } | undefined)?.content].filter((text): text is string => typeof text === 'string');
  const edits = (from: Record<string, unknown>) => (Array.isArray(from.edits) ? from.edits as Array<{ new_text?: unknown }> : []).flatMap(edit => (typeof edit?.new_text === 'string' ? [edit.new_text] : []));
  const mixed = [...new Set([...texts(sent), ...edits(sent)].flatMap(text => placeholders(text).map(token => token.rule)))].filter(rule => redacted.includes(rule));
  if (!mixed.length) return { redacted };
  const lines = (from: Record<string, unknown>) => {
    const counts = new Map<string, number>();
    for (const line of texts(from).flatMap(text => text.split('\n')).filter(holdsPlaceholder)) add(counts, line.trim());
    return counts;
  };
  const [before, after] = [lines(sent), lines(kept)];
  const changed = [...after].filter(([line, n]) => n > (before.get(line) ?? 0)).map(([line]) => line);
  const clear = !edits(kept).length && changed.every(line => !before.has(line)) && [...before.keys()].every(line => after.has(line));
  return { redacted, mixed, ...(clear ? { lines: changed } : {}) };
}

/** What a write says it does on purpose: an edit whose old_text names a stored secret deletes it, or lets new_text put a placeholder in its place. */
function purposeOf(row: WriteRequest, text: string, shown: ReadonlySet<string> | null): Purpose {
  const intent = row.intent as Record<string, unknown> | null;
  const mark = intent?.[SENT_TEXT_INTENT_KEY] as SentText | undefined;
  const naming = (Array.isArray(intent?.edits) ? intent.edits as Array<{ old_text?: unknown; new_text?: unknown; expect_matches?: unknown }> : [])
    .filter((edit): edit is { old_text: string; new_text: string; expect_matches?: number } => typeof edit?.old_text === 'string' && typeof edit.new_text === 'string' && secretSpans(edit.old_text).length > 0);
  const extra = new Map<string, number>();
  for (const edit of naming) for (const token of placeholders(edit.new_text)) add(extra, token.rule, edit.expect_matches ?? 1);
  const named = (edit: { old_text: string }, value: string) => edit.old_text.includes(value) || (edit.old_text.length >= NAMED_PIECE_MIN_CHARS && value.includes(edit.old_text));
  const found = new Set(text.split('\n').map(line => line.trim()));
  const told = !!mark?.lines?.every(line => found.has(line));
  return { extra, shown, names: value => naming.some(edit => named(edit, value)),
    isNew: (rule, line) => !!mark?.redacted?.includes(rule) && (!mark.mixed?.includes(rule) || (told ? mark.lines!.includes(line) : 'unclear')) };
}

/** Whether a write's text came from an agent or a person, who may have copied it from a read. */
export function isSentText(row: WriteRequest): boolean {
  const mark = (row.intent as Record<string, unknown> | null)?.[SENT_TEXT_INTENT_KEY] as SentText | undefined;
  return ['put_page', 'capture', 'edit_page', 'append_page'].includes(row.operation) && !mark?.composed && (row.authority.remote || mark !== undefined);
}

export const unclearPlaceholderError = (operation: string, slug: string, rule: string) => opError('invalid_params',
  `${operation}: this text has the placeholder <REDACTED:${rule}>, which a read shows in place of a secret stored in ${slug}, and GBrain can't tell which secret it stands for, so nothing was saved.`,
  'Change the text around the secret with a smaller edit that leaves the secret out, or keep the placeholder where the read showed it with the lines next to it unchanged. To delete the secret, send the text without its placeholder.');

async function refuse(engine: BrainEngine, row: WriteRequest, rule: string): Promise<never> {
  if (row.authority.remote) await authorizePageVisibility(engine, row.authority, row.slug);
  throw unclearPlaceholderError(row.operation, row.slug, rule);
}

const refusingUnclear = async <T>(engine: BrainEngine, row: WriteRequest, run: () => T | Promise<T>): Promise<T> => {
  try { return await run(); } catch (error) {
    if (error instanceof UnclearPlaceholder) return refuse(engine, row, error.rule);
    throw error;
  }
};

/** Whether get_page shows this writer the page's text; the one that can't read it can't have copied a placeholder from it. */
const readsBody = ({ authority }: WriteRequest, { page }: PageSnapshot) => !authority.remote
  || ((authority.operations?.includes('get_page') ?? hasScope(authority.scopes, 'read')) && !isQuarantined(page.frontmatter));

/** What this writer's reads show of the page. A writer who can't read it is refused with a placeholder, whatever the page holds. */
async function shownPage(engine: BrainEngine, row: WriteRequest, snapshot: PageSnapshot, rule: string): Promise<AsyncIterable<string>> {
  if (!readsBody(row, snapshot)) return refuse(engine, row, rule);
  if (row.authority.remote) await authorizePageVisibility(engine, row.authority, row.slug);
  return writerView(engine, row, snapshot);
}

/**
 * The page text `text` of a write with the secrets its placeholders stand for. Only secrets this writer's reads show count.
 * A whole page is compared with what those reads show, and one
 * over a page too large for one string is refused, never restored; `edited` is the whole stored page an edit or append was applied to.
 */
export async function keepStoredSecrets(engine: BrainEngine, row: WriteRequest, snapshot: PageSnapshot, text: string, edited?: string): Promise<{ text: string; kept: SecretsRedacted | null }> {
  if (!isSentText(row) || snapshot.page.deleted_at || !holdsPlaceholder(text)) return { text, kept: null };
  const sent = row.intent as Record<string, unknown> | null;
  if (edited !== undefined && !(sent?.body_ref ? placeholders(text).length > placeholders(edited).length : holdsPlaceholder(JSON.stringify([sent?.text, sent?.edits, sent?.section])))) return { text, kept: null };
  if (bodyUnread(snapshot.page)) {
    await assertNoPlaceholderForSecret(rule => shownPage(engine, row, snapshot, rule), async function* () { yield text; }, rule => refuse(engine, row, rule));
    return { text, kept: null };
  }
  const parts: string[] = [];
  for await (const part of await shownPage(engine, row, snapshot, placeholders(text)[0]!.rule)) parts.push(part);
  const view = parts.join('');
  const shown = edited === undefined ? null : new Set(secretSpans(view).map(span => view.slice(span.start, span.end)));
  return refusingUnclear(engine, row, () => {
    const { leftover, rules, missing, ...found } = restoreSecrets(edited ?? view, text, purposeOf(row, text, shown));
    for (const rule of leftover) if (missing || rules.has(rule)) throw new UnclearPlaceholder(rule);
    return found;
  });
}

async function storedRange(engine: BrainEngine, page: PageSnapshot['page'], start: number, end: number): Promise<string> {
  const parts: Uint8Array[] = [];
  let at = 0;
  for await (const { bytes } of readSegmentedBody(engine, Number(page.id), page.source_id)) {
    if (at < end && at + bytes.length > start) parts.push(bytes.subarray(Math.max(0, start - at), Math.min(bytes.length, end - at)));
    at += bytes.length;
    if (at >= end) break;
  }
  return Buffer.concat(parts).toString('utf8');
}

/** keepStoredSecrets for a page stored in segments: each replaced range is compared with the bytes put in its place. */
export async function keepSplicedSecrets(engine: BrainEngine, row: WriteRequest, snapshot: PageSnapshot, replacements: readonly BodyReplacement[]): Promise<{ replacements: BodyReplacement[]; kept: SecretsRedacted | null }> {
  const texts = replacements.map(r => Buffer.from(r.bytes).toString('utf8'));
  if (!isSentText(row) || !texts.some(holdsPlaceholder)) return { replacements: [...replacements], kept: null };
  const { page } = snapshot;
  const view = await shownPage(engine, row, snapshot, texts.flatMap(placeholders)[0]!.rule);
  return refusingUnclear(engine, row, async () => {
    const purpose = purposeOf(row, texts.join('\n'), null);
    const out: BodyReplacement[] = [];
    const leftover = new Set<string>();
    const patterns = new Set<string>();
    let count = 0;
    let missing = false;
    for (const [i, r] of replacements.entries()) {
      const found = restoreSecrets(r.end > r.start ? await storedRange(engine, page, r.start, r.end) : '', texts[i]!, purpose);
      out.push(found.kept ? { ...r, bytes: Buffer.from(found.text, 'utf8') } : r);
      for (const rule of found.leftover) leftover.add(rule);
      for (const rule of found.kept?.patterns ?? []) patterns.add(rule);
      count += found.kept?.count ?? 0;
      missing ||= found.missing;
    }
    if (leftover.size) {
      const held = new Set((await scanned(view)).secrets.keys());
      for (const rule of leftover) if (missing || held.has(rule)) throw new UnclearPlaceholder(rule);
    }
    return { replacements: out, kept: count ? { count, patterns: [...patterns].sort() } : null };
  });
}

/** How many secrets and placeholders of each rule a text too large for one string holds. */
async function scanned(chunks: AsyncIterable<string | Uint8Array>): Promise<{ secrets: Map<string, number>; tokens: Map<string, number> }> {
  const tokens = new Map<string, number>();
  const secrets = new Map<string, number>();
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let tail = '';
  async function* bytes() {
    for await (const chunk of chunks) {
      const text = tail + (typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
      const open = text.lastIndexOf('<');
      const cut = open !== -1 && text.length - open < PLACEHOLDER_MAX_CHARS && !text.includes('>', open) ? open : text.length;
      for (const token of placeholders(text.slice(0, cut))) add(tokens, token.rule);
      tail = text.slice(cut);
      yield typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    }
  }
  for (const finding of await scanTextStream(bytes(), RULES.scan)) if (!PLACEHOLDER_FINGERPRINTS.has(finding.fingerprint)) add(secrets, finding.pattern);
  return { secrets, tokens };
}

/**
 * A replacement too large to compare as one string is refused, never restored, when it has a placeholder and leaves out a
 * secret the page holds, or has more placeholders of a rule than the page and the page holds a secret of that rule.
 */
export async function assertNoPlaceholderForSecret(stored: (rule: string) => Promise<AsyncIterable<string>>, sent: () => AsyncIterable<string | Uint8Array>, refused: (rule: string) => Promise<never> | never): Promise<void> {
  const next = await scanned(sent());
  const [first] = next.tokens.keys();
  if (first === undefined) return;
  const page = await scanned(await stored(first));
  const missing = [...page.secrets].some(([rule, n]) => n > (next.secrets.get(rule) ?? 0));
  for (const [rule, n] of next.tokens) {
    if (page.secrets.size && (missing || (n > (page.tokens.get(rule) ?? 0) && page.secrets.has(rule)))) await refused(rule);
  }
}

/** assertNoPlaceholderForSecret for an upload over the single-string ceiling. */
export async function assertUploadKeepsSecrets(engine: BrainEngine, row: WriteRequest, snapshot: PageSnapshot | null, sent: () => AsyncIterable<string | Uint8Array>): Promise<void> {
  if (!isSentText(row) || !snapshot || snapshot.page.deleted_at) return;
  await assertNoPlaceholderForSecret(rule => shownPage(engine, row, snapshot, rule), sent, rule => refuse(engine, row, rule));
}

/** assertNoPlaceholderForSecret for a file the brain host's command line puts over a page. */
export async function assertFileKeepsSecrets(engine: BrainEngine, slug: string, snapshot: PageSnapshot | null, sent: () => AsyncIterable<string | Uint8Array>): Promise<void> {
  if (snapshot && !snapshot.page.deleted_at) await assertNoPlaceholderForSecret(async () => storedMarkdown(engine, snapshot), sent, rule => { throw unclearPlaceholderError('put_page', slug, rule); });
}
