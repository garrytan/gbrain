/**
 * #13260: which of two open facts about one entity is the newer answer to the same question. "Alice is at Globex these
 * days" shares fewer words with "Where does Alice work?" than "Alice works at Acme" does, so ranking by relevance alone
 * puts the older job first. deriveSlotEnds (slots.ts) hides an older value only when the wording proves a change; this
 * only orders facts, so it also reads wordings that leave both open. Nothing is written.
 */
import type { BrainEngine } from '../engine.ts';
import type { FactRowSqlShape } from '../engine-sql/facts.ts';
import { factRecency, literalTerms, readNewerEntityFacts, type FactPoolFilters, type FactPoolScope } from '../search/fact-relevance.ts';
import { hasHistoryCue } from '../search/facts-arm.ts';
import { applySlotEnds } from '../search/slot-ends.ts';
import { askedDimensions } from '../search/slot-history.ts';
import { compareTrust, storedTrustTier } from '../trust/tier.ts';
import {
  allCues, cueIsUnrelated, deriveEntitySurfacePhrases, findPhraseMatches, HOBBY_TEAM_RE, isAboutSomethingElse, isSlotDimension, OTHER_PLAN_KIND_RE,
  SCOPED_SLOT_BASES, slotBaseDimension, SLOT_DIMENSIONS, SPECULATIVE_OR_NEGATED_TRANSITION_RE, THIRD_PARTY_SUBJECT_RE, unslottedMatchesScope, type SlotRow,
} from './slots.ts';

export interface OrderedFact {
  id: number; source_id?: string; entity_slug: string | null; fact: string; kind?: string | null;
  valid_from: Date | string | null; created_at?: Date | string | null;
  dimension?: string | null; attributed_to?: string | null; trust_tier?: string | null;
}

/** Sentences that state a value without a verb of change; the change verbs are slots.ts UNSLOTTED_TRANSITION_CUES. */
const STATED_VALUE_CUES: Readonly<Record<string, RegExp>> = {
  employer: /\b(?:(?:works|working|employed)\s+(?:at|for|by)\s+(?:the\s+)?(?-i:[\p{Lu}\p{N}])|is\s+(?:now|currently)\s+(?:at|with)\s+(?-i:\p{Lu})|is\s+(?:at|with)\s+(?-i:\p{Lu})[^.!?\n]{0,60}\b(?:now|these\s+days|nowadays|at\s+the\s+moment|full[- ]time)\b|started\s+(?:work(?:ing)?\s+)?(?:at|with)\s+(?-i:\p{Lu})|(?:got|took|accepted|has)\s+(?:an?|the)\s+(?:new\s+)?(?:job|position|role|offer)\s+(?:at|with|from)\s+(?-i:\p{Lu})|was\s+hired\s+by\s+(?-i:\p{Lu})|(?:employer|workplace)\s+is\s)/giu,
  location: /\b(?:(?:lives|resides|(?:is|are)\s+(?:now\s+|currently\s+)?(?:living|residing|based|headquartered))\s+in\s+(?-i:\p{Lu})|settled\s+(?:down\s+)?(?:there\b|in\s+(?-i:\p{Lu}))|(?:headquarters|hq|home(?:\s+city)?)\s+(?:is|are)\s+(?:now\s+)?in\s+(?-i:\p{Lu}))/giu,
  role: /\b(?:(?:is|works\s+as|serves\s+as)\s+(?:now\s+|currently\s+)?(?!\p{L}+ing\s+(?:an?|the|our|their|its|his|her|for)\s)(?:(?:the|a|an|our|their|its)\s+)?(?:new\s+|acting\s+|interim\s+)?(?:(?!(?:of|by|with|for|at|in|on|to|and|the)\s)[\p{L}&/-]+\s+){0,3}(?:chief|c[eftiomrps]o|[esa]?vp|president|director|head|manager|principal|partner|founder|chair(?:man|woman|person)?|engineer|architect|analyst|designer|officer|counsel|scientist|researcher|developer|editor|producer|professor|coordinator|specialist|consultant|recruiter)(?![\p{L}\p{N}-])|(?:title|role|position)\s+is\s)/giu,
  plan: /\b(?:is|are|stays?|remains?)\s+(?:now\s+|currently\s+)?on\s+(?:(?:the|a|an|its|their)\s+)?(?:(?:[\p{L}\p{N}_-]+\s+){1,3}(?:plan|tier|package|subscription)\b|(?:free|starter|basic|pro|team|business|enterprise)(?=\s*(?:$|[.,;!?(]|(?:as|now|since|these|from|for|until)\b)))/giu,
  status: /\b(?:(?:is|are)\s+(?:now\s+|currently\s+)?(?:(?:at|in|on)\s+)?(?:the\s+|a\s+|an\s+)?(?:pre-?seed|seed|series\s+[a-z]|active|paused|closed|archived|beta|ga|launched|deprecated|retired|on\s+hold|negotiation)(?=\s*(?:$|[.,;!?(]|(?:stage|phase|round|status|now|as\s+of|since|again)\b))|(?:raised|closed)\s+(?:its|a|an|the|their)\s+(?:[$€£]?\d[\d.,]*\s*(?:k|m|b|million|billion)?\s+)?(?:pre-?seed|seed|series\s+[a-z])\b)/giu,
  team: /\b(?:is\s+(?:now\s+|currently\s+)?(?:on|in|part\s+of)|works\s+(?:on|in))\s+(?!(?:the\s+)?same\b)(?:the\s+)?(?:[\p{L}\p{N}&/'-]+\s+){1,4}(?:team|department|division|squad)\b/giu,
  manager: /\b(?:reports\s+to|(?:manager|boss|supervisor)\s+is(?:\s+now)?|is\s+(?:now\s+)?managed\s+by)\s+(?:(?-i:\p{Lu})|(?:the|a|an|our|his|her|their|its)\s+(?:[\p{L}-]+\s+){0,3}(?:manager|director|head|lead|leader|president|chief|c[eftiomrps]o|[esa]?vp|founder|partner|officer|supervisor)(?![\p{L}\p{N}-]))/giu,
  vendor: /\b(?:(?:uses|buys\s+from|contracts\s+with)\s+(?-i:\p{Lu})[^.!?\n]{0,40}\bas\s+(?:its|their|the)\s+(?:[\p{L}-]+\s+){0,2}(?:vendor|supplier|provider)\b|(?:vendor|supplier|provider)\s+(?:is|of|for)\s)/giu,
  lead: /\b(?:(?:leads|heads|runs|oversees)\s|is\s+(?:now\s+)?(?:led|headed|run)\s+by\s+(?-i:\p{Lu})|(?:lead|leader|head)\s+(?:is|of|for|on)\s)/giu,
  compensation: /\b(?:(?:salary|pay|compensation|wage|stipend)\b[^.!?\n]{0,40}(?:[$€£]\s?\d|\d[\d.,]*\s*(?:k|m|b|bn|million|billion|usd|eur|gbp|dollars|euros|pounds)\b)|(?:earns|makes)\s+(?:about\s+|around\s+)?(?:[$€£]\s?\d|\d[\d.,]*\s*(?:k|m|b|bn|million|billion|usd|eur|gbp|dollars|euros|pounds)\b))/giu,
  budget: /\b(?:budget|spending\s+limit|spend(?:ing)?\s+cap)\b[^.!?\n]{0,40}(?:[$€£]\s?\d|\d[\d.,]*\s*(?:k|m|b|bn|million|billion|usd|eur|gbp|dollars|euros|pounds)\b)/giu,
  valuation: /\b(?:valuation|market\s+cap|valued\s+at)\b[^.!?\n]{0,40}(?:[$€£]\s?\d|\d[\d.,]*\s*(?:k|m|b|bn|million|billion|usd|eur|gbp|dollars|euros|pounds)\b)/giu,
};
/** Cues that name the attribute itself, so the entity follows it or is implied: "The budget of Acme is $2M". */
const ATTRIBUTE_NOUN_DIMENSIONS: ReadonlySet<string> = new Set(['compensation', 'budget', 'valuation']);
/** Said of a time that is over, or not here yet: neither is the current answer. */
const NOT_CURRENT_RE = /\b(?:used\s+to|formerly|previously|originally|back\s+(?:in|when)|(?:years?|months?|decades?)\s+ago|in\s+the\s+past|will|going\s+to|about\s+to|would|if|next\s+(?:week|month|quarter|year|spring|summer|fall|autumn|winter))\b/iu;
const HIRED_BY_NAME_RE = /(?-i:\p{Lu})[\p{L}\p{N}&.'’-]*\s+(?:has\s+)?(?:just\s+|recently\s+)?(?:hired|recruited|poached)\s+(.{1,60})/iu;
const LEFT_RE = /\b(?:left|quit|departed(?:\s+from)?|resigned\s+from|retired\s+from|was\s+(?:laid\s+off|fired)\s+(?:from|by)|no\s+longer\s+(?:at|with))\s+(.{1,60})/iu;

const time = (f: OrderedFact) => factRecency(f as Parameters<typeof factRecency>[0]);
const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function readsAsFact(f: OrderedFact): boolean {
  return (f.kind == null || f.kind === 'fact' || f.kind === 'event') && !SPECULATIVE_OR_NEGATED_TRANSITION_RE.test(f.fact);
}

/** The words that name what a fact says rather than whom it is about: "acme" in "Alice works at Acme". */
function valueNames(f: OrderedFact): string[] {
  const own = new Set(words((f.entity_slug ?? '').split('/').at(-1)!));
  if (!words(f.fact).some(w => own.has(w))) for (const w of words(/^(?:\p{Lu}[\p{L}'’-]*\s+)+/u.exec(f.fact)?.[0] ?? '')) own.add(w);
  return [...f.fact.matchAll(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}&'’-]*/gu)].flatMap(m => words(m[0])).filter(w => w.length > 1 && !own.has(w) && !/^(?:the|an|his|her|their|our|its|my|user)$/.test(w));
}

/** Whether `f` gives a value for `dimension`, by its slot or, without one, by its words. */
function givesValue(f: OrderedFact, dimension: string): boolean {
  if (isSlotDimension(f.dimension)) return f.dimension === dimension;
  if (!readsAsFact(f)) return false;
  const base = slotBaseDimension(dimension);
  const fact = f.fact.replace(/[^\S\n]+/g, ' ').slice(0, 1000);
  if (NOT_CURRENT_RE.test(fact)) return false;
  if (SCOPED_SLOT_BASES.has(base) && !unslottedMatchesScope(fact, base, dimension.slice(base.length + 1))) return false;
  const { phrases, exactOrgStems } = deriveEntitySurfacePhrases(f.entity_slug!, null, base);
  const named = (text: string) => phrases.some(p => findPhraseMatches(text, p.split(' ')).length > 0);
  if (base === 'employer' && phrases.some(p => findPhraseMatches(HIRED_BY_NAME_RE.exec(fact)?.[1] ?? '', p.split(' '))[0]?.start === 0)) return true;
  const about = (m: RegExpExecArray): boolean => {
    const before = fact.slice(0, m.index).trimEnd();
    if (/(?:^|[\s,])(?:who|which|whose|that)$/iu.test(before) || (base !== 'manager' && THIRD_PARTY_SUBJECT_RE.test(before))) return false;
    if (base === 'manager' && /^(?:manager|boss|supervisor)/iu.test(m[0])) return named(before) || /\b(?:his|her|their|its)$/iu.test(before);
    if (ATTRIBUTE_NOUN_DIMENSIONS.has(base)) return named(fact) || !/(?<![\p{L}\p{N}])(?!(?:The|His|Her|Their|Its|Our|A|An)(?!\p{L}))\p{Lu}[^\s]*$/u.test(before);
    if (base === 'vendor') return true;
    // "Dana leads Acme" says who leads Acme; "Acme leads the market" and "Dana leads the weekly call" do not.
    if (base === 'lead') return /^(?:is|(?:lead|leader|head)\s+is)\s/iu.test(m[0]) ? named(before) : named(fact.slice(m.index + m[0].length).split(/[.;!?\n]/)[0]!);
    if (/^people\//.test(f.entity_slug!) && /['’]s\s+(?:team|office|company)$/iu.test(before)) return false;
    return !isAboutSomethingElse(fact, m, base, phrases, exactOrgStems);
  };
  const cue = STATED_VALUE_CUES[base]!;
  cue.lastIndex = 0;
  for (let m = cue.exec(fact), read = 0; m && read < 16; m = cue.exec(fact), read++) {
    if (base === 'team' && HOBBY_TEAM_RE.test(m[0])) continue;
    if (base === 'plan' && OTHER_PLAN_KIND_RE.test(m[0].replace(/\s+(?:plan|tier|package|subscription)$/iu, ''))) continue;
    if (about(m)) return true;
  }
  const stint = [{ ...f, source_id: f.source_id ?? '', value: null, dimension } as unknown as SlotRow];
  return allCues(fact, base).some(m => !isAboutSomethingElse(fact, m, base, phrases, exactOrgStems) && !cueIsUnrelated(fact, m, dimension, stint, true));
}

/** "Alice left Acme" after "Alice works at Acme". */
function leavesValue(f: OrderedFact, older: OrderedFact): boolean {
  const left = readsAsFact(f) && !NOT_CURRENT_RE.test(f.fact) ? LEFT_RE.exec(f.fact.slice(0, 1000)) : null;
  return left !== null && valueNames(older).includes(words(left[1]!)[0] ?? '');
}

function dimensionsOf<T extends OrderedFact>(f: T, gives: (f: T, dimension: string) => boolean = givesValue): string[] {
  return isSlotDimension(f.dimension) ? [f.dimension!] : [...SLOT_DIMENSIONS].filter(d => gives(f, d));
}

/** The attributes a question asks about. "Job" can mean the title or the company. */
function asksAbout(question: string): ReadonlySet<string> {
  const asked = new Set(askedDimensions(question));
  if (/\bjobs?\b/i.test(question)) asked.add('employer');
  return asked;
}

const singular = (word: string) => word.replace(/(?<=\p{L}{2})s$/u, '');

/** Whether `older` says something the question asks about, besides its own `dimensions`, that `newer` does not: "dog" in "works at Acme and has a dog". */
function saysMoreOfTheQuestion(question: string, older: OrderedFact, newer: OrderedFact, dimensions: readonly string[]): boolean {
  const rest = dimensions.reduce((text, d) => text.replace(STATED_VALUE_CUES[slotBaseDimension(d)]!, ' '), older.fact);
  const about = new Set([...words(older.entity_slug!), ...words(newer.fact)].map(singular));
  const said = new Set(words(rest).map(singular));
  return literalTerms(question).flatMap(words).map(singular).some(w => said.has(w) && !about.has(w));
}

function sameSubject(a: OrderedFact, b: OrderedFact): boolean {
  return a.entity_slug !== null && a.entity_slug === b.entity_slug && (a.source_id ?? '') === (b.source_id ?? '');
}

/** The year a fact is about when it names one before the older fact's: "joined Acme in 2019" is no newer than a job noted in 2026. */
function aboutEarlierYear(f: OrderedFact, older: OrderedFact): boolean {
  const years = [...f.fact.matchAll(/\b(?:19|20)\d{2}\b/g)].map(m => Number(m[0]));
  return years.length > 0 && Math.max(...years) < new Date(time(older)).getUTCFullYear();
}

/**
 * `ranked` with each fact's newer answers directly ahead of it, newest first. `others` are readable facts the ranking
 * left out (a question without the name matches the older fact only); the newest of them that answers the same question
 * joins the list. A question that names an attribute moves only facts that give it; one that names none moves a fact
 * only when it gives everything the older one gives. The order is unchanged when the question names the older fact's own value ("When did Alice join
 * Acme?"), and for facts of another entity or lower trust, a plan, a denial or a time that is over.
 */
export function newerValuesFirst<T extends OrderedFact>(question: string, ranked: readonly T[], others: readonly T[] = []): T[] {
  const asked = new Set(words(question));
  const asksFor = asksAbout(question);
  const read = new Map<string, boolean>();
  const gives = (f: T, dimension: string): boolean => {
    const key = `${f.id} ${dimension}`;
    let known = read.get(key);
    if (known === undefined) read.set(key, known = givesValue(f, dimension));
    return known;
  };
  const newerThan = (older: T, pool: readonly T[]): T[] => {
    const candidates = pool.filter(f => f.id !== older.id && sameSubject(f, older) && time(f) > time(older)
      && compareTrust(storedTrustTier(f.trust_tier), storedTrustTier(older.trust_tier)) >= 0
      && (f.attributed_to !== 'assistant' || older.attributed_to === 'assistant') && !aboutEarlierYear(f, older));
    if (!candidates.length) return [];
    const own = [...new Set([...dimensionsOf(older, gives), ...dimensionsOf({ ...older, dimension: null })])].filter(d => !asksFor.size || asksFor.has(slotBaseDimension(d)));
    if (!own.length) return [];
    const answers = (f: T) => (d: string) => gives(f, d) || (d === 'employer' && leavesValue(f, older));
    return candidates.filter(f => (asksFor.size ? own.some(answers(f)) : own.every(answers(f)) && !saysMoreOfTheQuestion(question, older, f, own)) && !valueNames(older).some(w => asked.has(w) && !words(f.fact).includes(w)))
      .sort((a, b) => time(b) - time(a) || b.id - a.id);
  };
  const out: T[] = [];
  const placed = new Set<number>();
  const place = (f: T) => { if (!placed.has(f.id)) { placed.add(f.id); out.push(f); } };
  for (const older of ranked) {
    if (placed.has(older.id)) continue;
    const pulled = newerThan(older, others)[0];
    for (const f of [...newerThan(older, ranked), ...(pulled ? [pulled] : [])].sort((a, b) => time(b) - time(a) || b.id - a.id)) place(f);
    place(older);
  }
  return out;
}

/** How close a newer fact's relevance must be to the older one's to count as answering the question as well. */
const AS_RELEVANT = 0.85;

/**
 * Newest first among facts of one entity that answer the question equally well: the newer one holds every word of the
 * question the older one holds and is about as relevant. It judges no replacement and marks nothing: two decisions
 * that both read as current ("dates are in local time", then "dates are in UTC") only come in the order they were saved.
 */
export function newestOfEqualMatchesFirst<T extends OrderedFact>(question: string, ranked: readonly T[], match: (f: T) => { score: number; held: ReadonlySet<string> } | undefined): T[] {
  if (hasHistoryCue(question)) return [...ranked];
  const out: T[] = [];
  for (const f of ranked) {
    const mine = match(f);
    const at = !mine ? -1 : out.findIndex(older => {
      const its = match(older);
      return its !== undefined && its.held.size > 0 && sameSubject(f, older) && time(f) > time(older) && mine.score >= its.score * AS_RELEVANT
        && [...its.held].every(w => mine.held.has(w)) && compareTrust(storedTrustTier(f.trust_tier), storedTrustTier(older.trust_tier)) >= 0
        && (f.attributed_to !== 'assistant' || older.attributed_to === 'assistant') && !aboutEarlierYear(f, older);
    });
    if (at < 0) out.push(f); else out.splice(at, 0, f);
  }
  return out;
}

/** Facts read per call when looking for newer answers. */
const MAX_NEWER_FACTS = 100;

/**
 * `newerValuesFirst` over `ranked` and the newer readable facts of its entities, under the caller's own scope and
 * filters. A question about the past keeps its order, and so do facts that give no value a later one could replace:
 * neither costs a read.
 */
export async function withNewerValuesFirst<T extends OrderedFact & { source_id: string }>(
  engine: BrainEngine, scope: FactPoolScope, filters: FactPoolFilters | undefined, question: string, ranked: T[],
  toRow: (row: FactRowSqlShape) => T, keep: (row: T) => boolean = () => true,
): Promise<T[]> {
  if (hasHistoryCue(question)) return ranked;
  const answers = ranked.filter(f => f.entity_slug !== null && dimensionsOf(f).length > 0);
  if (!answers.length) return ranked;
  const listed = new Set(ranked.map(f => f.id));
  const read = await readNewerEntityFacts<FactRowSqlShape>(engine, scope, filters, [...new Map(answers.map(f => [`${f.source_id}\u0000${f.entity_slug}`, { source_id: f.source_id, entity_slug: f.entity_slug! }])).values()],
    new Date(Math.min(...answers.map(time))), MAX_NEWER_FACTS);
  const others = read.map(toRow).filter(f => !listed.has(f.id) && keep(f));
  return newerValuesFirst(question, ranked, others.length ? await applySlotEnds(engine, scope, others, { activeOnly: true }) : []);
}
