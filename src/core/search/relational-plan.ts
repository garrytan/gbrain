/**
 * Multi-relation query planner: turns a question that chains 2-3 typed
 * relations ("Who founded the companies that Alice Example invested in?")
 * into a chain plan over `links`. Pure: no DB, no LLM, deterministic.
 *
 * How it reads a question:
 *   1. A bounded lexer splits the query into word tokens with spans (no regex
 *      runs over user text beyond a linear tokenizer).
 *   2. Relation phrases are spotted longest-first from a fixed lexicon, each
 *      with its surface form: active verb ("invested in"), passive ("founded
 *      by"), agent noun ("investors of", "Acme's founders") or outgoing noun
 *      ("Alice's portfolio").
 *   3. Fewer than two relations → `not_applicable` (single-relation questions
 *      stay on parseRelationalQuery, unchanged).
 *   4. Everything that is not a relation, question word, auxiliary,
 *      determiner, relative pronoun, polite lead-in, head noun or marker must
 *      form exactly one contiguous span: the anchor entity. A pronoun right
 *      after a verb ("who founded THEM") points back at the previous step, so
 *      that verb reads with the chain on its right.
 *   5. English nests the named entity innermost, so hops run from the
 *      relation nearest the anchor outward (noun forms bind tighter than verbs
 *      at equal distance). Each hop's direction follows from its form and the
 *      side the anchor is on: an active verb with the anchor on its left walks
 *      toward the object, on its right toward the subject; passive forms
 *      invert that; agent nouns walk toward the subject; outgoing nouns toward
 *      the object.
 *   6. Consecutive hops must agree on the page type between them, and a
 *      "who"/"which companies" head must fit the last hop.
 *
 * Refused as `unsupported` (never answered with a one-hop guess): coordination
 * or disjunction of relations (an "and" followed by a back-reference is a
 * sequence, not coordination), negation, dates and time windows (a tense
 * marker right before a relation that can end, "formerly advised", sets that
 * hop's relationship status instead), comparatives,
 * counting, quoted names, more than one candidate anchor, more than three
 * hops, type-incoherent chains.
 *
 * Tested in test/relational-plan.test.ts.
 */

import { LINK_SIGNATURES, linkFamily, MAX_CHAIN_HOPS, type ChainHop, type ChainSignatureMap, type LinkTypeChainDeclaration } from './relational-chain.ts';
import { parseRelationalQuery } from './relational-intent.ts';
import { relationSemantics, type EdgeStatusFilter } from '../link-validity.ts';

export interface RelationalPlan {
  /** Raw anchor phrase, resolved to a page later (scope-aware). */
  anchor: string;
  /** Anchor-outward hops. */
  hops: ChainHop[];
  /** True for "other/else/also" questions and the co-relation shape. */
  excludeAnchor: boolean;
  /** Matched relation phrases in hop order, for explain. */
  phrases: string[];
}

export type PlanResult =
  | { kind: 'plan'; plan: RelationalPlan }
  | { kind: 'not_applicable' }
  | { kind: 'unsupported'; reason: string };

type Form = 'verb' | 'passive' | 'agent' | 'out' | 'co';

export interface LexEntry {
  words: string[];
  rel: string;
  form: Form;
  /** Base-form verbs ("found", "back") count only after an auxiliary ("did X back"). */
  needsAux?: boolean;
}

const w = (s: string) => s.split(' ');

function entries(rel: string, form: Form, phrases: string[], needsAux = false): LexEntry[] {
  return phrases.map(p => ({ words: w(p), rel, form, ...(needsAux ? { needsAux } : {}) }));
}


function normalizeQuestionPhrases(phrases: readonly string[] | undefined): string[] {
  return (phrases ?? [])
    .map(p => p.trim().toLowerCase().replace(/\u2019/g, "'").split(/\s+/).join(' '))
    .filter(Boolean);
}

/** Planner lexicon entries declared by pack chain signatures. Pack authors own phrase precision; extraction is unaffected. */
export function chainLexiconWithLinkTypes(linkTypes: readonly LinkTypeChainDeclaration[] | null | undefined): LexEntry[] {
  const out: LexEntry[] = [];
  for (const lt of linkTypes ?? []) {
    const q = lt.chain?.question;
    if (!q) continue;
    out.push(...entries(lt.name, 'verb', normalizeQuestionPhrases(q.verbs)));
    out.push(...entries(lt.name, 'passive', normalizeQuestionPhrases(q.passives)));
    out.push(...entries(lt.name, 'agent', normalizeQuestionPhrases(q.agents)));
    out.push(...entries(lt.name, 'out', normalizeQuestionPhrases(q.out)));
  }
  return out;
}

const IRREGULAR_PLURALS: Readonly<Record<string, string>> = {
  person: 'people',
  child: 'children',
};

function pluralizeNoun(word: string): string {
  if (IRREGULAR_PLURALS[word]) return IRREGULAR_PLURALS[word];
  if (/sis$/.test(word)) return `${word.slice(0, -3)}ses`;
  if (/(s|x|z|ch|sh)$/.test(word)) return `${word}es`;
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
}

/**
 * Single-token singular/plural head nouns for the page types a chain can
 * return. Multi-word or punctuation-bearing type names stay out of the
 * fixed noun classifier rather than being guessed across token boundaries.
 */
export function chainHeadTypesWithPageTypes(
  pageTypes: readonly { name: string; aliases?: readonly string[] }[] | null | undefined,
  signatures: ChainSignatureMap,
): Record<string, string[]> {
  const endpointTypes = new Set<string>();
  for (const sig of Object.values(signatures)) {
    sig.subject.forEach(t => endpointTypes.add(t));
    sig.object.forEach(t => endpointTypes.add(t));
  }
  const out: Record<string, string[]> = {};
  const add = (noun: string, type: string) => {
    if (!/^[a-z][a-z0-9]*$/.test(noun)) return;
    for (const n of [noun, pluralizeNoun(noun)]) {
      out[n] ??= [];
      if (!out[n].includes(type)) out[n].push(type);
    }
  };
  for (const type of pageTypes ?? []) {
    if (!endpointTypes.has(type.name)) continue;
    add(type.name.toLowerCase(), type.name);
    for (const alias of type.aliases ?? []) add(alias.toLowerCase(), type.name);
  }
  return out;
}

const LEXICON: LexEntry[] = [
  // founded
  ...entries('founded', 'verb', ['founded', 'co-founded', 'cofounded', 'started', 'founds', 'starts', 'established']),
  ...entries('founded', 'verb', ['found', 'co-found', 'start'], true),
  ...entries('founded', 'passive', ['founded by', 'co-founded by', 'cofounded by', 'started by', 'established by']),
  ...entries('founded', 'out', ["'s startups", "'s startup", "'s ventures", "'s founded companies", "'s founded startups", "'s founded ventures",
    "'s founded businesses", "'s founded firms"]),
  ...entries('founded', 'agent', ['founder', 'founders', 'co-founder', 'co-founders', 'cofounder', 'cofounders', 'founding team']),
  // invested_in
  ...entries('invested_in', 'verb', ['invested in', 'invests in', 'has invested in', 'backed', 'backs', 'funded', 'funds', 'financed', 'finances', 'put money into', 'put money in']),
  ...entries('invested_in', 'verb', ['invest in', 'invested', 'put money into', 'holds an investment in', 'holds investments in', 'hold an investment in',
    'holds a stake in', 'holds stakes in', 'hold stakes in', 'has money in', 'have money in', 'has a stake in', 'has stakes in', 'is an investor in',
    'are investors in', 'was an investor in', 'invested money in', 'provided investment to',
    'holds an investment', 'holds investments', 'holds a stake', 'holds stakes']),
  ...entries('invested_in', 'verb', ['back', 'fund', 'finance'], true),
  ...entries('invested_in', 'passive', ['backed by', 'funded by', 'financed by']),
  ...entries('invested_in', 'agent', ['investor', 'investors', 'backer', 'backers', 'funder', 'funders', 'shareholders']),
  ...entries('invested_in', 'out', ['portfolio', 'portfolio companies', 'portfolio company', 'investments']),
  ...entries('invested_in', 'co', ['co-investor', 'co-investors', 'coinvestors']),
  // advises
  ...entries('advises', 'verb', ['advises', 'advised', 'advising']),
  ...entries('advises', 'verb', ['advise', 'serves as an advisor', 'serves as advisor', 'serves as an advisor to', 'serves as an advisor for', 'serves as an advisor on', 'serves as advisor to',
    'serve as an advisor to', 'is an advisor to', 'is an adviser to', 'acts as an advisor to', 'is an advisor for']),
  ...entries('advises', 'passive', ['advised by']),
  ...entries('advises', 'agent', ['advisor', 'advisors', 'adviser', 'advisers', 'advisory board']),
  // works_at
  ...entries('works_at', 'verb', ['works at', 'worked at', 'works for', 'worked for', 'working at', 'working for', 'employed at', 'employed by', 'is on the team at']),
  ...entries('works_at', 'verb', ['work at', 'work for']),
  ...entries('works_at', 'agent', ['employee', 'employees', 'staff', 'team members']),
  ...entries('works_at', 'out', ['employer', 'employers']),
  // attended
  ...entries('attended', 'verb', ['attended']),
  ...entries('attended', 'verb', ['attend']),
  ...entries('attended', 'passive', ['attended by']),
  ...entries('attended', 'agent', ['attendees']),
].sort((a, b) => b.words.length - a.words.length);

const WH = new Set(['who', 'whom', 'which', 'what']);
const AUX = new Set(['did', 'does', 'do', 'has', 'have', 'had', 'is', 'are', 'was', 'were']);
const DO_AUX = new Set(['did', 'does', 'do', 'has', 'have', 'had']);
const DETERMINERS = new Set(['the', 'a', 'an', 'all', 'any', 'their', 'its', 'his', 'her', 'each', 'every', 'some', 'those', 'these', 'same', 'them', 'they', 'it']);
const RELATIVE = new Set(['that', 'which', 'who', 'whom']);
const HEAD_LEAD = new Set(['among', 'of', 'our', 'my']);
const PREPS = new Set(['of', 'in', 'at', 'behind', 'for', 'to', 'into', 'with']);
const POLITE = new Set(['list', 'show', 'name', 'find', 'give', 'me', 'tell', 'please', 'us', 'could', 'can', 'would', 'you', 'i', 'know', 'want', 'like', 'wondering', 'curious', 'see']);
/**
 * Tense markers right before a state relation pick which relationships that
 * hop walks under relationship validity ("formerly advised" → ended, "used to
 * work at" → all). Dates and other time words stay refused.
 */
const TENSE: Readonly<Record<string, EdgeStatusFilter>> = {
  former: 'ended', formerly: 'ended', previously: 'ended', past: 'ended', current: 'live', currently: 'live',
};
/** Pronouns pointing back at the previous step's pages ("..., who founded THEM"). */
const BACKREF = new Set(['them', 'those', 'these', 'they']);
/** Head nouns that name no page type ("which other PARTIES invested ..."). */
const GENERIC_HEADS = new Set(['parties', 'entities', 'ones', 'additional']);
const OTHER_MARKERS = new Set(['other', 'others', 'else', 'also']);
const HEAD_TYPES: Readonly<Record<string, readonly string[]>> = {
  people: ['person'], person: ['person'], persons: ['person'], individuals: ['person'], folks: ['person'], angels: ['person'],
  companies: ['company'], company: ['company'], startups: ['company'], startup: ['company'], firms: ['company'], firm: ['company'],
  businesses: ['company'], organizations: ['company'], funds: ['company'], fund: ['company'], vcs: ['company'],
  meetings: ['meeting'], meeting: ['meeting'], events: ['meeting'],
  projects: ['project'], project: ['project'], deals: ['deal'], deal: ['deal'],
};

function mergeHeadTypes(custom: Readonly<Record<string, readonly string[]>> | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const source of [HEAD_TYPES, custom ?? {}]) {
    for (const [noun, types] of Object.entries(source)) {
      out[noun] ??= [];
      for (const type of types) if (!out[noun].includes(type)) out[noun].push(type);
    }
  }
  return out;
}
const REFUSE: Readonly<Record<string, string>> = {
  and: 'coordination', or: 'coordination', nor: 'coordination', but: 'coordination',
  not: 'negation', never: 'negation', no: 'negation', without: 'negation', except: 'negation', "n't": 'negation',
  before: 'time', after: 'time', since: 'time', during: 'time', until: 'time', ago: 'time',
  recently: 'time', year: 'time', years: 'time',
  most: 'comparative', more: 'comparative', least: 'comparative', fewest: 'comparative', top: 'comparative',
  many: 'count', count: 'count', number: 'count',
};

interface Tok { text: string; lower: string; start: number; end: number }

/** Linear tokenizer: words (letters, digits, hyphen, period inside names), possessive markers, punctuation dropped. */
function tokenize(q: string): Tok[] {
  const toks: Tok[] = [];
  const re = /[\p{L}\p{N}][\p{L}\p{N}.&-]*|['’]s\b|['’]|["“”]/gu;
  for (const m of q.matchAll(re)) {
    let text = m[0];
    let start = m.index!;
    if (/^["“”]$/.test(text)) { toks.push({ text, lower: '"', start, end: start + 1 }); continue; }
    if (text.endsWith('.')) text = text.replace(/\.+$/, '');
    const lower = text.toLowerCase().replace('’', "'");
    if (lower.endsWith("n't") && lower.length > 3) {
      toks.push({ text: text.slice(0, -3), lower: lower.slice(0, -3), start, end: start + text.length - 3 });
      start += text.length - 3;
      toks.push({ text: "n't", lower: "n't", start, end: start + 3 });
      continue;
    }
    toks.push({ text, lower: lower === "'s" || lower === "'" ? "'s" : lower, start, end: start + text.length });
  }
  return toks;
}

interface Rel { entry: LexEntry; from: number; to: number }

/** Plan a multi-relation question, or say why not. */
export function parseRelationalPlan(query: string, opts: { signatures?: ChainSignatureMap; extraLexicon?: LexEntry[]; headTypes?: Readonly<Record<string, readonly string[]>> } = {}): PlanResult {
  if (!query || query.length > 512) return { kind: 'not_applicable' };
  const toks = tokenize(query);
  let lead = 0;
  while (lead < toks.length && POLITE.has(toks[lead].lower)) lead++;
  const hasAux = toks.some(t => AUX.has(t.lower));

  const signatures = opts.signatures ?? LINK_SIGNATURES;
  const headTypes = mergeHeadTypes(opts.headTypes);
  const lexicon = opts.extraLexicon?.length ? [...LEXICON, ...opts.extraLexicon].sort((a, b) => b.words.length - a.words.length) : LEXICON;
  const rels: Rel[] = [];
  const used = new Array<boolean>(toks.length).fill(false);
  for (let i = 0; i < toks.length; i++) {
    if (used[i]) continue;
    for (const e of lexicon) {
      if (i + e.words.length > toks.length) continue;
      if (!e.words.every((word, j) => toks[i + j].lower === word)) continue;
      if (e.needsAux && !hasAux) continue;
      rels.push({ entry: e, from: i, to: i + e.words.length - 1 });
      for (let j = i; j < i + e.words.length; j++) used[j] = true;
      break;
    }
  }
  // An agent noun right after the question word is the question's head, not a
  // relation ("WHICH INVESTORS backed ...", "who among our FOUNDERS ...").
  // "WHO are the founders of ..." asks for the relation, so a bare who/whom heads only with "among"/"of".
  const headLead = toks.slice(lead, rels[0]?.from ?? lead);
  if (rels.length > 0 && rels[0].entry.form === 'agent' && rels[0].from > lead && WH.has(toks[lead]?.lower)
      && (!['who', 'whom'].includes(toks[lead].lower) || headLead.some(t => t.lower === 'among' || t.lower === 'of'))
      && headLead.every(t => WH.has(t.lower) || DETERMINERS.has(t.lower) || OTHER_MARKERS.has(t.lower) || HEAD_LEAD.has(t.lower))) {
    rels.shift();
  }
  // "the CO-INVESTORS in the companies X INVESTED IN": the co-relation already
  // walks out and back over that relation, so its verb is not another hop.
  // Keep the pre-fold verb positions for type-noun classification: the folded
  // verb still licenses the zero-relative complement ("companies X invested in").
  const activeVerbFroms = new Set(rels.filter(r => r.entry.form === 'verb').map(r => r.from));
  const co = rels.find(r => r.entry.form === 'co');
  if (co) for (let k = rels.length - 1; k >= 0; k--) if (rels[k] !== co && rels[k].entry.rel === co.entry.rel) rels.splice(k, 1);
  const relCount = rels.reduce((n, r) => n + (r.entry.form === 'co' ? 2 : 1), 0);
  if (relCount < 2) return { kind: 'not_applicable' };
  if (toks.some(t => t.lower === '"')) return { kind: 'unsupported', reason: 'quoted names are not planned' };

  for (const [i, t] of toks.entries()) {
    if (t.lower === 'and' && toks.slice(i + 1).some(n => BACKREF.has(n.lower))) continue;
    const why = REFUSE[t.lower] ?? (/^(1[89]|20)\d\d$/.test(t.lower) ? 'time' : undefined);
    if (why) return { kind: 'unsupported', reason: `${why} constraints are not planned ("${t.text}")` };
  }
  const tenseOf = new Map<Rel, EdgeStatusFilter>();
  const tenseTok = new Set<number>();
  for (let i = 0; i < toks.length; i++) {
    const usedTo = toks[i].lower === 'used' && toks[i + 1]?.lower === 'to';
    const status = usedTo ? 'all' : TENSE[toks[i].lower];
    if (!status) continue;
    const marker = query.slice(toks[i].start, toks[usedTo ? i + 1 : i].end);
    let j = i + (usedTo ? 2 : 1);
    while (j < toks.length && DETERMINERS.has(toks[j].lower)) j++;
    const rel = rels.find(r => r.from === j);
    if (!rel) return { kind: 'unsupported', reason: `time constraints are not planned ("${marker}")` };
    if (relationSemantics(rel.entry.rel) !== 'state') return { kind: 'unsupported', reason: `${rel.entry.rel} does not end, so "${marker}" is not planned` };
    tenseOf.set(rel, status);
    tenseTok.add(i);
    if (usedTo) tenseTok.add(i + 1);
  }
  for (const r of rels) if (!tenseOf.has(r) && toks[r.from].lower === 'worked' && r.entry.rel === 'works_at') tenseOf.set(r, 'all');
  if (relCount > MAX_CHAIN_HOPS) return { kind: 'unsupported', reason: `more than ${MAX_CHAIN_HOPS} relations` };

  // Suffix/position indexes keep type-noun classification linear even when the
  // co-relation fold removed the verb that grammatically licenses the complement.
  const activeVerbAfter = new Array<boolean>(toks.length).fill(false);
  let seenActiveVerb = false;
  for (let i = toks.length - 1; i >= 0; i--) {
    activeVerbAfter[i] = seenActiveVerb;
    if (activeVerbFroms.has(i)) seenActiveVerb = true;
  }
  const passiveAt = new Set(rels.filter(r => r.entry.form === 'passive').map(r => r.from));
  const outAt = new Set(rels.filter(r => r.entry.form === 'out').map(r => r.from));
  const outRelationAfter = new Array<boolean>(toks.length).fill(false);
  let seenOutRelation = false;
  for (let i = toks.length - 1; i >= 0; i--) {
    outRelationAfter[i] = seenOutRelation;
    if (outAt.has(i)) seenOutRelation = true;
  }
  const TYPE_COMPLEMENT_WINDOW = 6;

  // Classify every non-relation token; leftovers form the anchor.
  let headTypeOptions: readonly string[] | null = null;
  let excludeAnchor = false;
  const complementTypeOptions: Array<readonly string[]> = [];
  const leftover: number[] = [];
  for (let i = 0; i < toks.length; i++) {
    if (used[i] || tenseTok.has(i)) continue;
    const l = toks[i].lower;
    if (OTHER_MARKERS.has(l)) { excludeAnchor = true; continue; }
    if (l === "'s" || l === 'and' || GENERIC_HEADS.has(l)) continue;
    if (WH.has(l) || AUX.has(l) || DETERMINERS.has(l) || RELATIVE.has(l) || PREPS.has(l) || POLITE.has(l) || l === 'by' || l === 'whose') {
      if ((l === 'who' || l === 'whom') && headTypeOptions === null && i === lead) headTypeOptions = ['person'];
      continue;
    }
    if (headTypes[l]) {
      const leading = toks.slice(0, i).every(t =>
        WH.has(t.lower) || POLITE.has(t.lower) || DETERMINERS.has(t.lower) || HEAD_LEAD.has(t.lower) || OTHER_MARKERS.has(t.lower));
      // Type words inside a candidate name ("Widget Project Example", or
      // lowercase "alex partner example") are evidence for the name unless
      // they occupy a grammatical type position: the question head, before a
      // relative pronoun, passive relation, validated tense-marked passive, or
      // prepositional outgoing relation, or the first lowercase token of a
      // zero-relative candidate run that is followed by an active relation
      // ("the projects Acme built"). The last form is inherently ambiguous
      // with an entity whose name starts with a lowercase type word; the parser
      // prefers the documented chain grammar only when that later verb exists.
      const followedByRelative = RELATIVE.has(toks[i + 1]?.lower ?? '');
      const prev = toks[i - 1]?.lower ?? '';
      const startsCandidateRun = i === 0 || used[i - 1] || WH.has(prev) || POLITE.has(prev) || DETERMINERS.has(prev)
        || HEAD_LEAD.has(prev) || OTHER_MARKERS.has(prev) || GENERIC_HEADS.has(prev) || AUX.has(prev) || RELATIVE.has(prev)
        || PREPS.has(prev) || TENSE[prev] !== undefined;
      const followedByRelation = startsCandidateRun && rels.some(r => r.from === i + 1 && r.entry.form === 'passive');
      const followedByActiveRelation = activeVerbAfter[i] === true;
      let passiveStart = i + 1;
      while (passiveStart <= i + TYPE_COMPLEMENT_WINDOW && tenseTok.has(passiveStart)) passiveStart++;
      while (passiveStart <= i + TYPE_COMPLEMENT_WINDOW && passiveStart < toks.length && DETERMINERS.has(toks[passiveStart].lower)) passiveStart++;
      const followedByTensedPassive = startsCandidateRun && passiveStart > i + 1 && passiveStart <= i + TYPE_COMPLEMENT_WINDOW && passiveAt.has(passiveStart);
      const followedByOutRelation = startsCandidateRun && PREPS.has(toks[i + 1]?.lower ?? '') && outRelationAfter[i] === true;
      const zeroRelativeType = startsCandidateRun && followedByActiveRelation && toks[i].text === l;
      if (!leading && !followedByRelative && !followedByRelation && !followedByTensedPassive && !followedByOutRelation && !zeroRelativeType) {
        leftover.push(i);
        continue;
      }
      const explicitHeadNoun = (toks[i - 1]?.lower === 'which' || toks[i - 1]?.lower === 'what') && DO_AUX.has(toks[i + 1]?.lower ?? '');
      const backrefHeadNoun = (toks[i - 1]?.lower === 'which' || toks[i - 1]?.lower === 'what') && rels.some(r =>
        r.entry.form === 'verb' && r.from === i + 1 && BACKREF.has(toks[r.to + 1]?.lower ?? ''));
      const answerHeadNoun = explicitHeadNoun || backrefHeadNoun;
      const typeOptions = headTypes[l];
      const complementKey = (options: readonly string[]) => options.join('\u0001');
      if (answerHeadNoun) {
        if (headTypeOptions === null) headTypeOptions = typeOptions;
        else {
          const overlap: string[] = headTypeOptions.filter(t => typeOptions.includes(t));
          if (overlap.length === 0) return { kind: 'unsupported', reason: 'the question has multiple answer types' };
          headTypeOptions = overlap;
        }
      } else if (leading && headTypeOptions === null) headTypeOptions = typeOptions;
      else if (!complementTypeOptions.some(options => complementKey(options) === complementKey(typeOptions))) {
        complementTypeOptions.push(typeOptions);
      }
      continue;
    }
    leftover.push(i);
  }
  if (leftover.length === 0) return { kind: 'unsupported', reason: 'no entity named' };
  if (!leftover.every((idx, k) => k === 0 || idx === leftover[k - 1] + 1)) return { kind: 'unsupported', reason: 'more than one candidate entity' };
  const aStart = leftover[0];
  const aEnd = leftover[leftover.length - 1];
  const anchor = query.slice(toks[aStart].start, toks[aEnd].end).trim();
  if (anchor.length === 0 || anchor.length > 80) return { kind: 'unsupported', reason: 'entity name out of bounds' };
  if (rels.some(r => r.from <= aEnd && r.to >= aStart)) return { kind: 'unsupported', reason: 'entity name overlaps a relation' };

  // Order hops anchor-outward. The main-clause verb ("WHO founded ...",
  // "which companies DID ... back") is always outermost; the rest order by
  // how many content tokens separate them from the anchor, nouns binding
  // tighter than verbs at equal distance.
  const scaffold = (l: string) => TENSE[l] !== undefined || WH.has(l) || AUX.has(l) || DETERMINERS.has(l) || POLITE.has(l) || OTHER_MARKERS.has(l) || GENERIC_HEADS.has(l) || headTypes[l] !== undefined;
  const isVerb = (r: Rel) => r.entry.form === 'verb' || r.entry.form === 'passive';
  const startsWithWh = lead < toks.length && WH.has(toks[lead].lower);
  // "which companies DID alice back": the auxiliary is followed by its subject,
  // not by a relation ("which parties HAVE invested in" is perfect tense).
  const auxInverted = startsWithWh && toks.slice(lead + 1, lead + 4).some((t, k) => DO_AUX.has(t.lower) && !used[lead + 2 + k]);
  const lastRel = rels.reduce((a, b) => (b.from > a.from ? b : a));
  const isMain = (r: Rel) => isVerb(r) && (
    (startsWithWh && toks.slice(0, r.from).every(t => scaffold(t.lower))) ||
    (auxInverted && r === lastRel && r.to === toks.length - 1)
  );
  const skip = (l: string) => TENSE[l] !== undefined || l === 'used' || DETERMINERS.has(l) || PREPS.has(l) || RELATIVE.has(l) || AUX.has(l) || OTHER_MARKERS.has(l) || l === "'s" || l === 'by' || l === 'whose';
  const dist = (r: Rel) => {
    const [a, b] = r.to < aStart ? [r.to + 1, aStart] : [aEnd + 1, r.from];
    return toks.slice(a, b).filter((t, k) => !used[a + k] && !skip(t.lower)).length + toks.slice(a, b).filter((_, k) => used[a + k]).length;
  };
  const nounish = (r: Rel) => (isVerb(r) ? 1 : 0);
  const possessive = (r: Rel) => (r.entry.words[0] === "'s" && r.from === aEnd + 1 ? 0 : 1);
  const ordered = [...rels].sort((a, b) =>
    Number(isMain(a)) - Number(isMain(b)) || possessive(a) - possessive(b) || dist(a) - dist(b) || nounish(a) - nounish(b) || a.from - b.from);

  const hops: ChainHop[] = [];
  const phrases: string[] = [];
  for (const r of ordered) {
    const anchorOnLeft = aEnd < r.from && !BACKREF.has(toks[r.to + 1]?.lower ?? '');
    const lts = linkFamily(r.entry.rel);
    const phrase = query.slice(toks[r.from].start, toks[r.to].end);
    if (r.entry.form === 'co') {
      hops.push({ linkTypes: lts, toward: 'object' }, { linkTypes: lts, toward: 'subject' });
      excludeAnchor = true;
      phrases.push(phrase, phrase);
      continue;
    }
    let toward: 'object' | 'subject';
    switch (r.entry.form) {
      case 'verb': toward = anchorOnLeft ? 'object' : 'subject'; break;
      case 'passive': toward = anchorOnLeft ? 'subject' : 'object'; break;
      case 'agent': toward = 'subject'; break;
      case 'out': toward = 'object'; break;
    }
    const status = tenseOf.get(r);
    hops.push({ linkTypes: lts, toward, ...(status ? { status } : {}) });
    phrases.push(phrase);
  }
  if (hops.length > MAX_CHAIN_HOPS) return { kind: 'unsupported', reason: `more than ${MAX_CHAIN_HOPS} relations` };

  // Co-relation shape: the last hop walks back over the relation just walked.
  const last = hops[hops.length - 1];
  const prev = hops[hops.length - 2];
  if (prev && last.linkTypes[0] === prev.linkTypes[0] && last.toward !== prev.toward) excludeAnchor = true;

  // Type coherence along the chain, then the head noun on the last hop.
  const landingTypes = (h: ChainHop): Set<string> | null => {
    const sig = signatures[h.linkTypes[0]];
    return sig ? new Set(h.toward === 'object' ? sig.object : sig.subject) : null;
  };
  const entryTypes = (h: ChainHop): Set<string> | null => {
    const sig = signatures[h.linkTypes[0]];
    return sig ? new Set(h.toward === 'object' ? sig.subject : sig.object) : null;
  };
  const constrainedTypes = (h: ChainHop): Set<string> | null => {
    if (h.nodeTypes?.length) return new Set(h.nodeTypes);
    if (h.nodeType) return new Set([h.nodeType]);
    return null;
  };
  const intersectTypes = (a: Iterable<string>, b: Iterable<string>): string[] => {
    const right = new Set(b);
    return [...new Set(a)].filter(t => right.has(t)).sort();
  };
  const constrainLanding = (h: ChainHop, allowed: readonly string[]): ChainHop | null => {
    const existing = constrainedTypes(h);
    const narrowed = existing ? intersectTypes(existing, allowed) : [...new Set(allowed)].sort();
    if (narrowed.length === 0) return null;
    const base = { ...h };
    delete base.nodeType;
    delete base.nodeTypes;
    return narrowed.length === 1 ? { ...base, nodeType: narrowed[0] } : { ...base, nodeTypes: narrowed };
  };

  // A complement noun ("the companies Alice invested in") constrains the
  // intermediate node it names. The noun may legitimately cover several page
  // types; keep that whole narrowed set instead of dropping the constraint.
  // Two-hop chains have exactly one intermediate; in longer chains apply a
  // complement only when exactly one intermediate hop can produce it rather
  // than guessing the nested noun phrase order.
  for (const options of complementTypeOptions) {
    const candidates = hops.slice(0, -1).map((h, i) => {
      const landing = landingTypes(h);
      const nextEntry = entryTypes(hops[i + 1]);
      if (!landing || !nextEntry) return { index: i, types: [] };
      return { index: i, types: intersectTypes(intersectTypes(landing, options), nextEntry) };
    }).filter(entry => entry.types.length > 0);
    if (candidates.length === 0) return { kind: 'unsupported', reason: `the question names ${options.join('/')} pages but no chain step returns them` };
    const candidate = hops.length === 2 ? candidates[0] : (candidates.length === 1 ? candidates[0] : null);
    if (!candidate) continue;
    const constrained = constrainLanding(hops[candidate.index], candidate.types);
    if (!constrained) {
      const named = constrainedTypes(hops[candidate.index]);
      return { kind: 'unsupported', reason: `the question names both ${[...(named ?? [])].join('/')} and ${candidate.types.join('/')} for one chain step` };
    }
    hops[candidate.index] = constrained;
  }

  let types: Set<string> | null = null;
  for (const h of hops) {
    const sig = signatures[h.linkTypes[0]];
    if (!sig) return { kind: 'unsupported', reason: `the relation ${h.linkTypes[0]} has no chain signature` };
    const entry = new Set(h.toward === 'object' ? sig.subject : sig.object);
    if (types && ![...types].some(t => entry.has(t))) return { kind: 'unsupported', reason: 'the relations do not chain (page types disagree)' };
    types = constrainedTypes(h) ?? new Set(h.toward === 'object' ? sig.object : sig.subject);
  }
  if (headTypeOptions) {
    const compatible = intersectTypes(headTypeOptions, types!);
    if (compatible.length === 0) return { kind: 'unsupported', reason: `the question asks for ${headTypeOptions.join('/')} pages but the last relation returns ${[...types!].join('/')}` };
    if (compatible.length < types!.size) {
      const index = hops.length - 1;
      const constrained = constrainLanding(hops[index], compatible);
      if (!constrained) return { kind: 'unsupported', reason: `the question has incompatible answer types ${compatible.join('/')}` };
      hops[index] = constrained;
    }
  }
  return { kind: 'plan', plan: { anchor, hops, excludeAnchor, phrases } };
}


/**
 * Does this query count as relational for ranking decisions (keyword-arm
 * confidence, intent weighting)? A planned multi-relation question counts only
 * when the planner is on, so planner-off search is exactly today's.
 */
export function isRelationalQuery(query: string, plannerOn: boolean): boolean {
  if (parseRelationalQuery(query) !== null) return true;
  return plannerOn && parseRelationalPlan(query).kind === 'plan';
}
