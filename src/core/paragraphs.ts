/**
 * Paragraph-level Source citations and value-substitution claims (GST-4444, the zero-LLM part of SoMem).
 *
 * A paragraph is a blank-line separated block of a page body, with headings, HTML comments and gbrain-managed
 * blocks (the facts fence and its siblings) left out, so a fact-row rewrite never moves a paragraph. Its id is a
 * content hash (`p-<12 hex>`): the same text always has the same id on any engine, whatever the page around it
 * does, so `(page, paragraph id, event_ts)` is an immutable citation. An edit to the paragraph makes a new id; the
 * old id stops resolving, which is how a citation reads as changed.
 *
 * A text claim is the deterministic shape "<entity> ... <attribute words> <Value>" in one sentence that names the
 * entity: the value is a run of capitalized or numeric tokens, the attribute is up to three words in front of it
 * (the entity itself written `@`), plus the next word for a number ("@ has _ employees"). Two sentences about one
 * entity with the same attribute and different values disagree. No model call, no network.
 */
import { createHash } from 'node:crypto';
import { CHANGE_CUE } from './facts/slots.ts';
import { protectedRegions } from './fence-scan.ts';
import { PROTECTED_PAIRS } from './remote-body.ts';

export interface Paragraph { id: string; ordinal: number; line_start: number; line_end: number; text: string }

export interface TextClaim {
  /** The attribute words in front of the value, lowercase; `@` is the entity. */
  attribute: string;
  /** The value, lowercase. */
  value: string;
  /** The value as written. */
  display: string;
  /** The sentence it came from, cut to QUOTE_CHARS. */
  quote: string;
  /** The sentence says the value changed ("moved", "no longer", "became"). */
  change_cue: boolean;
}

export const QUOTE_CHARS = 240;

const FRONTMATTER = /^---\n[\s\S]*?\n---\n/;
const MANAGED_BEGIN = /^<!---?\s*gbrain:([\w-]+):begin\s*-->$/;
const MAX_CLAIM_CHARS = 8000;
const HEADING = /^\s{0,3}#{1,6}(\s|$)/;
const FENCE = /^\s{0,3}(```|~~~)/;
const blankOut = (s: string) => s.replace(/[^\n]/g, ' ');

export const normalizeParagraph = (text: string): string => text.replace(/\s+/g, ' ').trim();

export function paragraphId(text: string): string {
  return `p-${createHash('sha256').update(normalizeParagraph(text)).digest('hex').slice(0, 12)}`;
}

export const paragraphAnchor = (slug: string, id: string): string => `${slug}#${id}`;

/**
 * The body a reader may quote, line numbers kept: protected fences as remote reads hide them (an ambiguous tail hidden
 * whole), then HTML comments and other gbrain managed blocks blanked, an unclosed comment or block hiding the rest.
 * One forward pass, linear in the body.
 */
function quotableBody(body: string): string {
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  let text = '';
  let cursor = 0;
  for (const r of regions) { text += body.slice(cursor, r.start) + blankOut(body.slice(r.start, r.end)); cursor = r.end; }
  text += truncatedAt === -1 ? body.slice(cursor) : body.slice(cursor, truncatedAt);
  let out = '';
  for (let i = 0; ;) {
    const at = text.indexOf('<!--', i);
    if (at < 0) return out + text.slice(i);
    const close = text.indexOf('-->', at + 4);
    if (close < 0) return out + text.slice(i, at);
    const managed = MANAGED_BEGIN.exec(text.slice(at, close + 3));
    const endMark = managed ? text.indexOf(`gbrain:${managed[1]}:end`, close) : close;
    const end = endMark < 0 ? -1 : text.indexOf('-->', endMark);
    if (end < 0) return out + text.slice(i, at);
    out += text.slice(i, at) + blankOut(text.slice(at, end + 3));
    i = end + 3;
  }
}

/** The paragraphs of a page body, in order; a paragraph repeated verbatim keeps its first position. */
export function pageParagraphs(body: string): Paragraph[] {
  const lines = quotableBody((body ?? '').replace(/\r\n?/g, '\n').replace(FRONTMATTER, blankOut)).split('\n');
  const out: Paragraph[] = [];
  const seen = new Set<string>();
  let start = -1;
  let kept: string[] = [];
  let inCode = false;
  const flush = (end: number) => {
    const joined = normalizeParagraph(kept.join('\n'));
    if (start >= 0 && joined) {
      const id = paragraphId(joined);
      if (!seen.has(id)) { seen.add(id); out.push({ id, ordinal: out.length + 1, line_start: start + 1, line_end: end + 1, text: joined }); }
    }
    start = -1;
    kept = [];
  };
  lines.forEach((line, i) => {
    if (FENCE.test(line)) inCode = !inCode;
    if (!inCode && line.trim() === '') { flush(i - 1); return; }
    if (!inCode && HEADING.test(line)) { if (kept.length) flush(i - 1); return; }
    if (start < 0) start = i;
    kept.push(line);
  });
  flush(lines.length - 1);
  return out;
}

const STOP = new Set(('a an the is are was were be been being has have had do does did of in on at to for from by with and or nor as '
  + 'its it this that these those their his her he she they we i you our your my now also still then there here which who whom '
  + 'what when where why how will would can could should may might must not no so but if than into onto over under about after '
  + 'before since until all some any each every both either neither more most less very just only').split(' '));
const CALENDAR = new Set(('january february march april may june july august september october november december jan feb mar apr jun jul aug '
  + 'sep sept oct nov dec monday tuesday wednesday thursday friday saturday sunday').split(' '));
const TOKEN = /[\p{L}\p{N}](?:(?:[\p{L}\p{N}'’&.-]|(?<=\p{N}),(?=\p{N}))*[\p{L}\p{N}])?/gu;
const VALUE_BREAK = /[,()[\]:;]/;
const joinDigitGroups = (t: string) => t.replace(/(?<=\p{N}),(?=\p{N})/gu, '');
const SENTENCE_END = /(?<=[.!?;])\s+/;
const MAX_VALUE_TOKENS = 5;

function stripMarkdown(text: string): string {
  return text
    .replace(/\[\[([^\]|]{1,200})\|([^\]]{1,200})\]\]/g, '$2')
    .replace(/\[\[([^\]]{1,200})\]\]/g, '$1')
    .replace(/!?\[([^\]]{0,200})\]\([^)]{0,400}\)/g, '$1')
    .replace(/[*_`~>|]+/g, ' ');
}

const words = (s: string): string[] => [...s.toLowerCase().matchAll(TOKEN)].map(m => joinDigitGroups(m[0]));

/** The names an entity goes by: its title, its slug's last segment (also with spaces for dashes), and aliases. */
export function entityNames(slug: string, title?: string | null, aliases: unknown = []): string[] {
  const tail = slug.split('/').pop() ?? slug;
  const extra = Array.isArray(aliases) ? aliases.filter((a): a is string => typeof a === 'string') : [];
  return [...new Set([title ?? '', tail, tail.replace(/[-_]+/g, ' '), ...extra].map(n => n.trim()).filter(n => n.length >= 3))];
}

interface Tok { raw: string; lower: string; value: boolean; entity: boolean; breakAfter: boolean }

function tokens(sentence: string, nameSeqs: string[][]): Tok[] {
  const matches = [...sentence.matchAll(TOKEN)];
  const raw = matches.map(m => m[0]);
  const lower = raw.map(t => joinDigitGroups(t.toLowerCase()));
  const breakAfter = matches.map((m, i) => VALUE_BREAK.test(sentence.slice(m.index! + m[0].length, matches[i + 1]?.index ?? sentence.length)));
  const entity = new Array<boolean>(raw.length).fill(false);
  for (const seq of nameSeqs) {
    for (let i = 0; i + seq.length <= lower.length; i++) {
      if (seq.every((w, j) => lower[i + j] === w)) for (let j = 0; j < seq.length; j++) entity[i + j] = true;
    }
  }
  return raw.map((t, i) => {
    const valueLike = (/^\p{Lu}/u.test(t) || /\d/.test(t)) && !CALENDAR.has(lower[i]!) && !(i === 0 && STOP.has(lower[i]!));
    return { raw: t, lower: lower[i]!, value: valueLike && !entity[i], entity: entity[i]!, breakAfter: breakAfter[i]! };
  });
}

/** The text claims about one entity in a paragraph, a fact or an answer sentence (see the module comment). */
export function textClaims(text: string, names: readonly string[]): TextClaim[] {
  const nameSeqs = names.map(words).filter(s => s.length > 0);
  if (nameSeqs.length === 0) return [];
  const out: TextClaim[] = [];
  const seen = new Set<string>();
  for (const raw of stripMarkdown(text.slice(0, MAX_CLAIM_CHARS)).split(SENTENCE_END)) {
    const sentence = raw.trim();
    if (!sentence) continue;
    const toks = tokens(sentence, nameSeqs);
    const seq: Tok[] = [];
    for (const t of toks) if (!(t.entity && seq[seq.length - 1]?.entity)) seq.push(t.entity ? { ...t, lower: '@' } : t);
    if (!seq.some(t => t.entity)) continue;
    for (let k = 0; k < seq.length; k++) {
      if (!seq[k]!.value || seq[k - 1]?.value) continue;
      let end = k;
      while (end + 1 < seq.length && seq[end + 1]!.value && !seq[end]!.breakAfter) end++;
      if (end - k + 1 > MAX_VALUE_TOKENS) continue;
      const ctx: Tok[] = [];
      for (let j = k - 1; j >= 0 && j >= k - 5 && !seq[j]!.value; j--) {
        ctx.unshift(seq[j]!);
        const content = ctx.some(t => !t.entity && t.lower.length >= 3 && !STOP.has(t.lower));
        if (ctx.length >= 3 && content) break;
      }
      const span = seq.slice(k, end + 1);
      const numeric = span.every(t => /\d/.test(t.raw));
      const next = seq[end + 1];
      const right = numeric && next && !next.value && !next.entity && !STOP.has(next.lower) ? next.lower : null;
      const attrWords = [...ctx.map(t => t.lower), ...(right ? [right] : [])];
      if (ctx.length < 2 || !attrWords.some(w => w !== '@' && w.length >= 3 && !STOP.has(w))) continue;
      const attribute = ctx.map(t => t.lower).join(' ') + (right ? ` _ ${right}` : '');
      const value = span.map(t => t.lower).join(' ');
      const key = `${attribute}\u0000${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ attribute, value, display: span.map(t => t.raw).join(' '), quote: sentence.slice(0, QUOTE_CHARS), change_cue: CHANGE_CUE.test(sentence) });
    }
  }
  return out;
}

/** True when `text` names `value` as a word run (used to skip a claim the answer already states). */
export function mentionsValue(text: string, value: string): boolean {
  const hay = words(stripMarkdown(text)).join(' ');
  return ` ${hay} `.includes(` ${words(value).join(' ')} `);
}
