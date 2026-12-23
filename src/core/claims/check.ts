/**
 * check_claims (agent-platform C3): checks the number-bearing claims in a draft against the allowed-claims pages the
 * caller can read. Deterministic, no model call: a claim is a sentence holding a number (an ISO date is not one), and an
 * allowed claim is a dated line (`- 2026-01-01: 12 paying customers. Source: billing export.`) on a page with
 * type: facts and claims: allowed.
 *
 * Per claim:
 *   supported  a line shares one of its numbers and at least one content word, and no newer line about the same thing
 *              says a different number (the newest supporting line is cited);
 *   conflicts  a line about the same thing (it shares content words) says a different number, or a newer one does;
 *   not_found  no allowed line covers it. That means "no allowed claim covers this", never "this is false".
 *
 * A sentence with several numbers is checked number by number, each with the words of its own clause: supported only
 * when every number is, conflicts when any number is contradicted, otherwise not_found. Every number is checked, a year
 * included, so a skipped number can never let a contradicted one read as supported. A percent
 * never matches a plain number, digits inside a word (Q3) are not numbers, and a comma between digits ($2,100,000 or
 * 8,5 %) belongs to the number, not to a clause break. Numbers are read the way their text writes them
 * (written-number.ts); one that could be two values supports nothing and is named under `unclear`. A minus (- or \u2212)
 * right before a number or its currency symbol is its sign (-8%, -$2.1M, $-2.1M); a hyphen after a digit, a letter or a
 * number's own unit (10-12, B-8, 10%-12%, 10 €-12 €) or followed by a space (a list bullet) is not.
 */

import { isForeignFunctionWord, numberStyle, readings, readsForeign, withoutNumbers, writtenNumbers, type NumberStyle, type WrittenNumber } from './written-number.ts';

export interface AllowedLine { slug: string; source_id: string; line: number; date: string; text: string }
export interface ClaimCheck {
  claim: string;
  status: 'supported' | 'conflicts' | 'not_found';
  cited?: AllowedLine;
  conflicting?: AllowedLine[];
  /** With not_found: a number that can be read two ways (`1.250`) and matches this line in one of them. */
  unclear?: { number: string; readings: number[]; line: AllowedLine };
}

const DATED_LINE = /^\s*(?:[-*]\s+)?(\d{4}-\d{2}-\d{2})\s*[:\u2013\u2014-]\s*(.+)$/;
const STOPWORDS = new Set(('the and for with that this from have has had our are was were will been about into than then they them their '
  + 'you your per each every over under more less most least now not but all any its it\'s which who whom what when where how 当社 弊社 我们 我們 우리').split(' '));
const SCALE_WORDS = new Set(['bn', 'thousand', 'million', 'billion', 'percent']);
const MAX_CONFLICTS = 3;

/** What is compared of a sentence or an allowed line: read once for an English pair and once for any other. */
interface Side { style: NumberStyle; numbers(foreign: boolean): WrittenNumber[]; words(foreign: boolean): Set<string> }

function sideOf(text: string): Side {
  const read = new Map<string, unknown>();
  const once = <T>(key: string, make: () => T): T => { if (!read.has(key)) read.set(key, make()); return read.get(key) as T; };
  return {
    style: numberStyle(text),
    numbers: foreign => once(`n${foreign}`, () => writtenNumbers(text, foreign)),
    words: foreign => once(`w${foreign}`, () => words(text, foreign)),
  };
}

/** Reads each allowed line once; one reader serves every claim of a check. */
export function lineReader(): (line: AllowedLine) => Side {
  const sides = new Map<AllowedLine, Side>();
  return line => {
    let side = sides.get(line);
    if (!side) sides.set(line, side = sideOf(line.text.replace(/\bsource:.*$/i, '')));
    return side;
  };
}

/** Content words. Chinese and Japanese put no space between words: each pair of neighbouring Han or Katakana signs is one. */
function words(text: string, foreign: boolean): Set<string> {
  const out = new Set<string>();
  const signs = /[\p{sc=Han}\p{sc=Katakana}ー]+/gu;
  const plain = withoutNumbers(text, foreign).toLowerCase();
  for (const run of plain.match(signs) ?? []) for (let i = 0; i + 2 <= run.length; i++) if (!STOPWORDS.has(run.slice(i, i + 2))) out.add(run.slice(i, i + 2));
  for (const match of plain.replace(signs, ' ').replace(/\p{sc=Hiragana}+/gu, ' ').match(/\p{L}[\p{L}\p{M}'-]+/gu) ?? []) {
    const korean = /^\p{sc=Hangul}/u.test(match);
    const w = korean ? match.replace(/(?<=..)[은는이가을를의에도]$/u, '') : match.replace(/^(?:[cdjlmnst]|qu)'(?=\p{L}{3})/u, '');
    if (w.length < (korean ? 2 : 3) || STOPWORDS.has(w) || SCALE_WORDS.has(w) || (foreign && isForeignFunctionWord(w))) continue;
    out.add(w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
  }
  return out;
}

const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));

/** Whether two numbers are the same; unclear when one of them has two values and only one of those fits. */
function compareNumbers(a: WrittenNumber, own: NumberStyle, b: WrittenNumber, other: NumberStyle): 'same' | 'unclear' | 'different' {
  if (a.unit !== b.unit && (a.unit === 'percent' || b.unit === 'percent')) return 'different';
  if (a.text === b.text && readsForeign(own, other) === readsForeign(other, own)) return 'same';
  const left = readings(a, own, other), right = readings(b, other, own);
  if (!left.some(x => right.some(y => near(x, y)))) return 'different';
  return left.length === 1 && right.length === 1 ? 'same' : 'unclear';
}

/** The sentences of a draft that hold a number, trimmed. */
export function extractClaims(text: string): string[] {
  return text.split(/\n+|(?<=[.!?])(?<!\b(?:Mio|Mrd|Tsd|mln|mld)\.)\s+(?=[\p{Lu}\p{Nd}$€£])|(?<=[。！？])/u)
    .map(s => s.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim())
    .filter(s => s.length > 0 && writtenNumbers(s, false).length > 0);
}

/** The dated lines of an allowed-claims page body. */
export function allowedLines(page: { slug: string; source_id: string; body: string }): AllowedLine[] {
  const out: AllowedLine[] = [];
  page.body.split('\n').forEach((line, i) => {
    const m = DATED_LINE.exec(line);
    if (m) out.push({ slug: page.slug, source_id: page.source_id, line: i + 1, date: m[1]!, text: line.trim() });
  });
  return out;
}

/**
 * `Clients: 1 250` names no language, so the line closest to it tells whether the space separates thousands. Any other
 * claim is read by its own words.
 */
function spacedStyle(claim: Side, lines: readonly AllowedLine[], lineSide: ReturnType<typeof lineReader>): NumberStyle {
  if (claim.numbers(true).length === claim.numbers(false).length) return claim.style;
  const closest = lines.map(l => {
    const { style, words } = lineSide(l), foreign = readsForeign(claim.style, style), lineWords = words(foreign);
    return { style, date: l.date, overlap: [...claim.words(foreign)].filter(w => lineWords.has(w)).length };
  }).filter(l => l.overlap > 0).sort((a, b) => b.overlap - a.overlap || b.date.localeCompare(a.date))[0];
  return closest?.style ?? claim.style;
}

export function checkClaim(claim: string, lines: readonly AllowedLine[], lineSide = lineReader()): ClaimCheck {
  const whole = sideOf(claim), foreign = readsForeign(whole.style, spacedStyle(whole, lines, lineSide));
  const units = numberClauses(claim, foreign).flatMap(part => writtenNumbers(part, foreign).map(n => ({ part, n })));
  if (units.length < 2) return checkPart(claim, whole, whole.style, whole.numbers(foreign), lines, lineSide);
  const results = units.map(u => checkPart(claim, sideOf(u.part), whole.style, [u.n], lines, lineSide));
  const conflicting = results.filter(r => r.status === 'conflicts');
  if (conflicting.length) {
    return { claim, status: 'conflicts', conflicting: conflicting.flatMap(r => r.conflicting ?? []).slice(0, MAX_CONFLICTS) };
  }
  if (results.every(r => r.status === 'supported')) return { claim, status: 'supported', cited: results[0]!.cited };
  const unclear = results.find(r => r.unclear)?.unclear;
  return { claim, status: 'not_found', ...(unclear ? { unclear } : {}) };
}

const CLAUSE_BREAK = /(?<!\d),\s*|,(?!\d)\s*|;\s*|\s+(?:and|but|while|whereas)\s+/i;
const FOREIGN_CLAUSE_BREAK = new RegExp(`${CLAUSE_BREAK.source}|[、，；]|\\s+(?:und|aber|während|et|mais|tandis que|y|pero|mientras que|ma|mentre|maar|terwijl|och|men|oraz|ale|и|но|а|та|але)\\s+`, 'iu');

/**
 * A sentence with two or more numbers, split so each number is checked with the words of its own clause; a clause with
 * no number joins the next one. One number: the whole sentence.
 */
function numberClauses(claim: string, foreign: boolean): string[] {
  if (writtenNumbers(claim, foreign).length < 2) return [claim];
  const out: string[] = [];
  let pending = '';
  for (const clause of claim.split(foreign ? FOREIGN_CLAUSE_BREAK : CLAUSE_BREAK)) {
    pending = pending ? `${pending} ${clause}` : clause;
    if (writtenNumbers(clause, foreign).length) { out.push(pending); pending = ''; }
  }
  if (pending && out.length) out[out.length - 1] += ` ${pending}`;
  return out;
}

function checkPart(claim: string, part: Side, style: NumberStyle, claimNums: readonly WrittenNumber[], lines: readonly AllowedLine[], lineSide: ReturnType<typeof lineReader>): ClaimCheck {
  const scored = lines.map(l => {
    const side = lineSide(l);
    const foreign = readsForeign(style, side.style) || readsForeign(side.style, style);
    const claimWords = part.words(foreign), lineWords = side.words(foreign);
    const lineNums = side.numbers(readsForeign(side.style, style));
    const pairs = claimNums.flatMap(c => lineNums.map(n => ({ c, n, is: compareNumbers(c, style, n, side.style) })));
    const shares = pairs.some(p => p.is === 'same');
    return { l, style: side.style, need: Math.min(2, claimWords.size), overlap: [...claimWords].filter(w => lineWords.has(w)).length,
      shares, unclear: shares ? undefined : pairs.find(p => p.is === 'unclear'), numbered: lineNums.length > 0 };
  });
  type Scored = typeof scored[number];
  const newestFirst = (a: Scored, b: Scored) => b.l.date.localeCompare(a.l.date) || b.overlap - a.overlap;
  const closest = (list: Scored[]) => list.filter(s => s.overlap >= 1).sort((a, b) => b.overlap - a.overlap || b.l.date.localeCompare(a.l.date))[0];
  const support = closest(scored.filter(s => s.shares)), doubt = closest(scored.filter(s => s.unclear));
  const related = scored.filter(s => s.need > 0 && !s.shares && !s.unclear && s.numbered && s.overlap >= s.need).sort(newestFirst);
  const later = (s: Scored, than: Scored) => s.l.date > than.l.date && s.overlap >= than.overlap;
  const best = support && !(doubt && later(doubt, support)) ? support : doubt;
  if (best) {
    const newer = related.filter(s => later(s, best)).slice(0, MAX_CONFLICTS).map(s => s.l);
    if (newer.length) return { claim, status: 'conflicts', ...(best.shares ? { cited: best.l } : {}), conflicting: newer };
    if (best.shares) return { claim, status: 'supported', cited: best.l };
    const { c, n } = best.unclear!;
    const drafted = readings(c, style, best.style), allowed = readings(n, best.style, style);
    return { claim, status: 'not_found', unclear: { ...(drafted.length > 1 ? { number: c.text, readings: drafted } : { number: n.text, readings: allowed }), line: best.l } };
  }
  if (related.length) return { claim, status: 'conflicts', conflicting: related.slice(0, MAX_CONFLICTS).map(s => s.l) };
  return { claim, status: 'not_found' };
}
