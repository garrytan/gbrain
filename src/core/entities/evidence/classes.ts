/**
 * Dedupe v2 (GST-3609): every candidate pair with its evidence, its verdict and its classes, plus the counts
 * `gbrain dedupe classes` prints and the seeded sample `gbrain dedupe sample` exports for labelling. Read-only: nothing
 * here links, edits or removes anything; the only write is the Exa cache and spend total of a live Exa run.
 *
 * Steps: people.ts builds the pairs and their base class; C4 (same full name with two or more words, the same company,
 * two or more pages linking both, no other person page of that name) is read from backlinks for the name-only pairs that
 * qualify; email.ts and messaging.ts add local signals; combine.ts decides. With Exa on, the pairs still waiting whose
 * base is C2 or C5, with no contradiction and no private, family or minor page, get one query per page (exa.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import { exaQueryForPerson, markRestricted, scanPeople, stillSendsQuery, pageKey, type BaseClass, type CandidatePair, type PersonPage } from './people.ts';
import { emailSignals, readEmailIndex } from './email.ts';
import { messagingSignals, readMessagingIndex } from './messaging.ts';
import { resolveExa, type ExaMode, type ExaQuery, type ExaReport, type ExaSettings } from './exa.ts';
import { PAIR_CLASSES, VERDICTS, classesOf, combine, type PairClass, type Signal, type Verdict } from './combine.ts';
import { isKnownGivenName, NAME_TITLE_TOKENS, nameWords, namesAgree, parsePersonName, sameGivenName, sameTransliteration, transliterationNamesMatch } from '../name-variants.ts';

export const DEDUPE_CLASSES_SCHEMA_VERSION = 1 as const;

export interface PairMember { source_id: string; slug: string; title: string }
export interface ClassifiedPair {
  id: string;
  members: [PairMember, PairMember];
  base: BaseClass;
  signals: Signal[];
  classes: PairClass[];
  verdict: Verdict;
  reason: string;
  score: number;
  why: string[];
  email_off?: string;
  /**
   * Why the pair never links automatically, whatever its evidence: a family or minor page, a page that is not a person,
   * a page not every reader may read, or names that disagree where neither is shaped like a handle (namesHold).
   */
  hold?: 'family' | 'minor' | 'not_a_person' | 'restricted' | 'names_disagree';
}

export interface ClassesReport {
  schema_version: typeof DEDUPE_CLASSES_SCHEMA_VERSION;
  pairs: number;
  classes: Record<PairClass, number>;
  verdicts: Record<Verdict, number>;
  skipped: { large_groups: number; already_linked: number; decided_apart: number; no_class: number; copies: number };
  email: { pages: number };
  messaging: { pages: number; chats: number; one_to_one: number; too_large: number; segmented_page: { read: number; set_aside: number; pages: Array<{ source_id: string; slug: string }> }; signal: 'no reader' };
  exa: ExaReport | { mode: 'off' };
}

export interface ClassifyOptions {
  sourceId?: string;
  exa?: { mode: ExaMode; settings: ExaSettings; apiKey?: string | (() => string | null); fetch?: typeof fetch };
}

const member = (p: PersonPage): PairMember => ({ source_id: p.source_id, slug: p.slug, title: p.title });
const companyKey = (s: string | null) => s?.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || null;

async function linkersOf(engine: BrainEngine, p: PersonPage, cache: Map<string, Set<string>>): Promise<Set<string>> {
  const key = pageKey(p);
  const hit = cache.get(key);
  if (hit) return hit;
  const out = new Set((await engine.getBacklinks(p.slug, { sourceId: p.source_id })).map(l => pageKey({ source_id: l.from_source_id, slug: l.from_slug })));
  cache.set(key, out);
  return out;
}

export async function classifyPairs(engine: BrainEngine, opts: ClassifyOptions = {}): Promise<{ report: ClassesReport; pairs: ClassifiedPair[] }> {
  const scan = await scanPeople(engine, !!opts.exa);
  const candidates = opts.sourceId ? scan.pairs.filter(p => p.a.source_id === opts.sourceId || p.b.source_id === opts.sourceId) : scan.pairs;
  const email = await readEmailIndex(engine, scan.people);
  const messaging = await readMessagingIndex(engine, scan.countryCode);
  const linkers = new Map<string, Set<string>>();

  const local = new Map<string, { pair: CandidatePair; signals: Set<Signal>; emailOff?: string }>();
  for (const pair of candidates) {
    const { a, b } = pair;
    const signals = new Set<Signal>();
    const e = emailSignals(email, scan.carriers, a, b);
    for (const s of e.signals) signals.add(s);
    for (const s of messagingSignals(messaging, scan.carriers, a, b)) signals.add(s);
    if (pair.base === 'C5' && a.strict === b.strict && a.strict.includes(' ') && scan.nameCounts.get(a.strict) === 2
      && companyKey(a.company) && companyKey(a.company) === companyKey(b.company)) {
      const [la, lb] = [await linkersOf(engine, a, linkers), await linkersOf(engine, b, linkers)];
      const shared = [...la].filter(k => lb.has(k) && k !== pageKey(a) && k !== pageKey(b)).length;
      if (shared >= 2) signals.add('C4');
    }
    local.set(pair.id, { pair, signals, ...(e.disabled ? { emailOff: e.disabled } : {}) });
  }

  let exa: ClassesReport['exa'] = { mode: 'off' };
  if (opts.exa) {
    await markRestricted(engine, scan.people.values());
    const queries: ExaQuery[] = [];
    const blocked: ExaReport['blocked'] = {};
    const byPage = new Map<string, Awaited<ReturnType<typeof exaQueryForPerson>>>();
    const asked = new Map<string, [ExaQuery, ExaQuery]>();
    const pagesOf = new Map<string, PersonPage[]>();
    const queryFor = async (p: PersonPage) => {
      const key = pageKey(p);
      const cached = byPage.get(key);
      if (cached) return cached;
      const q = await exaQueryForPerson(engine, p);
      if ('blocked' in q) blocked[q.blocked] = (blocked[q.blocked] ?? 0) + 1;
      byPage.set(key, q);
      return q;
    };
    for (const { pair, signals } of local.values()) {
      if (pair.base !== 'C2' && pair.base !== 'C5') continue;
      if (combine(evidenceOf(pair, signals)).verdict !== 'wait' || signals.has('Mx')) continue;
      const [qa, qb] = await Promise.all([queryFor(pair.a), queryFor(pair.b)]);
      if ('blocked' in qa || 'blocked' in qb) continue;
      if (qa.query === qb.query) { signals.add('X0'); continue; }
      queries.push(qa, qb);
      for (const [q, p] of [[qa, pair.a], [qb, pair.b]] as const) pagesOf.set(q.query, [...pagesOf.get(q.query) ?? [], p]);
      asked.set(pair.id, [qa, qb]);
    }
    const resolved = await resolveExa(engine, queries, blocked, { ...opts.exa, recheck: async (query) => {
      for (const p of pagesOf.get(query) ?? []) if (!(await stillSendsQuery(engine, p, query))) return false;
      return true;
    } });
    exa = resolved.report;
    for (const [id, [qa, qb]] of asked) {
      const [ua, ub] = [resolved.hits.get(qa.query), resolved.hits.get(qb.query)];
      if (!ua || !ub) continue;
      local.get(id)!.signals.add(ua === ub ? 'X1' : 'X2');
    }
  }

  const pairs: ClassifiedPair[] = [];
  const report: ClassesReport = {
    schema_version: DEDUPE_CLASSES_SCHEMA_VERSION, pairs: 0,
    classes: Object.fromEntries(PAIR_CLASSES.map(c => [c, 0])) as Record<PairClass, number>,
    verdicts: Object.fromEntries(VERDICTS.map(v => [v, 0])) as Record<Verdict, number>,
    skipped: scan.skipped, email: { pages: email.pages },
    messaging: { pages: messaging.pages, chats: messaging.chats, one_to_one: messaging.one_to_one, too_large: messaging.too_large,
      segmented_page: { read: messaging.segmented.read, set_aside: messaging.segmented.set_aside.length, pages: messaging.segmented.set_aside }, signal: 'no reader' },
    exa,
  };
  const formerLeadIds = new Set<number>();
  for (const { pair } of local.values()) {
    if (pair.base !== 'C2' || pair.a.hold || pair.b.hold || pair.a.nonPerson || pair.b.nonPerson || pair.a.restricted || pair.b.restricted) continue;
    if (!namesHold(pair)) continue;
    const split = sameGivenDifferentSurname(pair.a.title, pair.b.title);
    if (!split) continue;
    if (frontmatterMentionsFormerName(pair.a, pair.b.title, split.bSurname) || frontmatterMentionsFormerName(pair.b, pair.a.title, split.aSurname)) continue;
    formerLeadIds.add(pair.a.page_id);
    formerLeadIds.add(pair.b.page_id);
  }
  const leadByPageId = new Map<number, string>();
  if (formerLeadIds.size) {
    const ids = [...formerLeadIds];
    for (const row of await engine.pageCollapseFacts(ids, ids)) leadByPageId.set(row.id, row.lead ?? '');
  }
  for (const { pair, signals, emailOff } of local.values()) {
    const evidence = evidenceOf(pair, signals);
    const decided = combine(evidence);
    const classes = classesOf(evidence);
    report.pairs++;
    report.verdicts[decided.verdict]++;
    for (const c of classes) report.classes[c]++;
    const preHold = pair.a.hold ?? pair.b.hold ?? (evidence.nonPerson ? 'not_a_person' as const : null)
      ?? (pair.a.restricted || pair.b.restricted ? 'restricted' as const : null);
    let hold: ClassifiedPair['hold'] = preHold ?? undefined;
    if (!hold && namesHold(pair)) {
      const surnameSplit = pair.base === 'C2' ? sameGivenDifferentSurname(pair.a.title, pair.b.title) : null;
      const marriedMatch = surnameSplit && (
        frontmatterMentionsFormerName(pair.a, pair.b.title, surnameSplit.bSurname)
        || frontmatterMentionsFormerName(pair.b, pair.a.title, surnameSplit.aSurname)
        || bodyMentionsFormerSurname(leadByPageId.get(pair.a.page_id) ?? '', pair.a.title, surnameSplit.bSurname)
        || bodyMentionsFormerSurname(leadByPageId.get(pair.b.page_id) ?? '', pair.b.title, surnameSplit.aSurname)
      );
      if (!marriedMatch) hold = 'names_disagree';
    }
    pairs.push({ id: pair.id, members: [member(pair.a), member(pair.b)], base: pair.base, signals: [...signals].sort(), classes,
      verdict: decided.verdict, reason: decided.reason, score: decided.score, why: pair.why, ...(emailOff ? { email_off: emailOff } : {}), ...(hold ? { hold } : {}) });
  }
  pairs.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return { report, pairs };
}

/**
 * Two names that do not agree never link automatically unless:
 * - one of them is shaped like a handle (one word of 3+ chars, no digit, not a known given name), OR
 * - they are transliteration/spelling variants of the same full name (same surname with transliterated given name,
 *   or vice versa), OR (checked in classifyPairs for C2) same given name with an explicit former/maiden name reference.
 * Two full names that otherwise disagree, a title with a digit, and a one-word known given name (`Sarah`) stay held.
 */
function namesHold(pair: CandidatePair): boolean {
  if (pair.names === true) return false;
  const titles = [pair.a.title.trim(), pair.b.title.trim()];
  if (titles.some(t => /\d/.test(t))) return true;
  const oneGivenName = (t: string) => { const w = nameWords(t); return w.length === 1 && isKnownGivenName(w[0]!); };
  if (titles.some(oneGivenName)) return true;
  if (titles.some(t => t.length >= 3 && !/\s/.test(t))) return false;
  if (transliterationNamesMatch(titles[0]!, titles[1]!)) return false;
  return true;
}

function sameGivenDifferentSurname(a: string, b: string): { aSurname: string; bSurname: string } | null {
  if (/[@\d]/.test(`${a}${b}`)) return null;
  const x = parsePersonName(a).core;
  const y = parsePersonName(b).core;
  if (x.length < 2 || x.length !== y.length) return null;
  const last = x.length - 1;
  if (x[last] === y[last] || x[last]!.length < 2 || y[last]!.length < 2) return null;
  const givenMatch = x.slice(0, last).every((w, i) => w === y[i] || sameGivenName(w, y[i]!) || sameTransliteration(w, y[i]!));
  return givenMatch ? { aSurname: x[last]!, bSurname: y[last]! } : null;
}

function frontmatterMentionsFormerName(page: PersonPage, otherTitle: string, otherSurname: string): boolean {
  if (page.explicitFormerNames?.some(entry => {
    const core = parsePersonName(entry).core;
    if (core.length === 1) return core[0] === otherSurname;
    return core.length >= 2 && core.at(-1) === otherSurname && namesAgree(entry, otherTitle) === true;
  })) return true;
  if (page.aliases?.some(entry => {
    const core = parsePersonName(entry).core;
    return core.length >= 2 && core.at(-1) === otherSurname && namesAgree(entry, otherTitle) === true;
  })) return true;
  return false;
}

const RELATIVE_CUE_RE = /\b(?:mother|father|mom|dad|wife|husband|spouse|sister|brother|daughter|son|parent|grandmother|grandfather|aunt|uncle|cousin)\b/i;
const NEE_CUE_RE = /\b(?:n[eé]e|Née)\b[\s:,-]+([\p{L}'’-]+)(?:\s+([\p{L}'’-]+))?/gu;
const MAIDEN_CUE_RE = /\bmaiden\s+name\b[\s:,-]+([\p{L}'’-]+)(?:\s+([\p{L}'’-]+))?/giu;
const FORMERLY_CUE_RE = /\bformerly\b(?:\s+(?:known\s+as|named))?[\s:,-]+([\p{L}'’-]+)(?:\s+([\p{L}'’-]+))?/giu;
const PAREN_BORN_CUE_RE = /\(\s*born\s+([\p{L}'’-]+)(?:\s+([\p{L}'’-]+))?\s*\)/giu;
const BORN_PREPOSITIONS = new Set(['in', 'at', 'on', 'to', 'near', 'from', 'around', 'between', 'during', 'before', 'after', 'under', 'into']);
const SUBJECT_PRONOUN_START_RE = /^(?:she|he|they)(?:\s+(?:was|is|were))?$/i;

function cueAttachedToSubject(body: string, matchIndex: number, subjectGiven: string, subjectSurname: string, opts: { allowSentenceStart?: boolean; allowPronounStart?: boolean } = {}): boolean {
  const prefix = body.slice(Math.max(0, matchIndex - 80), matchIndex);
  const sentenceStart = Math.max(prefix.lastIndexOf('.'), prefix.lastIndexOf('!'), prefix.lastIndexOf('?'), prefix.lastIndexOf('\n')) + 1;
  const sentencePrefix = prefix.slice(sentenceStart);
  if (RELATIVE_CUE_RE.test(sentencePrefix)) return false;
  const trimmed = sentencePrefix.replace(/^[\s•*-]+/, '').replace(/[\s(,;:\-—–]+$/, '');
  if (!trimmed) return opts.allowSentenceStart === true;
  if (opts.allowPronounStart && SUBJECT_PRONOUN_START_RE.test(trimmed)) return true;
  const clause = trimmed.slice(Math.max(trimmed.lastIndexOf(','), trimmed.lastIndexOf(';'), trimmed.lastIndexOf(':'), trimmed.lastIndexOf('&'), trimmed.lastIndexOf('/')) + 1);
  const beforeWords = nameWords(clause);
  if (!subjectSurname || !subjectGiven || beforeWords.at(-1) !== subjectSurname) return false;
  const givenWindow = beforeWords.slice(0, -1).filter(w => !NAME_TITLE_TOKENS.has(w)).slice(-2);
  return givenWindow.some(w => w === subjectGiven
    || sameGivenName(w, subjectGiven)
    || sameTransliteration(w, subjectGiven)
    || (w.length === 1 && subjectGiven.startsWith(w)));
}

function surnameMatchesCandidate(firstWord: string, secondWord: string | undefined, subjectGiven: string, otherSurname: string): boolean {
  const w1s = nameWords(firstWord);
  if (!w1s.length) return false;
  if (w1s.includes(otherSurname)) return true;
  const w1 = w1s[0]!;
  const w2s = secondWord ? nameWords(secondWord) : [];
  return Boolean(w2s.includes(otherSurname) && (w1 === subjectGiven || sameGivenName(w1, subjectGiven) || sameTransliteration(w1, subjectGiven)));
}

function bodyMentionsFormerSurname(body: string, subjectTitle: string, otherSurname: string): boolean {
  if (!body || otherSurname.length < 2) return false;
  const subjCore = parsePersonName(subjectTitle).core;
  const subjectGiven = subjCore[0] ?? '';
  const subjectSurname = subjCore.at(-1) ?? '';

  NEE_CUE_RE.lastIndex = 0;
  for (let m = NEE_CUE_RE.exec(body); m; m = NEE_CUE_RE.exec(body)) {
    if (!cueAttachedToSubject(body, m.index, subjectGiven, subjectSurname)) continue;
    if (surnameMatchesCandidate(m[1]!, m[2], subjectGiven, otherSurname)) return true;
  }

  MAIDEN_CUE_RE.lastIndex = 0;
  for (let m = MAIDEN_CUE_RE.exec(body); m; m = MAIDEN_CUE_RE.exec(body)) {
    if (!cueAttachedToSubject(body, m.index, subjectGiven, subjectSurname, { allowSentenceStart: true })) continue;
    if (surnameMatchesCandidate(m[1]!, m[2], subjectGiven, otherSurname)) return true;
  }

  FORMERLY_CUE_RE.lastIndex = 0;
  for (let m = FORMERLY_CUE_RE.exec(body); m; m = FORMERLY_CUE_RE.exec(body)) {
    const w1s = nameWords(m[1] ?? '');
    const w1 = w1s[0] ?? '';
    const w2s = m[2] ? nameWords(m[2]) : [];
    // Full name after "formerly [known as|named]" (e.g. "Iris Mabry, formerly known as Iris Yilmaz" or "She was formerly Iris Yilmaz")
    if (w2s.includes(otherSurname) && (w1 === subjectGiven || sameGivenName(w1, subjectGiven) || sameTransliteration(w1, subjectGiven))
      && cueAttachedToSubject(body, m.index, subjectGiven, subjectSurname, { allowSentenceStart: true, allowPronounStart: true })) return true;
    // Parenthetical surname directly after the subject's name (e.g. "Iris Mabry (formerly Yilmaz)")
    const before = body.slice(Math.max(0, m.index - 40), m.index);
    const tail = body.slice(m.index + m[0].length, m.index + m[0].length + 4);
    if (w1s.includes(otherSurname) && /\(\s*$/.test(before) && /^\s*\)/.test(tail)
      && cueAttachedToSubject(body, m.index, subjectGiven, subjectSurname)) return true;
  }

  PAREN_BORN_CUE_RE.lastIndex = 0;
  for (let m = PAREN_BORN_CUE_RE.exec(body); m; m = PAREN_BORN_CUE_RE.exec(body)) {
    const w1 = nameWords(m[1] ?? '')[0] ?? '';
    if (!w1 || BORN_PREPOSITIONS.has(w1)) continue;
    if (!cueAttachedToSubject(body, m.index, subjectGiven, subjectSurname)) continue;
    if (surnameMatchesCandidate(m[1]!, m[2], subjectGiven, otherSurname)) return true;
  }

  return false;
}

const evidenceOf = (pair: CandidatePair, signals: ReadonlySet<Signal>) =>
  ({ base: pair.base, names: pair.names, signals, sensitive: !!(pair.a.hold || pair.b.hold), nonPerson: pair.a.nonPerson || pair.b.nonPerson });

/** A seeded random sample of the pairs in one class (seededPick of the id-sorted pairs); every pair when fewer. */
export function samplePairs(pairs: ClassifiedPair[], cls: PairClass, n: number, seed: number): ClassifiedPair[] {
  return seededPick(pairs.filter(p => p.classes.includes(cls)), n, seed);
}

/** A seeded random pick (mulberry32 shuffle of the items in their given order); every item when fewer. */
export function seededPick<T>(items: readonly T[], n: number, seed: number): T[] {
  const pool = [...items];
  let t = seed >>> 0;
  const rand = () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, n);
}
