/**
 * Which passages of a matching page answer the question.
 *
 * Search ranks a page by one chunk of about 3,000 characters, the one whose
 * whole text is nearest to the question. The line that answers often stands in
 * another chunk, behind an unrelated subject, and was never shown. Here the
 * page is cut into paragraphs and each is scored by the question's words it
 * holds, a word counting more the fewer paragraphs of the page have it. That
 * weight is why there is no list of words to ignore: "the" is in every
 * paragraph and counts for nothing, in any language.
 *
 * Pure: it sees only text the caller was allowed to read
 * (`showMatchingPassages`, evidence-delivery.ts).
 */
import { hasCJK } from '../cjk.ts';

/** A longer paragraph is several passages. */
const PASSAGE_MAX_CHARS = 500;
/** A paragraph this short that ends in a colon, or a heading, belongs to the one after it. */
const LEAD_MAX_CHARS = 160;
/** Words are compared by their first letters, so "rate" finds "rates" and "launch" finds "launched". */
const WORD_LETTERS = 6;
/** How far a long passage is marked down against a short one with the same words. */
const LENGTH_WEIGHT = 0.2;
const SHORT_PASSAGE_CHARS = 200;
/** Being in the chunk search ranked the page by (nearest in meaning) counts as much as the words again. */
const RANKED_WEIGHT = 1;
/** An answer under a heading or in a reply need not repeat its subject: a passage gets this share of the best score around it. */
const SECTION_WEIGHT = 0.3;
/** Below this share of the question's words (by weight) no passage stands out, and the ranked chunk is the better guess. */
const CLEAR_MATCH = 0.1;
/** What the first results show of the ranked chunk then: all of it. */
const UNCLEAR_RESULTS = 3;
const UNCLEAR_CHARS = 4_000;

/**
 * What an answer shows of its pages: characters by rank (past the end the last one holds), the share of the best
 * passage's score another one needs, how many results also keep the whole chunk they were ranked by, and up to what
 * length the first conversation comes whole.
 */
export interface PassageSizes { chars: readonly number[]; share: number; withRanked: number; chat: number }
/** `recall` is asked for a fact: short. `search` and `query` have room for more around it. */
export const RECALL_PASSAGES: PassageSizes = { chars: [3_000, 1_200, 1_000, 400], share: 0.35, withRanked: 0, chat: 6_000 };
export const SEARCH_PASSAGES: PassageSizes = { chars: [2_500, 2_500, 2_000, 700], share: 0.15, withRanked: 1, chat: 12_000 };

export interface PassagePiece { text: string; run: number; heading: number; speaker: string | null }

export interface PassageChoice {
  /** Indexes of the pieces to show. */
  shown: Set<number>;
  /** Passages that match about as well as a shown one and were left out for size. */
  more: number;
}

export interface PassageRoom { clear: number; unclear: number; share: number; ranked?: boolean }

/** The room of the result at `rank`; `maxChars` is the caller's own limit. */
export function passageRoom(sizes: PassageSizes, rank: number, maxChars = Number.POSITIVE_INFINITY): PassageRoom {
  const clear = Math.min(maxChars, sizes.chars[Math.min(rank, sizes.chars.length - 1)]!);
  return { clear, unclear: rank < UNCLEAR_RESULTS ? Math.min(maxChars, Math.max(clear, UNCLEAR_CHARS)) : clear, share: sizes.share, ranked: rank < sizes.withRanked };
}

/** The words of a text as they are compared: no case, no accents, the first letters; pairs of characters where words are not spaced. */
export function comparedWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const [word] of text.normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFKC').toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!hasCJK(word)) { out.add(word.slice(0, WORD_LETTERS)); continue; }
    const chars = [...word];
    if (chars.length === 1) out.add(word);
    for (let i = 1; i < chars.length; i++) out.add(chars[i - 1]! + chars[i]!);
  }
  return out;
}

interface Passage { pieces: number[]; text: string; chars: number; opens: boolean }

/** Paragraphs, long ones cut between pieces, a heading or an introducing line kept with what follows it. */
function passagesOf(pieces: readonly PassagePiece[]): Passage[] {
  const out: Passage[] = [];
  let cur: number[] = [];
  let chars = 0;
  let lead = false;
  const close = () => {
    if (cur.length > 0) {
      const text = cur.map(i => pieces[i]!.text).join('');
      if (text.trim()) out.push({ pieces: cur, text, chars: text.length, opens: cur.some(i => pieces[i]!.heading > 0 || pieces[i]!.speaker !== null) });
    }
    cur = [];
    chars = 0;
    lead = false;
  };
  pieces.forEach((p, i) => {
    if (cur.length > 0 && pieces[cur[0]!]!.run !== p.run) close();
    if (p.text.trim() === '') {
      if (cur.length === 0) return;
      const body = cur.map(k => pieces[k]!.text).join('').trim();
      lead = body.length <= LEAD_MAX_CHARS && (pieces[cur[cur.length - 1]!]!.heading > 0 || /[:：]\**$/.test(body));
      if (lead) { cur.push(i); chars += p.text.length; } else close();
      return;
    }
    if (chars > 0 && !lead && chars + p.text.length > PASSAGE_MAX_CHARS) close();
    cur.push(i);
    chars += p.text.length;
    lead = false;
  });
  close();
  return out;
}

/** For each passage the best of `scores` in its section: from a heading or a speaker's turn to the next. */
function bestInSection(passages: readonly Passage[], scores: readonly number[]): number[] {
  const best: number[] = [];
  let section = 0;
  const of = passages.map((p, i) => (p.opens ? (section = i) : section));
  of.forEach((at, i) => { best[at] = Math.max(best[at] ?? 0, scores[i]!); });
  return of.map(at => best[at]!);
}

/** Two shown passages with only an empty line between them read on without an omission mark. */
function joinNeighbors(pieces: readonly PassagePiece[], shown: Set<number>): void {
  const at = [...shown].sort((a, b) => a - b);
  for (let k = 1; k < at.length; k++) {
    const between = Array.from({ length: at[k]! - at[k - 1]! - 1 }, (_, i) => at[k - 1]! + 1 + i);
    if (between.every(i => pieces[i]!.text.trim() === '')) for (const i of between) shown.add(i);
  }
}

/**
 * The passages of one page to show for `query`, within `room` (the best one always, and a page that fits it whole). `ranked` holds the pieces of
 * the chunk the page was found by: they count for more, and they are what is shown when no passage stands out by its words.
 */
export function choosePassages(pieces: readonly PassagePiece[], query: string, ranked: ReadonlySet<number>, room: PassageRoom): PassageChoice {
  if (pieces.reduce((n, p) => n + p.text.length, 0) <= room.clear) return { shown: new Set(pieces.keys()), more: 0 };
  const passages = passagesOf(pieces);
  const words = passages.map(p => comparedWords(p.text));
  const weights = new Map<string, number>();
  let total = 0;
  for (const word of comparedWords(query)) {
    const having = words.reduce((n, set) => n + (set.has(word) ? 1 : 0), 0);
    const weight = Math.log(1 + (passages.length - having + 0.5) / (having + 0.5));
    weights.set(word, having > 0 ? weight : 0);
    total += weight;
  }
  const average = Math.max(SHORT_PASSAGE_CHARS, passages.reduce((n, p) => n + p.chars, 0) / Math.max(1, passages.length));
  const inRanked = passages.map(p => p.pieces.some(i => ranked.has(i)));
  const held = words.map(set => { let n = 0; for (const [word, weight] of weights) if (set.has(word)) n += weight; return n; });
  const own = held.map((n, i) => n / (1 - LENGTH_WEIGHT + LENGTH_WEIGHT * Math.max(SHORT_PASSAGE_CHARS, passages[i]!.chars) / average));
  const around = bestInSection(passages, own);
  const score = own.map((n, i) => (n + SECTION_WEIGHT * around[i]!) * (inRanked[i] ? 1 + RANKED_WEIGHT : 1));
  const best = Math.max(0, ...score);
  const clear = best > 0 && Math.max(...held) >= total * CLEAR_MATCH;
  const order = passages.map((_, i) => i).sort((a, b) => score[b]! - score[a]! || a - b);
  const wanted = order.filter(i => score[i]! >= best * room.share && best > 0);
  const queue = clear ? wanted : [...wanted.slice(0, 1), ...passages.map((_, i) => i).filter(i => inRanked[i] && i !== wanted[0])];
  const maxChars = clear ? room.clear : room.unclear;
  const shown = new Set<number>(room.ranked ? ranked : []);
  let used = 0;
  let more = 0;
  for (const i of queue) {
    const { pieces: own, chars } = passages[i]!;
    if (own.every(k => shown.has(k))) continue;
    if (used > 0 && used + chars > maxChars) { if (wanted.includes(i)) more++; continue; }
    for (const k of own) shown.add(k);
    used += chars;
  }
  joinNeighbors(pieces, shown);
  return { shown, more };
}

/** The passage of a delivered text that matches `query` best, for a one-line preview; the text itself when it is one passage. */
export function bestPassage(text: string, query: string): string {
  const pieces = text.split(/(?<=\n)/).map(line => ({ text: line, run: 0, heading: 0, speaker: null }));
  const { shown } = choosePassages(pieces, query, new Set(), { clear: 1, unclear: 1, share: 1 });
  return shown.size === 0 ? text : [...shown].sort((a, b) => a - b).map(i => pieces[i]!.text).join('').trimEnd();
}
