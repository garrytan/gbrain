/** Whether a page still has the text a fact was extracted from. */

const WORD = /\d+(?:[.,:/-]\d+)*|\p{L}[\p{L}\p{M}]*/gu;
const COMMON = new Set(['the', 'and', 'for', 'was', 'were', 'with', 'that', 'this', 'from', 'has', 'have', 'had', 'are', 'its', 'his', 'her', 'their', 'not', 'but', 'you', 'who']);
const words = (text: string) => new Set((text.normalize('NFKC').toLowerCase().match(WORD) ?? [])
  .map(word => /^\d/.test(word) ? word.replace(/,(?=\d{3}(?:\D|$))/g, '') : word).filter(word => /^\d/.test(word) || word.length > 2 && !COMMON.has(word)));

/** The start of a chat message as connector pages write it: `**Speaker** (YYYY-MM-DD H:MM AM):`. */
const MESSAGE = String.raw`\*\*[^\n]+?\*\* \(\d{4}-\d\d-\d\d [^)\n]*\):`;
const MESSAGES = new RegExp(`^(?=${MESSAGE})`, 'gm');
/** Text without its layout: no quote or list marks, emphasis or link targets. A checkbox, a strike and a sign are text. An item, a heading, a table row and a chat message become blocks of their own. */
const unmarked = (text: string) => text.replace(/\r\n?/g, '\n').replace(MESSAGES, '\n').replace(/^[ \t]*(?:>[ \t]?)+/gm, '')
  .replace(/^[ \t]*(?:(?:[-*+]|\d{1,3}[.)])[ \t]+)+|^(?=[ \t]*\|)/gm, '\n').replace(/^[ \t]*#{1,6}[ \t]+(.*)$/gm, '\n$1\n')
  .replace(/\[\[([^[\]|\n]*)(?:\|([^[\]\n]*))?\]\]/g, (_, slug: string, shown?: string) => shown ?? slug.split('#')[0]!.split('/').pop()!.replace(/-/g, ' '))
  .replace(/\[([^[\]]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
  .replace(/(?<![\p{L}\p{N}*_`])[*_`]+(?=[^\s*_`])|(?<=[^\s*_`])[*_`]+(?![\p{L}\p{N}*_`])/gu, '');
/** An item often has no full stop where the same words in a paragraph do; a question mark changes the statement. */
const unended = (line: string) => line.replace(/(?<![.,;:])[.,;:]+$/, '');
/** The sentences of `text`, each joined over its line breaks (`whole`), and as its separate lines (`lines`): a list of values without full stops is one sentence too. */
const sentences = (text: string) => unmarked(text).split(/\n[ \t]*\n/).flatMap(block => block.split(/(?<=[.!?])\s+/)).map(sentence => {
  const lines = sentence.split('\n').map(line => line.replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean);
  return { whole: unended(lines.join(' ')), lines: lines.map(unended) };
}).filter(sentence => sentence.whole);

const STARTS = new RegExp(String.raw`^(?:${MESSAGE}|[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,3}[.)])[ \t]|#{1,6}[ \t]|\|))`);
const ENDS = /[.!?][ \t\r]*$|^[ \t]*(?:>[ \t]?)*[ \t]*(?:#{1,6}[ \t].*)?$/;
/**
 * Where the sentence with the line at `line` begins, so that a fact ended for a change in that line is read again from
 * its whole sentence. It is `line` itself when the sentence begins more than `limit` characters before.
 */
export function sentenceStart(text: string, line: number, limit: number): number {
  let start = line;
  while (start > 0 && line - start <= limit) {
    const from = start < 2 ? 0 : text.lastIndexOf('\n', start - 2) + 1, end = text.indexOf('\n', start);
    if (STARTS.test(text.slice(start, end < 0 ? text.length : end)) || ENDS.test(text.slice(from, start - 1))) return start;
    start = from;
  }
  return line - start <= limit ? start : line;
}

const NUMBER = /^\d/, DATE = /^(?:19|20)\d\d(?:-\d\d){0,2}$/;

/**
 * True when `before` states `fact` and `after` no longer does: none of the sentences closest to it is left. A sentence is
 * left when `after` has it, however it is wrapped, listed, emphasized or linked, or has those of its lines that hold the
 * fact's words. A number that went away elsewhere on the page says nothing: "2 open tickets" is no source of "$2 million".
 * A fact `before` does not state (a number of it is missing there, or no sentence has half its words) came from an older
 * text or is worded too differently to place; it is left alone.
 */
export function factTextGone(fact: string, before: string, after: string): boolean {
  const claim = [...words(fact)].filter(word => !DATE.test(word)), had = words(before);
  if (claim.some(word => NUMBER.test(word) && !had.has(word))) return false;
  const held = (text: string) => { const own = words(text); return claim.filter(word => own.has(word)).length; };
  let best = 0, closest: ReturnType<typeof sentences> = [];
  for (const sentence of sentences(before)) {
    const score = held(sentence.whole);
    if (score > best) { best = score; closest = [sentence]; } else if (score && score === best) closest.push(sentence);
  }
  if (!best || best * 2 < claim.length) return false;
  const left = new Set(sentences(after).flatMap(({ whole, lines }) => [whole, ...lines]));
  return !closest.some(({ whole, lines }) => left.has(whole) || held(lines.filter(line => left.has(line)).join('\n')) === best);
}
