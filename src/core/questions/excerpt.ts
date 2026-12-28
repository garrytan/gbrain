/**
 * What a refresh reads of one page (#13516). A page that fits the budget is read whole. Of a longer page the refresh
 * reads the sentences and list items that bear on the question, wherever they stand, and always the passage that
 * disagrees with the current answer: reading only the opening left a correction further down out of the prompt, and the
 * old answer was published again as fresh. A part of the budget stays for the opening, where a page says what it is about,
 * often without a word of the question. Each excerpt stays under its own paragraph, so a citation still names one.
 */
import { mentionsValue, paragraphHeadingStacks, type Paragraph } from '../paragraphs.ts';
import { FACT_MATCH_STOPWORDS } from '../search/saved-facts-match.ts';

/** A longer sentence or table row is cut into parts of this size, so one of them can be read without the rest. */
const PIECE_CHARS = 400;
/** The part of the budget kept for the opening, and as much for what the current answer rests on. */
const KEPT_SHARE = 1 / 3;
const PIECE_BREAK = /(?<=[.!?])\s+|(?<=[。！？])|\s+(?=(?:[-*•+]|\d{1,3}[.)])\s)/u;
const SHORT_STOPWORDS = new Set(['an', 'as', 'at', 'be', 'by', 'do', 'he', 'if', 'in', 'is', 'it', 'me', 'my', 'no', 'of', 'on', 'or', 'so', 'to', 'up', 'us', 'we']);
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;

export interface MustRead { paragraph_id: string; value: string; quote: string }
export interface ExcerptWants {
  question: string;
  limit: number;
  /** Passages that disagree with the current answer: read even past the limit. */
  must: readonly MustRead[];
  /** Sentences of the current answer that cite this page: the piece each rests on is read again, or the answer could fall back to an older one. */
  answer?: readonly string[];
  /** Passages search matched for the question, by meaning as well as by word. */
  hits: readonly string[];
  /** Set for a page that copies a published answer: only its correcting passages are read, and none that repeats the answer. */
  repeats?: (text: string) => boolean;
}
export interface ParagraphExcerpt { paragraph: Paragraph; text: string; disagrees: boolean }

/** Words without their ending, and letter pairs for scripts written without spaces. */
export function excerptTerms(text: string): Set<string> {
  const lower = text.toLowerCase();
  const terms = new Set<string>();
  for (const [run] of lower.matchAll(UNSPACED)) for (let i = 0; i < Math.max(1, run.length - 1); i++) terms.add(run.slice(i, i + 2));
  for (const [word] of lower.replace(UNSPACED, ' ').matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)) {
    if (word.length >= 2 && !FACT_MATCH_STOPWORDS.has(word) && !SHORT_STOPWORDS.has(word)) terms.add(word.length > 4 ? word.replace(/(?:ing|ed|es|s|e)$/, '') : word);
  }
  return terms;
}

function pieces(text: string): string[] {
  return text.split(PIECE_BREAK).filter(p => p.trim()).flatMap(p => (p.length <= PIECE_CHARS ? [p] : p.match(new RegExp(`[^]{1,${PIECE_CHARS}}(?:\\s|$)|[^]{1,${PIECE_CHARS}}`, 'gu')) ?? [p])).map(p => p.trim());
}

const shared = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => [...a].filter(t => b.has(t)).length;

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

export function excerptPage(paragraphs: readonly Paragraph[], wants: ExcerptWants): ParagraphExcerpt[] {
  const must = (p: Paragraph) => wants.must.filter(m => m.paragraph_id === p.id);
  if (!wants.repeats && paragraphs.reduce((n, p) => n + p.text.length, 0) <= wants.limit) return paragraphs.map(p => ({ paragraph: p, text: p.text, disagrees: must(p).length > 0 }));

  const all = paragraphs.flatMap(p => {
    const headings = excerptTerms(paragraphHeadingStacks(p).flat().join(' '));
    return pieces(p.text).map((text, at, of) => ({ paragraph: p, text, at, last: at === of.length - 1, own: excerptTerms(text), headings, must: false }));
  });
  for (const p of paragraphs) for (const m of must(p)) {
    const quote = excerptTerms(m.quote);
    const said = oneLine(m.quote).replace(/…$/, '').trim();
    const isQuote = (text: string) => text.includes(said) || said.includes(text);
    const fit = (piece: { text: string; own: Set<string> }) => (mentionsValue(piece.text, m.value) ? (isQuote(oneLine(piece.text)) ? 10_000 : 1_000) : 0) + shared(quote, piece.own);
    const best = all.filter(piece => piece.paragraph === p).sort((a, b) => fit(b) - fit(a))[0];
    if (best) best.must = true;
  }
  const hits = wants.hits.map(h => h.replace(/\s+/g, ' '));
  const weighed = (text: string) => [...excerptTerms(text)].map(term => {
    const holding = all.filter(piece => piece.own.has(term)).length;
    return { term, weight: Math.log(1 + all.length / Math.max(1, holding)) };
  });
  const asked = weighed(wants.question);
  // A page that shares no word with the question gives its opening, and its last line, where notes are added.
  const score = (piece: typeof all[number], i: number) => asked.reduce((n, a) => n + (piece.own.has(a.term) ? a.weight : piece.headings.has(a.term) ? a.weight / 2 : 0), 0)
    + (hits.some(h => h.includes(piece.text)) ? 0.5 : 0) + (i === 0 || i === all.length - 1 ? 0.01 : 0);
  const ranked = all.map((piece, i) => ({ piece, i, score: score(piece, i) })).sort((a, b) => b.score - a.score || a.i - b.i);
  const share = wants.limit * KEPT_SHARE;
  const opening: typeof all = [];
  for (let i = 0, size = 0; i < all.length && (size += all[i]!.text.length + 1) <= share; i++) opening.push(all[i]!);
  const rests: typeof all = [];
  let restsSize = 0;
  for (const sentence of wants.answer ?? []) {
    const terms = weighed(sentence);
    const fit = (piece: typeof all[number]) => terms.reduce((n, t) => n + (piece.own.has(t.term) ? t.weight : 0), 0);
    const best = all.reduce((a, b) => (fit(b) > fit(a) ? b : a));
    if (fit(best) === 0 || rests.includes(best) || restsSize + best.text.length > share) continue;
    rests.push(best);
    restsSize += best.text.length + 1;
  }
  const chosen = new Set<typeof all[number]>();
  let used = 0;
  for (const piece of [...all.filter(p => p.must), ...opening, ...rests, ...ranked.map(r => r.piece)]) {
    if (chosen.has(piece) || (wants.repeats && (!piece.must || wants.repeats(piece.text)))) continue;
    if (!piece.must && used + piece.text.length > wants.limit) continue;
    chosen.add(piece);
    used += piece.text.length + 1;
  }
  return paragraphs.flatMap(p => {
    const mine = all.filter(piece => piece.paragraph === p && chosen.has(piece));
    if (mine.length === 0) return [];
    const text = mine.map((piece, i) => `${piece.at > (i === 0 ? 0 : mine[i - 1]!.at + 1) ? '… ' : ''}${piece.text}`).join(' ');
    return [{ paragraph: p, text: `${text}${mine[mine.length - 1]!.last ? '' : ' …'}`, disagrees: mine.some(piece => piece.must) }];
  });
}
