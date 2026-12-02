/**
 * The A5 ranker from the Step 1 offline eval: BM25F over name,
 * description, triggers, routing rows and the first 4 KB of the body, with
 * the variant's frozen constants (index-format.ts VARIANT_PARAMS). Scores
 * are summed in the prototype's order (query terms in first-occurrence
 * order, fields in FIELDS order), ranked by score over the summed idf of the
 * matched terms, ties broken by name then id, so a ranking equals the
 * prototype's on the same records.
 *
 * The ranker has no score threshold: no_skill is set only for a known
 * acknowledgement (ack) or when none of the turn's terms is in the index
 * (no_match). resolve.ts's top_gate, on by default, empties a block whose
 * best skill scores below it over maxIdf.
 */
import { FIELDS, type IndexReader } from './index-format.ts';
import { queryTerms } from './tokenize.ts';

/** Per-field b multipliers (name, description, triggers, routing, body): list-like trigger/routing fields normalize gently so large multi-workflow hubs are not crushed. */
const FIELD_B_SCALE = [1.0, 0.75, 0.4, 0.4, 0.85] as const;

export interface Ranked { doc: number; score: number; norm: number }
export interface RankResult {
  ranked: Ranked[];
  /** Summed idf of the query terms found in the index (0 = no_match). */
  idfSum: number;
  /** Docs with a name-field match, the candidates for an explicit mention. */
  nameHits: Set<number>;
  matchedFields(doc: number): { fields: Record<string, string[]>; strong: boolean };
}

const ACKS = new Set([
  'ok', 'okay', 'k', 'kk', 'thanks', 'thank you', 'thx', 'ty', 'tysm', 'yes', 'yep', 'yeah', 'yup', 'no', 'nope', 'sure', 'great', 'cool', 'nice',
  'got it', 'sounds good', 'lgtm', 'perfect', 'done', 'awesome', 'ok thanks', 'okay thanks', 'thanks a lot', 'thank you so much', 'np', 'no problem',
  'merci', 'merci beaucoup', 'oui', 'gracias', 'sí', 'si', 'vale', 'danke', 'danke schön', 'ja', 'obrigado', 'obrigada', 'grazie',
  '好的', '好', '谢谢', '嗯', '行', 'ありがとう', 'ありがとうございます', 'はい', '了解', '네', '감사합니다', '고마워', '좋아요', 'спасибо', 'да', 'ок', 'хорошо',
]);

/** A whole-message acknowledgement from the small multilingual list (emoji-only counts too). */
export function isAcknowledgement(message: string): boolean {
  const raw = message.normalize('NFKC').toLowerCase().trim();
  if (!raw) return false;
  const words = raw.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!words) return /\p{Extended_Pictographic}/u.test(raw);
  return ACKS.has(words);
}

/**
 * True when the turn names the skill itself: its id, a hyphenated name, or a
 * one-word name written as $name, @name, a leading /name (a slash command,
 * not a path such as "look at /reports") or next to the word "skill".
 */
export function mentionsSkillNormalized(text: string, id: string, name: string): boolean {
  const isWordCp = (cp: number | undefined) => cp !== undefined && /[\p{L}\p{N}_-]/u.test(String.fromCodePoint(cp));
  const isAlphaNumCp = (cp: number | undefined) => cp !== undefined && /[\p{L}\p{N}]/u.test(String.fromCodePoint(cp));
  const isDelim = (c: string | undefined) => c !== undefined && (c === ':' || c === "'" || c === '"' || c === '`' || /\s/.test(c));
  const prevCpLen = (end: number) => (end >= 2 && text.charCodeAt(end - 1) >= 0xdc00 && text.charCodeAt(end - 1) <= 0xdfff && text.charCodeAt(end - 2) >= 0xd800 && text.charCodeAt(end - 2) <= 0xdbff ? 2 : 1);
  const cpBefore = (idx: number): number | undefined => (idx > 0 ? text.codePointAt(idx - prevCpLen(idx)) : undefined);
  const cpAt = (idx: number): number | undefined => (idx < text.length ? text.codePointAt(idx) : undefined);
  const isLeadingSlash = (idx: number): boolean => {
    if (text[idx - 1] !== '/') return false;
    for (let i = idx - 2; i >= 0; i--) if (!/\s/.test(text[i]!)) return false;
    return true;
  };
  const adjacentPreWord = (at: number): string => {
    let end = at;
    while (end > 0 && isDelim(text[end - 1])) end--;
    let start = end;
    while (start > 0) {
      const len = prevCpLen(start);
      if (!isAlphaNumCp(text.codePointAt(start - len))) break;
      start -= len;
    }
    return start < end ? text.slice(start, end) : '';
  };
  const adjacentPostWord = (from: number): string => {
    let start = from;
    while (start < text.length && isDelim(text[start])) start++;
    let end = start;
    while (end < text.length) {
      const cp = text.codePointAt(end);
      if (!isAlphaNumCp(cp)) break;
      end += cp! > 0xffff ? 2 : 1;
    }
    return end > start ? text.slice(start, end) : '';
  };
  for (const form of new Set([id.normalize('NFKC').toLowerCase(), name.normalize('NFKC').toLowerCase()])) {
    if (form.length < 2) continue;
    const compound = /[-_:]/.test(form);
    for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + 1)) {
      const before = text[at - 1];
      const after = text[at + form.length];
      if (isWordCp(cpBefore(at)) || isWordCp(cpAt(at + form.length))) continue;
      if (((before === '.' || before === ':') && isWordCp(cpBefore(at - 1))) || ((after === '.' || after === ':') && isWordCp(cpAt(at + form.length + 1)))) continue;
      if (compound || before === '$' || before === '@' || isLeadingSlash(at)) return true;
      const pre = adjacentPreWord(at);
      if (pre === 'skill' || pre === 'skills') return true;
      const post = adjacentPostWord(at + form.length);
      if (post === 'skill' || post === 'skills') return true;
    }
  }
  return false;
}

export function mentionsSkill(message: string, id: string, name: string): boolean {
  return mentionsSkillNormalized(message.normalize('NFKC').toLowerCase(), id, name);
}

const MAX_SELECTOR_CANDIDATES = 64;
const isAdjGap = (gap: string): boolean => gap.length > 0 && /^[\s:'"`]+$/.test(gap);
/** Extract candidate skill selector tokens from a pre-normalized lowercased message for O(log V) exact-name lookup. */
export function extractSelectorCandidates(text: string): string[] {
  const sigil: string[] = [];
  const sigilSeen = new Set<string>();
  const adj: string[] = [];
  const adjSeen = new Set<string>();
  const compound: string[] = [];
  const compoundSeen = new Set<string>();
  const clean = (raw: string | undefined): { tok: string; trimmed: number } => {
    if (!raw) return { tok: '', trimmed: 0 };
    let end = raw.length;
    while (end > 0 && (raw[end - 1] === ':' || raw[end - 1] === '.')) end--;
    return { tok: end === raw.length ? raw : raw.slice(0, end), trimmed: raw.length - end };
  };
  const push = (list: string[], seen: Set<string>, tok: string) => {
    if (tok.length < 2 || seen.has(tok) || list.length >= MAX_SELECTOR_CANDIDATES) return;
    seen.add(tok);
    list.push(tok);
  };
  const lead = /^\s*\/([\p{L}\p{N}_-][\p{L}\p{N}_:.-]*)/u.exec(text);
  if (lead) push(sigil, sigilSeen, clean(lead[1]).tok);
  let prev = '';
  let prevEnd = -1;
  let prevWasSkill = false;
  for (const m of text.matchAll(/[\p{L}\p{N}_-][\p{L}\p{N}_:.-]*/gu)) {
    const { tok, trimmed } = clean(m[0]);
    if (!tok) continue;
    const start = m.index;
    const end = start + m[0].length - trimmed;
    const before = start > 0 ? text[start - 1] : undefined;
    if (before === '$' || before === '@') push(sigil, sigilSeen, tok);
    if (/[-_:]/.test(tok)) push(compound, compoundSeen, tok);
    if (prevEnd >= 0 && isAdjGap(text.slice(prevEnd, start))) {
      if (prevWasSkill) push(adj, adjSeen, tok);
      if (/^skills?(?:$|[-_:])/.test(tok) && prev) push(adj, adjSeen, prev);
    }
    prev = tok;
    prevEnd = end;
    const tail = tok.length > 7 ? tok.slice(-7) : tok;
    prevWasSkill = /(?:^|[-_:])skills?$/.test(tail);
  }
  const out: string[] = [];
  const outSeen = new Set<string>();
  for (const list of [sigil, adj, compound]) {
    for (const tok of list) {
      if (out.length >= MAX_SELECTOR_CANDIDATES) return out;
      if (!outSeen.has(tok)) { outSeen.add(tok); out.push(tok); }
    }
  }
  return out;
}

/** The idf of a term only one of n skills holds: the most one query word can weigh in a catalog of n, so a score over it reads the same at any catalog size. */
export const maxIdf = (n: number) => Math.log(1 + (n - 0.5) / 1.5);

const byName = (ix: IndexReader) => (a: Ranked, b: Ranked) => {
  const ma = ix.meta(a.doc);
  const mb = ix.meta(b.doc);
  return ma.name < mb.name ? -1 : ma.name > mb.name ? 1 : ma.id < mb.id ? -1 : ma.id > mb.id ? 1 : 0;
};

/** Rank every skill in one index against a message. `check` is called between posting batches (the deadline). */
export function rankIndex(ix: IndexReader, message: string, check: () => void = () => {}): RankResult {
  const p = ix.header.ranker.params;
  const w = FIELDS.map(f => p.w[f]);
  const bf = FIELD_B_SCALE.map(s => p.b * s);
  const scores = new Float64Array(ix.n);
  const nameHits = new Set<number>();
  const seenTerms: { term: string; docs: Uint32Array; tfs: Uint16Array }[] = [];
  let idfSum = 0;
  for (const { term: q, weight: qw, direct } of queryTerms(message)) {
    const ti = ix.termIndex(q);
    if (ti < 0) continue;
    const df = ix.df(ti);
    const idf = Math.log(1 + (ix.n - df + 0.5) / (df + 0.5));
    idfSum += qw * idf;
    const { docs, tfs } = ix.postings(ti);
    seenTerms.push({ term: q, docs, tfs });
    for (let k = 0; k < docs.length; k++) {
      if ((k & 4095) === 4095) check();
      const doc = docs[k]!;
      let t = 0;
      for (let f = 0; f < 5; f++) {
        const tf = tfs[k * 5 + f]!;
        if (!tf) continue;
        const ratio = ix.lens[doc * 5 + f]! / ix.avg[f]!;
        const dampRatio = ratio > 1 ? 1 + Math.log(ratio) : ratio;
        t += (w[f]! * tf) / (1 - bf[f]! + bf[f]! * dampRatio);
      }
      scores[doc] += (qw * idf * t) / (p.k1 + t);
      if (direct && tfs[k * 5]! > 0) nameHits.add(doc);
    }
    check();
  }
  const ranked: Ranked[] = [];
  if (idfSum > 0) for (let d = 0; d < ix.n; d++) { const norm = scores[d]! / idfSum; if (norm > 0) ranked.push({ doc: d, score: scores[d]!, norm }); }
  const tie = byName(ix);
  ranked.sort((a, b) => b.norm - a.norm || tie(a, b));
  return {
    ranked, idfSum, nameHits,
    matchedFields(doc: number) {
      const fields: Record<string, string[]> = {};
      for (const { term, docs, tfs } of seenTerms) {
        let lo = 0;
        let hi = docs.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          if (docs[mid] === doc) {
            FIELDS.forEach((f, fi) => { if (tfs[mid * 5 + fi]! > 0) (fields[f] ??= []).push(term); });
            break;
          }
          if (docs[mid]! < doc) lo = mid + 1; else hi = mid - 1;
        }
      }
      return { fields, strong: Boolean(fields.name || fields.triggers || fields.routing) };
    },
  };
}

/** "name: brief; description: meet, note" (up to 4 terms per field). */
export function reasonText(fields: Record<string, string[]>): string {
  return FIELDS.filter(f => fields[f]?.length).map(f => `${f}: ${fields[f]!.slice(0, 4).join(', ')}`).join('; ');
}
