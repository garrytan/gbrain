/**
 * GBRA-574 F (part B) + GST-4534: the slot-history and general temporal-history arm of the query facts block.
 *
 * A question that asks for history (hasHistoryCue, "oldest first", "newest first", "held", "every X ... had/used",
 * or a singular-per-entity slot dimension named in the plural) and not for the current value gets every readable
 * dated stint of the one entity it names, oldest first, inside the block's own row count and token share. No model
 * call, no writes, zero schema migrations.
 *
 * Two complementary deterministic paths run under the same entity resolution and read policy:
 * 1. Slotted path: covers all single-valued dimensions in SLOT_DIMENSIONS (facts/slots.ts), single or multi-dimension,
 *    reading active conversation slot rows (fact-relevance.ts readSlotRows) with read-time windows (deriveSlotEnds).
 * 2. General temporal-history path: covers unslotted dated facts (dimension IS NULL) and open-attribute / timeline
 *    queries beyond the fixed slot vocabulary via readEntityDatedFacts (active + ENDED_FACT_SQL non-retired rows),
 *    prioritizing dimension cues, typed claim_metric co-groups, and topic matches with a bounded entity-dated fallback
 *    when lexical overlap is sparse.
 *
 * The entity is the one page the question names (entity-anchor.ts namedEntity, under the caller's page read policy)
 * or, when none, the one unbacked name key (D1): a bare slug of two or more words with an active fact in the
 * authorized pool and no live page at it, whose words the question holds as a contiguous run; a key inside a longer
 * matched key is the same mention, and two candidates (two names, or one name in two sources) match none. Its fact
 * keys are the page's (mentions/siblings.ts factEntitySlugs: the page, its siblings, its title subject and its
 * unclaimed basename) or, for a key the one readable live <dir>/<key> page claims, that page's; the read-time windows
 * (deriveSlotEnds) group every key of one entity as that entity.
 */
import type { BrainEngine } from '../engine.ts';
import type { PageReadScope } from '../types.ts';
import { CHANGE_CUE, deriveSlotEnds, SLOT_DIMENSIONS } from '../facts/slots.ts';
import { factEntitySlugs } from '../mentions/siblings.ts';
import { BASENAME_DIRS, fallbackSlugify } from '../entities/resolve.ts';
import { namedEntity } from './entity-anchor.ts';
import { pageReadFilter } from './read-policy-sql.ts';
import { factRecency, poolUnbackedKeys, queryTerms, readEntityDatedFacts, readSlotRows, type FactCandidate, type FactPoolScope } from './fact-relevance.ts';
import { hasHistoryCue, isCurrentValueQuery } from './facts-arm.ts';
import { addDays, findTimeMentions, type DayRange } from '../temporal-grammar.ts';

/** Words of a name key the question may hold, at most. */
const MAX_KEY_WORDS = 5;
/** Question words read for name keys, at most (the last ones). */
const MAX_KEY_SCAN_WORDS = 64;
/** Unbacked keys read per question, at most; past one the match is ambiguous anyway. */
const MAX_KEY_MATCHES = 8;
/** Maximum Tier 1 dated facts returned by the general temporal-history arm. */
const MAX_GENERAL_HISTORY_ROWS = 40;
/** Bounded Tier 2 entity-dated fallback when Tier 1 finds 0 or 1 matching facts. */
const MAX_FALLBACK_EMPTY_ROWS = 16;
const MAX_FALLBACK_SPARSE_ROWS = 12;

const LIST_CUE = /\b(oldest first|newest first|held)\b/i;
const today = () => new Date().toISOString().slice(0, 10);

const EVERY_UNIT_BLOCK = '(?:day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes|morning|mornings|afternoon|evening|night|weekday|weekdays|weekend|weekends|monday|tuesday|wednesday|thursday|friday|saturday|sunday|time|single|other)';
const EVERY_STINT_CUE = new RegExp(
  `\\bevery\\s+(?!${EVERY_UNIT_BLOCK}\\b)[\\p{L}\\p{N}_-]+(?:\\s+[\\p{L}\\p{N}_-]+){0,4}\\b.*\\b(had|held|used|worked|lived|been|was|were|did|ever|over time|history|stints?)\\b`
  + `|\\b(all|every)\\s+(?:of\\s+)?(?:the\\s+)?(?:past\\s+)?(stints?|versions?|changes?|updates?|roles|titles|jobs|positions|employers|companies|cities|salaries|managers|addresses|valuations)\\b`,
  'iu',
);

/**
 * Each entry: [canonical dimension, query cue regex, plural-implies-history regex or null].
 * Single-valued dimensions in SLOT_DIMENSIONS use the slotted path; multi-valued dimensions (education, advisor,
 * board, relation, owner, policy, deadline, project) stay out of SLOT_DIMENSIONS so deriveSlotEnds never auto-ends
 * concurrent peers and instead ride the general dated-fact history arm with their fact cues and aliases below.
 * Only strictly single-valued-per-entity dimensions carry a non-null plural regex.
 */
const DIMENSION_CUES: ReadonlyArray<readonly [string, RegExp, RegExp | null]> = [
  ['role', /\b(roles?|titles?|jobs?|positions?)\b/i, /\b(roles|titles|jobs|positions)\b/i],
  ['employer', /\b(employers?|compan(?:y|ies)|work(?:s|ed|ing)? (?:at|for))\b/i, /\b(employers|companies)\b/i],
  ['location', /\b(cit(?:y|ies)|locations?|lived|lives?|living|based in|relocat(?:ed|es|ing)|moved)\b/i, /\b(cities|locations)\b/i],
  ['team', /\b(teams|departments?|divisions?|squads?|(?:which|what|every|each|the|his|her|their|'s)\s+team)\b/i, null],
  ['manager', /\b(managers?|boss(?:es)?|supervisors?|report(?:s|ed|ing)? to)\b/i, /\b(managers|bosses|supervisors)\b/i],
  ['compensation', /\b(compensations?|salar(?:y|ies)|wages?|stipends?|paychecks?|pay bands?)\b/i, /\b(compensations|salaries|wages|stipends|paychecks|pay bands)\b/i],
  ['education', /\b(education|schools?|universit(?:y|ies)|colleges?|degrees?|alma maters?)\b/i, null],
  ['advisor', /\b(advisors?|advisers?|mentors?|coaches?)\b/i, null],
  ['board', /\b(boards?|board seats?|board members?)\b/i, null],
  ['relation', /\b(relationships?|marital status|spouses?|partners?)\b/i, null],
  ['status', /\b(status(?:es)?|stages?|phases?)\b/i, null],
  ['plan', /\b(plans?|tiers?|subscriptions?|packages?)\b/i, null],
  ['pricing', /\b(pric(?:e|es|ing)|fees?|rates?)\b/i, null],
  ['valuation', /\b(valuations?|market caps?)\b/i, /\b(valuations|market caps)\b/i],
  ['budget', /\b(budgets?|spending limits?|spend caps?)\b/i, null],
  ['owner', /\b(owners?|points? of contact|dris?|project leads?|team leads?)\b/i, null],
  ['policy', /\b(polic(?:y|ies)|rules?|refund windows?|return windows?|slas?|quotas?|thresholds?)\b/i, null],
  ['deadline', /\b(deadlines?|due dates?|target dates?|launch dates?|renewal dates?)\b/i, null],
  ['address', /\b(address(?:es)?|headquarters|hq)\b/i, /\b(addresses)\b/i],
  ['project', /\b(projects|initiatives?|(?:which|what|every|each|'s)\s+project)\b/i, null],
];

/** Deterministic fact-text cues used to match unslotted dated facts when a query names a slot dimension. */
const DIMENSION_FACT_CUES: ReadonlyMap<string, RegExp> = new Map([
  ['role', /\b(roles?|titles?|jobs?|positions?|promoted|hired as|joined as|became|worked as|began as|started (?:out )?as|named|appointed|ceo|cto|cfo|coo|vp|director|manager|engineer|analyst|intern|lead|architect|head of|chief)\b/i],
  ['employer', /\b(employers?|compan(?:y|ies)|works? (?:at|for)|worked (?:at|for)|joined|left|quit|resigned|hired (?:by|at)|employed (?:by|at))\b/i],
  ['location', /\b(cit(?:y|ies)|locations?|lived|lives?|living|based in|relocat(?:ed|es|ing)|moved to|resides? in|headquartered in)\b/i],
  ['team', /\b(teams?|departments?|divisions?|squads?|orgs?|unit)\b/i],
  ['manager', /\b(managers?|boss(?:es)?|supervisors?|report(?:s|ed|ing)? to|managed by)\b/i],
  ['compensation', /\b(compensations?|salar(?:y|ies)|wages?|stipends?|paychecks?|pay bands?|bonus(?:es)?|raises?|earns?|paid|comp)\b|\$\s*\d/i],
  ['education', /\b(education|schools?|universit(?:y|ies)|colleges?|degrees?|graduated|studied|enrolled|mba|phd|bachelor|master)\b/i],
  ['advisor', /\b(advisors?|advisers?|mentors?|coaches?|advising|advised by)\b/i],
  ['board', /\b(boards?|board seats?|board members?|board of directors)\b/i],
  ['relation', /\b(relationships?|married|divorced|engaged|single|spouses?|partners?|dating|husband|wife)\b/i],
  ['status', /\b(status(?:es)?|stages?|phases?|seed|series [a-z]|active|paused|closed|archived|beta|ga|launched|deprecated|retired|on hold)\b/i],
  ['plan', /\b(plans?|tiers?|subscriptions?|packages?|free|starter|pro|enterprise|basic|premium|upgraded|downgraded)\b/i],
  ['pricing', /\b(pric(?:e|es|ing)|fees?|rates?|charges?|costs?)\b|\$\s*\d/i],
  ['valuation', /\b(valuations?|valued at|market caps?|worth)\b/i],
  ['budget', /\b(budgets?|spending limits?|spend caps?|allocated|allocation)\b/i],
  ['owner', /\b(owners?|owned by|dris?|points? of contact|led by|took over|handed off|reassigned)\b/i],
  ['policy', /\b(polic(?:y|ies)|rules?|refunds?|returns?|windows?|slas?|quotas?|thresholds?|terms?)\b/i],
  ['deadline', /\b(deadlines?|due dates?|target dates?|launch dates?|renewal dates?|due (?:on|by)|slipped|pushed|extended|delayed|ship date)\b/i],
  ['address', /\b(address(?:es)?|headquarters|hq|street|ave(?:nue)?|blvd|suite|office at)\b/i],
  ['project', /\b(projects?|initiatives?|programs?|working on|assigned to)\b/i],
]);

/** Sub-attribute dimension aliases for multi-valued dimensions handled on the general dated-fact path. */
const MULTI_VALUE_DIM_ALIASES: Readonly<Record<string, readonly string[]>> = {
  education: ['education', 'school', 'university', 'college', 'degree', 'alma_mater'],
  advisor: ['advisor', 'adviser', 'mentor', 'coach'],
  board: ['board', 'board_seat', 'board_member', 'board_role'],
  relation: ['relation', 'relationship', 'spouse', 'partner'],
  owner: ['owner', 'lead', 'dri', 'point_of_contact'],
  policy: ['policy', 'rule', 'sla', 'quota', 'threshold', 'refund_window', 'return_window'],
  deadline: ['deadline', 'due_date', 'target_date', 'launch_date', 'renewal_date'],
  project: ['project', 'initiative', 'program'],
};

function expandAllowedDimensions(dims: readonly string[]): string[] {
  const out = new Set<string>();
  for (const d of dims) {
    out.add(d);
    for (const alias of MULTI_VALUE_DIM_ALIASES[d] ?? []) out.add(alias);
  }
  return [...out];
}

const HISTORY_FRAME_WORDS = new Set([
  'before', 'earlier', 'earliest', 'previous', 'previously', 'prior', 'former', 'formerly',
  'used', 'originally', 'first', 'last', 'history', 'historically', 'ever', 'over', 'time',
  'order', 'chronological', 'chronologically', 'sequence', 'ago', 'back', 'then', 'longer',
  'anymore', 'past', 'oldest', 'newest', 'held', 'timeline', 'change', 'changed', 'changes',
  'changing', 'evolve', 'evolved', 'evolving', 'evolution', 'progression', 'trajectory',
  'stint', 'stints', 'years', 'year', 'every', 'version', 'versions', 'list', 'show',
  'plain', 'words', 'been', 'had', 'were', 'was', 'did', 'does', 'has', 'have', 'throughout',
  'beginning', 'start', 'started', 'since', 'until', 'between', 'from', 'during', 'when',
]);

const SLUG_DIR_WORDS = new Set(['people', 'person', 'companies', 'company', 'orgs', 'org', 'projects', 'project', 'teams', 'team', 'concepts', 'notes', 'memory']);
const DATE_OR_NUMBER_RE = /^\d{4}(-\d{2}(-\d{2})?)?$|^\d+$/;
const FACT_WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}'-]+/gu;

function hasExplicitHistoryCue(query: string, asOf?: string): boolean {
  return LIST_CUE.test(query) || EVERY_STINT_CUE.test(query) || hasHistoryCue(query, asOf);
}

function matchedHistoryDimensions(query: string, asOf?: string): string[] {
  if (isCurrentValueQuery(query)) return [];
  const matched = DIMENSION_CUES.filter(([, cue]) => cue.test(query));
  if (!matched.length) return [];
  const explicit = hasExplicitHistoryCue(query, asOf);
  if (!explicit && !matched.some(([dim, , plural]) => SLOT_DIMENSIONS.has(dim) && plural !== null && plural.test(query))) return [];
  return matched.map(([dimension]) => dimension);
}

/**
 * Every single-valued slot dimension (SLOT_DIMENSIONS) a history question asks about, or empty when the question asks
 * for a current value or carries neither an explicit history cue nor a singular-per-entity plural dimension cue.
 */
export function slotHistoryDimensions(query: string, asOf?: string): string[] {
  return matchedHistoryDimensions(query, asOf).filter(d => SLOT_DIMENSIONS.has(d));
}

/**
 * The one single-valued slot dimension a history question asks about, or null: no history cue (hasHistoryCue,
 * "oldest first", "held", "every X ... had/used", or a singular-per-entity dimension named in the plural), a
 * present-tense cue ("now", "currently", "latest", "these days"), or no or several dimensions.
 */
export function slotHistoryDimension(query: string, asOf?: string): string | null {
  const dims = slotHistoryDimensions(query, asOf);
  return dims.length === 1 ? dims[0]! : null;
}

/**
 * Whether `query` asks for historical stints, changes, or a timeline (and not a current value), whether or not it
 * names a dimension in SLOT_DIMENSIONS.
 */
export function isTemporalHistoryQuery(query: string, asOf?: string): boolean {
  if (isCurrentValueQuery(query)) return false;
  return matchedHistoryDimensions(query, asOf).length > 0 || hasExplicitHistoryCue(query, asOf);
}

const MIN_WINDOW_DAY = '1900-01-01';
const BEFORE_QUALIFIER_RE = /\b(?:before|prior\s+to|earlier\s+than|up\s+until|until|till|pre-)(?:\s+the)?\s*$/i;
const AFTER_QUALIFIER_RE = /\b(?:after|following|post-)(?:\s+the)?\s*$/i;
const SINCE_QUALIFIER_RE = /\bsince(?:\s+the)?\s*$/i;
const PRESENT_TAIL_RE = /^\s+(?:to|until|till|through)\s+(?:today|now|the\s+present)\b/i;

function applyDirection(query: string, matchStart: number, matchEnd: number, raw: DayRange, asOf: string): DayRange | null {
  const prefix = query.slice(Math.max(0, matchStart - 28), matchStart);
  const suffix = query.slice(matchEnd, Math.min(query.length, matchEnd + 28));
  if (BEFORE_QUALIFIER_RE.test(prefix)) {
    const end = addDays(raw.start, -1);
    return end >= MIN_WINDOW_DAY ? { start: MIN_WINDOW_DAY, end } : null;
  }
  if (AFTER_QUALIFIER_RE.test(prefix)) {
    const start = addDays(raw.end, 1);
    return start <= asOf ? { start, end: asOf } : null;
  }
  if (SINCE_QUALIFIER_RE.test(prefix) || (/\bfrom\s*$/i.test(prefix) && PRESENT_TAIL_RE.test(suffix))) {
    return raw.start <= asOf ? { start: raw.start, end: asOf } : null;
  }
  return raw.start <= asOf ? raw : null;
}

/**
 * Past date windows explicitly named in `query` (YYYY-MM-DD inclusive), preserving directional qualifiers
 * ("before March 2020", "after 2021", "from 2020 to today") and disjoint multi-year comparisons ("2019 and 2023").
 * Empty for unbounded timeline questions.
 */
export function extractTemporalWindows(query: string, asOf = today()): DayRange[] {
  const mentions = findTimeMentions(query, asOf, 'past');
  const covered: Array<[number, number]> = [];
  const rawEntries: Array<{ pos: number; range: DayRange }> = [];
  for (const m of mentions) {
    const endIdx = m.index + m.cue.length;
    covered.push([m.index, endIdx]);
    if (m.kind === 'relative' && m.start === asOf && m.end === asOf) continue;
    const adjusted = applyDirection(query, m.index, endIdx, { start: m.start, end: m.end }, asOf);
    if (adjusted) rawEntries.push({ pos: m.index, range: adjusted });
  }
  for (const m of query.matchAll(/\b((?:19|20)\d{2})\b(?!\s*(?:%|kg|km|mi|\$|k\b|m\b|b\b))/gi)) {
    const pos = m.index ?? 0;
    const endIdx = pos + m[0].length;
    if (covered.some(([a, b]) => pos >= a && endIdx <= b)) continue;
    const y = m[1]!;
    const adjusted = applyDirection(query, pos, endIdx, { start: `${y}-01-01`, end: `${y}-12-31` }, asOf);
    if (adjusted) rawEntries.push({ pos, range: adjusted });
  }
  rawEntries.sort((a, b) => a.pos - b.pos);
  const seen = new Set<string>();
  const out: DayRange[] = [];
  for (const { range } of rawEntries) {
    const k = `${range.start}..${range.end}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(range);
  }
  return out;
}

const isoDay = (v: Date | string | null | undefined): string | null =>
  v == null ? null : new Date(v).toISOString().slice(0, 10);

/**
 * Point-in-time match tier and matched window index for a fact validity interval against requested query windows:
 * tier 2 = observation started inside a requested window;
 * tier 1 = stint/fact started before a requested window and was still valid at window start;
 * tier 0 = outside all requested windows (or unbounded query with no requested windows).
 */
function temporalWindowMatch(
  validFrom: Date | string | null | undefined,
  validUntil: Date | string | null | undefined,
  windows: readonly DayRange[],
): { tier: number; windowIdx: number } {
  if (!windows.length) return { tier: 0, windowIdx: -1 };
  const from = isoDay(validFrom);
  if (!from) return { tier: 0, windowIdx: -1 };
  const until = isoDay(validUntil);
  let coverIdx = -1;
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i]!;
    if (from >= w.start && from <= w.end) return { tier: 2, windowIdx: i };
    if (coverIdx === -1 && from < w.start && (until === null || until >= w.start)) coverIdx = i;
  }
  return coverIdx >= 0 ? { tier: 1, windowIdx: coverIdx } : { tier: 0, windowIdx: -1 };
}

/** Round-robin interleave rows across disjoint requested windows within each positive dateTier so every side of a comparison survives caps. */
function interleaveByWindow<T extends { dateTier: number; windowIdx: number }>(sorted: readonly T[], windowCount: number): T[] {
  if (windowCount <= 1 || sorted.length <= 1) return [...sorted];
  const perKeyCount = new Map<string, number>();
  const tagged = sorted.map((item, idx) => {
    let slot = 0;
    if (item.dateTier > 0 && item.windowIdx >= 0) {
      const k = `${item.dateTier}:${item.windowIdx}`;
      slot = perKeyCount.get(k) ?? 0;
      perKeyCount.set(k, slot + 1);
    }
    return { item, idx, slot };
  });
  tagged.sort((a, b) =>
    b.item.dateTier - a.item.dateTier
    || (a.item.dateTier > 0 ? a.slot - b.slot : 0)
    || a.idx - b.idx);
  return tagged.map(t => t.item);
}

/** Lightweight deterministic English stemmer for matching query topic terms against unslotted dated facts. */
function stemToken(raw: string): string {
  let w = raw.toLowerCase().replace(/['’]s$/, '').replace(/^'+|'+$/g, '');
  if (w.length >= 5 && w.endsWith('ies')) w = w.slice(0, -3) + 'y';
  else if (w.length >= 5 && /(ss|sh|ch|x|z)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length >= 4 && w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.length >= 6 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length >= 5 && w.endsWith('ed') && !w.endsWith('eed')) w = w.slice(0, -2);
  if (w.length >= 5 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

function entityTokens(keys: EntityKeys, entityTitle: string | null): Set<string> {
  const out = new Set<string>();
  const addText = (s: string) => {
    for (const part of s.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
      if (part.length >= 2 && !SLUG_DIR_WORDS.has(part)) {
        out.add(part);
        out.add(stemToken(part));
      }
    }
  };
  for (const slug of keys.slugs) {
    const tail = slug.includes('/') ? slug.slice(slug.indexOf('/') + 1) : slug;
    addText(tail);
  }
  if (entityTitle) addText(entityTitle);
  return out;
}

function extractTopicStems(query: string, keys: EntityKeys, entityTitle: string | null): string[] {
  const skip = entityTokens(keys, entityTitle);
  const stems = new Set<string>();
  for (const term of queryTerms(query)) {
    const clean = term.replace(/['’]s$/, '');
    if (!clean || DATE_OR_NUMBER_RE.test(clean) || HISTORY_FRAME_WORDS.has(clean)) continue;
    const s = stemToken(clean);
    if (s.length < 3 || skip.has(clean) || skip.has(s) || HISTORY_FRAME_WORDS.has(s)) continue;
    stems.add(s);
  }
  return [...stems];
}

function factStems(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(FACT_WORD_RE) ?? []) {
    const clean = w.replace(/['’]s$/, '');
    if (clean.length < 2) continue;
    out.add(clean);
    out.add(stemToken(clean));
  }
  return out;
}

const isTransitionFact = (f: FactCandidate): boolean =>
  f.valid_until != null || CHANGE_CUE.test(f.fact);

interface RankedHistoryEntry {
  row: FactCandidate;
  dateTier: number;
  windowIdx: number;
}

function orderSlotStints(rows: ReadonlyArray<Omit<FactCandidate, 'entity'>>, windows: readonly DayRange[] = []): RankedHistoryEntry[] {
  const values = rows.map(r => ({ ...r, id: Number(r.id), entity: true }));
  const lastHashByDim = new Map<string, string | null | undefined>();
  const headsByDim = new Map<string, Array<{ row: FactCandidate; effectiveUntil: Date | string | null }>>();
  const heads: Array<{ row: FactCandidate; effectiveUntil: Date | string | null }> = [];
  const restatements: FactCandidate[] = [];
  for (const r of values) {
    const dimKey = r.dimension ?? '';
    if (!lastHashByDim.has(dimKey) || lastHashByDim.get(dimKey) !== r.value_hash) {
      const dimHeads = headsByDim.get(dimKey) ?? [];
      const prev = dimHeads.at(-1);
      if (prev && prev.effectiveUntil == null && r.valid_from != null) prev.effectiveUntil = r.valid_from;
      const entry = { row: r, effectiveUntil: r.valid_until ?? null };
      dimHeads.push(entry);
      headsByDim.set(dimKey, dimHeads);
      heads.push(entry);
      lastHashByDim.set(dimKey, r.value_hash);
    } else {
      restatements.push(r);
    }
  }
  if (!windows.length) {
    return [...heads.map(h => h.row).reverse(), ...restatements.reverse()].map(row => ({ row, dateTier: 0, windowIdx: -1 }));
  }
  const scoredHeads: RankedHistoryEntry[] = heads.map(h => {
    const m = temporalWindowMatch(h.row.valid_from, h.effectiveUntil, windows);
    return { row: h.row, dateTier: m.tier, windowIdx: m.windowIdx };
  });
  scoredHeads.sort((a, b) => b.dateTier - a.dateTier || factRecency(b.row) - factRecency(a.row) || b.row.id - a.row.id);
  const scoredRestatements: RankedHistoryEntry[] = restatements.map(row => {
    const m = temporalWindowMatch(row.valid_from, row.valid_until, windows);
    return { row, dateTier: m.tier, windowIdx: m.windowIdx };
  });
  scoredRestatements.sort((a, b) => b.dateTier - a.dateTier || factRecency(b.row) - factRecency(a.row) || b.row.id - a.row.id);
  return [...interleaveByWindow(scoredHeads, windows.length), ...interleaveByWindow(scoredRestatements, windows.length)];
}

function selectTemporalFacts(
  query: string,
  dims: readonly string[],
  keys: EntityKeys,
  entityTitle: string | null,
  datedRows: readonly FactCandidate[],
  hasSlotted: boolean,
  windows: readonly DayRange[] = [],
): { tier1: RankedHistoryEntry[]; fallback: FactCandidate[] } {
  if (!datedRows.length) return { tier1: [], fallback: [] };
  const topics = extractTopicStems(query, keys, entityTitle);

  if (dims.length === 0 && topics.length === 0) {
    const entries: RankedHistoryEntry[] = datedRows.map(row => {
      const m = temporalWindowMatch(row.valid_from, row.valid_until, windows);
      return { row, dateTier: m.tier, windowIdx: m.windowIdx };
    });
    entries.sort((a, b) =>
      b.dateTier - a.dateTier
      || Number(isTransitionFact(b.row)) - Number(isTransitionFact(a.row))
      || factRecency(b.row) - factRecency(a.row)
      || b.row.id - a.row.id);
    return { tier1: interleaveByWindow(entries, windows.length).slice(0, MAX_GENERAL_HISTORY_ROWS), fallback: [] };
  }

  const dimSet = new Set(expandAllowedDimensions(dims));
  const dimFactRegexes = dims.map(d => DIMENSION_FACT_CUES.get(d)).filter((r): r is RegExp => !!r);
  const scored = datedRows.map(row => {
    const stems = factStems(row.fact);
    const dimMatch = row.dimension != null && dimSet.has(row.dimension);
    const metricNorm = row.claim_metric ? stemToken(row.claim_metric) : '';
    const metricRaw = row.claim_metric?.toLowerCase() ?? '';
    const claimMatch = !!metricRaw && topics.some(t => metricNorm === t || metricRaw === t || metricRaw.includes(t));
    const dimCueMatch = dimFactRegexes.some(re => re.test(row.fact));
    let topicHits = 0;
    for (const t of topics) if (stems.has(t)) topicHits++;
    const direct = dimMatch || claimMatch || dimCueMatch || topicHits > 0;
    const rank = (dimMatch ? 4 : 0) + (claimMatch ? 4 : 0) + (dimCueMatch ? 2 : 0) + Math.min(topicHits, 4);
    const wm = temporalWindowMatch(row.valid_from, row.valid_until, windows);
    return { row, direct, rank, dateTier: wm.tier, windowIdx: wm.windowIdx };
  });

  // Direct matches always stay ahead of co-group additions so sharing a metric/dimension never evicts matching evidence.
  const matchedMetrics = new Set<string>();
  const matchedDims = new Set<string>();
  const directRows: typeof scored = [];
  for (const s of scored) {
    if (!s.direct) continue;
    directRows.push(s);
    if (s.row.claim_metric) matchedMetrics.add(s.row.claim_metric.toLowerCase());
    if (s.row.dimension) matchedDims.add(s.row.dimension);
  }
  const coGroupRows = scored.filter(s => !s.direct && (
    (s.row.claim_metric != null && matchedMetrics.has(s.row.claim_metric.toLowerCase()))
    || (s.row.dimension != null && matchedDims.has(s.row.dimension))
  ));

  directRows.sort((a, b) =>
    b.dateTier - a.dateTier
    || b.rank - a.rank
    || Number(isTransitionFact(b.row)) - Number(isTransitionFact(a.row))
    || factRecency(b.row) - factRecency(a.row)
    || b.row.id - a.row.id);
  coGroupRows.sort((a, b) =>
    b.dateTier - a.dateTier
    || Number(isTransitionFact(b.row)) - Number(isTransitionFact(a.row))
    || factRecency(b.row) - factRecency(a.row)
    || b.row.id - a.row.id);

  const tier1 = [
    ...interleaveByWindow(directRows, windows.length),
    ...interleaveByWindow(coGroupRows, windows.length),
  ].slice(0, MAX_GENERAL_HISTORY_ROWS).map(s => ({ row: s.row, dateTier: s.dateTier, windowIdx: s.windowIdx }));

  if (hasSlotted || tier1.length >= 2) return { tier1, fallback: [] };

  const tier1Ids = new Set(tier1.map(r => r.row.id));
  const cap = tier1.length === 0 ? MAX_FALLBACK_EMPTY_ROWS : MAX_FALLBACK_SPARSE_ROWS;
  const fallback = datedRows
    .filter(r => !tier1Ids.has(r.id))
    .map(row => {
      const m = temporalWindowMatch(row.valid_from, row.valid_until, windows);
      return { row, dateTier: m.tier, windowIdx: m.windowIdx };
    })
    .sort((a, b) =>
      b.dateTier - a.dateTier
      || Number(isTransitionFact(b.row) || b.row.claim_metric != null) - Number(isTransitionFact(a.row) || a.row.claim_metric != null)
      || factRecency(b.row) - factRecency(a.row)
      || b.row.id - a.row.id);

  return { tier1, fallback: interleaveByWindow(fallback, windows.length).slice(0, cap).map(f => f.row) };
}

/** The slugs a run of two to MAX_KEY_WORDS question words would carry as a name key. */
function keyCandidates(query: string): string[] {
  const words = query.split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(-MAX_KEY_SCAN_WORDS);
  const keys = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    for (let n = 2; n <= MAX_KEY_WORDS && i + n <= words.length; n++) {
      const key = fallbackSlugify(words.slice(i, i + n).join(' ')) ?? '';
      if (key.includes('-')) keys.add(key);
    }
  }
  return [...keys];
}

/** D1: the one unbacked name key the question names in the authorized pool, or null for none or several. */
export async function matchUnbackedKey(engine: BrainEngine, query: string, scope: FactPoolScope): Promise<{ source_id: string; entity_slug: string } | null> {
  const matches = await poolUnbackedKeys(engine, scope, keyCandidates(query), MAX_KEY_MATCHES);
  const inside = (short: string, long: string) => short.length < long.length && ('-' + long + '-').includes('-' + short + '-');
  const outer = matches.filter(m => !matches.some(o => inside(m.entity_slug, o.entity_slug)));
  return outer.length === 1 ? outer[0]! : null;
}

export interface EntityKeys { source_id: string; canonical: string; slugs: string[] }

/**
 * One entity's fact keys: a bare key the one readable live <dir>/<key> page claims (its unclaimed basename) reads as
 * that page; any other slug as factEntitySlugs gives it ([slug] when no page sits there).
 */
export async function entityKeys(engine: BrainEngine, sourceId: string, slug: string, readScope: PageReadScope): Promise<EntityKeys> {
  const excludePrivate = readScope.excludePrivate ?? false;
  if (!slug.includes('/')) {
    const params: unknown[] = [sourceId, BASENAME_DIRS.map(dir => dir + '/' + slug)];
    const filter = pageReadFilter('p', { ...readScope, sourceId: undefined, sourceIds: undefined }, params, true);
    const pages = await engine.executeRaw<{ slug: string }>('SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ' + filter + ' LIMIT 2', params);
    if (pages.length === 1) {
      const slugs = await factEntitySlugs(engine, sourceId, pages[0]!.slug, { excludePrivate });
      if (slugs.includes(slug)) return { source_id: sourceId, canonical: pages[0]!.slug, slugs };
    }
  }
  return { source_id: sourceId, canonical: slug, slugs: await factEntitySlugs(engine, sourceId, slug, { excludePrivate }) };
}

export interface SlotHistory {
  keys: EntityKeys;
  /** Tier 1 pinned history rows (slotted stints and/or topic-matched dated facts), newest-first for budget packing. */
  rows: FactCandidate[];
  /** Bounded Tier 2 entity-dated fallback placed after scored pool candidates when lexical overlap is sparse. */
  fallbackRows?: FactCandidate[];
}

/**
 * The arm's rows for a history question about one named entity (slotted across SLOT_DIMENSIONS and/or general
 * unslotted dated facts), or null when the query is not a history question or names zero/several entities.
 * Throws on a read error (the block reports facts_history_unavailable).
 */
export async function readSlotHistory(
  engine: BrainEngine,
  query: string,
  scope: FactPoolScope,
  readScope: PageReadScope,
  asOf?: string,
): Promise<SlotHistory | null> {
  const allDims = matchedHistoryDimensions(query, asOf);
  const slotDims = allDims.filter(d => SLOT_DIMENSIONS.has(d));
  const isGeneral = allDims.length === 0 && isTemporalHistoryQuery(query, asOf);
  if (!allDims.length && !isGeneral) return null;

  const sourceIds = scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default'];
  const page = await namedEntity(engine, query, { ...readScope, sourceId: undefined, sourceIds });
  const named = page ? { source_id: page.source_id, entity_slug: page.slug } : await matchUnbackedKey(engine, query, scope);
  if (!named) return null;
  const keys = await entityKeys(engine, named.source_id, named.entity_slug, readScope);
  const windows = extractTemporalWindows(query, asOf);
  const targetWindows = windows.length ? windows : undefined;

  if (slotDims.length > 0) {
    const slotTargets = keys.slugs.flatMap(entity_slug => slotDims.map(dimension => ({ source_id: keys.source_id, entity_slug, dimension })));
    const [slotRows, datedRows] = await Promise.all([
      readSlotRows(engine, scope, slotTargets),
      readEntityDatedFacts(engine, scope, keys.source_id, keys.slugs, { allowedDimensions: expandAllowedDimensions(allDims), targetWindows }),
    ]);
    const slotted = orderSlotStints(slotRows, windows);
    const slottedIds = new Set(slotted.map(e => e.row.id));
    const unslottedPool = datedRows.filter(r => !slottedIds.has(r.id));
    const { tier1, fallback } = selectTemporalFacts(query, allDims, keys, page?.title ?? null, unslottedPool, slotted.length > 0, windows);
    if (!windows.length) {
      return { keys, rows: [...slotted.map(e => e.row), ...tier1.map(e => e.row)], fallbackRows: fallback };
    }
    const merged = [
      ...slotted.map((e, order) => ({ ...e, isSlotted: true, order })),
      ...tier1.map((e, order) => ({ ...e, isSlotted: false, order })),
    ];
    merged.sort((a, b) => b.dateTier - a.dateTier || Number(b.isSlotted) - Number(a.isSlotted) || a.order - b.order);
    return { keys, rows: interleaveByWindow(merged, windows.length).map(e => e.row), fallbackRows: fallback };
  }

  const datedRows = await readEntityDatedFacts(engine, scope, keys.source_id, keys.slugs, {
    allowedDimensions: allDims.length ? expandAllowedDimensions(allDims) : undefined,
    targetWindows,
  });
  const { tier1, fallback } = selectTemporalFacts(query, allDims, keys, page?.title ?? null, datedRows, false, windows);
  return { keys, rows: tier1.map(e => e.row), fallbackRows: fallback };
}

/**
 * Read-time windows (deriveSlotEnds) for the slot facts shown, by fact id: each fact's slot is read across its entity's
 * keys (entityKeys; `known` skips the lookup for an entity already resolved), grouped as that one entity.
 */
export async function slotWindows(engine: BrainEngine, scope: FactPoolScope, readScope: PageReadScope, facts: readonly FactCandidate[], known: EntityKeys | null): Promise<Map<number, Date>> {
  const slotted = facts.filter(f => f.entity_slug && f.dimension && f.value_hash && SLOT_DIMENSIONS.has(f.dimension));
  if (!slotted.length) return new Map();
  const entities = [...new Map(slotted.map(f => [f.source_id + '\u0000' + f.entity_slug, f])).values()];
  const resolved = await Promise.all(entities.map(f => known && known.source_id === f.source_id && known.slugs.includes(f.entity_slug!)
    ? known : entityKeys(engine, f.source_id, f.entity_slug!, readScope).catch(() => ({ source_id: f.source_id, canonical: f.entity_slug!, slugs: [f.entity_slug!] }))));
  const canonical = new Map(resolved.flatMap(k => k.slugs.map(s => [k.source_id + '\u0000' + s, k.canonical] as const)));
  const slots = new Map(slotted.flatMap(f => {
    const keys = resolved[entities.findIndex(e => e.source_id === f.source_id && e.entity_slug === f.entity_slug)]!;
    return keys.slugs.map(entity_slug => [[f.source_id, entity_slug, f.dimension].join('\u0000'), { source_id: f.source_id, entity_slug, dimension: f.dimension! }] as const);
  }));
  const rows = await readSlotRows(engine, scope, [...slots.values()]);
  return deriveSlotEnds(rows.map(r => ({ ...r, entity_slug: canonical.get(r.source_id + '\u0000' + r.entity_slug) ?? r.entity_slug })));
}
