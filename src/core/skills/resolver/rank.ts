/**
 * BM25F-A5 v3 ranker: scores core skill fields (name, description, body)
 * separately from disjunctive per-phrase trigger/routing units and per-file
 * folded child reference docs, taking the best-matching candidate per skill.
 *
 * Per-phrase IDF coverage and multiple-testing / query-focus dampening on
 * large multi-workflow hubs prevent casual turns that graze 1-2 unrelated
 * words across hundreds of hoisted triggers or dozens of folded reference
 * docs from accumulating false-positive score, while specific multi-term
 * matches against any child workflow or leaf skill clear top_gate cleanly.
 *
 * The ranker has no score threshold: no_skill is set only for a known
 * acknowledgement (ack) or when none of the turn's terms is in the index
 * (no_match). resolve.ts's top_gate, on by default, empties a block whose
 * best skill scores below it over maxIdf.
 */
import { FIELDS, type IndexReader } from './index-format.ts';
import { queryTerms } from './tokenize.ts';

/** Per-field b multipliers for core fields (name, description, body) and child reference docs (description, body). */
const CORE_B_SCALE = [1.0, 0.75, 0.85] as const;
const PHRASE_COV_POW_MIN = 0.35;
const PHRASE_COV_POW_MAX = 1.5;
const PHRASE_COV_RAMP_START = 2;
const HUB_PHRASE_BASE = 16;
const HUB_PHRASE_FULL = 64;
const HUB_PHRASE_SPAN = Math.log(HUB_PHRASE_FULL / HUB_PHRASE_BASE);
const PHRASE_COV_RAMP_SPAN = Math.log(HUB_PHRASE_BASE / PHRASE_COV_RAMP_START);
const HUB_PHRASE_LAM1 = 1.0;
const HUB_PHRASE_LAM2 = 0.5;
const REF_CHILD_BASE = 4;
const REF_CHILD_FULL = 8;
const REF_CHILD_SPAN = Math.log(REF_CHILD_FULL / REF_CHILD_BASE);
const REF_CHILD_LAM1 = 1.0;
const REF_CHILD_LAM2 = 0.6;
const QUERY_FOCUS_BASE1 = 3;
const QUERY_FOCUS_POW1 = 1.0;
const QUERY_FOCUS_BASE2 = 4;
const QUERY_FOCUS_POW2 = 1.2;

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
  'ok', 'okay', 'k', 'kk', 'okie', 'okey', 'oki', 'thanks', 'thank you', 'thx', 'thnx', 'thanx', 'tnx', 'tks', 'tx', 'ty', 'tysm', 'tyvm',
  'yes', 'yep', 'yeah', 'yup', 'ya', 'yea', 'no', 'nope', 'nah', 'naw', 'sure', 'great', 'cool', 'nice', 'sweet', 'fine', 'good',
  'got it', 'gotcha', 'sounds good', 'sounds great', 'sounds fair', 'looks good', 'looks great', 'makes sense', 'fair enough', 'all good', 'all set',
  'lgtm', 'perfect', 'done', 'awesome', 'ok thanks', 'okay thanks', 'ok got it', 'got it thanks', 'thanks a lot', 'thanks so much', 'thanks a ton',
  'thank you so much', 'thank you very much', 'appreciate it', 'much appreciated', 'np', 'no problem', 'no prob', 'no worries', 'my bad',
  'lol', 'lmao', 'lmfao', 'haha', 'hahaha', 'hahahaha', 'hehe', 'heh', 'rofl', 'wow', 'woah', 'whoa', 'oof', 'yikes', 'meh', 'hmm', 'hm', 'mhm',
  'oh', 'ah', 'ahh', 'ohh', 'bet', 'true', 'fair', 'agreed', 'same', 'indeed', 'totally', 'definitely', 'absolutely', 'exactly', 'for sure', 'of course', 'ofc',
  'noted', 'roger', 'roger that', 'copy that', 'understood', 'ack', 'acknowledged', 'alright', 'aight', 'right on', 'good call', 'good stuff', 'nice one',
  'love it', 'love that', 'works for me', 'that works', 'fine by me', 'will do', 'i see', 'uh huh', 'not bad', 'sorry', 'cheers', 'gg',
  'nvm', 'never mind', 'nevermind', 'brb', 'gtg', 'ttyl', 'bye', 'goodbye', 'cya', 'see ya', 'see you', 'see you later', 'take care', 'gn', 'good night',
  'hi', 'hey', 'hello', 'hiya', 'howdy', 'yo', 'sup', 'hi there', 'hey there', 'hello there',
  'yw', 'youre welcome', 'you are welcome', 'im good', 'i am good', 'were good', 'we are good', 'we good',
  'thats great', 'thats cool', 'thats nice', 'thats awesome', 'thats fair', 'thats true', 'thats fine',
  'its fine', 'its good', 'its cool', 'its ok', 'its okay',
  'merci', 'merci beaucoup', 'oui', 'gracias', 'sí', 'si', 'vale', 'danke', 'danke schön', 'ja', 'obrigado', 'obrigada', 'grazie',
  '好的', '好', '谢谢', '嗯', '行', 'ありがとう', 'ありがとうございます', 'はい', '了解', '네', '감사합니다', '고마워', '좋아요', 'спасибо', 'да', 'ок', 'хорошо',
]);

const ELONGATED_ACK_RE = /^(?:(?:ha){2,}h?|(?:he){2,}h?|lo+l+|lm+a+o+|o+k+a*y*|ye+s+|ye+a+h*|ye+p+|no+p*e*|ni+c+e+|hm+|ah+|oh+|mh+m+|wo+w+|yo+|he+y+|hi+)$/;
const ACK_MAX_CHARS = 80;
const ACK_MAX_TOKENS = 5;
const ACK_MAX_UNITS = 3;

const isAckUnit = (u: string): boolean => ACKS.has(u) || ELONGATED_ACK_RE.test(u);

/** A whole-message acknowledgement or pure conversational reaction from the multilingual list (emoji-only counts too). Never matches slash commands, explicit skill selectors, or questions. */
export function isAcknowledgement(message: string): boolean {
  const raw = message.normalize('NFKC').toLowerCase().trim();
  if (!raw || raw.length > ACK_MAX_CHARS) return false;
  if (/^[/\$@]/.test(raw) || /(?:^|[^\p{L}\p{N}_])[$@][\p{L}\p{N}_-]/u.test(raw) || /[?？]/.test(raw)) return false;
  if (extractSelectorCandidates(raw).some(c => /[\p{L}\p{N}]/u.test(c))) return false;
  const words = raw
    .replace(/(?<=[\p{L}\p{N}])['’](?=[\p{L}\p{N}])/gu, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!words) return /\p{Extended_Pictographic}/u.test(raw);
  if (isAckUnit(words)) return true;
  const tokens = words.split(' ');
  if (tokens.length > ACK_MAX_TOKENS) return false;
  const canSegment = (start: number, unitsLeft: number): boolean => {
    if (start === tokens.length) return true;
    if (unitsLeft === 0) return false;
    for (let end = Math.min(tokens.length, start + 4); end > start; end--) {
      if (isAckUnit(tokens.slice(start, end).join(' ')) && canSegment(end, unitsLeft - 1)) return true;
    }
    return false;
  };
  return canSegment(0, ACK_MAX_UNITS);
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

interface ActiveQueryTerm {
  term: string;
  weight: number;
  direct: boolean;
  ti: number;
  idf: number;
  parents?: number[];
}

interface CoreHitEntry { qi: number; t: number; nameT: number; mask: number }
interface RefHitEntry { qi: number; tfD: number; tfB: number }
interface SparseTerm { qi: number; t: number }

interface WinSpec {
  mode: 'core' | 'hub_phrase' | 'child';
  useCore: boolean;
  trigQis: number[];
  routeQis: number[];
  rdQis: number[];
  rbQis: number[];
}

interface QueryHitIndex {
  qIx: ActiveQueryTerm[];
  expChildren: number[][];
  nDirect: number;
  idfSum: number;
  nameHits: Set<number>;
  touchedDocs: Set<number>;
  docCore: Map<number, CoreHitEntry[]>;
  docPhrases: Map<number, Array<{ u: number; qis: number[] }>>;
  docRefs: Map<number, Array<{ c: number; entries: RefHitEntry[] }>>;
}

function collectQueryHits(ix: IndexReader, message: string, check: () => void): QueryHitIndex {
  const p = ix.header.ranker.params;
  const wCore = [p.w.name, p.w.description, p.w.body] as const;
  const bCore = [p.b * CORE_B_SCALE[0], p.b * CORE_B_SCALE[1], p.b * CORE_B_SCALE[2]] as const;
  const qAll = queryTerms(message);
  let nDirect = 0;
  for (const q of qAll) if (q.direct) nDirect++;

  const qIx: ActiveQueryTerm[] = [];
  const expandedSources: Array<readonly string[] | undefined> = [];
  const termToQi = new Map<string, number>();
  let idfSum = 0;
  for (const q of qAll) {
    const ti = ix.termIndex(q.term);
    if (ti < 0) continue;
    const df = ix.df(ti);
    const idf = Math.log(1 + (ix.n - df + 0.5) / (df + 0.5));
    idfSum += q.weight * idf;
    termToQi.set(q.term, qIx.length);
    qIx.push({ term: q.term, weight: q.weight, direct: q.direct, ti, idf });
    expandedSources.push(q.expandedFrom);
  }

  const nq = qIx.length;
  const expChildren: number[][] = Array.from({ length: nq }, () => []);
  const nameHits = new Set<number>();
  const touchedDocs = new Set<number>();
  const docCore = new Map<number, CoreHitEntry[]>();
  const docPhrases = new Map<number, Array<{ u: number; qis: number[] }>>();
  const docRefs = new Map<number, Array<{ c: number; entries: RefHitEntry[] }>>();
  if (nq === 0 || idfSum <= 0) {
    return { qIx, expChildren, nDirect, idfSum: 0, nameHits, touchedDocs, docCore, docPhrases, docRefs };
  }

  for (let i = 0; i < nq; i++) {
    const from = expandedSources[i];
    if (!qIx[i]!.direct && from?.length) {
      const ps: number[] = [];
      for (const parent of from) {
        const pi = termToQi.get(parent);
        if (pi !== undefined) {
          ps.push(pi);
          expChildren[pi]!.push(i);
        }
      }
      if (ps.length > 0) qIx[i]!.parents = ps;
    }
  }

  const phraseHits = new Map<number, number[]>();
  const refHits = new Map<number, RefHitEntry[]>();

  for (let qi = 0; qi < nq; qi++) {
    const q = qIx[qi]!;
    const { docs, tfs } = ix.postings(q.ti);
    for (let k = 0; k < docs.length; k++) {
      if ((k & 4095) === 4095) check();
      const doc = docs[k]!;
      let t = 0;
      let nameT = 0;
      let mask = 0;
      for (let f = 0; f < 3; f++) {
        const tf = tfs[k * 3 + f]!;
        if (!tf) continue;
        const ratio = ix.lens[doc * 3 + f]! / ix.avg[f]!;
        const dampRatio = ratio > 1 ? 1 + Math.log(ratio) : ratio;
        const part = (wCore[f]! * tf) / (1 - bCore[f]! + bCore[f]! * dampRatio);
        t += part;
        if (f === 0) nameT = part;
        mask |= 1 << f;
      }
      if (t > 0) {
        let arr = docCore.get(doc);
        if (!arr) { arr = []; docCore.set(doc, arr); touchedDocs.add(doc); }
        arr.push({ qi, t, nameT, mask });
        if (nameT > 0 && q.direct) nameHits.add(doc);
      }
    }

    const pIds = ix.phrasePostings(q.ti);
    for (let k = 0; k < pIds.length; k++) {
      if ((k & 4095) === 4095) check();
      const u = pIds[k]!;
      let arr = phraseHits.get(u);
      if (!arr) { arr = []; phraseHits.set(u, arr); touchedDocs.add(ix.phraseDoc[u]!); }
      arr.push(qi);
    }

    const { refs, tfs: rtfs } = ix.refPostings(q.ti);
    for (let k = 0; k < refs.length; k++) {
      if ((k & 4095) === 4095) check();
      const c = refs[k]!;
      const tfD = rtfs[k * 2]!;
      const tfB = rtfs[k * 2 + 1]!;
      if (!tfD && !tfB) continue;
      let arr = refHits.get(c);
      if (!arr) { arr = []; refHits.set(c, arr); touchedDocs.add(ix.refDoc[c]!); }
      arr.push({ qi, tfD, tfB });
    }
    check();
  }

  for (const [u, qis] of phraseHits) {
    const d = ix.phraseDoc[u]!;
    let arr = docPhrases.get(d);
    if (!arr) { arr = []; docPhrases.set(d, arr); }
    arr.push({ u, qis });
  }
  for (const [c, entries] of refHits) {
    const d = ix.refDoc[c]!;
    let arr = docRefs.get(d);
    if (!arr) { arr = []; docRefs.set(d, arr); }
    arr.push({ c, entries });
  }
  return { qIx, expChildren, nDirect, idfSum, nameHits, touchedDocs, docCore, docPhrases, docRefs };
}

function buildMatchedFields(
  qIx: readonly ActiveQueryTerm[],
  coreEntries: readonly CoreHitEntry[] | undefined,
  win: WinSpec | undefined,
): { fields: Record<string, string[]>; strong: boolean } {
  if (!win) return { fields: {}, strong: false };
  const present = new Set<number>();
  const phSet = win.mode === 'hub_phrase' ? new Set(win.trigQis.length ? win.trigQis : win.routeQis) : null;
  if (coreEntries) {
    for (const e of coreEntries) {
      if (e.nameT > 0 || win.useCore || (phSet && phSet.has(e.qi))) present.add(e.qi);
    }
  }
  for (const qi of win.trigQis) present.add(qi);
  for (const qi of win.routeQis) present.add(qi);
  for (const qi of win.rdQis) present.add(qi);
  for (const qi of win.rbQis) present.add(qi);

  const isActive = (qi: number): boolean => {
    if (!present.has(qi)) return false;
    const ps = qIx[qi]!.parents;
    return !ps || !ps.some(pi => present.has(pi));
  };
  const fields: Record<string, string[]> = {};
  const addTerm = (f: string, qi: number) => {
    if (!isActive(qi)) return;
    const arr = (fields[f] ??= []);
    const term = qIx[qi]!.term;
    if (!arr.includes(term)) arr.push(term);
  };
  if (coreEntries) {
    for (const e of coreEntries) {
      if (e.mask & 1) addTerm('name', e.qi);
      if (win.mode === 'hub_phrase') {
        if (phSet!.has(e.qi)) {
          if (e.mask & 2) addTerm('description', e.qi);
          if (e.mask & 4) addTerm('body', e.qi);
        }
      } else if (win.useCore) {
        if (e.mask & 2) addTerm('description', e.qi);
        if (e.mask & 4) addTerm('body', e.qi);
      }
    }
  }
  for (const qi of win.rdQis) addTerm('description', qi);
  for (const qi of win.rbQis) addTerm('body', qi);
  for (const qi of win.trigQis) addTerm('triggers', qi);
  for (const qi of win.routeQis) addTerm('routing', qi);
  return { fields, strong: Boolean(fields.name || fields.triggers || fields.routing) };
}

function createSparseScorer(ix: IndexReader, qIx: readonly ActiveQueryTerm[], expChildren: readonly number[][], nDirect: number) {
  const p = ix.header.ranker.params;
  const nq = qIx.length;
  const coreVal = new Float64Array(nq);
  const coreContrib = new Float64Array(nq);
  const coreGen = new Uint32Array(nq);
  const workVal = new Float64Array(nq);
  const workGen = new Uint32Array(nq);
  const affGen = new Uint32Array(nq);
  const dedupeGen = new Uint32Array(nq);
  let curCoreGen = 0;
  let curWorkGen = 0;
  let curAffGen = 0;
  let curDedupeGen = 0;
  const bump = (buf: Uint32Array, g: number): number => {
    if (g >= 0xfffffffe) { buf.fill(0); return 1; }
    return g + 1;
  };
  const activeQis: number[] = [];
  const affectedQis: number[] = [];

  return {
    beginDoc(coreEntries: readonly CoreHitEntry[] | undefined): { coreBase: number; nameEntries: CoreHitEntry[] } {
      const nameEntries: CoreHitEntry[] = [];
      curCoreGen = bump(coreGen, curCoreGen);
      let coreBase = 0;
      if (coreEntries) {
        for (const e of coreEntries) {
          coreGen[e.qi] = curCoreGen;
          coreVal[e.qi] = e.t;
          if (e.nameT > 0) nameEntries.push(e);
        }
        for (const e of coreEntries) {
          const q = qIx[e.qi]!;
          if (q.parents && q.parents.some(pi => coreGen[pi] === curCoreGen)) {
            coreContrib[e.qi] = 0;
          } else {
            const c = (q.weight * q.idf * e.t) / (p.k1 + e.t);
            coreContrib[e.qi] = c;
            coreBase += c;
          }
        }
      }
      return { coreBase, nameEntries };
    },
    coreValueOf(qi: number): number {
      return coreGen[qi] === curCoreGen ? coreVal[qi]! : 0;
    },
    beginDedupe(): void {
      curDedupeGen = bump(dedupeGen, curDedupeGen);
    },
    isDedupeShadowed(qi: number): boolean {
      const ps = qIx[qi]!.parents;
      return ps !== undefined && ps.some(pi => dedupeGen[pi] === curDedupeGen);
    },
    markDedupe(qi: number): void {
      dedupeGen[qi] = curDedupeGen;
    },
    evalPhrase(u: number, rawQis: number[], M: number, isHub: boolean): { psi: number; qis: number[] } {
      curDedupeGen = bump(dedupeGen, curDedupeGen);
      const qis: number[] = [];
      for (const qi of rawQis) {
        const ps = qIx[qi]!.parents;
        if (ps && ps.some(pi => dedupeGen[pi] === curDedupeGen)) continue;
        dedupeGen[qi] = curDedupeGen;
        qis.push(qi);
      }
      if (qis.length === 0) return { psi: 0, qis };
      let hitIdf = 0;
      let directHits = 0;
      for (const qi of qis) {
        const q = qIx[qi]!;
        hitIdf += q.weight * q.idf;
        if (q.direct) directHits++;
      }
      let psi = 1;
      if (isHub || nDirect > 2 || directHits === 0) {
        const totalIdf = ix.phraseIdf[u]!;
        const cov = totalIdf > 0 ? Math.min(1, hitIdf / totalIdf) : 0;
        const covPow = M <= PHRASE_COV_RAMP_START
          ? PHRASE_COV_POW_MIN
          : Math.min(PHRASE_COV_POW_MAX, PHRASE_COV_POW_MIN + ((PHRASE_COV_POW_MAX - PHRASE_COV_POW_MIN) * Math.log(M / PHRASE_COV_RAMP_START)) / PHRASE_COV_RAMP_SPAN);
        psi = Math.pow(cov, covPow);
      }
      if (M > HUB_PHRASE_BASE) {
        const logExcess = Math.log(M / HUB_PHRASE_BASE);
        const hubAlpha = Math.min(1, logExcess / HUB_PHRASE_SPAN);
        const m = qis.length;
        if (m === 1 || directHits === 0) {
          psi *= 1 / (1 + HUB_PHRASE_LAM1 * logExcess);
          if (nDirect > QUERY_FOCUS_BASE1) psi *= Math.pow(QUERY_FOCUS_BASE1 / nDirect, QUERY_FOCUS_POW1 * hubAlpha);
        } else if (m === 2) {
          psi *= 1 / (1 + HUB_PHRASE_LAM2 * logExcess);
          if (nDirect > QUERY_FOCUS_BASE2) psi *= Math.pow(QUERY_FOCUS_BASE2 / nDirect, QUERY_FOCUS_POW2 * hubAlpha);
        }
      }
      return { psi, qis };
    },
    scoreStandalone(nameEntries: readonly CoreHitEntry[], extra1: readonly SparseTerm[], extra2?: readonly SparseTerm[]): number {
      curWorkGen = bump(workGen, curWorkGen);
      activeQis.length = 0;
      const add = (qi: number, t: number) => {
        if (t <= 0) return;
        if (workGen[qi] !== curWorkGen) {
          workGen[qi] = curWorkGen;
          workVal[qi] = t;
          activeQis.push(qi);
        } else {
          workVal[qi] = workVal[qi]! + t;
        }
      };
      for (const e of nameEntries) add(e.qi, e.nameT);
      for (const e of extra1) add(e.qi, e.t);
      if (extra2) for (const e of extra2) add(e.qi, e.t);
      let s = 0;
      for (let i = 0; i < activeQis.length; i++) {
        const qi = activeQis[i]!;
        const q = qIx[qi]!;
        if (q.parents && q.parents.some(pi => workGen[pi] === curWorkGen)) continue;
        const t = workVal[qi]!;
        s += (q.weight * q.idf * t) / (p.k1 + t);
      }
      return s;
    },
    scoreOnCore(coreBase: number, extra1: readonly SparseTerm[], extra2?: readonly SparseTerm[]): number {
      curWorkGen = bump(workGen, curWorkGen);
      curAffGen = bump(affGen, curAffGen);
      affectedQis.length = 0;
      const touch = (qi: number) => {
        if (affGen[qi] !== curAffGen) { affGen[qi] = curAffGen; affectedQis.push(qi); }
      };
      const add = (qi: number, t: number) => {
        if (t <= 0) return;
        if (workGen[qi] !== curWorkGen) {
          workGen[qi] = curWorkGen;
          workVal[qi] = t;
          touch(qi);
          for (const ci of expChildren[qi]!) if (coreGen[ci] === curCoreGen) touch(ci);
        } else {
          workVal[qi] = workVal[qi]! + t;
        }
      };
      for (const e of extra1) add(e.qi, e.t);
      if (extra2) for (const e of extra2) add(e.qi, e.t);
      let delta = 0;
      for (let i = 0; i < affectedQis.length; i++) {
        const qi = affectedQis[i]!;
        const q = qIx[qi]!;
        const hasCore = coreGen[qi] === curCoreGen;
        const oldC = hasCore ? coreContrib[qi]! : 0;
        const shadowed = q.parents !== undefined && q.parents.some(pi => coreGen[pi] === curCoreGen || workGen[pi] === curWorkGen);
        if (shadowed) {
          delta -= oldC;
        } else {
          const newT = (hasCore ? coreVal[qi]! : 0) + (workGen[qi] === curWorkGen ? workVal[qi]! : 0);
          const newC = newT > 0 ? (q.weight * q.idf * newT) / (p.k1 + newT) : 0;
          delta += newC - oldC;
        }
      }
      return coreBase + delta;
    },
  };
}

/** Rank every skill in one index against a message. `check` is called between posting batches (the deadline). */
export function rankIndex(ix: IndexReader, message: string, check: () => void = () => {}): RankResult {
  const p = ix.header.ranker.params;
  const bCore = [p.b * CORE_B_SCALE[0], p.b * CORE_B_SCALE[1], p.b * CORE_B_SCALE[2]] as const;
  const hits = collectQueryHits(ix, message, check);
  const { qIx, expChildren, nDirect, idfSum, nameHits, touchedDocs, docCore, docPhrases, docRefs } = hits;
  if (qIx.length === 0 || idfSum <= 0) {
    return {
      ranked: [], idfSum: 0, nameHits,
      matchedFields: () => ({ fields: {}, strong: false }),
    };
  }

  const scorer = createSparseScorer(ix, qIx, expChildren, nDirect);
  const ranked: Ranked[] = [];
  const winByDoc = new Map<number, WinSpec>();
  let steps = 0;

  for (const d of touchedDocs) {
    if ((++steps & 255) === 0) check();
    const { coreBase, nameEntries } = scorer.beginDoc(docCore.get(d));

    const M = ix.docPhraseCount[d]!;
    const C = ix.docRefCount[d]!;
    const isHub = M > HUB_PHRASE_BASE || C > REF_CHILD_BASE;

    let bestScore = coreBase;
    let win: WinSpec | undefined = coreBase > 0
      ? { mode: 'core', useCore: true, trigQis: [], routeQis: [], rdQis: [], rbQis: [] }
      : undefined;

    const phrasesByRef = new Map<number, Array<{ u: number; qis: number[] }>>();
    for (const ph of docPhrases.get(d) ?? []) {
      const rp = ix.phraseRef[ph.u]!;
      let arr = phrasesByRef.get(rp);
      if (!arr) { arr = []; phrasesByRef.set(rp, arr); }
      arr.push(ph);
    }

    // Candidate 1: Parent-level phrases (phraseRef === 0)
    const parentPhrases = phrasesByRef.get(0);
    if (parentPhrases) {
      for (const ph of parentPhrases) {
        if ((++steps & 255) === 0) check();
        const { psi, qis } = scorer.evalPhrase(ph.u, ph.qis, M, isHub);
        if (psi <= 0) continue;
        const isRoute = ix.phraseKind[ph.u] === 1;
        const add = (isRoute ? p.w.routing : p.w.triggers) * psi;
        let s: number;
        if (isHub) {
          const extra: SparseTerm[] = qis.map(qi => {
            const cv = scorer.coreValueOf(qi);
            const nv = cv > 0 ? (nameEntries.find(e => e.qi === qi)?.nameT ?? 0) : 0;
            return { qi, t: add + Math.max(0, cv - nv) };
          });
          s = scorer.scoreStandalone(nameEntries, extra);
        } else {
          s = scorer.scoreOnCore(coreBase, qis.map(qi => ({ qi, t: add })));
        }
        if (s > bestScore) {
          bestScore = s;
          win = {
            mode: isHub ? 'hub_phrase' : 'core',
            useCore: !isHub,
            trigQis: isRoute ? [] : qis,
            routeQis: isRoute ? qis : [],
            rdQis: [],
            rbQis: [],
          };
        }
      }
    }

    // Candidate 2: Folded child reference docs (each scored in its own scope)
    const refMap = new Map<number, RefHitEntry[]>();
    for (const rc of docRefs.get(d) ?? []) refMap.set(rc.c, rc.entries);
    const childRefIds = new Set<number>(refMap.keys());
    for (const rp of phrasesByRef.keys()) if (rp > 0) childRefIds.add(rp - 1);

    for (const c of childRefIds) {
      if ((++steps & 255) === 0) check();
      const entries = refMap.get(c);
      const childTerms: SparseTerm[] = [];
      const rdQis: number[] = [];
      const rbQis: number[] = [];
      if (entries) {
        scorer.beginDedupe();
        const descLen = ix.refLens[c * 2]!;
        const bodyLen = ix.refLens[c * 2 + 1]!;
        let childDirectHits = 0;
        for (const { qi, tfD, tfB } of entries) {
          if (scorer.isDedupeShadowed(qi)) continue;
          let t = 0;
          if (tfD > 0) {
            const ratio = descLen / ix.refAvg[0]!;
            const damp = ratio > 1 ? 1 + Math.log(ratio) : ratio;
            t += (p.w.description * tfD) / (1 - bCore[1] + bCore[1] * damp);
            rdQis.push(qi);
          }
          if (tfB > 0) {
            const ratio = bodyLen / ix.refAvg[1]!;
            const damp = ratio > 1 ? 1 + Math.log(ratio) : ratio;
            t += (p.w.body * tfB) / (1 - bCore[2] + bCore[2] * damp);
            rbQis.push(qi);
          }
          if (t > 0) {
            scorer.markDedupe(qi);
            childTerms.push({ qi, t });
            if (qIx[qi]!.direct) childDirectHits++;
          }
        }
        if (C > REF_CHILD_BASE && childTerms.length > 0) {
          const logC = Math.log(C / REF_CHILD_BASE);
          const refAlpha = Math.min(1, logC / REF_CHILD_SPAN);
          let factor = 1;
          if (childTerms.length === 1 || childDirectHits === 0) {
            factor *= 1 / (1 + REF_CHILD_LAM1 * logC);
            if (nDirect > QUERY_FOCUS_BASE1) factor *= Math.pow(QUERY_FOCUS_BASE1 / nDirect, QUERY_FOCUS_POW1 * refAlpha);
          } else if (childTerms.length === 2) {
            factor *= 1 / (1 + REF_CHILD_LAM2 * logC);
            if (nDirect > QUERY_FOCUS_BASE2) factor *= Math.pow(QUERY_FOCUS_BASE2 / nDirect, QUERY_FOCUS_POW2 * refAlpha);
          }
          if (factor < 1) for (const ct of childTerms) ct.t *= factor;
        }
      }

      const evalChild = (ph?: { u: number; qis: number[] }) => {
        let trigQis: number[] = [];
        let phTerms: SparseTerm[] | undefined;
        if (ph) {
          const { psi, qis } = scorer.evalPhrase(ph.u, ph.qis, M, isHub);
          if (psi > 0) {
            const add = p.w.triggers * psi;
            phTerms = qis.map(qi => ({ qi, t: add }));
            trigQis = qis;
          }
        }
        const s = isHub ? scorer.scoreStandalone(nameEntries, childTerms, phTerms) : scorer.scoreOnCore(coreBase, childTerms, phTerms);
        if (s > bestScore) {
          bestScore = s;
          win = { mode: 'child', useCore: !isHub, trigQis, routeQis: [], rdQis, rbQis };
        }
      };
      // Always evaluate the child ref description/body on its own first so a low-coverage child phrase never lowers its score.
      if (childTerms.length > 0) evalChild();
      for (const ph of phrasesByRef.get(c + 1) ?? []) {
        if ((++steps & 255) === 0) check();
        evalChild(ph);
      }
    }

    if (bestScore > 0 && win) {
      ranked.push({ doc: d, score: bestScore, norm: bestScore / idfSum });
      winByDoc.set(d, win);
    }
  }

  const tie = byName(ix);
  ranked.sort((a, b) => b.norm - a.norm || tie(a, b));
  const fieldCache = new Map<number, { fields: Record<string, string[]>; strong: boolean }>();
  return {
    ranked, idfSum, nameHits,
    matchedFields(doc: number) {
      let res = fieldCache.get(doc);
      if (!res) {
        res = buildMatchedFields(qIx, docCore.get(doc), winByDoc.get(doc));
        fieldCache.set(doc, res);
      }
      return res;
    },
  };
}

/** "name: brief; description: meet, note" (up to 4 terms per field). */
export function reasonText(fields: Record<string, string[]>): string {
  return FIELDS.filter(f => fields[f]?.length).map(f => `${f}: ${fields[f]!.slice(0, 4).join(', ')}`).join('; ');
}
