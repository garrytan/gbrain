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
const PHRASE_COV_RAMP_SPAN = Math.log(HUB_PHRASE_BASE / PHRASE_COV_RAMP_START);
const HUB_PHRASE_LAM1 = 1.0;
const HUB_PHRASE_LAM2 = 0.5;
const REF_CHILD_BASE = 4;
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

interface ActiveQueryTerm {
  term: string;
  weight: number;
  direct: boolean;
  ti: number;
  idf: number;
  parents?: number[];
}

interface WinMatch {
  fields: Record<string, string[]>;
  strong: boolean;
}

interface RefHitEntry { qi: number; tfD: number; tfB: number }

interface QueryHitIndex {
  qIx: ActiveQueryTerm[];
  nDirect: number;
  idfSum: number;
  nameHits: Set<number>;
  touchedDocs: Set<number>;
  docCoreT: Map<number, Float64Array>;
  docCoreNameT: Map<number, Float64Array>;
  docCoreFieldQis: Map<number, [number[], number[], number[]]>;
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

  const nameHits = new Set<number>();
  const touchedDocs = new Set<number>();
  const docCoreT = new Map<number, Float64Array>();
  const docCoreNameT = new Map<number, Float64Array>();
  const docCoreFieldQis = new Map<number, [number[], number[], number[]]>();
  const docPhrases = new Map<number, Array<{ u: number; qis: number[] }>>();
  const docRefs = new Map<number, Array<{ c: number; entries: RefHitEntry[] }>>();
  if (qIx.length === 0 || idfSum <= 0) {
    return { qIx, nDirect, idfSum: 0, nameHits, touchedDocs, docCoreT, docCoreNameT, docCoreFieldQis, docPhrases, docRefs };
  }

  for (let i = 0; i < qIx.length; i++) {
    const from = expandedSources[i];
    if (!qIx[i]!.direct && from?.length) {
      const ps: number[] = [];
      for (const parent of from) {
        const pi = termToQi.get(parent);
        if (pi !== undefined) ps.push(pi);
      }
      if (ps.length > 0) qIx[i]!.parents = ps;
    }
  }

  const nq = qIx.length;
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
      let cf = docCoreFieldQis.get(doc);
      for (let f = 0; f < 3; f++) {
        const tf = tfs[k * 3 + f]!;
        if (!tf) continue;
        const ratio = ix.lens[doc * 3 + f]! / ix.avg[f]!;
        const dampRatio = ratio > 1 ? 1 + Math.log(ratio) : ratio;
        const part = (wCore[f]! * tf) / (1 - bCore[f]! + bCore[f]! * dampRatio);
        t += part;
        if (f === 0) nameT = part;
        if (!cf) { cf = [[], [], []]; docCoreFieldQis.set(doc, cf); }
        cf[f]!.push(qi);
      }
      if (t > 0) {
        let arr = docCoreT.get(doc);
        if (!arr) { arr = new Float64Array(nq); docCoreT.set(doc, arr); touchedDocs.add(doc); }
        arr[qi] = t;
      }
      if (nameT > 0) {
        let narr = docCoreNameT.get(doc);
        if (!narr) { narr = new Float64Array(nq); docCoreNameT.set(doc, narr); }
        narr[qi] = nameT;
        if (q.direct) nameHits.add(doc);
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
  return { qIx, nDirect, idfSum, nameHits, touchedDocs, docCoreT, docCoreNameT, docCoreFieldQis, docPhrases, docRefs };
}

/** Rank every skill in one index against a message. `check` is called between posting batches (the deadline). */
export function rankIndex(ix: IndexReader, message: string, check: () => void = () => {}): RankResult {
  const p = ix.header.ranker.params;
  const bCore = [p.b * CORE_B_SCALE[0], p.b * CORE_B_SCALE[1], p.b * CORE_B_SCALE[2]] as const;
  const hits = collectQueryHits(ix, message, check);
  const { qIx, nDirect, idfSum, nameHits, touchedDocs, docCoreT, docCoreNameT, docCoreFieldQis, docPhrases, docRefs } = hits;
  const nq = qIx.length;
  if (nq === 0 || idfSum <= 0) {
    return {
      ranked: [], idfSum: 0, nameHits,
      matchedFields: () => ({ fields: {}, strong: false }),
    };
  }

  const scoreVec = (tVec: Float64Array): number => {
    let s = 0;
    for (let qi = 0; qi < nq; qi++) {
      const t = tVec[qi]!;
      if (t <= 0) continue;
      const q = qIx[qi]!;
      if (q.parents && q.parents.some(pi => tVec[pi]! > 0)) continue;
      s += (q.weight * q.idf * t) / (p.k1 + t);
    }
    return s;
  };

  const activeMask = (tVec: Float64Array): Uint8Array => {
    const active = new Uint8Array(nq);
    for (let qi = 0; qi < nq; qi++) {
      if (tVec[qi]! <= 0) continue;
      const q = qIx[qi]!;
      if (q.parents && q.parents.some(pi => tVec[pi]! > 0)) continue;
      active[qi] = 1;
    }
    return active;
  };

  const evalPhrase = (u: number, rawQis: number[], M: number): { psi: number; qis: number[] } => {
    const present = new Uint8Array(nq);
    const qis: number[] = [];
    for (const qi of rawQis) {
      const q = qIx[qi]!;
      if (q.parents && q.parents.some(pi => present[pi] === 1)) continue;
      present[qi] = 1;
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
    const totalIdf = ix.phraseIdf[u]!;
    const cov = totalIdf > 0 ? Math.min(1, hitIdf / totalIdf) : 0;
    const covPow = M <= PHRASE_COV_RAMP_START
      ? PHRASE_COV_POW_MIN
      : Math.min(PHRASE_COV_POW_MAX, PHRASE_COV_POW_MIN + ((PHRASE_COV_POW_MAX - PHRASE_COV_POW_MIN) * Math.log(M / PHRASE_COV_RAMP_START)) / PHRASE_COV_RAMP_SPAN);
    let psi = Math.pow(cov, covPow);
    if (M > HUB_PHRASE_BASE) {
      const logExcess = Math.log(M / HUB_PHRASE_BASE);
      const m = qis.length;
      if (m === 1 || directHits === 0) {
        psi *= 1 / (1 + HUB_PHRASE_LAM1 * logExcess);
        if (nDirect > QUERY_FOCUS_BASE1) psi *= Math.pow(QUERY_FOCUS_BASE1 / nDirect, QUERY_FOCUS_POW1);
      } else if (m === 2) {
        psi *= 1 / (1 + HUB_PHRASE_LAM2 * logExcess);
        if (nDirect > QUERY_FOCUS_BASE2) psi *= Math.pow(QUERY_FOCUS_BASE2 / nDirect, QUERY_FOCUS_POW2);
      }
    }
    return { psi, qis };
  };

  const ranked: Ranked[] = [];
  const winByDoc = new Map<number, WinMatch>();
  const tmpT = new Float64Array(nq);
  const bestT = new Float64Array(nq);
  let docSteps = 0;

  for (const d of touchedDocs) {
    if ((++docSteps & 255) === 0) check();
    const coreT = docCoreT.get(d);
    const coreNameT = docCoreNameT.get(d);
    const cf = docCoreFieldQis.get(d);
    const M = ix.docPhraseCount[d]!;
    const C = ix.docRefCount[d]!;
    const isHub = M > HUB_PHRASE_BASE || C > REF_CHILD_BASE;

    let bestScore = 0;
    let bestMode: 'core' | 'hub_phrase' | 'child' = 'core';
    let bestTrigQis: number[] = [];
    let bestRouteQis: number[] = [];
    let bestRefDescQis: number[] = [];
    let bestRefBodyQis: number[] = [];
    let bestUseCore = false;
    bestT.fill(0);

    if (coreT) {
      const s = scoreVec(coreT);
      if (s > 0) {
        bestScore = s;
        bestMode = 'core';
        bestUseCore = true;
        bestT.set(coreT);
      }
    }

    const phrasesByRef = new Map<number, Array<{ u: number; qis: number[] }>>();
    for (const ph of docPhrases.get(d) ?? []) {
      const rp = ix.phraseRef[ph.u]!;
      let arr = phrasesByRef.get(rp);
      if (!arr) { arr = []; phrasesByRef.set(rp, arr); }
      arr.push(ph);
    }

    // Candidate 1: Parent-level phrases (phraseRef === 0)
    for (const ph of phrasesByRef.get(0) ?? []) {
      const { psi, qis } = evalPhrase(ph.u, ph.qis, M);
      if (psi <= 0) continue;
      const isRoute = ix.phraseKind[ph.u] === 1;
      const add = (isRoute ? p.w.routing : p.w.triggers) * psi;
      tmpT.fill(0);
      if (isHub) {
        if (coreNameT) tmpT.set(coreNameT);
        if (coreT) for (const qi of qis) tmpT[qi] = Math.max(tmpT[qi]!, coreT[qi]!);
      } else if (coreT) {
        tmpT.set(coreT);
      }
      for (const qi of qis) tmpT[qi] = tmpT[qi]! + add;
      const s = scoreVec(tmpT);
      if (s > bestScore) {
        bestScore = s;
        bestMode = isHub ? 'hub_phrase' : 'core';
        bestUseCore = !isHub;
        bestTrigQis = isRoute ? [] : qis;
        bestRouteQis = isRoute ? qis : [];
        bestRefDescQis = [];
        bestRefBodyQis = [];
        bestT.set(tmpT);
      }
    }

    // Candidate 2: Folded child reference docs (each scored in its own scope)
    const refMap = new Map<number, Array<{ qi: number; tfD: number; tfB: number }>>();
    for (const rc of docRefs.get(d) ?? []) refMap.set(rc.c, rc.entries);
    const childRefIds = new Set<number>(refMap.keys());
    for (const rp of phrasesByRef.keys()) if (rp > 0) childRefIds.add(rp - 1);

    for (const c of childRefIds) {
      const entries = refMap.get(c);
      const childT = new Float64Array(nq);
      const rdQis: number[] = [];
      const rbQis: number[] = [];
      let childHitCount = 0;
      let childDirectHits = 0;
      if (entries) {
        const descLen = ix.refLens[c * 2]!;
        const bodyLen = ix.refLens[c * 2 + 1]!;
        for (const { qi, tfD, tfB } of entries) {
          const q = qIx[qi]!;
          if (q.parents && q.parents.some(pi => childT[pi]! > 0)) continue;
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
            childT[qi] = t;
            childHitCount++;
            if (q.direct) childDirectHits++;
          }
        }
        if (C > REF_CHILD_BASE) {
          const logC = Math.log(C / REF_CHILD_BASE);
          let factor = 1;
          if (childHitCount === 1 || childDirectHits === 0) {
            factor *= 1 / (1 + REF_CHILD_LAM1 * logC);
            if (nDirect > QUERY_FOCUS_BASE1) factor *= Math.pow(QUERY_FOCUS_BASE1 / nDirect, QUERY_FOCUS_POW1);
          } else if (childHitCount === 2) {
            factor *= 1 / (1 + REF_CHILD_LAM2 * logC);
            if (nDirect > QUERY_FOCUS_BASE2) factor *= Math.pow(QUERY_FOCUS_BASE2 / nDirect, QUERY_FOCUS_POW2);
          }
          if (factor < 1) for (let qi = 0; qi < nq; qi++) childT[qi] = childT[qi]! * factor;
        }
      }

      const childPhrases = phrasesByRef.get(c + 1) ?? [];
      const evalChild = (ph?: { u: number; qis: number[] }) => {
        tmpT.fill(0);
        if (isHub) {
          if (coreNameT) tmpT.set(coreNameT);
        } else if (coreT) {
          tmpT.set(coreT);
        }
        for (let qi = 0; qi < nq; qi++) tmpT[qi] = tmpT[qi]! + childT[qi]!;
        let trigQis: number[] = [];
        if (ph) {
          const { psi, qis } = evalPhrase(ph.u, ph.qis, M);
          if (psi > 0) {
            const add = p.w.triggers * psi;
            for (const qi of qis) tmpT[qi] = tmpT[qi]! + add;
            trigQis = qis;
          }
        }
        const s = scoreVec(tmpT);
        if (s > bestScore) {
          bestScore = s;
          bestMode = 'child';
          bestUseCore = !isHub;
          bestTrigQis = trigQis;
          bestRouteQis = [];
          bestRefDescQis = rdQis;
          bestRefBodyQis = rbQis;
          bestT.set(tmpT);
        }
      };
      if (childPhrases.length === 0) evalChild();
      else for (const ph of childPhrases) evalChild(ph);
    }

    if (bestScore > 0) {
      ranked.push({ doc: d, score: bestScore, norm: bestScore / idfSum });
      const act = activeMask(bestT);
      const fields: Record<string, string[]> = {};
      const pushQis = (f: string, qis: readonly number[] | undefined, filterSet?: Set<number>) => {
        if (!qis?.length) return;
        for (const qi of qis) {
          if (!act[qi]) continue;
          if (filterSet && !filterSet.has(qi)) continue;
          const arr = (fields[f] ??= []);
          const term = qIx[qi]!.term;
          if (!arr.includes(term)) arr.push(term);
        }
      };
      pushQis('name', cf?.[0]);
      if (bestMode === 'hub_phrase') {
        const phSet = new Set(bestTrigQis.length ? bestTrigQis : bestRouteQis);
        pushQis('description', cf?.[1], phSet);
        pushQis('body', cf?.[2], phSet);
      } else {
        if (bestUseCore) {
          pushQis('description', cf?.[1]);
          pushQis('body', cf?.[2]);
        }
        pushQis('description', bestRefDescQis);
        pushQis('body', bestRefBodyQis);
      }
      pushQis('triggers', bestTrigQis);
      pushQis('routing', bestRouteQis);
      winByDoc.set(d, { fields, strong: Boolean(fields.name || fields.triggers || fields.routing) });
    }
  }

  const tie = byName(ix);
  ranked.sort((a, b) => b.norm - a.norm || tie(a, b));
  return {
    ranked, idfSum, nameHits,
    matchedFields(doc: number) {
      return winByDoc.get(doc) ?? { fields: {}, strong: false };
    },
  };
}

/** "name: brief; description: meet, note" (up to 4 terms per field). */
export function reasonText(fields: Record<string, string[]>): string {
  return FIELDS.filter(f => fields[f]?.length).map(f => `${f}: ${fields[f]!.slice(0, 4).join(', ')}`).join('; ');
}
