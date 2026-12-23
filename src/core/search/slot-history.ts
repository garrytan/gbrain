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
import { lacksRawSql } from '../engine-capabilities.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { PageReadScope } from '../types.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from '../facts/audit-sources.ts';
import { CHANGE_CUE, deriveSlotEnds, findPhraseMatches, isSlotDimension, normalizeSlotScope, SCOPED_SLOT_BASES, SLOT_DIMENSION_ALIASES, SLOT_DIMENSIONS, SLOT_SCOPE_ALIASES, slotBaseDimension, type UnslottedTransitionRow } from '../facts/slots.ts';
import { factEntitySlugs } from '../mentions/siblings.ts';
import { NAME_KEY_PAGE_DIRS } from '../entities/basename-dirs.ts';
import { namedEntity } from './entity-anchor.ts';
import { pageReadFilter } from './read-policy-sql.ts';
import { factRecency, matchUnbackedKey, queryTerms, readEntityDatedFacts, readMentionedEntityDatedFacts, readSlotRows, readUnslottedTransitionRows, type FactCandidate, type FactPoolScope } from './fact-relevance.ts';
import { extractTemporalWindows, hasHistoryCue, isCurrentValueQuery } from './facts-arm.ts';
import type { DayRange } from '../temporal-grammar.ts';
import { FACT_WORD_RE, NAME_BREAK_RE } from '../word-pattern.ts';

export { extractTemporalWindows } from './facts-arm.ts';
export { matchUnbackedKey } from './fact-relevance.ts';

/** Maximum Tier 1 dated facts returned by the general temporal-history arm. */
const MAX_GENERAL_HISTORY_ROWS = 40;
/** Bounded Tier 2 entity-dated fallback row caps (empty, sparse, and unbounded partial chains). */
const MAX_FALLBACK_EMPTY_ROWS = 16;
const MAX_FALLBACK_SPARSE_ROWS = 12;
const MAX_FALLBACK_PARTIAL_ROWS = 8;

const ORDER_LIST_CUE = /\b(?:oldest|earliest|newest|latest|most\s+recent)\s+first(?!(?:-|–|—))(?=\s*(?:[,.;:?!\)\]]|$|\b(?:to|through|until|till|and|or|then|for|in|of|at|from|with|by|please|list|show|give|name|tell|where|who|what|which)\b))/i;
const HELD_LIST_CUE = /(?<!\b(?:be|being|is|are|get|gets|getting|stay|stays|kept|keep|keeps|keeping|remain|remains|remained)\s+)\bheld(?!\s+(?:up|back|off|onto|on\s+to|responsible|accountable|liable|captive|hostage|steady|firm|constant)\b|\s+on(?=\s*[?!.;,]|$))\b/i;
const PRESENT_VENUE_HELD_RE = /\b(?:where|when)\s+(?:is|are)\b[^?!.;]{0,80}\bheld\b/i;

const EVERY_UNIT_BLOCK = '(?:day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes|morning|mornings|afternoon|evening|night|weekday|weekdays|weekend|weekends|monday|tuesday|wednesday|thursday|friday|saturday|sunday|time|single|other)';
const EVERY_PAST_VERBS = String.raw`had|held|used|worked|lived|been|was|were|did|ever|over time|history|stints?|led|ran|headed|managed|directed|oversaw|supplied|contracted|resided|relocated|moved|joined|served|(?:has|have)\s+(?:ever\s+)?(?:run|overseen)`;
const EVERY_STINT_NOUNS = 'stints?|versions?|changes?|updates?|roles|titles|jobs|positions|employers|companies|cities|salaries|managers|addresses|valuations|vendors|suppliers|providers|contractors|leads|leaders|heads|firms|organizations|workplaces|places|head offices|headquarters';
const EVERY_STINT_CUE = new RegExp(
  `\\bevery\\s+(?!${EVERY_UNIT_BLOCK}\\b)[\\p{L}\\p{N}_-]+(?:\\s+[\\p{L}\\p{N}_-]+){0,4}\\b.*\\b(${EVERY_PAST_VERBS})\\b`
  + `|\\b(all|every)\\s+(?:of\\s+)?(?:the\\s+)?(?:past\\s+)?(${EVERY_STINT_NOUNS})\\b`
  + `|\\b(all|every)\\s+(?:of\\s+)?(?:the\\s+)?(?:past\\s+)?(?:people|person)\\s+who\\s+(?:has|have|had|ever|led|ran|headed|managed|directed|oversaw|worked|served)\\b`,
  'iu',
);
const PLURAL_HISTORY_NOUNS = String.raw`vendors|suppliers|providers|contractors|(?<!\b(?:sales|inbound|outbound|qualified|marketing|warm|cold|pipeline|generated|converted|prospect|customer|new|monthly|weekly|daily)\s)leads(?!\s+time\b)|leaders|heads|managers|bosses|supervisors|teams|departments|divisions|plans|tiers|subscriptions|offices|head\s+offices|headquarters|firms|organizations|workplaces|places|locations|cities|roles|titles|jobs|positions|employers|companies|salaries|valuations|budgets`;
const PERFECT_PARTICIPLES = String.raw`(?:had|been|used|worked|lived|held|led|run|ran|headed|managed|directed|overseen|oversaw|supplied|contracted|hired|resided|relocated|moved|served|joined|partnered|purchased|bought|sourced|owned|employed|occupied|operated|billed|charged|paid|received|earned|raised|changed|switched)`;
const PLURAL_PAST_CUE = new RegExp(
  String.raw`\b(?:which|what|list|name|show|give|tell\s+(?:me|us))\b[^?!.;]{0,40}\b(?:${PLURAL_HISTORY_NOUNS})\b[^?!.;]{0,80}\b(?:(?:has|have)\s+(?:[\p{L}\p{N}'’.-]+\s+){0,5}(?:ever\s+)?${PERFECT_PARTICIPLES}|had|did|was|were|ran|oversaw|worked|lived|resided|relocated|(?:who|that)\s+(?:led|ran|headed|managed|directed|oversaw|supplied|used|contracted))\b`,
  'iu',
);

/**
 * Each entry: [canonical dimension, query cue regex, plural-implies-history regex or null].
 * Single-valued dimensions in SLOT_DIMENSIONS use the slotted path; multi-valued dimensions (education, advisor,
 * board, relation, owner, policy, deadline, project) stay out of SLOT_DIMENSIONS so deriveSlotEnds never auto-ends
 * concurrent peers and instead ride the general dated-fact history arm with their fact cues and aliases below.
 * Only strictly single-valued-per-entity dimensions carry a non-null plural regex.
 */
const ENTITY_PLACEHOLDER = '_E_';
const WORK_MODE_ADV = String.raw`(?:(?:remotely|hybrid|part-time|full-time|temporarily|briefly|primarily|mostly|directly|exclusively|previously|formerly)\s+)?`;
const WORK_FROM_NON_LOC = String.raw`(?:scratch|memory|first\s+principles|the\s+ground\s+up|behind|dawn|dusk|morning|noon|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\b|\d`;
const WORK_OUT_OF_NON_LOC = String.raw`order|sync|curiosity|habit|necessity|spite|fear|bounds|date|luck|stock|reach|control|print|focus|touch|mind|hand|sight|tune|step|place|line|character|context|season|time|nowhere|nothing`;
const WORK_AS_ROLE_IDIOM_SHARED = String.raw`of|if|though|expected|intended|designed|planned|advertised|described|documented|specified|requested|promised|scheduled|usual|normal|follows|part\s+of|(?:well|hard|fast|quickly|closely|long|much|far|early|late|often)\s+as`;
const WORK_AS_ROLE_QUERY_CUE = String.raw`work(?:s|ed|ing)?\s+as(?!\s+(?:${WORK_AS_ROLE_IDIOM_SHARED})\b)`;
const WORK_AS_ROLE_FACT_CUE = String.raw`work(?:s|ed|ing)?\s+${WORK_MODE_ADV}as(?!\s+(?:${WORK_AS_ROLE_IDIOM_SHARED}|before)\b)`;
const PRICE_PREP_TAIL = String.raw`(?=\s*(?:[?!.;,]|$)|\s+(?:each|every|per|annually|yearly|monthly|quarterly|overall|in|on|at|with|as\s+of|before|after|since|until|till|during|over|from|between|back|prior\s+to|originally|historically|previously|formerly)\b)`;
const LEAD_ORG_OBJECTS = '(?:operations|ops|engineering|eng|product|security|finance|accounting|marketing|infrastructure|infra|customer support|support|logistics|design|hr|people ops|human resources|comms|communications|sales|company|startup|firm|venture|practice|agency|studio|fund|shop|subsidiary|labs?|org|organization|team|division|department|group|unit|business|office|branch|site|project|program|platform)';
const LEAD_ARTIFACT_VETO = String.raw`(?!\s+(?:(?!\b(?:at|for|of|in|on|over|since|before|after|during|from|until|with|by)\b)[\p{L}\p{N}-]+\s+){0,3}(?:tests?|benchmarks?|scripts?|jobs?|pipelines?|builds?|queries|migrations?|experiments?|evals?|checks?|audits?|scans?|reports?|simulations?|drills?|workshops?|interviews?|sprints?|campaigns?|ads?|models?|servers?|nodes?|containers?|clusters?|backups?|deployments?|deploys?|suites?|runners?|tasks?|processes?|services?|workloads?|metrics?|logs?|demos?|trials?|pilots?|reviews?|sessions?|meetings?|calls?|syncs?|events?|studies|analyses|analysis)\b)`;
const LEAD_OBJECT_GUARD = String.raw`(?:(?:the|its|their|our)\s+)?${LEAD_ORG_OBJECTS}\b${LEAD_ARTIFACT_VETO}`;
const WHO_EPISTEMIC_CLAUSE = String.raw`(?:(?:did|do|does)\s+(?:i|we|you|they|he|she|people|everyone|(?:my|our|your|the)\s+(?:notes?|records?|docs?|logs?|memory))\s+(?:think|believe|know|assume|hear|understand|expect|recall|remember|suppose|say|report|mention|show|record)|(?:had|have|has)\s+(?:i|we|you|they|he|she)\s+(?:been\s+(?:told|informed|led\s+to\s+believe)|heard|thought|believed|known|assumed|understood)|(?:was|were)\s+(?:i|we|you|they|he|she)\s+(?:told|informed|led\s+to\s+believe)|(?:was|were)\s+(?:thought|believed|known|said|reported|assumed|understood|supposed)\s+to\s+(?:be|have(?:\s+been)?))`;
const RUN_DATE_FOLLOW = String.raw`(?:over|since|before|after|during|from|between|until|till|up\s+to|prior\s+to|back\s+in|historically|previously|formerly|throughout|as\s+of|at\s+th(?:e|at)\s+time|in\s+(?:\d{4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*|q[1-4])|on\s+(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{1,2}))`;
const RUN_LEAD_LOOKAHEAD = String.raw`(?=\s+(?:(?:the|its|their|our)\s+)?(?:${ENTITY_PLACEHOLDER}(?:['’]s)?\s+|['’]s\s+)?(?:${LEAD_ORG_OBJECTS}|it|them)\b${LEAD_ARTIFACT_VETO}|\s+(?:the\s+)?${ENTITY_PLACEHOLDER}\b(?!-)(?:\s+${RUN_DATE_FOLLOW}\b|\s*[?!.;,]|$)|\s+${RUN_DATE_FOLLOW}\b|\s*[?!.;,]|$)`;

const DIMENSION_CUES: ReadonlyArray<readonly [string, RegExp, RegExp | null]> = [
  ['role', new RegExp(String.raw`\b(roles?|titles?|jobs?|positions?|${WORK_AS_ROLE_QUERY_CUE})\b`, 'i'), /\b(roles|titles|jobs|positions)\b/i],
  ['employer', new RegExp(
    String.raw`\b(employers?|compan(?:y|ies)|workplaces?|work(?:s|ed|ing)? (?:at|for)|where\b[^?!.;]{0,80}\b(?:(?<!\b(?:the|a|an|this|that|these|those|my|your|his|her|its|our|their|some|any|no|all|more|such)\s+(?:${ENTITY_PLACEHOLDER}\s+)?)(?<!['’]s\s+(?:${ENTITY_PLACEHOLDER}\s+)?)work(?:s|ed|ing)?(?!\s+(?:from|remotely|out|off|up|through|around|well|properly|correctly|hard|late|overtime|polic(?:y|ies)|permits?|visas?|orders?|items?|logs?|schedules?|hours|done|completed|published|presented|performed)\b)|employed))\b`,
    'i',
  ), /\b(employers|companies|workplaces)\b/i],
  ['location', /\b(cit(?:y|ies)|locations?|headquarters|hq|head offices?|main offices?|home offices?|central offices?|corporate offices?|headquartered|located|lived|lives?|living|resided|residing|resides?|settled in|based in|where\b[^?!.;]{0,80}\b(?:based(?!\s+on\b)|work(?:s|ed|ing)?\s+from\b)|relocat(?:e|ed|es|ing)|moved)\b/i, /\b(cities|locations)\b/i],
  ['team', new RegExp(String.raw`\b(teams|departments?|divisions?|squads?|(?:which|what|every|each|the|his|her|their|'s)\s+(?:${ENTITY_PLACEHOLDER}\s+)?team(?!\s+leads?\b))\b`, 'i'), null],
  ['manager', /\b(managers?|boss(?:es)?|supervisors?|report(?:s|ed|ing)? to)\b/i, null],
  ['compensation', /\b(compensations?|salar(?:y|ies)|wages?|stipends?|paychecks?|pay bands?)\b/i, /\b(compensations|salaries|wages|stipends|paychecks|pay bands)\b/i],
  ['education', /\b(education|schools?|universit(?:y|ies)|colleges?|degrees?|alma maters?)\b/i, null],
  ['advisor', /\b(advisors?|advisers?|mentors?|coaches?)\b/i, null],
  ['board', /\b(boards?|board seats?|board members?)\b/i, null],
  ['relation', /\b(relationships?|marital status|spouses?|partners?)\b/i, null],
  ['status', /\b(status(?:es)?|stages?|phases?)\b/i, null],
  ['plan', /\b(plans?|tiers?|subscriptions?|packages?)\b/i, null],
  ['pricing', new RegExp(
    String.raw`\b(pric(?:e|es|ing)|fees?|rates?|renewal\s+(?:costs?|amounts?|values?)|(?:what|how\s+much)\b[^?!.;]{0,80}\b(?:renew(?:s|ed|ing)?\s+(?:(?:the\s+)?${ENTITY_PLACEHOLDER}\s+)?(?:for|at)${PRICE_PREP_TAIL}|(?:did|does|do|was|were|is|are|will|would|had|have|has)\b[^?!.;]{0,60}\bcost(?:s|ing)?|(?<!\bin\s+)charg(?:e|ed|ing)(?!\s+(?:of|with|against|into|at|forward|ahead|down|up)\b)|bill(?:s|ed|ing)?\s+(?:(?:the\s+)?${ENTITY_PLACEHOLDER}\s+)?(?:for|at)${PRICE_PREP_TAIL})|how\s+much\b[^?!.;]{0,80}\b(?:cost(?:s|ing)?|renewals?))\b`,
    'i',
  ), null],
  ['valuation', /\b(valuations?|market caps?)\b/i, /\b(valuations|market caps)\b/i],
  ['budget', /\b(budgets?|spending limits?|spend caps?|spending caps?)\b/i, null],
  ['lead', new RegExp(
    String.raw`\b(lead(?!\s+time\b)|(?<!\b(?:sales|inbound|outbound|qualified|marketing|warm|cold|pipeline|generated|converted|prospect|customer|new|monthly|weekly|daily)\s)leads(?!\s+time\b)|leaders?|leadership|[\p{L}]+_leads?(?!\s+time\b)|heads? of (?:[\p{L}]+|${ENTITY_PLACEHOLDER})|at\s+the\s+helm(?:\s+of)?|(?:vp|vice\s+president|director)\s+of\s+${LEAD_OBJECT_GUARD}|responsible\s+for\s+${LEAD_OBJECT_GUARD}|who\s+(?:${WHO_EPISTEMIC_CLAUSE}\s+)?(?:(?:has|have|had)\s+(?:(?:ever|previously|formerly)\s+)?(?:been\s+)?|(?:is|are|was|were)\s+(?:(?:previously|formerly|still)\s+)?)?(?:led(?!\s+(?:to|up\s+to|into|away|astray|off|out|on)\b)|leading(?!\s+(?:to|up\s+to|into|away|astray|off|out|on)\b)|(?:headed|heading)(?!\s+(?:to|toward|towards|back|home|out|into|over|down|away|off|north|south|east|west)\b)|overseen|oversaw|overseeing|(?:run|runs|ran|running|direct|directs|directed|directing|chair|chairs|chaired|chairing|steer|steers|steered|steering)${RUN_LEAD_LOOKAHEAD}|(?:manage|manages|managed|managing)\s+${LEAD_OBJECT_GUARD})|(?:run|runs|ran|running|direct|directs|directed|directing|manage|manages|managed|managing|chair|chairs|chaired|chairing|steer|steers|steered|steering) (?:the )?(?:operations|ops|engineering|product|security|finance|accounting|marketing|infrastructure|infra|customer support|support|logistics|design|hr|people ops|human resources|comms|communications|sales) (?:at|for|of)|(?:led|headed|overseen|directed) by|in charge of|dris?)\b`,
    'iu',
  ), null],
  ['vendor', /\b(vendors?|suppliers?|providers?|contractors?|supplied|supplying|to supply|(?:buys?|bought|buying|purchas(?:e|es|ed|ing)|sourc(?:e|es|ed|ing))\s+(?:[^?!.;,\n]{0,30}\s+)?from|contract(?:s|ed|ing)?\s+(?:with|from)|partner(?:ed|ing)\s+with|(?<!(?:\b(?:the|what|which|their|its|our|his|her|some|any|more|extra|new|spare|raw|these|those|office|medical|cleaning|school|art|craft|pet|building|emergency|lab|kitchen|shipping|packing|safety)|['’]s)\s)supplies)\b/i, null],
  ['owner', /\b(owners?|points? of contact)\b/i, null],
  ['policy', /\b(polic(?:y|ies)|rules?|refund windows?|return windows?|slas?|quotas?|thresholds?)\b/i, null],
  ['deadline', /\b(deadlines?|due dates?|target dates?|launch dates?|renewal dates?)\b/i, null],
  ['address', /\b(address(?:es)?)\b/i, null],
  ['project', new RegExp(String.raw`\b(projects|initiatives?|(?:which|what|every|each|'s)\s+(?:${ENTITY_PLACEHOLDER}\s+)?project(?!\s+leads?\b))\b`, 'i'), null],
];

/** Deterministic fact-text cues used to match unslotted dated facts when a query names a slot dimension. */
const DIMENSION_FACT_CUES: ReadonlyMap<string, RegExp> = new Map([
  ['role', new RegExp(String.raw`\b(roles?|titles?|jobs?|positions?|promoted|hired as|joined as|became|${WORK_AS_ROLE_FACT_CUE}|began as|started (?:out )?as|named|appointed|ceo|cto|cfo|coo|vp|director|manager|engineer|analyst|intern|lead|architect|head of|chief)\b`, 'i')],
  ['employer', new RegExp(
    String.raw`\b(employers?|compan(?:y|ies)|workplaces?|work(?:s|ed|ing)?\s+${WORK_MODE_ADV}(?:at|for)|started (?:(?:a|an|the|his|her|their)\s+(?:new\s+)?)?(?:job|position|role)\s+(?:at|with)|started\s+at(?=\s+(?!\d|[$€£¥]|(?:noon|midnight|dawn|dusk)\b)(?-i:\p{Lu}))|took (?:a|the) (?:new )?job (?:at|with)|joined|left|quit|resigned|hired(?=\s+(?:by|at|as)\b|\s+(?-i:\p{Lu}))|recruited(?=\s+(?:by|at)\b|\s+(?-i:\p{Lu}))|employed(?=\s+(?:by|at)\b|\s+(?-i:\p{Lu})))\b`,
    'iu',
  )],
  ['location', new RegExp(
    String.raw`\b(cit(?:y|ies)|locations?|headquarters|hq|head offices?|main offices?|home offices?|central offices?|corporate offices?|headquartered|located (?:in|at)|lived|lives?|living|resided|residing|resides? in|settled in|settles? in|settling in|based (?:in|out of)|work(?:s|ed|ing)?\s+(?:${WORK_MODE_ADV}from(?!\s+(?:${WORK_FROM_NON_LOC}))|${WORK_MODE_ADV}out\s+of(?!\s+(?:${WORK_OUT_OF_NON_LOC})\b)|remotely\s+in\b)|relocat(?:ed|es|ing)|moved to)\b`,
    'i',
  )],
  ['team', /\b(teams?|departments?|divisions?|squads?|orgs?|unit)\b/i],
  ['manager', /\b(managers?|boss(?:es)?|supervisors?|report(?:s|ed|ing)? to|managed by)\b/i],
  ['compensation', /\b(compensations?|salar(?:y|ies)|wages?|stipends?|paychecks?|pay bands?|bonus(?:es)?|raises?|earns?|paid|comp)\b|\$\s*\d/i],
  ['education', /\b(education|schools?|universit(?:y|ies)|colleges?|degrees?|graduated|studied|enrolled|mba|phd|bachelor|master)\b/i],
  ['advisor', /\b(advisors?|advisers?|mentors?|coaches?|advising|advised by)\b/i],
  ['board', /\b(boards?|board seats?|board members?|board of directors)\b/i],
  ['relation', /\b(relationships?|married|divorced|engaged|single|spouses?|partners?|dating|husband|wife)\b/i],
  ['status', /\b(status(?:es)?|stages?|phases?|seed|series [a-z]|active|paused|closed|archived|beta|ga|launched|deprecated|retired|on hold)\b/i],
  ['plan', /\b(plans?|tiers?|subscriptions?|packages?|free|starter|pro|enterprise|basic|premium|upgraded|downgraded)\b/i],
  ['pricing', /\b(pric(?:e|es|ed|ing)|fees?|rates?|charges?|(?<!\bin\s+)charg(?:ed|ing)(?!\s+(?:with|into|at|forward|ahead|down|up|station|cable|port|pad|dock)\b)|costs?|costing|bill(?:ed|ing)(?!\s+as\b)|invoiced?)\b|[$€£¥]\s*\d|(?<![\d,.])\d+(?:[,.]\d+)*[kmb]?\s*(?:usd|eur|gbp|cad|aud|dollars?|euros?|pounds?)\b|\brenew(?:s|ed|ing|al)?\s+(?:for|at)\s+\d+(?:[,.]\d+)*(?:\s*(?:k|m|b)\b|\/(?:yr|year|mo|month)\b)/i],
  ['valuation', /\b(valuations?|valued at|market caps?|worth)\b/i],
  ['budget', /\b(budgets?|spending limits?|spend caps?|allocated|allocation)\b/i],
  ['lead', new RegExp(
    String.raw`\b(leads?(?!\s+time\b)|leaders?|leadership|[\p{L}]+_leads?(?!\s+time\b)|at\s+the\s+helm(?:\s+of)?|(?:vp|vice\s+president|director)\s+of\s+${LEAD_OBJECT_GUARD}|led by|directed\s+by|(?<![-/–])(?-i:[Ll]ed)\s+${LEAD_OBJECT_GUARD}|(?:is|are|was|were|been|started|began|to)\s+leading(?!\s+(?:to|up\s+to|into|away|astray|off|out|on)\b)|leading\s+${LEAD_OBJECT_GUARD}|headed by|(?:headed|heading)(?:\s+up)?\s+${LEAD_OBJECT_GUARD}|head of|in charge of|(?:runs?|ran|running|directs?|directed|directing|manages?|managed|managing|chairs?|chaired|chairing|steers?|steered|steering|responsible\s+for)\s+${LEAD_OBJECT_GUARD}|oversees?|oversaw|overseen|overseeing|dris?|took over|handed (?:off|over)|reassigned|appointed|named|succeeded)\b`,
    'iu',
  )],
  ['vendor', /\b(vendors?|suppliers?|providers?|contractors?|outsourc(?:ed?|ing)|procure(?:d|ment)|contract(?:s|ed|ing)? (?:with|to|from)|(?:buys?|bought|buying|purchas(?:e|es|ed|ing)|sourc(?:e|es|ed|ing))\s+(?:[^.!?,\n]{0,30}\s+)?from|partner(?:s|ed|ing)?\s+with|moved (?:its|their|our|the) contracts?|switched (?:to|from)|migrated (?:to|from)|transitioned|swapped|replaced|supplied by|(?<!(?:\b(?:the|what|which|their|its|our|his|her|some|any|more|extra|new|spare|raw|these|those|office|medical|cleaning|school|art|craft|pet|building|emergency|lab|kitchen|shipping|packing|safety)|['’]s)\s)supplies|(?<!\b(?:a|an|the|this|that|these|those|my|your|his|her|its|our|their|some|any|no|each|every|enough|extra|more|less|much|sufficient|insufficient|additional|in|on|of|for|with|from|without|short|excess|limited|scarce|tight|ample|large|small|big|huge|massive|tiny|low|high|good|bad|new|old|full|half|whole|entire|fresh|steady|constant|reliable|backup|reserve|emergency|local|domestic|global|world|total|daily|weekly|monthly|quarterly|annual|yearly|money|power|water|food|energy|fuel|gas|air|blood|labor|labour)\s)(?<!['’]s\s)(?<![a-z0-9]-(?:day|week|month|year|hour|minute|term|time)\s)(?<!\b(?:a|an)\s+[a-z0-9-]+\s)supply(?=\s+(?!(?:of|in|on|at|for|from|by|to|about|under|over|during|since|until|before|after|through|between|into|onto|out|off|up|down|against|near|around|across|beyond|without|and|or|but|that|which|is|are|was|were|be|been|has|have|had|will|would|can|could|may|might|must|should|do|does|did|dropped|fell|rose|grew|exceeded|tightened|improved|declined|increased|decreased|remained|stayed|lasted|ran|runs|hit|reached|peaked|chain|chains|line|lines|demand|side|shock|shocks|shortage|shortages|constraint|constraints|issue|issues|problem|problems|disruption|disruptions|bottleneck|bottlenecks|depot|room|closet|store|kit|kits|drop|drops|level|levels|stock|stocks|reserve|reserves|buffer|buffers|base|network|hub|hubs|risk|risks|cost|costs|price|prices|curve|gap|deficit|surplus|glut|mix|cap|limit|limits|plan|plans|model|models|strategy|system|systems)\b)[a-z0-9])|supplied|supplying|provided by|hosts?|hosted (?:on|by)|runs? on)\b/i],
  ['owner', /\b(owners?|owned by|dris?|points? of contact|led by|took over|handed off|reassigned)\b/i],
  ['policy', /\b(polic(?:y|ies)|rules?|refunds?|returns?|windows?|slas?|quotas?|thresholds?|terms?)\b/i],
  ['deadline', /\b(deadlines?|due dates?|target dates?|launch dates?|renewal dates?|due (?:on|by)|slipped|pushed|extended|delayed|ship date)\b/i],
  ['address', /\b(address(?:es)?|street|ave(?:nue)?|blvd|suite|office at)\b/i],
  ['project', /\b(projects?|initiatives?|programs?|working on|assigned to)\b/i],
]);

/** Sub-attribute dimension aliases for multi-valued dimensions handled on the general dated-fact path. */
const MULTI_VALUE_DIM_ALIASES: Readonly<Record<string, readonly string[]>> = {
  pricing: ['pricing', 'price', 'fee', 'rate', 'cost', 'renewal_price', 'renewal_cost'],
  address: ['address', 'mailing_address', 'office_address', 'home_address'],
  education: ['education', 'school', 'university', 'college', 'degree', 'alma_mater'],
  advisor: ['advisor', 'adviser', 'mentor', 'coach'],
  board: ['board', 'board_seat', 'board_member', 'board_role'],
  relation: ['relation', 'relationship', 'spouse', 'partner'],
  lead: ['dri', 'owner', 'point_of_contact'],
  owner: ['owner', 'dri', 'point_of_contact'],
  policy: ['policy', 'rule', 'sla', 'quota', 'threshold', 'refund_window', 'return_window'],
  deadline: ['deadline', 'due_date', 'target_date', 'launch_date', 'renewal_date'],
  project: ['project', 'initiative', 'program'],
};

const SLOT_DIM_REVERSE_ALIASES: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const [alias, canonical] of Object.entries(SLOT_DIMENSION_ALIASES)) {
    const list = map.get(canonical);
    if (list) list.push(alias);
    else map.set(canonical, [alias]);
  }
  return map;
})();

/** High-confusion sibling dimension pairs allowed on unbounded history SQL reads so a single tag slip is not dropped before JS scoring. */
const UNBOUNDED_SIBLING_DIMS: Readonly<Record<string, readonly string[]>> = {
  lead: ['role'],
  role: ['lead'],
  location: ['address'],
  address: ['location'],
};

function expandAllowedDimensions(dims: readonly string[], includeSiblings = false): string[] {
  const out = new Set<string>();
  const addDim = (d: string) => {
    out.add(d);
    for (const alias of MULTI_VALUE_DIM_ALIASES[d] ?? []) out.add(alias);
    for (const alias of SLOT_DIM_REVERSE_ALIASES.get(d) ?? []) out.add(alias);
  };
  for (const d of dims) {
    addDim(d);
    if (includeSiblings) {
      for (const sibling of UNBOUNDED_SIBLING_DIMS[d] ?? []) addDim(sibling);
    }
  }
  return [...out];
}

const HISTORY_FRAME_WORDS = new Set([
  'before', 'earlier', 'earliest', 'previous', 'previously', 'prior', 'former', 'formerly',
  'used', 'originally', 'first', 'last', 'history', 'historically', 'ever', 'over', 'time',
  'order', 'chronological', 'chronologically', 'chronology', 'sequence', 'ago', 'back', 'then', 'longer',
  'anymore', 'past', 'oldest', 'newest', 'latest', 'recent', 'held', 'timeline', 'change', 'changed', 'changes',
  'changing', 'evolve', 'evolved', 'evolving', 'evolution', 'progression', 'trajectory',
  'stint', 'stints', 'years', 'year', 'every', 'all', 'version', 'versions', 'list', 'show', 'name', 'tell', 'give',
  'plain', 'words', 'been', 'had', 'were', 'was', 'did', 'does', 'has', 'have', 'throughout',
  'beginning', 'start', 'started', 'starting', 'ending', 'finish', 'outset', 'succession', 'successive',
  'reverse', 'trace', 'walk', 'since', 'until', 'between', 'from', 'during', 'when',
  'full', 'complete', 'entire', 'whole', 'overall',
]);

const SLUG_DIR_WORDS = new Set(['people', 'person', 'companies', 'company', 'orgs', 'org', 'projects', 'project', 'teams', 'team', 'concepts', 'notes', 'memory']);
const DATE_OR_NUMBER_RE = /^\d{4}(-\d{2}(-\d{2})?)?$|^\d+$/;

function hasExplicitHistoryCue(query: string, asOf?: string): boolean {
  return ORDER_LIST_CUE.test(query)
    || (HELD_LIST_CUE.test(query) && !PRESENT_VENUE_HELD_RE.test(query))
    || EVERY_STINT_CUE.test(query)
    || PLURAL_PAST_CUE.test(query)
    || hasHistoryCue(query, asOf);
}

/** Every dimension a question names ("Where does Alice live?" names `location`), single-valued or not; empty when it names none. */
export function askedDimensions(query: string): string[] {
  return DIMENSION_CUES.filter(([, cue]) => cue.test(query)).map(([dimension]) => dimension);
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
    if (coverIdx === -1 && from < w.start && (until === null || until > w.start)) coverIdx = i;
  }
  return coverIdx >= 0 ? { tier: 1, windowIdx: coverIdx } : { tier: 0, windowIdx: -1 };
}

/**
 * Round-robin interleave matching rows across disjoint requested windows so every requested window gets its #1 best
 * applicable row (whether exact start tier 2 or carry-forward tier 1) before any window takes a #2 row.
 */
function interleaveByWindow<T extends { dateTier: number; windowIdx: number }>(sorted: readonly T[], windowCount: number): T[] {
  if (windowCount <= 1 || sorted.length <= 1) return [...sorted];
  const perWindowCount = new Map<number, number>();
  const matched: Array<{ item: T; idx: number; slot: number }> = [];
  const unmatched: T[] = [];
  for (let idx = 0; idx < sorted.length; idx++) {
    const item = sorted[idx]!;
    if (item.dateTier > 0 && item.windowIdx >= 0) {
      const slot = perWindowCount.get(item.windowIdx) ?? 0;
      perWindowCount.set(item.windowIdx, slot + 1);
      matched.push({ item, idx, slot });
    } else {
      unmatched.push(item);
    }
  }
  matched.sort((a, b) => a.slot - b.slot || b.item.dateTier - a.item.dateTier || a.idx - b.idx);
  return [...matched.map(m => m.item), ...unmatched];
}

const DEVERBAL_STEMS: Readonly<Record<string, string>> = {
  renewal: 'renew',
  approval: 'approv',
  proposal: 'propos',
  removal: 'remov',
  withdrawal: 'withdraw',
  refusal: 'refus',
  dismissal: 'dismiss',
  arrival: 'arriv',
  disposal: 'dispos',
  appraisal: 'apprais',
  survival: 'surviv',
  reversal: 'revers',
  rental: 'rent',
};

/** Lightweight deterministic English stemmer for matching query topic terms against unslotted dated facts. */
function stemToken(raw: string): string {
  let w = raw.toLowerCase().replace(/['’]s$/, '').replace(/^'+|'+$/g, '');
  if (w.length >= 5 && w.endsWith('ies')) w = w.slice(0, -3) + 'y';
  else if (w.length >= 5 && /(ss|sh|ch|x|z)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length >= 4 && w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (Object.hasOwn(DEVERBAL_STEMS, w)) return DEVERBAL_STEMS[w]!;
  if (w.length >= 6 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length >= 5 && w.endsWith('ed') && !w.endsWith('eed')) w = w.slice(0, -2);
  if (w.length >= 5 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

function entityTokens(keys: EntityKeys, entityTitle: string | null): Set<string> {
  const out = new Set<string>();
  const addText = (s: string) => {
    for (const part of s.toLowerCase().split(NAME_BREAK_RE)) {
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
  matchedCueDims?: string[];
  isRestatement?: boolean;
}

function orderSlotStints(
  rows: ReadonlyArray<Omit<FactCandidate, 'entity'>>,
  windows: readonly DayRange[] = [],
  canonicalSlug?: string,
  unslottedTransitions?: readonly UnslottedTransitionRow[],
): RankedHistoryEntry[] {
  const values = rows.map(r => ({ ...r, id: Number(r.id), entity: true }));
  const derivedEnds = deriveSlotEnds(
    values.flatMap(r =>
      r.entity_slug && r.dimension && r.value_hash
        ? [{
            id: r.id,
            source_id: r.source_id,
            entity_slug: canonicalSlug ?? r.entity_slug,
            dimension: r.dimension,
            value: r.value ?? null,
            value_hash: r.value_hash,
            valid_from: r.valid_from,
            source_markdown_slug: r.source_markdown_slug ?? null,
            fact: r.fact,
            attributed_to: r.attributed_to ?? null,
            kind: r.kind ?? null,
          }]
        : [],
    ),
    unslottedTransitions,
  );
  const lastRowByDim = new Map<string, FactCandidate>();
  const heads: FactCandidate[] = [];
  const restatements: FactCandidate[] = [];
  for (const r of values) {
    const dimKey = r.dimension ?? '';
    const prev = lastRowByDim.get(dimKey);
    const prevEnd = prev ? (prev.valid_until ?? derivedEnds.get(prev.id) ?? null) : null;
    const prevEndMs = prevEnd != null ? new Date(prevEnd).getTime() : Number.NaN;
    const rStartMs = r.valid_from != null ? new Date(r.valid_from).getTime() : Number.NaN;
    const endedBefore = !Number.isNaN(prevEndMs) && !Number.isNaN(rStartMs) && prevEndMs <= rStartMs;
    if (!prev || prev.value_hash !== r.value_hash || endedBefore) {
      heads.push(r);
    } else {
      restatements.push(r);
    }
    lastRowByDim.set(dimKey, r);
  }
  if (!windows.length) {
    return [
      ...heads.reverse().map(row => ({ row, dateTier: 0, windowIdx: -1, isRestatement: false })),
      ...restatements.reverse().map(row => ({ row, dateTier: 0, windowIdx: -1, isRestatement: true })),
    ];
  }
  const scoreRow = (row: FactCandidate): RankedHistoryEntry => {
    const effectiveUntil = row.valid_until ?? derivedEnds.get(row.id) ?? null;
    const m = temporalWindowMatch(row.valid_from, effectiveUntil, windows);
    return { row, dateTier: m.tier, windowIdx: m.windowIdx };
  };
  const scoredHeads = heads.map(scoreRow).sort((a, b) => b.dateTier - a.dateTier || factRecency(b.row) - factRecency(a.row) || b.row.id - a.row.id);
  const scoredRestatements = restatements.map(scoreRow).sort((a, b) => b.dateTier - a.dateTier || factRecency(b.row) - factRecency(a.row) || b.row.id - a.row.id);
  return [...interleaveByWindow(scoredHeads, windows.length), ...interleaveByWindow(scoredRestatements, windows.length)];
}

const SCOPE_STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'at', 'in', 'on', 'to', 'for', 'by', 'with', 'from', 'as', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'has', 'have', 'had', 'do', 'does', 'did', 'who', 'what', 'which', 'where', 'when', 'how',
  'that', 'this', 'these', 'those', 'its', 'their', 'his', 'her', 'our', 'my', 'your', 'them', 'him', 'it', 'us',
  'and', 'or', 'but', 'not', 'no', 'any', 'all', 'some', 'each', 'every', 'only', 'still', 'also', 'now', 'then',
  'there', 'here', 'current', 'currently', 'latest', 'recent', 'new', 'old', 'used', 'using', 'use', 'uses',
  'primary', 'main', 'overall', 'general', 'default', 'year', 'years', 'month', 'months', 'week', 'weeks', 'day',
  'days', 'quarter', 'quarters', 'time', 'period', 'long', 'while', 'decade', 'decades', 'company', 'org',
  'organization', 'team', 'project', 'entity', 'work', 'working', 'run', 'runs', 'ran', 'running',
  'during', 'across', 'under', 'over', 'into', 'through', 'throughout', 'within', 'without', 'between', 'among',
  'around', 'about', 'after', 'before', 'since', 'until', 'till', 'alongside', 'following', 'versus', 'vs', 'via',
  'per', 'beyond', 'behind', 'beside', 'besides', 'near', 'above', 'below', 'outside', 'inside', 'despite',
  'toward', 'towards', 'against', 'off', 'out', 'up', 'down',
  'globally', 'worldwide', 'internationally', 'regionally', 'locally',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
]);

const KNOWN_SCOPE_CANONICALS = new Set([
  ...Object.values(SLOT_SCOPE_ALIASES),
  'sales', 'legal', 'data', 'growth', 'research', 'analytics', 'billing', 'payroll',
  'compliance', 'recruiting', 'platform', 'partnerships', 'revenue',
]);
const hasScopeAlias = (key: string): boolean => Object.hasOwn(SLOT_SCOPE_ALIASES, key);

const BASE_CUE_WORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  lead: new Set([
    'lead', 'leads', 'leader', 'leaders', 'leadership', 'led', 'leading', 'head', 'heads', 'headed', 'heading',
    'dri', 'dris', 'charge', 'owner', 'owners', 'run', 'runs', 'ran', 'running', 'helm',
    'oversee', 'oversees', 'oversaw', 'overseen', 'overseeing',
    'direct', 'directs', 'directed', 'directing', 'manage', 'manages', 'managed', 'managing',
    'chair', 'chairs', 'chaired', 'chairing', 'steer', 'steers', 'steered', 'steering',
    'responsible', 'vp', 'director',
  ]),
  vendor: new Set([
    'vendor', 'vendors', 'supplier', 'suppliers', 'provider', 'providers', 'contractor', 'contractors',
    'supply', 'supplies', 'supplied', 'supplying',
    'buy', 'buys', 'bought', 'buying', 'purchase', 'purchases', 'purchased', 'purchasing',
    'contract', 'contracts', 'contracted', 'contracting', 'source', 'sources', 'sourced', 'sourcing',
    'partnered', 'partnering',
  ]),
  role: new Set(['work', 'works', 'worked', 'working']),
  employer: new Set(['work', 'works', 'worked', 'working']),
  location: new Set(['work', 'works', 'worked', 'working']),
};

const TEMPORAL_SCOPE_QUALIFIER = String.raw`(?:(?:early|earlier|late|later|mid|back)(?:[\s-]+(?:\d{4}|q[1-4]|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|spring|summer|fall|autumn|winter)\b|\s+(?:in|on|at|during|before|after|since|until|till|from|to|by|then)\b)|(?:prior|up)\s+to\b|(?:just|right)\s+(?:before|after|prior|around|in|on|at|until|till|now|then)\b|(?:last|past|next)\s+(?:(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|few|several)\s+)?(?:days?|weeks?|months?|years?|quarters?|decades?|spring|summer|fall|autumn|winter|\d{4}|q[1-4])\b|(?:(?:almost|nearly|roughly|about|around|approximately|more\s+than|less\s+than|under|over)\s+)?(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|several|few|many|multiple|half\s+a|a\s+few|(?:a\s+)?couple(?:\s+of)?|a|an)\s+(?:days?|weeks?|months?|years?|quarters?|decades?)\s+(?:ago|earlier|later|before|after|prior)\b|(?:spring|summer|fall|autumn|winter)\s+\d{4}\b|(?:recently|initially|yesterday|today)\b)`;
const SCOPE_PHRASE_ATOM = String.raw`(?!(?:and|or)\b|${TEMPORAL_SCOPE_QUALIFIER})[\p{L}\p{N}-]+(?:\s+(?!(?:and|or)\b|${TEMPORAL_SCOPE_QUALIFIER})[\p{L}\p{N}-]+)?`;
const SCOPE_PHRASE_LIST = String.raw`${SCOPE_PHRASE_ATOM}(?:\s+(?:and|or|&)\s+${SCOPE_PHRASE_ATOM})*`;

const KNOWN_VERB_SCOPE_RE: Readonly<Record<string, RegExp>> = {
  lead: new RegExp(String.raw`\b(?:run|runs|ran|running|oversee|oversees|oversaw|overseen|overseeing|led|leading|headed|heading|direct|directs|directed|directing|manage|manages|managed|managing|chair|chairs|chaired|chairing|steer|steers|steered|steering|in\s+charge\s+of|responsible\s+for|at\s+the\s+helm\s+of)\s+(?:(?:the|its|their|our)\s+|['’]s?\s+)?(${SCOPE_PHRASE_LIST})\b`, 'giu'),
  vendor: new RegExp(String.raw`\b(?:supply|supplies|supplied|supplying)\s+(?:(?:the|its|their|our)\s+|['’]s?\s+)?(${SCOPE_PHRASE_LIST})\b`, 'giu'),
};

const SERVICE_PROVIDER_CUE_RE = /\bservice\s+(providers?)\b/gi;

const EXPLICIT_SCOPE_RE: Readonly<Record<string, readonly RegExp[]>> = {
  lead: [
    new RegExp(String.raw`\b(${SCOPE_PHRASE_LIST})\s+(leads?|leaders?)\b`, 'giu'),
    new RegExp(String.raw`\b(?:heads?|vp|vice\s+president|director)\s+of\s+(${SCOPE_PHRASE_LIST})\b`, 'giu'),
    new RegExp(String.raw`\b(?:leads?|leaders?|heads?|dris?)\b[^?!.;]{0,60}\bfor\s+(?:(?:its|their|our|the)\s+|['’]s?\s+)?(${SCOPE_PHRASE_LIST})\b`, 'giu'),
  ],
  vendor: [
    new RegExp(String.raw`\b(${SCOPE_PHRASE_LIST})\s+(vendors?|suppliers?|providers?|contractors?)\b`, 'giu'),
    new RegExp(String.raw`\b(?:vendors?|suppliers?|providers?|contractors?)\b[^?!.;]{0,60}\b(?:for|of)\s+(?:(?:its|their|our|the)\s+|['’]s?\s+)?(${SCOPE_PHRASE_LIST})\b`, 'giu'),
  ],
};

function extractQueryScopes(
  attrQuery: string,
  base: string,
  skip: ReadonlySet<string>,
): { explicit: Set<string>; topic: Set<string> } {
  const cueWords = BASE_CUE_WORDS[base] ?? new Set<string>();
  const normalizedText = attrQuery.replace(/_/g, ' ');
  const isContentWord = (w: string, allowEntityOverlap = false) =>
    w.length >= 2 && !SCOPE_STOPWORDS.has(w) && !HISTORY_FRAME_WORDS.has(w) && !DATE_OR_NUMBER_RE.test(w)
    && !cueWords.has(w) && !/^q[1-4]$/.test(w)
    && (allowEntityOverlap || (!skip.has(w) && !skip.has(stemToken(w))));

  const addPhrase = (phrase: string, target: Set<string>, cue = '') => {
    const words = (phrase.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []).filter(w => isContentWord(w, true));
    if (!words.length) return;
    const isServiceProviderCue = base === 'vendor' && /^providers?$/i.test(cue) && words[words.length - 1] === 'service';
    if (isServiceProviderCue && words.length === 1) return;
    const fullKey = words.join('_');
    if (words.length > 1 && hasScopeAlias(fullKey)) {
      target.add(SLOT_SCOPE_ALIASES[fullKey]!);
      return;
    }
    const joined = normalizeSlotScope(fullKey, base);
    if (joined) target.add(joined);
    if (isServiceProviderCue && words.length > 1) {
      const prefix = normalizeSlotScope(words.slice(0, -1).join('_'), base);
      if (prefix) target.add(prefix);
    }
    if (words.length > 1) {
      const head = words[0]!;
      const last = words[words.length - 1]!;
      const headKnown = hasScopeAlias(head) || KNOWN_SCOPE_CANONICALS.has(head);
      const tailKnown = hasScopeAlias(last) || KNOWN_SCOPE_CANONICALS.has(last);
      if (tailKnown && !headKnown) {
        const tail = normalizeSlotScope(last, base);
        if (tail) target.add(tail);
      }
    }
  };

  const explicit = new Set<string>();
  for (const re of EXPLICIT_SCOPE_RE[base] ?? []) {
    re.lastIndex = 0;
    for (const m of normalizedText.matchAll(re)) {
      const cue = m[2] ?? '';
      for (const part of (m[1] ?? '').split(/\s+(?:and|or|&)\s+/i)) addPhrase(part, explicit, cue);
    }
  }
  const verbScopeRe = KNOWN_VERB_SCOPE_RE[base];
  if (verbScopeRe) {
    verbScopeRe.lastIndex = 0;
    for (const m of normalizedText.matchAll(verbScopeRe)) {
      const partWords = (m[1] ?? '')
        .split(/\s+(?:and|or|&)\s+/i)
        .map(part => (part.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []).filter(w => isContentWord(w, true)))
        .filter(words => words.length > 0);
      const isKnownWords = (words: readonly string[]) => {
        const key = words.join('_');
        if (hasScopeAlias(key) || KNOWN_SCOPE_CANONICALS.has(key)) return true;
        if (words.length > 1) {
          const last = words[words.length - 1]!;
          return hasScopeAlias(last) || KNOWN_SCOPE_CANONICALS.has(last);
        }
        return false;
      };
      const hasKnownConjunct = partWords.length > 1 && partWords.some(isKnownWords);
      for (const words of partWords) {
        const fullKey = words.join('_');
        if (hasScopeAlias(fullKey)) {
          explicit.add(SLOT_SCOPE_ALIASES[fullKey]!);
        } else if (KNOWN_SCOPE_CANONICALS.has(fullKey)) {
          explicit.add(fullKey);
        } else if (words.length > 1) {
          const head = words[0]!;
          const last = words[words.length - 1]!;
          const headKnown = hasScopeAlias(head) || KNOWN_SCOPE_CANONICALS.has(head);
          const tailKnown = hasScopeAlias(last) || KNOWN_SCOPE_CANONICALS.has(last);
          if (tailKnown) {
            const joined = normalizeSlotScope(fullKey, base);
            if (joined) explicit.add(joined);
            if (!headKnown) {
              const tail = normalizeSlotScope(last, base);
              if (tail) explicit.add(tail);
            }
          } else if (hasKnownConjunct) {
            const joined = normalizeSlotScope(fullKey, base);
            if (joined) explicit.add(joined);
          }
        } else if (hasKnownConjunct) {
          const one = normalizeSlotScope(fullKey, base);
          if (one) explicit.add(one);
        }
      }
    }
  }

  const topic = new Set<string>();
  const fallbackText = base === 'vendor' ? normalizedText.replace(SERVICE_PROVIDER_CUE_RE, '$1') : normalizedText;
  const allWords = (fallbackText.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []).filter(w => isContentWord(w));
  for (let i = 0; i < allWords.length; i++) {
    if (i + 1 < allWords.length) {
      const pairKey = `${allWords[i]}_${allWords[i + 1]}`;
      if (hasScopeAlias(pairKey)) {
        topic.add(SLOT_SCOPE_ALIASES[pairKey]!);
        i++;
        continue;
      }
      const pair = normalizeSlotScope(pairKey, base);
      if (pair) topic.add(pair);
    }
    const one = normalizeSlotScope(allWords[i]!, base);
    if (one) topic.add(one);
  }
  return { explicit, topic };
}

function scopeMatchesSet(scope: string, wanted: ReadonlySet<string>): boolean {
  if (wanted.has(scope)) return true;
  const sStem = stemToken(scope);
  for (const w of wanted) {
    if (stemToken(w) === sStem) return true;
  }
  return false;
}

interface ScopeEvidenceMatcher {
  singleStems: Set<string>;
  phrases: string[][];
}

function buildScopeEvidenceMatcher(scopes: Iterable<string>): ScopeEvidenceMatcher {
  const singleStems = new Set<string>();
  const phraseKeys = new Set<string>();
  const addForm = (form: string) => {
    if (form.includes('_')) phraseKeys.add(form.toLowerCase());
    else singleStems.add(stemToken(form));
  };
  for (const s of scopes) {
    addForm(s);
    for (const [alias, canon] of Object.entries(SLOT_SCOPE_ALIASES)) {
      if (canon === s) addForm(alias);
    }
  }
  const phrases = [...phraseKeys]
    .map(p => p.split('_').filter(Boolean))
    .filter(parts => parts.length > 0);
  return { singleStems, phrases };
}

function factMatchesScopeEvidence(fact: string, stems: ReadonlySet<string>, matcher: ScopeEvidenceMatcher): boolean {
  for (const s of matcher.singleStems) if (stems.has(s)) return true;
  if (!matcher.phrases.length) return false;
  const words = fact.toLowerCase().match(WORD_SPAN_RE) ?? [];
  for (const phrase of matcher.phrases) {
    for (let i = 0; i + phrase.length <= words.length; i++) {
      let ok = true;
      for (let j = 0; j < phrase.length; j++) {
        const w = words[i + j]!;
        const p = phrase[j]!;
        if (w !== p && stemToken(w) !== stemToken(p)) { ok = false; break; }
      }
      if (ok) return true;
    }
  }
  return false;
}

function filterScopedSlotRows<T extends { dimension?: string | null; fact: string }>(
  rows: readonly T[],
  slotDims: readonly string[],
  attrQuery: string,
  keys: EntityKeys,
  entityTitle: string | null,
): { rows: T[]; narrowedScopes: Map<string, Set<string>> } {
  const narrowedScopes = new Map<string, Set<string>>();
  const scopedBases = slotDims.filter(d => SCOPED_SLOT_BASES.has(d));
  if (!scopedBases.length) return { rows: [...rows], narrowedScopes };

  const skip = entityTokens(keys, entityTitle);
  const kept = new Set<T>();
  const handled = new Set<string>(scopedBases);
  for (const r of rows) {
    const base = r.dimension ? slotBaseDimension(r.dimension) : '';
    if (!handled.has(base)) kept.add(r);
  }

  for (const base of scopedBases) {
    const family = rows.filter(r => r.dimension != null && slotBaseDimension(r.dimension) === base);
    const { explicit, topic } = extractQueryScopes(attrQuery, base, skip);
    const wanted = explicit.size > 0 ? explicit : topic;
    const matchedScoped = family.filter(r => {
      const dim = r.dimension ?? '';
      const colon = dim.indexOf(':');
      return colon > 0 && scopeMatchesSet(dim.slice(colon + 1), wanted);
    });

    if (matchedScoped.length > 0) {
      const matchedSet = new Set(matchedScoped.map(r => r.dimension!.slice(r.dimension!.indexOf(':') + 1)));
      narrowedScopes.set(base, matchedSet);
      const matcher = buildScopeEvidenceMatcher([...matchedSet, ...wanted]);
      for (const r of matchedScoped) kept.add(r);
      for (const r of family) {
        if (r.dimension === base && factMatchesScopeEvidence(r.fact, factStems(r.fact), matcher)) kept.add(r);
      }
    } else if (explicit.size > 0) {
      narrowedScopes.set(base, explicit);
      const matcher = buildScopeEvidenceMatcher(explicit);
      for (const r of family) {
        if (r.dimension === base && factMatchesScopeEvidence(r.fact, factStems(r.fact), matcher)) kept.add(r);
      }
    } else {
      for (const r of family) kept.add(r);
    }
  }
  return { rows: rows.filter(r => kept.has(r)), narrowedScopes };
}

/** Relational dimensions where a fact may be filed under the counterpart entity's slug (e.g. person vs project). */
const CROSS_ENTITY_DIMENSIONS: ReadonlySet<string> = new Set([
  'lead', 'vendor', 'owner', 'manager', 'employer', 'role', 'team', 'project', 'advisor', 'board', 'relation',
]);

/** Tighter lead cue for cross-entity facts so unrelated employee promotions ('named Senior Engineer at Org') never leak into 'who led Org'. */
const CROSS_ENTITY_LEAD_RE = new RegExp(
  String.raw`\b(leads?(?!\s+time\b)|leaders?|leadership|[\p{L}]+_leads?(?!\s+time\b)|at\s+the\s+helm(?:\s+of)?|(?:vp|vice\s+president|director)\s+of\s+${LEAD_OBJECT_GUARD}|led\s+by|directed\s+by|(?<![-/–])(?-i:[Ll]ed)\s+${LEAD_OBJECT_GUARD}|(?:is|are|was|were|been|started|began|to)\s+leading(?!\s+(?:to|up\s+to|into|away|astray|off|out|on)\b)|leading\s+${LEAD_OBJECT_GUARD}|headed\s+by|(?:headed|heading)(?:\s+up)?\s+${LEAD_OBJECT_GUARD}|head\s+of|in\s+charge\s+of|(?:runs?|ran|running|directs?|directed|directing|manages?|managed|managing|chairs?|chaired|chairing|steers?|steered|steering|responsible\s+for)\s+${LEAD_OBJECT_GUARD}|oversees?|oversaw|overseen|overseeing|dris?|took\s+over|handed\s+(?:off|over))\b`,
  'iu',
);

/** Exact surface phrases that identify this entity in fact prose (for cross-entity recovery). */
function entityMentionPhrases(keys: EntityKeys, entityTitle: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined, requireMultiWord = false) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const words = trimmed.match(WORD_SPAN_RE) ?? [];
    if (!words.length) return;
    if (requireMultiWord && words.length < 2) return;
    if (words.length === 1 && (words[0]!.length < 3 || SCOPE_STOPWORDS.has(words[0]!.toLowerCase()))) return;
    const phrase = words.join(' ');
    const norm = phrase.toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push(phrase);
  };
  add(entityTitle, false);
  const isBacked = keys.canonical.includes('/');
  const canonicalTail = isBacked ? keys.canonical.slice(keys.canonical.lastIndexOf('/') + 1) : keys.canonical;
  add(canonicalTail.replace(/-/g, ' '), !entityTitle && !isBacked);
  for (const slug of keys.slugs) {
    const tail = slug.includes('/') ? slug.slice(slug.lastIndexOf('/') + 1) : slug;
    add(tail.replace(/-/g, ' '), true);
  }
  return out;
}

const TRAILING_CAP_ALLOWED_RE = /^\s+(?:I\b|Q[1-4]\b|(?:Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|January|February|March|April|June|July|August|September|October|November|December)\b)/u;

/**
 * Strict word-boundary entity mention check. Multi-word names never match near-names ('Project Sandpiper' vs
 * 'Project Sandpaper'), and trailing/leading proper-noun continuations ('Alice Example Jr', 'Nova Labs',
 * 'Project Alpha Two') are vetoed so an extended entity name never leaks into its prefix entity.
 */
function factMentionsEntity(fact: string, phrases: readonly string[]): boolean {
  for (const phrase of phrases) {
    const words = phrase.match(WORD_SPAN_RE) ?? [];
    if (!words.length) continue;
    for (const m of findPhraseMatches(fact, words)) {
      const after = fact.slice(m.end);
      if (/^\s+\p{Lu}[\p{L}\p{N}'’.-]*/u.test(after) && !TRAILING_CAP_ALLOWED_RE.test(after)) continue;
      const before = fact.slice(0, m.start);
      const prevCap = /([\p{Lu}][\p{L}\p{N}'’-]+)\s+$/u.exec(before);
      if (prevCap && words.length === 1) {
        const prevStart = m.start - prevCap[0].length;
        const beforePrev = fact.slice(0, prevStart).trimEnd();
        const atSentenceStart = beforePrev.length === 0 || /[.!?:"]$/.test(beforePrev);
        if (!atSentenceStart) continue;
      }
      return true;
    }
  }
  return false;
}

const CLAUSE_SPLIT_RE = /(?:[.;!?\n]+|\s+\b(?:and|but|while|whereas)\b\s+)/iu;
const CLAUSE_VERB_HEAD_RE = /^(?:(?:now|also|then|recently|later)\s+)?(?:leads?|led|leading|heads?|headed|heading|runs?|ran|running|directs?|directed|directing|manages?|managed|managing|chairs?|chaired|steers?|steered|oversees?|oversaw|took\s+over|switched|replaced|migrated|moved|uses?|buys?|bought|purchased|sourced|contracts?|contracted|partnered)\b/iu;

/** True when `re` matches in a clause of `fact` that also mentions one of `phrases` (or inherits a subject clause mentioning it). */
function crossEntityClauseMatches(fact: string, re: RegExp, phrases: readonly string[]): boolean {
  if (!phrases.length) return re.test(fact);
  const clauses = fact.split(CLAUSE_SPLIT_RE).map(c => c.trim()).filter(Boolean);
  if (clauses.length <= 1) return re.test(fact) && factMentionsEntity(fact, phrases);
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i]!;
    if (!re.test(clause)) continue;
    if (factMentionsEntity(clause, phrases)) return true;
    if (i > 0 && CLAUSE_VERB_HEAD_RE.test(clause)) {
      const prevHead = clauses[i - 1]!.replace(/^(?:the|a|an)\s+/iu, '').replace(/\s+[a-z].*$/u, '').trim();
      if (prevHead && factMentionsEntity(prevHead, phrases)) return true;
    }
  }
  return false;
}

/** True when `otherSlug` is a strict extension of one of `ownSlugs` (e.g. 'alice-example-jr' vs 'alice-example'). */
function isExtendedEntitySlug(otherSlug: string | null | undefined, ownSlugs: readonly string[]): boolean {
  if (!otherSlug) return false;
  const otherTail = otherSlug.includes('/') ? otherSlug.slice(otherSlug.lastIndexOf('/') + 1) : otherSlug;
  for (const own of ownSlugs) {
    const ownTail = own.includes('/') ? own.slice(own.lastIndexOf('/') + 1) : own;
    if (otherTail.length > ownTail.length && ('-' + otherTail + '-').includes('-' + ownTail + '-')) return true;
  }
  return false;
}

function selectTemporalFacts(
  attrQuery: string,
  dims: readonly string[],
  keys: EntityKeys,
  entityTitle: string | null,
  datedRows: readonly FactCandidate[],
  hasSlotted: boolean,
  windows: readonly DayRange[] = [],
  narrowedScopes?: ReadonlyMap<string, ReadonlySet<string>>,
  entityType?: string | null,
  crossEntityIds?: ReadonlySet<number>,
): { tier1: RankedHistoryEntry[]; fallback: FactCandidate[] } {
  if (!datedRows.length) return { tier1: [], fallback: [] };
  const topics = extractTopicStems(attrQuery, keys, entityTitle);

  if (dims.length === 0 && topics.length === 0) {
    const entries: RankedHistoryEntry[] = datedRows
      .filter(row => !crossEntityIds?.has(row.id) || isTransitionFact(row))
      .map(row => {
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

  const narrowedMatchers = new Map<string, ScopeEvidenceMatcher>();
  const dimCueStems = new Set<string>();
  for (const d of dims) {
    for (const w of BASE_CUE_WORDS[d] ?? []) dimCueStems.add(stemToken(w));
  }
  if (narrowedScopes?.size) {
    for (const [base, scopes] of narrowedScopes) {
      narrowedMatchers.set(base, buildScopeEvidenceMatcher(scopes));
      for (const w of BASE_CUE_WORDS[base] ?? []) dimCueStems.add(stemToken(w));
    }
  }
  const allDimsNarrowed = dims.length > 0 && !!narrowedScopes?.size && dims.every(d => narrowedScopes.has(d));
  const unnarrowedExpanded = narrowedScopes?.size
    ? new Set(expandAllowedDimensions(dims.filter(d => !narrowedScopes.has(d))))
    : null;
  const effectiveTopics = dimCueStems.size ? topics.filter(t => !dimCueStems.has(t)) : topics;

  const eligibleRows = narrowedScopes?.size
    ? datedRows.filter(row => {
        if (crossEntityIds?.has(row.id) || !row.dimension) return true;
        const base = slotBaseDimension(row.dimension);
        let narrow = narrowedScopes.get(base);
        let matcher = narrowedMatchers.get(base);
        if (!narrow && !unnarrowedExpanded?.has(row.dimension)) {
          for (const [nBase, aliases] of Object.entries(MULTI_VALUE_DIM_ALIASES)) {
            if (narrowedScopes.has(nBase) && aliases.includes(row.dimension)) {
              narrow = narrowedScopes.get(nBase);
              matcher = narrowedMatchers.get(nBase);
              break;
            }
          }
        }
        if (!narrow && !windows.length && !unnarrowedExpanded?.has(row.dimension)) {
          for (const [nBase, siblings] of Object.entries(UNBOUNDED_SIBLING_DIMS)) {
            if (narrowedScopes.has(nBase) && (siblings.includes(row.dimension) || siblings.includes(base))) {
              narrow = narrowedScopes.get(nBase);
              matcher = narrowedMatchers.get(nBase);
              break;
            }
          }
        }
        if (!narrow) return true;
        if (row.dimension.includes(':')) {
          return scopeMatchesSet(row.dimension.slice(row.dimension.indexOf(':') + 1), narrow);
        }
        return factMatchesScopeEvidence(row.fact, factStems(row.fact), matcher!);
      })
    : datedRows;
  if (!eligibleRows.length) return { tier1: [], fallback: [] };

  const dimSet = new Set(expandAllowedDimensions(dims));
  const siblingDimSet = !windows.length
    ? new Set(expandAllowedDimensions(dims, true).filter(d => !dimSet.has(d)))
    : null;
  const scored = eligibleRows.map(row => {
    const isCrossEntity = crossEntityIds?.has(row.id) ?? false;
    const stems = factStems(row.fact);
    const rowBase = !isCrossEntity && row.dimension != null ? slotBaseDimension(row.dimension) : null;
    const dimMatch = !isCrossEntity && row.dimension != null && (dimSet.has(row.dimension) || (rowBase != null && dimSet.has(rowBase)));
    const siblingDimMatch = !isCrossEntity && row.dimension != null && siblingDimSet != null
      && (siblingDimSet.has(row.dimension) || (rowBase != null && siblingDimSet.has(rowBase)));
    const metricNorm = row.claim_metric ? stemToken(row.claim_metric) : '';
    const metricRaw = row.claim_metric?.toLowerCase() ?? '';
    const claimMatch = !isCrossEntity && !!metricRaw && effectiveTopics.some(t => metricNorm === t || metricRaw === t || metricRaw.includes(t));
    const crossPhrases = isCrossEntity ? entityMentionPhrases(keys, entityTitle) : [];
    const matchedCueDims = dims.filter(d => {
      if (isCrossEntity && !CROSS_ENTITY_DIMENSIONS.has(d)) return false;
      const re = isCrossEntity && d === 'lead' ? CROSS_ENTITY_LEAD_RE : DIMENSION_FACT_CUES.get(d);
      if (!re) return false;
      let matched = isCrossEntity ? crossEntityClauseMatches(row.fact, re, crossPhrases) : re.test(row.fact);
      if (!matched && d === 'lead') {
        matched = stripEntityName(row.fact, keys.canonical ?? keys.slugs[0] ?? '', entityTitle, entityType).entityIsLeadObject;
      }
      if (!matched) return false;
      if (d === 'vendor' && !VENDOR_NON_SUPPLY_FACT_CUE.test(row.fact) && stripEntityName(row.fact, keys.canonical ?? keys.slugs[0] ?? '', entityTitle, entityType).entityIsSupplySubject) {
        return false;
      }
      const matcher = narrowedMatchers.get(d);
      return !matcher || factMatchesScopeEvidence(row.fact, stems, matcher);
    });
    const dimCueMatch = matchedCueDims.length > 0;
    let topicHits = 0;
    for (const t of effectiveTopics) if (stems.has(t)) topicHits++;
    const scopeText = row.claim_metric ? `${row.fact} ${row.claim_metric.replace(/_/g, ' ')}` : row.fact;
    const scopeStems = row.claim_metric ? factStems(scopeText) : stems;
    const matchesAnyNarrowedScope = !allDimsNarrowed
      || [...narrowedMatchers.values()].some(m => factMatchesScopeEvidence(scopeText, scopeStems, m));
    const untaggedAllowed = !allDimsNarrowed || (!isCrossEntity && row.dimension != null) || matchesAnyNarrowedScope;
    const generalCrossDirect = dims.length === 0 && (topicHits > 0 || (effectiveTopics.length === 0 && isTransitionFact(row)));
    const direct = isCrossEntity
      ? (dimCueMatch || generalCrossDirect)
      : (dimMatch || siblingDimMatch || dimCueMatch || ((claimMatch || topicHits > 0) && untaggedAllowed));
    const rank = (dimMatch ? 4 : 0) + (siblingDimMatch ? 2 : 0) + (claimMatch ? 4 : 0) + (dimCueMatch ? 2 : 0) + Math.min(topicHits, 4);
    const wm = temporalWindowMatch(row.valid_from, row.valid_until, windows);
    return { row, isCrossEntity, matchedCueDims, direct, untaggedAllowed, rank, dateTier: wm.tier, windowIdx: wm.windowIdx };
  });

  // Direct matches always stay ahead of co-group additions so sharing a metric/dimension never evicts matching evidence.
  const matchedMetrics = new Set<string>();
  const matchedDims = new Set<string>();
  const directRows: typeof scored = [];
  for (const s of scored) {
    if (!s.direct) continue;
    directRows.push(s);
    if (!s.isCrossEntity && s.row.claim_metric) matchedMetrics.add(s.row.claim_metric.toLowerCase());
    if (!s.isCrossEntity && s.row.dimension) matchedDims.add(s.row.dimension);
  }
  const coGroupRows = scored.filter(s => !s.direct && !s.isCrossEntity && s.untaggedAllowed && (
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
  ].slice(0, MAX_GENERAL_HISTORY_ROWS).map(s => ({ row: s.row, dateTier: s.dateTier, windowIdx: s.windowIdx, matchedCueDims: s.matchedCueDims }));

  const isPartialChain = hasSlotted || tier1.length >= 2;
  if (isPartialChain && windows.length > 0) return { tier1, fallback: [] };

  const tier1Ids = new Set(tier1.map(r => r.row.id));
  const allowedById = isPartialChain ? new Map(scored.map(s => [s.row.id, s.untaggedAllowed])) : null;
  const cap = isPartialChain
    ? MAX_FALLBACK_PARTIAL_ROWS
    : (tier1.length === 0 ? MAX_FALLBACK_EMPTY_ROWS : MAX_FALLBACK_SPARSE_ROWS);
  const fallback = eligibleRows
    .filter(r => {
      if (tier1Ids.has(r.id) || crossEntityIds?.has(r.id)) return false;
      if (!isPartialChain) return true;
      if (!allowedById!.get(r.id)) return false;
      return hasSlotted || isTransitionFact(r) || r.kind === 'event' || r.claim_metric != null || r.dimension != null;
    })
    .map(row => {
      const m = temporalWindowMatch(row.valid_from, row.valid_until, windows);
      return { row, dateTier: m.tier, windowIdx: m.windowIdx };
    })
    .sort((a, b) =>
      b.dateTier - a.dateTier
      || Number(isTransitionFact(b.row) || b.row.kind === 'event' || b.row.claim_metric != null)
         - Number(isTransitionFact(a.row) || a.row.kind === 'event' || a.row.claim_metric != null)
      || (isPartialChain ? Number(b.row.dimension == null) - Number(a.row.dimension == null) : 0)
      || factRecency(b.row) - factRecency(a.row)
      || b.row.id - a.row.id);

  return { tier1, fallback: interleaveByWindow(fallback, windows.length).slice(0, cap).map(f => f.row) };
}

export interface EntityKeys { source_id: string; canonical: string; slugs: string[] }

/**
 * One entity's fact keys: a bare key the one readable live <dir>/<key> page claims (its unclaimed basename) reads as
 * that page; any other slug as factEntitySlugs gives it ([slug] when no page sits there).
 */
export async function entityKeys(engine: BrainEngine, sourceId: string, slug: string, readScope: PageReadScope): Promise<EntityKeys> {
  const excludePrivate = readScope.excludePrivate ?? false;
  if (!slug.includes('/')) {
    const params: unknown[] = [sourceId, NAME_KEY_PAGE_DIRS.map(dir => dir + '/' + slug)];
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
  /** Resolved entity identity ({ source_id, slug }) so callers like applyFactReserve avoid repeating entity lookup. */
  entity?: { source_id: string; slug: string };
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
const WORD_SPAN_RE = /[\p{L}\p{N}]+/gu;

const ENTITY_KIND_WORDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['people', ['person']], ['person', ['person']],
  ['companies', ['company']], ['company', ['company']],
  ['orgs', ['org', 'organization']], ['org', ['org', 'organization']], ['organization', ['org', 'organization']],
  ['projects', ['project']], ['project', ['project']],
  ['teams', ['team']], ['team', ['team']],
  ['deals', ['deal']], ['deal', ['deal']],
]);
const ENTITY_KIND_DET_STOP = new Set(['which', 'what', 'every', 'each', 'any', 'all']);
const VENDOR_NOUN_CUE = /\b(?:vendors?|suppliers?|providers?|contractors?)\b/i;
const VENDOR_NON_SUPPLY_FACT_CUE = /\b(?:vendors?|suppliers?|providers?|contractors?|outsourc(?:ed?|ing)|procure(?:d|ment)|contract(?:s|ed|ing)? (?:with|to|from)|(?:buys?|bought|buying|purchas(?:e|es|ed|ing)|sourc(?:e|es|ed|ing))\s+(?:[^.!?,\n]{0,30}\s+)?from|partner(?:s|ed|ing)?\s+with|moved (?:its|their|our|the) contracts?|switched (?:to|from)|migrated (?:to|from)|transitioned|swapped|replaced|provided by|hosts?|hosted (?:on|by)|runs? on)\b/i;
const SUPPLY_ADV = String.raw`(?:(?:ever|also|still|[\p{L}]+ly)\s+){0,2}`;
const PASSIVE_SUPPLY_AGENT_BEFORE_RE = new RegExp(String.raw`\bsupplied\s+${SUPPLY_ADV}by\s+(?:the\s+)?$`, 'iu');
const PASSIVE_AUX_BEFORE_RE = new RegExp(String.raw`\b(?:is|are|was|were|been)\s+${SUPPLY_ADV}$`, 'iu');
const PASSIVE_SUPPLIED_AFTER_RE = new RegExp(String.raw`^\s+${SUPPLY_ADV}supplied\b`, 'iu');
const ACTIVE_SUPPLY_AFTER_RE = new RegExp(String.raw`^\s+(?:(?:has|have|had)\s+${SUPPLY_ADV}(?:supplied|been\s+supplying)|(?:is|are|was|were)\s+${SUPPLY_ADV}supplying|(?:did|does|do)\s+${SUPPLY_ADV}supply|been\s+supplying|${SUPPLY_ADV}(?:supplied(?!\s+by\b)|supplies|supplying|supply))\b`, 'iu');
const LEAD_VERB_BEFORE_RE = new RegExp(String.raw`\b(?:runs?|ran|running|(?<![-/–])(?-i:[Ll]ed)|(?:headed|heading)(?:\s+up)?|directs?|directed|directing|chairs?|chaired|chairing|steers?|steered|steering|at\s+the\s+helm\s+of)\s+(?:the\s+)?$`, 'iu');
const LEAD_ORG_MANAGE_BEFORE_RE = /\b(?:manages?|managed|managing)\s+(?:the\s+)?$/iu;
const LEAD_OBJECT_AFTER_RE = new RegExp(
  String.raw`^\s*(?:[.,;!?()[\]:—]|$)|^\s+[–-](?=\s|$)`
  + String.raw`|^\s+(?:for|from|since|until|till|before|after|during|in|at|as|between|throughout|over|through|with|without|while|when|where|and|but|or|then|out\s+of|prior\s+to|starting|ending|beginning|previously|formerly|initially|originally|historically|briefly|temporarily|jointly|together|independently|remotely|locally|successfully|effectively|exclusively)\b`
  + String.raw`|^\s+(?:on|first|last|earlier|solo|alone|directly)\b${LEAD_ARTIFACT_VETO}`
  + String.raw`|^(?:['’]s)?\s+${LEAD_OBJECT_GUARD}`,
  'iu',
);
const PASSIVE_LEAD_SUBJECT_BEFORE_RE = /(?:^|[.;:!?()[\],—–]|\b(?:that|where|when|while|and|but|though|although|because|since))\s*(?:the\s+)?$/i;
const PASSIVE_LEAD_RUN_AFTER_RE = /^\s+(?:(?:has|have|had)\s+been|was|were|is|are)\s+(?:(?:previously|formerly|originally|initially|also|still)\s+)?run\s+by\b/i;

function entityKindWordsFor(slug: string, pageType?: string | null): Set<string> {
  const out = new Set<string>();
  const slash = slug.indexOf('/');
  if (slash > 0) {
    for (const w of ENTITY_KIND_WORDS.get(slug.slice(0, slash).toLowerCase()) ?? []) out.add(w);
  }
  if (pageType) {
    for (const w of ENTITY_KIND_WORDS.get(pageType.toLowerCase()) ?? []) out.add(w);
  }
  return out;
}

function stripEntityName(
  query: string,
  slug: string,
  pageTitle: string | null,
  pageType?: string | null,
): { attrQuery: string; dimQuery: string; entityIsSupplySubject: boolean; entityIsLeadObject: boolean } {
  const candidates = [pageTitle, slug.split('/').pop()?.replace(/-/g, ' ')]
    .map(s => (s ? (s.toLowerCase().match(WORD_SPAN_RE) ?? []) : []))
    .filter(words => words.length > 0);
  if (!candidates.length) return { attrQuery: query, dimQuery: query, entityIsSupplySubject: false, entityIsLeadObject: false };
  const kindWords = entityKindWordsFor(slug, pageType);
  const spans = [...query.matchAll(WORD_SPAN_RE)].map(m => ({
    word: m[0]!.toLowerCase(),
    start: m.index!,
    end: m.index! + m[0]!.length,
  }));
  const mask: Array<[number, number]> = [];
  for (const needle of candidates) {
    for (let i = 0; i + needle.length <= spans.length; i++) {
      let ok = true;
      for (let j = 0; j < needle.length; j++) {
        if (spans[i + j]!.word !== needle[j]) { ok = false; break; }
      }
      if (!ok) continue;
      let startIdx = i;
      let endIdx = i + needle.length - 1;
      if (kindWords.size > 0) {
        if (
          startIdx > 0
          && kindWords.has(spans[startIdx - 1]!.word)
          && query.slice(spans[startIdx - 1]!.end, spans[startIdx]!.start).trim() === ''
          && !(startIdx >= 2 && ENTITY_KIND_DET_STOP.has(spans[startIdx - 2]!.word))
        ) {
          startIdx--;
        }
        if (
          endIdx + 1 < spans.length
          && kindWords.has(spans[endIdx + 1]!.word)
          && query.slice(spans[endIdx]!.end, spans[endIdx + 1]!.start).trim() === ''
        ) {
          endIdx++;
        }
      }
      mask.push([spans[startIdx]!.start, spans[endIdx]!.end]);
    }
  }
  if (!mask.length) return { attrQuery: query, dimQuery: query, entityIsSupplySubject: false, entityIsLeadObject: false };
  mask.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const mergedMask: Array<[number, number]> = [];
  for (const [s, e] of mask) {
    const prev = mergedMask[mergedMask.length - 1];
    if (prev && s <= prev[1]) prev[1] = Math.max(prev[1], e);
    else mergedMask.push([s, e]);
  }
  let entityIsSupplySubject = false;
  let entityIsLeadObject = false;
  let attrOut = '';
  let dimOut = '';
  let cursor = 0;
  for (const [s, e] of mergedMask) {
    const before = query.slice(0, s);
    const after = query.slice(e);
    const supplyMatch = ACTIVE_SUPPLY_AFTER_RE.exec(after);
    if (
      PASSIVE_SUPPLY_AGENT_BEFORE_RE.test(before)
      || (supplyMatch && !(PASSIVE_SUPPLIED_AFTER_RE.test(after) && PASSIVE_AUX_BEFORE_RE.test(before)))
    ) {
      entityIsSupplySubject = true;
    }
    const isNonPersonEntity = pageType !== 'person' && !slug.startsWith('people/');
    if (
      ((LEAD_VERB_BEFORE_RE.test(before) || (isNonPersonEntity && LEAD_ORG_MANAGE_BEFORE_RE.test(before))) && LEAD_OBJECT_AFTER_RE.test(after))
      || (PASSIVE_LEAD_SUBJECT_BEFORE_RE.test(before) && PASSIVE_LEAD_RUN_AFTER_RE.test(after))
    ) {
      entityIsLeadObject = true;
    }
    if (s > cursor) {
      const gap = query.slice(cursor, s);
      attrOut += gap;
      dimOut += gap;
    }
    if (e > cursor) {
      attrOut += ' ';
      const padLeft = s > 0 && query[s - 1] === '_' ? ' ' : '';
      const padRight = e < query.length && query[e] === '_' ? ' ' : '';
      dimOut += `${padLeft}${ENTITY_PLACEHOLDER}${padRight}`;
      cursor = e;
    }
  }
  const tail = query.slice(cursor);
  return { attrQuery: attrOut + tail, dimQuery: dimOut + tail, entityIsSupplySubject, entityIsLeadObject };
}

export async function readSlotHistory(
  engine: BrainEngine,
  query: string,
  scope: FactPoolScope,
  readScope: PageReadScope,
  asOf?: string,
): Promise<SlotHistory | null> {
  const initialDims = matchedHistoryDimensions(query, asOf);
  if (!initialDims.length && !isTemporalHistoryQuery(query, asOf)) return null;

  const sourceIds = scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default'];
  const page = await namedEntity(engine, query, { ...readScope, sourceId: undefined, sourceIds });
  const named = page ? { source_id: page.source_id, entity_slug: page.slug } : await matchUnbackedKey(engine, query, scope, undefined, true);
  if (!named) return null;

  const { attrQuery, dimQuery, entityIsSupplySubject } = stripEntityName(query, named.entity_slug, page?.title ?? null, page?.type ?? null);
  let allDims = matchedHistoryDimensions(dimQuery, asOf);
  if (entityIsSupplySubject && !VENDOR_NOUN_CUE.test(dimQuery)) {
    allDims = allDims.filter(d => d !== 'vendor');
  }
  const slotDims = allDims.filter(d => SLOT_DIMENSIONS.has(d));
  const isGeneral = allDims.length === 0 && isTemporalHistoryQuery(dimQuery, asOf);
  if (!allDims.length && !isGeneral) return null;

  const keys = await entityKeys(engine, named.source_id, named.entity_slug, readScope);
  const windows = extractTemporalWindows(query, asOf);
  const targetWindows = windows.length ? windows : undefined;
  const wantCrossEntity = isGeneral || allDims.some(d => CROSS_ENTITY_DIMENSIONS.has(d));
  const mentionPhrases = wantCrossEntity ? entityMentionPhrases(keys, page?.title ?? null) : [];

  const loadCrossEntity = async (): Promise<FactCandidate[]> => {
    if (!mentionPhrases.length) return [];
    const raw = await readMentionedEntityDatedFacts(engine, scope, keys.source_id, keys.slugs, mentionPhrases, { targetWindows });
    return raw.filter(r => !isExtendedEntitySlug(r.entity_slug, keys.slugs) && factMentionsEntity(r.fact, mentionPhrases));
  };

  if (slotDims.length > 0) {
    const slotTargets = keys.slugs.flatMap(entity_slug => slotDims.map(dimension => ({ source_id: keys.source_id, entity_slug, dimension })));
    const includeScoped = slotDims.some(d => SCOPED_SLOT_BASES.has(d));
    const [rawSlotRows, datedRows, crossRows] = await Promise.all([
      readSlotRows(engine, scope, slotTargets, { includeScoped }),
      readEntityDatedFacts(engine, scope, keys.source_id, keys.slugs, { allowedDimensions: expandAllowedDimensions(allDims, !windows.length), targetWindows }),
      loadCrossEntity(),
    ]);
    const { rows: slotRows, narrowedScopes } = filterScopedSlotRows(rawSlotRows, slotDims, attrQuery, keys, page?.title ?? null);
    const evaluatedSlotIds = new Set(rawSlotRows.map(r => Number(r.id)));
    const ownUnslotted = datedRows.filter(r => !evaluatedSlotIds.has(Number(r.id)));
    const ownIds = new Set([...evaluatedSlotIds, ...ownUnslotted.map(r => Number(r.id))]);
    const uniqueCross = crossRows.filter(r => !ownIds.has(Number(r.id)));
    const crossEntityIds = uniqueCross.length ? new Set(uniqueCross.map(r => Number(r.id))) : undefined;
    const unslottedPool = uniqueCross.length ? [...ownUnslotted, ...uniqueCross] : ownUnslotted;
    const { tier1, fallback } = selectTemporalFacts(attrQuery, allDims, keys, page?.title ?? null, unslottedPool, slotRows.length > 0, windows, narrowedScopes, page?.type ?? null, crossEntityIds);
    const entityPhrases = entityMentionPhrases(keys, page?.title ?? null);
    const isConvRow = (r: FactCandidate) => typeof r.source === 'string' && r.source.startsWith(CONVERSATION_FACTS_SOURCE_PREFIX);
    const isActiveRow = (r: FactCandidate) => !r.is_ended && r.valid_until == null;
    const unslottedTransitions: UnslottedTransitionRow[] = [
      ...ownUnslotted.filter(r => r.dimension == null && r.valid_from != null && isActiveRow(r) && isConvRow(r)).map(r => ({
        id: r.id, source_id: r.source_id, entity_slug: keys.canonical, valid_from: r.valid_from,
        source_markdown_slug: r.source_markdown_slug ?? null, fact: r.fact, attributed_to: r.attributed_to ?? null, kind: r.kind ?? null,
        entity_phrases: entityPhrases,
      })),
      ...tier1.filter(e => crossEntityIds?.has(e.row.id) && e.row.valid_from != null && isActiveRow(e.row) && isConvRow(e.row) && (e.matchedCueDims?.length ?? 0) > 0).map(e => ({
        id: e.row.id, source_id: e.row.source_id, entity_slug: keys.canonical, valid_from: e.row.valid_from,
        source_markdown_slug: e.row.source_markdown_slug ?? null, fact: e.row.fact, attributed_to: e.row.attributed_to ?? null, kind: e.row.kind ?? null,
        allowed_dimensions: e.matchedCueDims!,
        entity_phrases: entityPhrases,
        cross_entity: true,
      })),
    ];
    const entity = { source_id: named.source_id, slug: named.entity_slug };
    const slotted = orderSlotStints(slotRows, windows, keys.canonical, unslottedTransitions);
    if (!windows.length) {
      const slottedHeads = slotted.filter(e => !e.isRestatement).map(e => e.row);
      const slottedRestatements = slotted.filter(e => e.isRestatement).map(e => e.row);
      return { keys, entity, rows: [...slottedHeads, ...tier1.map(e => e.row), ...slottedRestatements], fallbackRows: fallback };
    }
    const merged = [
      ...slotted.map((e, order) => ({ ...e, isSlotted: true, order })),
      ...tier1.map((e, order) => ({ ...e, isSlotted: false, order })),
    ];
    merged.sort((a, b) => b.dateTier - a.dateTier || Number(b.isSlotted) - Number(a.isSlotted) || a.order - b.order);
    return { keys, entity, rows: interleaveByWindow(merged, windows.length).map(e => e.row), fallbackRows: fallback };
  }

  const [datedRows, crossRows] = await Promise.all([
    readEntityDatedFacts(engine, scope, keys.source_id, keys.slugs, {
      allowedDimensions: allDims.length ? expandAllowedDimensions(allDims, !windows.length) : undefined,
      targetWindows,
    }),
    loadCrossEntity(),
  ]);
  const ownIds = new Set(datedRows.map(r => Number(r.id)));
  const uniqueCross = crossRows.filter(r => !ownIds.has(Number(r.id)));
  const crossEntityIds = uniqueCross.length ? new Set(uniqueCross.map(r => Number(r.id))) : undefined;
  const combined = uniqueCross.length ? [...datedRows, ...uniqueCross] : datedRows;
  const { tier1, fallback } = selectTemporalFacts(attrQuery, allDims, keys, page?.title ?? null, combined, false, windows, undefined, page?.type ?? null, crossEntityIds);
  return { keys, entity: { source_id: named.source_id, slug: named.entity_slug }, rows: tier1.map(e => e.row), fallbackRows: fallback };
}

/**
 * Read-time windows (deriveSlotEnds) for the slot facts shown, by fact id: each fact's slot is read across its entity's
 * keys (entityKeys; `known` skips the lookup for an entity already resolved), grouped as that one entity, along with any
 * readable unslotted conversation transitions on the same entity (plus shown cross-entity mentions for scoped lead/vendor).
 */
export async function slotWindows(engine: BrainEngine, scope: FactPoolScope, readScope: PageReadScope, facts: readonly FactCandidate[], known: EntityKeys | null): Promise<Map<number, Date>> {
  if (lacksRawSql(engine)) return new Map();
  const slotted = facts.filter(f => f.entity_slug && f.dimension && f.value_hash && isSlotDimension(f.dimension));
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
  if (!rows.length) return new Map();
  let earliestMs = Infinity;
  for (const r of rows) {
    if (r.valid_from == null) continue;
    const ms = r.valid_from instanceof Date ? r.valid_from.getTime() : Date.parse(r.valid_from);
    if (!Number.isNaN(ms) && ms < earliestMs) earliestMs = ms;
  }
  const entityPairs = resolved.flatMap(k => k.slugs.map(entity_slug => ({ source_id: k.source_id, entity_slug })));
  let unslottedRows: Awaited<ReturnType<typeof readUnslottedTransitionRows>> = [];
  if (Number.isFinite(earliestMs)) {
    try {
      unslottedRows = await readUnslottedTransitionRows(engine, scope, entityPairs, { minValidFrom: new Date(earliestMs) });
    } catch (err) { // silent-read-ok: auxiliary unslotted transition read falls back to already-fetched slotRows ends
      rethrowCapabilityRefusal(err);
      unslottedRows = [];
    }
  }
  const transitions: UnslottedTransitionRow[] = unslottedRows.map(r => ({
    ...r,
    entity_slug: canonical.get(r.source_id + '\u0000' + r.entity_slug) ?? r.entity_slug,
  }));
  // Also let shown cross-entity conversation facts mentioning a slotted lead/vendor entity close ONLY those scoped dimensions.
  const scopedEntities = new Map<string, { keys: EntityKeys; dims: Set<string> }>();
  for (let i = 0; i < entities.length; i++) {
    const f = entities[i]!;
    const k = resolved[i]!;
    const dims = new Set<string>();
    for (const s of slotted) {
      if (s.source_id === f.source_id && k.slugs.includes(s.entity_slug!)) {
        const base = slotBaseDimension(s.dimension!);
        if (SCOPED_SLOT_BASES.has(base)) dims.add(base);
      }
    }
    if (dims.size > 0) {
      const sk = `${k.source_id}\u0000${k.canonical}`;
      const existing = scopedEntities.get(sk);
      if (existing) { for (const d of dims) existing.dims.add(d); }
      else scopedEntities.set(sk, { keys: k, dims });
    }
  }
  if (scopedEntities.size > 0) {
    const seenTransitionIds = new Set(transitions.map(t => `${t.source_id}\u0000${t.entity_slug}\u0000${t.id}`));
    for (const { keys: k, dims } of scopedEntities.values()) {
      const phrases = entityMentionPhrases(k, null);
      if (!phrases.length) continue;
      const allowedDims = [...dims];
      for (const f of facts) {
        if (f.source_id !== k.source_id || f.valid_from == null || f.is_ended || f.valid_until != null) continue;
        if (f.entity_slug && k.slugs.includes(f.entity_slug)) continue;
        if (typeof f.source !== 'string' || !f.source.startsWith(CONVERSATION_FACTS_SOURCE_PREFIX)) continue;
        if (f.attributed_to === 'assistant') continue;
        if (f.kind != null && f.kind !== 'fact' && f.kind !== 'event') continue;
        const tKey = `${k.source_id}\u0000${k.canonical}\u0000${f.id}`;
        if (seenTransitionIds.has(tKey) || !factMentionsEntity(f.fact, phrases)) continue;
        seenTransitionIds.add(tKey);
        transitions.push({
          id: Number(f.id), source_id: f.source_id, entity_slug: k.canonical, valid_from: f.valid_from,
          source_markdown_slug: f.source_markdown_slug ?? null, fact: f.fact, attributed_to: f.attributed_to ?? null, kind: f.kind ?? null,
          allowed_dimensions: allowedDims,
          entity_phrases: phrases,
          cross_entity: true,
        });
      }
    }
  }
  return deriveSlotEnds(
    rows.map(r => ({ ...r, entity_slug: canonical.get(r.source_id + '\u0000' + r.entity_slug) ?? r.entity_slug })),
    transitions,
  );
}
