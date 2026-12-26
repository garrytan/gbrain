/**
 * GBRA-574 B2 + GST-4534 + GST-4795: conversation fact slots. A second call after extraction (slot-tagging.ts) may tag
 * a fact with one slot, a (dimension, value) pair on the ontology columns facts already has, from a closed vocabulary
 * of single-valued dimensions (plus scoped functional single-valued dimensions `lead:<scope>` and `vendor:<scope>`
 * so concurrent functions never end each other). Nothing closes a slot value in storage: the query facts block and
 * other readers derive each value's validity window at read time from the slot's chronology (deriveSlotEnds), so
 * re-extracting pages in any order yields the same windows.
 */
import { normalizeDimension } from '../chronicle/ontology.ts';

/**
 * Single-valued base dimensions a fact slot may carry after normalizeDimension and slot aliases.
 * Each dimension (or scoped `base:scope` for SCOPED_SLOT_BASES) holds at most one active value per entity at a time
 * so deriveSlotEnds can close prior stints safely.
 * Multi-valued attributes (pricing, address, policy, advisor, board, project, owner, education, relation, deadline)
 * stay out of SLOT_DIMENSIONS and are served by the general dated-fact history arm in slot-history.ts without
 * auto-ending concurrent peers.
 */
export const SLOT_DIMENSIONS: ReadonlySet<string> = new Set([
  'location', 'employer', 'role',
  'team', 'manager', 'compensation', 'status', 'plan', 'valuation', 'budget',
  'lead', 'vendor',
]);

/** Base dimensions that also accept an optional `:scope` suffix (`lead:ops`, `vendor:cloud`) so distinct functions stay isolated. */
export const SCOPED_SLOT_BASES: ReadonlySet<string> = new Set(['lead', 'vendor']);

/** Valid canonical scope segment after `base:` (lowercase ASCII identifier, 1..32 chars). */
export const SLOT_SCOPE_RE = /^[a-z0-9][a-z0-9_]{0,31}$/;

/** Aliases mapped onto SLOT_DIMENSIONS by normalizeSlot; also expanded on ontology history reads. */
export const SLOT_DIMENSION_ALIASES: Readonly<Record<string, string>> = {
  hq: 'location', headquarters: 'location', head_office: 'location',
  department: 'team', division: 'team', squad: 'team', org_unit: 'team',
  boss: 'manager', supervisor: 'manager', reports_to: 'manager',
  salary: 'compensation', pay: 'compensation', comp: 'compensation', wage: 'compensation', stipend: 'compensation',
  stage: 'status', phase: 'status', state: 'status',
  tier: 'plan', subscription: 'plan', package: 'plan',
  market_cap: 'valuation',
  spending_limit: 'budget', spend_cap: 'budget', spending_cap: 'budget',
  leader: 'lead',
  supplier: 'vendor', provider: 'vendor', contractor: 'vendor', service_provider: 'vendor',
  primary_vendor: 'vendor', main_vendor: 'vendor',
};

/** Canonical function/category aliases so variant phrasings (operations vs ops, cloud hosting vs cloud) share one slot key. */
export const SLOT_SCOPE_ALIASES: Readonly<Record<string, string>> = {
  operations: 'ops', operational: 'ops',
  eng: 'engineering', dev: 'engineering', development: 'engineering',
  prod: 'product',
  sec: 'security', infosec: 'security',
  fin: 'finance', accounting: 'finance',
  mktg: 'marketing',
  infrastructure: 'infra',
  cloud_hosting: 'cloud', hosting: 'cloud',
  customer_support: 'support', cs: 'support',
  communications: 'comms',
  people_ops: 'hr', human_resources: 'hr',
  shipping: 'logistics', freight: 'logistics',
  ux: 'design',
};

/** Qualifiers that mean the entity-level unscoped lead or vendor rather than a distinct sub-function. */
const GENERIC_SLOT_SCOPES: ReadonlySet<string> = new Set([
  'primary', 'main', 'default', 'overall', 'general', 'none', 'null', 'n_a',
  'lead', 'leader', 'vendor', 'supplier', 'provider', 'contractor',
]);

export const MAX_SLOT_VALUE_CHARS = 80;

/** The base dimension of a flat or scoped slot dimension (`'lead:ops' -> 'lead'`, `'location' -> 'location'`). */
export function slotBaseDimension(dimension: string): string {
  const colon = dimension.indexOf(':');
  return colon >= 0 ? dimension.slice(0, colon) : dimension;
}

/** Whether `dimension` is a valid single-valued slot dimension (flat member of SLOT_DIMENSIONS or `base:scope` for SCOPED_SLOT_BASES). */
export function isSlotDimension(dimension: string | null | undefined): boolean {
  if (!dimension) return false;
  if (SLOT_DIMENSIONS.has(dimension)) return true;
  const colon = dimension.indexOf(':');
  if (colon <= 0) return false;
  const base = dimension.slice(0, colon);
  const scope = dimension.slice(colon + 1);
  return SCOPED_SLOT_BASES.has(base) && SLOT_SCOPE_RE.test(scope);
}

/**
 * Normalize a raw functional/category scope for a scoped base dimension (`lead` or `vendor`).
 * Returns `''` when the input is absent/generic (meaning unscoped entity-level slot), a canonical identifier matching
 * SLOT_SCOPE_RE when valid, or `null` when non-empty input is malformed (callers fail closed rather than collapsing).
 */
export function normalizeSlotScope(rawScope: unknown, base: string): string | null {
  if (rawScope == null) return '';
  if (typeof rawScope !== 'string') return null;
  let cleaned = rawScope.trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) return rawScope.trim() ? null : '';
  if (base === 'lead') {
    cleaned = cleaned.replace(/^head_of_/, '').replace(/_(?:lead|leader|head|owner)$/, '');
  } else if (base === 'vendor') {
    cleaned = cleaned.replace(/_(?:vendor|supplier|provider|contractor)$/, '');
  }
  cleaned = cleaned.replace(/^_+|_+$/g, '');
  if (!cleaned || GENERIC_SLOT_SCOPES.has(cleaned)) return '';
  const aliased = SLOT_SCOPE_ALIASES[cleaned] ?? cleaned;
  return SLOT_SCOPE_RE.test(aliased) ? aliased : null;
}

function matchCompoundScopedDimension(normalized: string): { base: string; scope: string } | null {
  const headOf = /^head_of_([a-z0-9_]+)$/.exec(normalized);
  if (headOf) return { base: 'lead', scope: headOf[1]! };
  const leadSuffix = /^([a-z0-9_]+)_(?:lead|leader)$/.exec(normalized);
  if (leadSuffix) return { base: 'lead', scope: leadSuffix[1]! };
  const vendorSuffix = /^([a-z0-9_]+)_(?:vendor|supplier|provider|contractor)$/.exec(normalized);
  if (vendorSuffix) return { base: 'vendor', scope: vendorSuffix[1]! };
  return null;
}

/**
 * The slot a fact keeps, or null: a dimension outside the vocabulary, a malformed scope, an empty or over-long value,
 * or no entity. Accepts flat dimensions, aliases (e.g. `hq` -> `location`), scoped inline (`lead:operations` -> `lead:ops`),
 * compound forms (`ops_lead` -> `lead:ops`, `cloud_vendor` -> `vendor:cloud`), or a separate `scope` argument for
 * SCOPED_SLOT_BASES. Idempotent on already-normalized output.
 */
export function normalizeSlot(
  dimension: unknown,
  value: unknown,
  entity: string | null | undefined,
  scope?: unknown,
): { dimension: string; value: string } | null {
  if (!entity || typeof dimension !== 'string' || typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > MAX_SLOT_VALUE_CHARS) return null;

  const trimmedDim = dimension.trim();
  const colon = trimmedDim.indexOf(':');
  if (colon >= 0 && (trimmedDim.indexOf(':', colon + 1) >= 0 || !trimmedDim.slice(colon + 1).trim())) return null;

  const rawBase = colon >= 0 ? trimmedDim.slice(0, colon) : trimmedDim;
  let rawScope: unknown = colon >= 0 ? trimmedDim.slice(colon + 1) : scope;

  const normBase = normalizeDimension(rawBase);
  let base = SLOT_DIMENSION_ALIASES[normBase] ?? normBase;
  if (colon < 0 && !SLOT_DIMENSIONS.has(base)) {
    const compound = matchCompoundScopedDimension(normBase);
    if (compound) {
      base = compound.base;
      if (rawScope == null || (typeof rawScope === 'string' && !rawScope.trim())) rawScope = compound.scope;
    }
  }
  if (!SLOT_DIMENSIONS.has(base)) return null;
  if (!SCOPED_SLOT_BASES.has(base)) {
    return colon >= 0 ? null : { dimension: base, value: v };
  }
  const normScope = normalizeSlotScope(rawScope, base);
  if (normScope === null) return null;
  return { dimension: normScope ? `${base}:${normScope}` : base, value: v };
}

/**
 * G4 (GBRA-108): across source pages, a newer value ends the one before it only when its fact states the change in
 * plain English; otherwise both stay open.
 */
const CHANGE_CUE_PARTS: readonly string[] = [
  String.raw`(?:^|[.!?\n]\s*)correction\s*[:—–-]`,
  String.raw`\bcorrected\s*[:—–-]`,
  String.raw`(?:^|[.!?;:—–,]\s+|\s[-–—]\s+|\bactually\s*[,;—–-]?\s+)scratch\s+(?:that|the\s+(?:earlier|previous|prior|old|last))\b`,
  String.raw`(?:^|[.!?;:—–,]\s+|\s[-–—]\s+|\bactually\s*[,;—–-]?\s+)scratch\s+(?:[^.!?\n;]|\.(?=[\d,\p{L}])|(?<=\b(?-i:\p{Lu}\p{Ll}{0,3}))\.(?=\s+(?-i:\p{Lu}))){1,100}(?:,\s*|[—–;\-]\s*)(?:that\s+was\s+)?(?:my\s+(?:mistake|bad|error)|i\s+(?:misspoke|(?:got|had)\s+(?:that|it)\s+wrong|mixed\s+(?:that|it)\s+up)|that\s+was\s+(?:wrong|incorrect|an?\s+error))\b`,
  String.raw`\bactually\s*[,;—–-]\s*(?-i:scratch)\s+(?:[$€£¥]\s*\d[\d,./\p{L}]*|(?-i:\p{Lu}[\p{L}\p{N}'’.-]+)(?:\s+(?:of|the|and|&|for|in|at|on|(?-i:\p{Lu}[\p{L}\p{N}'’.-]+))){0,4})\s*;`,
  String.raw`(?<!\b(?:which|that)\s+)\b(?:is|are|was|were)\s+not(?!\s+(?:only|just|merely|simply|sure|yet)\b)\s+[^.!?\n,]{0,30}\b(in|at|on|from|with|as)\s+[^.!?\n,]{1,25},\s*but\s+\1\s+[\p{L}\p{N}$]`,
  String.raw`(?<!\b(?:which|that)\s+)\b(?:is|are|was|were)\s+not(?!\s+(?:only|just|merely|simply|sure|yet)\b)\s+the\s+[^.!?\n,]{1,30},\s*but\s+(?!also\b)the\s+[\p{L}\p{N}$'’.-]+(?:\s+[\p{L}\p{N}$'’.-]+){0,3}\s*(?:[.!?;—–-]|$)`,
  String.raw`\b(?:moved|relocated|left|quit|joined|switched|swapped|transferred|transitioned|promoted|resigned|retired|succeeded|(?:is|are|was|were)\s+now\s+(?:based|headquartered|located|living|working|leading|managing|running|heading|overseeing|using|at|in|the|a|an|chief|vp|head|director|ceo|cto|coo|cfo|president|principal|staff|senior|lead)|now (?:works|lives|is based|based|is headquartered|headquartered|leads|manages|runs|heads|owns|oversees|operates|earns|charges|costs|uses|relies on|contracts with|has|is)|started (?:at|as|working|leading|managing|using|running|heading|overseeing|(?:a|an|the|his|her|their|its)\s+(?:(?:new|acting|interim)\s+)?(?:[\p{L}\p{N}&/'-]+\s+){0,2}(?:job(?!\s+(?:search|hunt|hunting|board|fair|posting|listing|description|market|interview|offer|application)\b)|role|position|career|stint|tenure))|took over|(?:took on|stepped into)\s+(?:the|a|an|her|his|their|its)\s+(?:(?!\b(?:in|at|for|with|on)\b)[\p{L}\p{N}&/'-]+\s+){0,5}(?:role|position|title|job|post|lead(?:ership)?|seat)|stepped down|handed (?:off|over)|(?:was|were|been) named|became|no longer|used to|formerly|changed|updated|revised|adjusted|shifted|increased|raised|decreased|reduced|lowered|upgraded|downgraded|extended|shortened|replaced|appointed|reassigned|migrated|graduated|not(?!\s+(?:only|just|merely|simply)\b)\s+[^.!?\n]{1,60}(?:[.!?;—–-]\s*|\s*,\s*)(?:in\s+fact|actually|rather|instead|but\s+(?:actually|rather|instead|in\s+fact))|(?:(?:going\s+forward|from\s+now\s+on)[^.!?\n]{0,60}|(?:adopted|chose|chosen|selected|picked|opted\s+for|settled\s+on|pivoted\s+to)\s+[^.!?\n]{1,50})(?:instead\s+of|rather\s+than)|(?:was|were|been|is|are)\s+corrected|corrected\s+(?:to|from))\b`,
];
export const CHANGE_CUE = new RegExp(`(?:${CHANGE_CUE_PARTS.join('|')})`, 'iu');

export interface SlotRow {
  id: number; source_id: string; entity_slug: string; dimension: string; value_hash: string;
  valid_from: Date | string | null; source_markdown_slug: string | null; fact: string;
  value?: string | null;
  attributed_to?: string | null;
  kind?: string | null;
}

export interface UnslottedTransitionRow {
  id: number; source_id: string; entity_slug: string;
  valid_from: Date | string | null; source_markdown_slug: string | null; fact: string;
  attributed_to?: string | null;
  kind?: string | null;
  /** Base slot dimensions this transition may close (restricts cross-entity mentions). */
  allowed_dimensions?: readonly string[] | null;
  /** Explicit target-entity surface phrases for subject/object ownership checks. */
  entity_phrases?: readonly string[] | null;
  /** True when the row came from another entity_slug via cross-entity mention recovery. */
  cross_entity?: boolean;
}

export const SPECULATIVE_OR_NEGATED_TRANSITION_RE = /\b(?:might|may\s+(?:be|have|not|soon|also|still|eventually|already|move|relocate|join|leave|switch|change|start|work|lead|run|head|take|become|step|get|end|drop|raise|cut|increase|decrease|upgrade|downgrade|transfer|assign|hire|appoint|promote)|could|possibly|probably|perhaps|maybe|rumou?r(?:ed|s)?|unconfirmed|allegedly|supposedly|gossip|speculat(?:ed|es|ing|ion)|wonder(?:ed|s|ing)|guess(?:ed|es|ing)|think(?:s|ing)?|thought|believ(?:e|es|ed|ing)|assum(?:e|es|ed|ing)|planning\s+to|plans\s+to|thinking\s+about|considering|hopes?\s+to|wants?\s+to|intends?\s+to|unlikely|not\s+true|(?:never|(?:has|have|had|is|are|was|were|will|would|does|do|did)(?:n['’]t|\s+not)|cannot|can['’]t)\s+(?:actually\s+|yet\s+|ever\s+|really\s+)?(?:been\s+)?(?:moved?|relocat(?:ed?|ing)|joined?|joining|worked?|working|started?|starting|bec[ao]me|becoming|switched?|switching|led|leading|t(?:ook|aken|aking)\s+over|r[au]n|running|headed|heading|promoted?|hired|appointed|named|changed?|updated?|upgraded?|downgraded?|migrated?|transferred?|reassigned?|replaced?|entered|shifted|transitioned)|called\s+off|cancell?ed|fell\s+through|retracted|asked\s+(?:whether|if))\b|\?\s*$/iu;

const DEPARTURE_BEFORE_VALUE_RE = /\b(?:left|quit|resigned\s+from|departed(?:\s+from)?|stepped\s+down\s+from|moved\s+from|relocated\s+from|switched\s+from|migrated\s+from|replaced|instead\s+of|rather\s+than|no\s+longer\s+(?:at|in|with|using|leading|running|the)|formerly\s+(?:at|in|with|the)|used\s+to\s+(?:work\s+at|live\s+in|be\s+(?:at|in|the)))\s*$/iu;

const UNSLOTTED_EMPLOYER_JOINED_RE = new RegExp(
  String.raw`\bjoined\s+(?:the\s+)?(?!(?:us|me|them|him|her|in|up|forces|together|book|club|gym|chat|call|meeting|session|dinner|lunch|trip|walk|hike|group|class|choir|band|league|team|department|division|squad|project|committee|board|council|panel)\b)(?-i:\p{Lu})[\p{L}\p{N}&.'’-]+(?![\p{L}\p{N}&.'’-])`,
  'giu',
);
const UNSLOTTED_EMPLOYER_NON_ORG_JOIN_RE = /\bjoined\s+(?:the\s+)?(?:[\p{L}\p{N}&.'’-]+\s+){0,4}(?:team|department|division|squad|group|project|club|committee|board|council|panel|class|gym|league|meeting|call|trip|effort|initiative|band|choir|crew|unit|pod|guild|cohort|session|workshop|program|programme)\b/iu;
const UNSLOTTED_LOCATION_NON_PLACE_RE = /\bmoved\s+to\s+(?:the\s+)?(?:[\p{L}\p{N}&.'’-]+\s+){0,4}(?:team|department|division|squad|group|org|organization|project|role|position|title|plan|tier|package|subscription|vendor|provider|company|firm|startup|sprint|api|v\d+(?:\.\d+)*|version|release|phase|stage|step|milestone|quarter|q[1-4])\b/iu;

const UNSLOTTED_TRANSITION_CUES: Readonly<Record<string, RegExp>> = {
  employer: new RegExp(
    String.raw`\b(?:started\s+(?:(?:a|an|the|his|her|their)\s+(?:new\s+)?)?(?:job|position|role)\s+(?:at|with)\s+|took\s+(?:a|the)\s+(?:new\s+)?job\s+(?:at|with)\s+|hired\s+(?:by|at)\s+(?-i:\p{Lu})|(?:is|was)\s+now\s+(?:employed\s+(?:by|at)|working\s+(?:at|for))\s+|now\s+works?\s+(?:at|for)\s+|switched\s+(?:employers?|companies|jobs)\s+to\s+|left\s+(?-i:\p{Lu})[^.!?\n]{0,40}\b(?:to\s+join|for)\s+(?-i:\p{Lu}))`,
    'giu',
  ),
  location: new RegExp(
    String.raw`\b(?:(?:moved|relocated)\s+(?:(?:his|her|their|its)\s+(?:home|family|residence|office|headquarters|hq|base)\s+)?(?:from\s+(?-i:\p{Lu})[^.!?\n]{0,30}\s+)?to\s+(?!the\s+(?:window|corner|back|front|side|top|bottom|left|right|next|other|kitchen|bedroom|hallway|garage)\b)(?-i:\p{Lu})|(?:is|was)\s+now\s+(?:based|living|located|headquartered)\s+in\s+(?-i:\p{Lu})|now\s+(?:lives|resides)\s+in\s+(?-i:\p{Lu}))`,
    'giu',
  ),
  role: new RegExp(
    String.raw`\b(?:promoted\s+to\s+|(?:was|were|been)\s+(?:named|appointed)\s+(?:as\s+)?(?:the\s+|a\s+|an\s+)?(?!lead\s+(?:on|of|for)\b)(?-i:\p{Lu})|became\s+(?:the\s+|a\s+|an\s+)?(?:new\s+)?(?!lead\s+(?:on|of|for)\b)(?:chief|ceo|cto|cfo|coo|vp|svp|evp|director|head|principal|staff|senior|manager|architect|partner|president|founder|chair|engineer|analyst|designer|officer)\b|(?:took\s+(?:on|over)|stepped\s+into)\s+(?:the|a|an|his|her|their)\s+(?:[\p{L}\p{N}&/'-]+\s+){0,4}(?:role|position|title)\b|now\s+works?\s+as\s+|changed\s+(?:his|her|their\s+)?(?:role|title|position)s?\s+to\s+)`,
    'giu',
  ),
  lead: new RegExp(
    String.raw`\b(?:took\s+over\s+(?:as\s+)?(?:the\s+)?(?:[\p{L}\p{N}&/'-]+\s+){0,3}(?:lead|leader|head|operations|ops|engineering|product|security|finance|accounting|design|marketing|sales|infra(?:structure)?|support|logistics|hr|comms)\b|became\s+(?:the\s+)?(?:new\s+)?(?:[\p{L}\p{N}&/'-]+\s+){0,2}(?:lead|leader|head)\s+(?:of|on|for|at)\b|(?:was|were|been)\s+(?:named|appointed)\s+(?:as\s+)?(?:the\s+)?(?:new\s+)?(?:[\p{L}\p{N}&/'-]+\s+){0,2}(?:lead|leader|head)\s+(?:of|on|for|at)\b|now\s+(?:leads|heads|runs|oversees)\s+)`,
    'giu',
  ),
  vendor: new RegExp(
    String.raw`\b(?:switched\s+(?:its|their|our|the)\s+(?:[\p{L}\p{N}&/'-]+\s+){0,2}(?:vendor|supplier|provider|contractor)\s+to\s+|moved\s+(?:its|their|our|the)\s+contracts?\s+(?:over\s+)?to\s+|replaced\s+(?:its|their|our|the)\s+(?:[\p{L}\p{N}&/'-]+\s+){0,2}(?:vendor|supplier|provider|contractor)\s+with\s+|migrated\s+(?:its|their|our|the)\s+(?:[\p{L}\p{N}&/'-]+\s+){0,2}(?:vendor|supplier|provider)\s+to\s+|now\s+(?:uses|buys\s+from|contracts\s+with)\s+(?-i:\p{Lu}))`,
    'giu',
  ),
  manager: /\b(?:now\s+reports?\s+to\s+|switched\s+(?:his|her|their\s+)?managers?\s+to\s+|reassigned\s+to\s+report\s+to\s+|new\s+manager\s+is\s+)/giu,
  team: /\b(?:(?:switched|transferred|moved|reassigned)\s+to\s+(?:the\s+)?[\p{L}\p{N}&/'-]+(?:\s+[\p{L}\p{N}&/'-]+){0,3}\s+(?:team|department|division|squad)\b|joined\s+(?:the\s+)?[\p{L}\p{N}&/'-]+(?:\s+[\p{L}\p{N}&/'-]+){0,3}\s+(?:team|department|division|squad)\b)/giu,
  plan: /\b(?:(?:upgraded|downgraded|switched|moved|migrated)\s+(?:its|their|our|his|her\s+)?(?:subscription\s+|plan\s+|tier\s+)?to\s+(?:the\s+)?[\p{L}\p{N}_-]+(?:\s+[\p{L}\p{N}_-]+){0,2}\s+(?:plan|tier|package|subscription)\b|(?:upgraded|downgraded|switched)\s+to\s+(?:free|starter|basic|pro|team|business|enterprise)\b)/giu,
  status: /\b(?:(?:entered|moved\s+to|shifted\s+to|transitioned\s+to|changed\s+status\s+to|updated\s+status\s+to)\s+(?:seed|series\s+[a-z]|active|paused|closed|archived|beta|ga|launched|deprecated|retired|on\s+hold)\b)/giu,
  compensation: /\b(?:(?:salary|pay|compensation|wage|stipend)\s+(?:was\s+)?(?:raised|increased|cut|reduced|lowered|updated|changed|adjusted)\s+to\s+)/giu,
  budget: /\b(?:(?:budget|spending\s+limit|spend\s+cap|spending\s+cap)\s+(?:was\s+)?(?:raised|increased|cut|reduced|lowered|updated|changed|adjusted)\s+to\s+)/giu,
  valuation: /\b(?:(?:valuation|market\s+cap)\s+(?:reached|rose\s+to|dropped\s+to|increased\s+to|updated\s+to|changed\s+to)\s+)/giu,
};

const TIME_WORD_PAT = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)';
/**
 * #13161: a cue verb is not proof on its own ("left Monday for Porto", "named Employee of the Year", "moved to Google
 * Workspace"). A cue still ends the value by default, as it did before; the checks below keep the value only when the
 * words show that the verb is about something else (cueIsUnrelated). So each list names unrelated uses, never the ways
 * a real change may be worded.
 */
const CALENDAR_WORD_PAT = String.raw`(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may|june|july|august|september|october|november|december|christmas|easter|thanksgiving|q[1-4])`;
const CALENDAR_NAME_RE = new RegExp(String.raw`^(?:next\s+)?${CALENDAR_WORD_PAT}(?![\p{L}\p{N}-]|\s+(?-i:\p{Lu}))`, 'iu');
const TIME_UNIT_PAT = '(?:minute|hour|morning|afternoon|evening|night|day|week|month|quarter|year|spring|summer|fall|autumn|winter)';
const LEADING_NAME_RE = new RegExp(
  String.raw`^(?:the\s+)?(?-i:[\p{Lu}\p{N}])[\p{L}\p{N}&'’-]*(?:\s+(?:(?:of|de|del|da|do|di|du|la|el|the|&)\s+){0,2}(?!${CALENDAR_WORD_PAT}(?![\p{L}\p{N}-])|\d+\s+${TIME_UNIT_PAT}s?\b)(?-i:[\p{Lu}\p{N}])[\p{L}\p{N}&'’-]*){0,6}`,
  'iu',
);
const SOFTWARE_NAME_RE = /^(?:the\s+)?(?:google\s+(?:workspace|cloud|docs|drive|meet|chat|sheets|calendar|photos)|microsoft|office\s+365|teams|slack|notion|discord|zoom|signal|telegram|whatsapp|imessage|gmail|outlook|linear|jira|confluence|asana|trello|airtable|figma|obsidian|dropbox|sharepoint|docusign|hubspot|salesforce|shopify|wordpress|webflow|github|gitlab|kubernetes|docker|postgres(?:ql)?|mysql|sqlite|mongodb|redis|kafka|snowflake|databricks|bigquery|aws|azure|gcp|vercel|netlify|cloudflare|heroku|python|rust|golang|typescript|javascript|react|node|bun|linux|ubuntu|windows|macos|mac|iphone|ipad|android|chrome|firefox|safari|chatgpt|claude|gemini|copilot|cursor|linkedin|twitter|facebook|instagram|tiktok|reddit|youtube|bluesky|mastodon|substack|spotify|netflix|strava|duolingo)\b|\s(?:workspace|cloud|suite|platform|api|sdk|app|os|db|sql|database|framework|server)$/iu;
/** Apps a person signs up to by "joining" them, so "joined Slack" is a job only when the sentence says so. */
const SIGN_UP_NAME_RE = /^(?:microsoft\s+teams|google\s+(?:meet|chat)|slack|discord|zoom|teams|signal|telegram|whatsapp|imessage|linkedin|twitter|facebook|instagram|tiktok|reddit|youtube|bluesky|mastodon|substack|strava|duolingo)\b/iu;
const NON_PLACE_NAME_RE = /^(?:the\s+)?(?:series\s+[a-z]|seed|beta|ga|(?:first|business|economy)\s+class|(?:building|room|floor|suite|desk|table|row|seat|gate|chapter|level|section|zone)\s+[\p{L}\p{N}]+)$/iu;
const BUSINESS_FUNCTION_RE = /^(?:operations|ops|engineering|product|security|finance|accounting|marketing|sales|infrastructure|infra|support|customer\s+(?:support|success)|communications|comms|hr|people|people\s+ops|human\s+resources|logistics|design|legal|data|growth|research|analytics|billing|payroll|compliance|recruiting|partnerships|strategy|business\s+development|management)$/iu;
const PREMISES_RE = /(?:^|\s)(?:hq|headquarters|office|campus|branch|site|building|tower|desk)$/iu;
const PERSONAL_TITLE_RE = /^(?:dr|mr|mrs|ms|mx|prof|professor|sir|aunt|uncle)\b/iu;
const ORG_LIKE_SLUG_RE = /^(?:compan(?:y|ies)|orgs?|organi[sz]ations?|projects?|products?|funds?|startups?|clients?|customers?|vendors?)\//;
export const JOB_TITLE_RE = /\b(?:chief|c[a-z]{1,2}o|[esa]?vp|president|director|head|manager|lead|leader|principal|partner|(?:co-?)?founder|chair(?:man|woman|person)?|engineer|architect|analyst|designer|officer|counsel|scientist|researcher|developer|editor|producer|professor|dean|secretary|treasurer|coordinator|specialist|consultant|associate|administrator|supervisor|boss|controller|strategist|recruiter|executive|captain|commissioner|minister|superintendent|surgeon|physician)\b/iu;
const HONOR_RE = /\b(?:of\s+the\s+(?:year|month|week|quarter|season|decade|day)(?![\p{L}\p{N}-])|under\s+\d+|for\s+the\s+(?:evening|night|day|weekend|event|meeting|show)(?![\p{L}\p{N}-]|\s+(?:shifts?|desk|team|crew|operations?|edition|division|unit|program|school|market|care)\b)|(?:award|prize|medal)(?:ee|ist)?\s*$|(?:best|most|top\s+\d+)\s+\p{L}+)/iu;
const LEISURE_ROLE_RE = /\b(?:(?:book|chess|tennis|running|golf|supper|drama|debate|school|church)\s+(?:club|choir|band|league|society|committee|play|musical)|in\s+crime)\b/iu;
/** A company such as 3M or 1Password, not "5pm", "2x speed" or "10 hours". */
const DIGIT_LED_ORG_RE = /^(?!\d[\d:.,]*(?:[AP]M|[HKX])\b)\d+[\p{L}\p{N}&-]*\p{Lu}/u;
const NOT_A_JOB_RE = /^(?:expected|intended|designed|planned|advertised|usual|normal|before|well|if|though|part(?=\s+of\b)|one(?=\s+of\b|\s*$)|(?:long|much|hard|fast)(?=\s+as\b|\s*$))(?![\p{L}\p{N}-])/iu;
const NOT_AN_EMPLOYER_RE = /^(?:home|nights?|weekends?|least|once|fun|free|tips|(?:the\s+)?moment|(?:an?|the|his|her|their)\s+(?:[\p{L}-]+\s+)?(?:desk|pace|speed|intersection|table)|(?:\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|many|long|a\s+few|several)\s+(?:minute|min|hour|day|week)s?)(?![\p{L}\p{N}-])/iu;
const TIME_TAIL_RE = new RegExp(
  String.raw`^[\s,]*(?:(?:in|on|since|from|by|around|until|as\s+of|starting|effective|early|late|earlier|mid|back|the|at\s+the\s+(?:start|end|beginning)\s+of)[\s-]+){0,3}(?:(?:\d{1,2}\s+)?${TIME_WORD_PAT}(?:\s+\d{1,2}(?:st|nd|rd|th)?)?(?:,?\s+\d{4})?|\d{4}(?:-\d{2}(?:-\d{2})?)?|q[1-4]|(?:last|this|next|that|(?:the|that)\s+(?:same|very))\s+(?:\p{L}+\s+)?(?:${TIME_UNIT_PAT}|${TIME_WORD_PAT}|cycle)|(?:\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|several|(?:a\s+)?(?:few|couple)(?:\s+of)?)\s+${TIME_UNIT_PAT}s?(?:\s+(?:ago|later|earlier|before|after))?|(?:the\s+)?${TIME_UNIT_PAT}|yesterday|today|tonight|recently|again|now|already|officially|permanently|earlier|later(?=\s+(?:that|this|in|on)\b))(?![\p{L}\p{N}-])`,
  'iu',
);
/** An occasion shared with someone: "joined Carol for dinner", "joined the Platform team for lunch". */
const OCCASION_RE = /\b(?:(?:for|at|during|over|after|before)\s+(?:(?:an?|the|his|her|their|our|some)\s+)?(?:[\p{L}-]+\s+)?(?:lunch|dinner|breakfast|brunch|drinks|coffee|tea|supper)|(?:for|at|during|on)\s+(?:(?:an?|the|his|her|their|our)\s+)?(?:[\p{L}-]+\s+)?(?:walk|hike|run|ride|swim|game|match|show|concert|party|wedding|meeting|call|standup|webinar|podcast|interview|panel|keynote|talk|conference|event|offsite|retreat|weekend|evening|lake|beach|park|stage|trip|vacation|holiday)|(?:minutes|hours)\s+late)(?=\s*(?:$|[^\p{L}\p{N}\s-]|(?:at|in|on|with|and|last|this|next|that|later|earlier|tonight|today|yesterday|by|before|after)\b))|\bwhile\s+visiting\b|\bto\s+(?:run\s+(?:an?\s+)?(?:marathon|race|relay|errands?|\d+k)|watch|play|celebrate|discuss|attend|eat|chat)\b/iu;
/** Where a sentence goes on to another action: "and met Carol for dinner", "and Bob joined Carol for lunch", not "and Bob for dinner". */
const NEXT_ACTION_RE = /\s(?:and|but)\s+(?=(?:(?-i:\p{Lu})[\p{L}'’-]*\s+){0,2}(?:\p{Ll}+ed|met|went|took|began|had|got|left|made|gave|is|was|has)\b)/iu;
const OUTSIDER_ROLE_RE = /^as\s+(?:(?:an?|the|one\s+of)\s+)?(?:[\p{L}-]+\s+){0,3}(?:guest|(?:co-?)?host|speaker|panell?ist|moderator|volunteer|(?<!\b(?:financial|investment|wealth|tax|legal|insurance|mortgage|travel|service|sales|client|customer|student|academic|admissions|career|policy)\s)advis[eo]r|investor|mentor|judge|observer|customer|client|witness|sponsor|member(?!\s+of\s+(?:(?:the|its|their)\s+)?(?!(?:advisory|board|audit)\b)(?:[\p{L}-]+\s+){0,2}(?:staff|team|department|division|squad|crew)\b))(?=\s*(?:$|[,(]|(?:at|in|on|for|of|to|with)\b))/iu;
const TEMPORARY_STAY_RE = /\bfor\s+(?:(?:the|an?|his|her|their|one|two|\d+)\s+)?(?:[\p{L}-]+\s+)?(?:weekend|weeks?|days?|nights?|evening|month|quarter|summer|winter|spring|fall|season|holidays?|vacation|trip|visit|conference|event|meeting|review|retreat|offsite|wedding|christmas|thanksgiving|easter)(?=\s*(?:$|[^\p{L}\p{N}\s'’-]|(?:in|with|and|to|at|by|on)\b))|\bfor\s+(?:[\p{L}\p{N}-]+\s+){0,4}(?:project|assignment|secondment|sprint|residency)\b/iu;
/** What someone does on a team they joined: "joined the Platform team working on search", not "... team working lunch". */
const TEAM_WORK_RE = /^(?:(?:working|focus(?:ed|ing)|specializ(?:ed|ing))\s+(?:on|in|at|as|with|for|under|from|across)|responsible\s+for|(?:assigned|dedicated)\s+to|tasked\s+with)\s/iu;
/** Where a destination ends and the rest of the sentence begins: "Lisbon | for a new role", "Lisbon | last quarter". */
const AFTER_DESTINATION_RE = /\s(?:in|on|at|for|from|with|as|to|by|after|before|during|since|until|because|when|where|while|last|this|next|that|late|early|earlier|later)\s.*$/iu;
export const OTHER_PLAN_KIND_RE = /\b(?:meal|diet|workout|training|exercise|payment|floor|backup|lesson|travel|phone|health|dental|insurance|retirement|pension|contingency|project|care|treatment|release|rollout|migration|accelerator|meeting|marketing|marathon)$/iu;
/** Words that can follow a finished phrase. Anything else is the noun the cue's last word belongs to: "free shipping", "active recruiting". */
const PHRASE_END_RE = /^(?:$|[^\p{L}\p{N}\s-]|-\s|(?:about|across|after|against|ahead|along|alongside|also|although|amid|among|and|around|as(?!\s+usual)|at|because|before|beyond|but|by|despite|due|during|effective|even|except|following|for|from|given|having|if|in|including|instead|into|just|led|like|making|near|of(?!\s+charge)|on(?!\s+(?:the|an?|his|her|their)\s+(?:flight|plane|train))|once|only|out|over|pending|per|plus|rather|replacing|reporting|right|since|so|starting|straight|thanks|that|though|through|throughout|to|together|too|toward|under|unless|until|using|via|when|where|whereas|which|while|who|with|within|without|yet|\p{L}+ly|(?:full|part)[- ]time)(?![\p{L}\p{N}-]))/iu;
export const HOBBY_TEAM_RE = /\b(?:debate|soccer|football|basketball|softball|baseball|volleyball|hockey|rugby|cricket|tennis|swim|swimming|rowing|running|relay|ski|trivia|quiz|bowling|chess|esports|cheer)\s+(?:team|squad)$/iu;
const PAPERWORK_STORE_RE = /^(?:google\s+(?:drive|docs)|docusign|dropbox|notion|sharepoint|confluence|pdf)\b/iu;

function leadingName(text: string): string {
  return LEADING_NAME_RE.exec(text)?.[0] ?? '';
}

/** What a phrase says beyond when it happened: "in March for dinner" -> "for dinner". */
function withoutTime(tail: string): string {
  let rest = tail;
  for (let m = TIME_TAIL_RE.exec(rest); m; m = TIME_TAIL_RE.exec(rest)) rest = rest.slice(m[0].length);
  return rest.trim();
}

/** A capitalized name that is a date, a tool, a stage, a department or a room rather than somewhere to live or be based. */
function isNonPlaceName(name: string): boolean {
  return CALENDAR_NAME_RE.test(name) || SOFTWARE_NAME_RE.test(name) || NON_PLACE_NAME_RE.test(name) || BUSINESS_FUNCTION_RE.test(name);
}

function namesRecordedValue(name: string, stint: readonly SlotRow[]): boolean {
  const words = (s: string) => s.toLowerCase().replace(/^the\s+/, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const named = words(name);
  if (!named.length || CALENDAR_NAME_RE.test(name)) return false;
  return stint.some(r => {
    const value = words(r.value ?? '');
    if (named.length < value.length && ORG_STEM_GENERIC_RE.test(named.join(' '))) return false;
    return value.length > 0 && named.slice(0, value.length).every((w, i) => w === value[i]);
  });
}

function employerCueIsUnrelated(clause: string, action: string, stint: readonly SlotRow[], ambiguous: boolean): boolean {
  const left = /^left\s+(.+?)\s+(to\s+join|for)\s+(.+)$/iu.exec(clause);
  if (left) {
    // "left Berlin for Lisbon" and "left Acme for Globex" read alike: only leaving the employer on record is a change.
    const [, from, how, to] = left as unknown as [string, string, string, string];
    if (CALENDAR_NAME_RE.test(leadingName(to))) return true;
    if (namesRecordedValue(leadingName(from), stint)) return PREMISES_RE.test(from);
    const role = withoutTime(to.slice(leadingName(to).length));
    return !/join/i.test(how) || !/^as\b/i.test(role) || OUTSIDER_ROLE_RE.test(role);
  }
  const joined = /^joined\s+(.+)$/iu.exec(clause);
  if (joined) {
    const name = leadingName(joined[1]!);
    const rest = withoutTime(joined[1]!.slice(name.length));
    if (CALENDAR_NAME_RE.test(name) || PERSONAL_TITLE_RE.test(name) || OCCASION_RE.test(action) || OUTSIDER_ROLE_RE.test(rest.replace(/^[,\s]+/, ''))) return true;
    const owned = /['’]s?\s+(.+)$/u.exec(name)?.[1];
    if (owned && SOFTWARE_NAME_RE.test(owned)) return true;
    // "joined Globex in Berlin" and "joined Carol in Lisbon" read alike.
    if (!ORG_SUFFIX_RE.test(name.split(/\s/).at(-1)!) && /^in\s+(?-i:\p{Lu})/iu.test(rest) && !withoutTime(rest.slice(3 + leadingName(rest.slice(3)).length))) return ambiguous;
    if (!SIGN_UP_NAME_RE.test(name)) return false;
    const work = rest.replace(/^to\s+(?:lead|head|run|manage|oversee)\s+(?:(?:its|their|the)\s+)?/iu, '');
    return !/\bas\b|\b(?:full|part)[- ]time\b/iu.test(rest) && !JOB_TITLE_RE.test(work) && !BUSINESS_FUNCTION_RE.test(work.replace(/\s(?:in|at)\s+(?-i:\p{Lu}).*$|\s(?:team|department|org|organization)$/iu, ''));
  }
  const works = /^(?:(?:is|was)\s+now\s+working|now\s+works?)\s+(?:at|for)\s+(.+)$/iu.exec(clause);
  if (!works) return false;
  const name = leadingName(works[1]!);
  return CALENDAR_NAME_RE.test(name) || ((!name || /^\d/.test(name)) && !DIGIT_LED_ORG_RE.test(name) && NOT_AN_EMPLOYER_RE.test(works[1]!)) || (/^\d/.test(name) && !DIGIT_LED_ORG_RE.test(name));
}

function locationCueIsUnrelated(subject: string, clause: string, stint: readonly SlotRow[], ambiguous: boolean): boolean {
  const move = /^(moved|relocated)\s+((?:his|her|their|its)\s+\p{L}+\s+)?(?:from\s+(.+?)\s+)?to\s+(.+)$/iu.exec(clause);
  if (!move) return isNonPlaceName(leadingName(clause.replace(/^.*?\bin\s+/iu, '')));
  const [, verb, moved, from, to] = move;
  const name = leadingName(to!);
  const isMove = Boolean(moved) || /^relocated/i.test(verb!) || /\b(?:headquarters|hq|offices?|base)$/iu.test(withoutTrailingAuxiliaries(subject))
    || Boolean(from && namesRecordedValue(leadingName(from), stint));
  // Once the verb or the old city proves a move, only the destination can say otherwise: "to Lisbon for a new role" is a move, "to the Platform team" is not.
  const destination = isMove || !ambiguous ? to!.replace(AFTER_DESTINATION_RE, '') : to;
  if (isNonPlaceName(name) || UNSLOTTED_LOCATION_NON_PLACE_RE.test(`moved to ${destination}`) || TEMPORARY_STAY_RE.test(to!)) return true;
  if (isMove) return false;
  // "Acme moved to Lisbon" and "Acme moved to Rippling" read alike.
  if (ORG_LIKE_SLUG_RE.test(stint[0]!.entity_slug) || stint.some(r => /\b(?:headquarter|hq\b)/iu.test(r.fact))) return ambiguous;
  return Boolean(from && isNonPlaceName(leadingName(from))) || /^as\s+(?:an?\s+|the\s+)?/iu.test(withoutTime(to!.slice(name.length))) && JOB_TITLE_RE.test(withoutTime(to!.slice(name.length)));
}

function roleCueIsUnrelated(clause: string): boolean {
  if (/^(?:changed|promoted)\b/iu.test(clause)) return false;
  const works = /^now\s+works?\s+as\s+(.+)$/iu.exec(clause);
  if (works) return NOT_A_JOB_RE.test(works[1]!);
  const said = clause.replace(/\s(?:after|because|since|following|thanks\s+to|despite)\s.*$/iu, '');
  return LEISURE_ROLE_RE.test(said) || HONOR_RE.test(said.replace(/\s(?:at|of|with)\s+(?-i:\p{Lu})[^,]*?(?=\s+for\s|$)/iu, ''));
}

function planCueIsUnrelated(cue: string, tail: string): boolean {
  const kind = /\bto\s+(?:the\s+)?(.+?)\s+(?:plan|tier|package|subscription)$/iu.exec(cue)?.[1];
  if (kind && (OTHER_PLAN_KIND_RE.test(kind) || (SOFTWARE_NAME_RE.test(kind) && !/^teams$/iu.test(kind)))) return true;
  if (kind && /^\s*(?:billed|priced|paid|costing)\b/iu.test(tail)) return false;
  return !PHRASE_END_RE.test(withoutTime(tail)) && !/^\s*(?:plan|tier|package|subscription|seats?|annual|monthly|yearly|billing|licen[cs]es?|edition|level|account|membership|pricing)\b/iu.test(tail);
}

/**
 * True when the words around a cue show the verb is about something else than the stint's attribute. A wording that reads
 * the same either way counts as unrelated, because ending a value needs proof. A reader that only puts two facts in order
 * (newer-value.ts) passes `ordering` and gets it as related.
 */
export function cueIsUnrelated(fact: string, cue: RegExpExecArray, dim: string, stint: readonly SlotRow[], ordering = false): boolean {
  const base = slotBaseDimension(dim);
  const { subjectPart, afterClause: clause } = extractClauseParts(fact, cue.index, cue.index + cue[0].length);
  const { start, text } = sentenceAround(fact, cue.index);
  const action = text.slice(cue.index - start).split(NEXT_ACTION_RE)[0]!;
  const tail = extractClauseParts(fact, cue.index + cue[0].length).afterClause;
  switch (base) {
    case 'employer': return employerCueIsUnrelated(clause.trim(), action, stint, !ordering);
    case 'location': return locationCueIsUnrelated(subjectPart, clause.trim(), stint, !ordering);
    case 'role': return roleCueIsUnrelated(clause.trim());
    case 'plan': return planCueIsUnrelated(cue[0], tail);
    case 'status': return !/\bstatus\s+to\b/iu.test(cue[0]) && !PHRASE_END_RE.test(withoutTime(tail)) && !/^\s*(?:status|stage|phase|round|funding|financing|use|development|testing|trials?|beta|production|service|operation|customers?|clients?|projects?|won|lost|\d+)\b/iu.test(tail);
    case 'team': return HOBBY_TEAM_RE.test(cue[0]) || /\band\s+(?:the|his|her|their)\s/iu.test(cue[0]) || OCCASION_RE.test(action)
      || OUTSIDER_ROLE_RE.test(withoutTime(tail)) || !(PHRASE_END_RE.test(withoutTime(tail)) || TEAM_WORK_RE.test(withoutTime(tail)));
    case 'manager': {
      const object = /^(?:now\s+reports?\s+to|new\s+manager\s+is)\s+(.+)$/iu.exec(clause.trim())?.[1];
      if (object === undefined) return false;
      const name = leadingName(object);
      if (name) return CALENDAR_NAME_RE.test(name) || SOFTWARE_NAME_RE.test(name);
      return /^now/iu.test(clause.trim()) ? /^(?:work|duty|jury|class|school|court|(?:the\s+)?(?:office|site|front\s+desk))\b/iu.test(object) && !JOB_TITLE_RE.test(/^(?:the\s+)?(?:front\s+)?[\p{L}-]+\s+([\p{L}-]+)/iu.exec(object)?.[1] ?? '')
        : !/^(?:an?|the|our|her|his|their|my|someone)\b/iu.test(object) && !JOB_TITLE_RE.test(object);
    }
    case 'vendor': {
      // "Acme now uses Adyen" and "Acme now uses Slack" read alike.
      if (dim === 'vendor' && /^now\s+uses\s/iu.test(cue[0])) return (!ordering || SOFTWARE_NAME_RE.test(leadingName(tail.trim()) || leadingName(fact.slice(cue.index + cue[0].length - 1)))) && !/\b(?:vendor|supplier|provider|instead\s+of|rather\s+than|in\s+place\s+of|replacing)\b/iu.test(clause);
      if (!/\bcontracts?\s+(?:over\s+)?to\s+$/iu.test(cue[0])) return false;
      const name = leadingName(tail.trim());
      return CALENDAR_NAME_RE.test(name) || PAPERWORK_STORE_RE.test(name) || /^\s*(?:paper|pdfs?|storage|(?:the|an?)\s+(?:[\p{L}-]+\s+)?(?:cloud|folder|drive|system|format|template))\b/iu.test(tail);
    }
    case 'lead': return /^now\s+(?:leads|heads|runs|oversees)\s+(?:on|in|into|at|by|from|until|ahead)\b/iu.test(clause);
    default: return false;
  }
}

const KNOWN_SCOPED_SUBFUNCTIONS: Readonly<Record<string, readonly string[]>> = {
  lead: [
    'operations', 'operational', 'ops', 'engineering', 'eng', 'product', 'prod', 'security', 'infosec', 'sec',
    'finance', 'accounting', 'fin', 'marketing', 'mktg', 'infrastructure', 'infra', 'support', 'customer support',
    'communications', 'comms', 'hr', 'people ops', 'human resources', 'logistics', 'shipping', 'freight', 'design', 'ux',
    'sales', 'legal', 'data', 'growth', 'research', 'analytics', 'billing', 'payroll', 'compliance', 'recruiting',
  ],
  vendor: [
    'cloud', 'cloud hosting', 'hosting', 'payroll', 'logistics', 'shipping', 'freight', 'billing', 'security', 'infosec',
    'analytics', 'infra', 'infrastructure', 'support', 'hr', 'marketing', 'finance', 'accounting', 'design', 'legal',
  ],
};

const PHRASE_BOUNDARY_END_RE = /[\p{L}\p{N}_-]$/u;
const PHRASE_BOUNDARY_START_RE = /^[\p{L}\p{N}_-]/u;
const PHRASE_SEP_CHAR_RE = /[\s_-]/;

/**
 * Linear, ReDoS-free case-insensitive word-sequence matcher (word boundaries over Unicode letters/digits/`_`/`-`,
 * words separated by one or more whitespace, `_`, or `-` characters). Returns exact [start, end) spans in `text`.
 */
export function findPhraseMatches(text: string, rawWords: readonly string[]): Array<{ start: number; end: number }> {
  const words = rawWords.map(w => w.toLowerCase()).filter(Boolean);
  if (!words.length) return [];
  const lower = text.toLowerCase();
  let origIdx: number[] | null = null;
  if (lower.length !== text.length) {
    origIdx = [];
    for (let i = 0; i < text.length; ) {
      const cp = text.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      const piece = text.slice(i, i + step).toLowerCase();
      for (let j = 0; j < piece.length; j++) origIdx.push(i);
      i += step;
    }
    origIdx.push(text.length);
  }
  const toOrig = (p: number) => (origIdx ? (origIdx[p] ?? text.length) : p);
  const out: Array<{ start: number; end: number }> = [];
  const first = words[0]!;
  let from = 0;
  while (from <= lower.length - first.length) {
    const start = lower.indexOf(first, from);
    if (start < 0) break;
    from = start + 1;
    if (start > 0 && PHRASE_BOUNDARY_END_RE.test(lower.slice(Math.max(0, start - 2), start))) continue;
    let cur = start + first.length;
    let matched = true;
    for (let wi = 1; wi < words.length; wi++) {
      const sepStart = cur;
      while (cur < lower.length && PHRASE_SEP_CHAR_RE.test(lower[cur]!)) cur++;
      if (cur === sepStart) { matched = false; break; }
      const w = words[wi]!;
      if (!lower.startsWith(w, cur)) { matched = false; break; }
      cur += w.length;
    }
    if (!matched) continue;
    if (cur < lower.length && PHRASE_BOUNDARY_START_RE.test(lower.slice(cur, cur + 2))) continue;
    out.push({ start: toOrig(start), end: toOrig(cur) });
    from = cur;
  }
  return out;
}

function factHasScopeForm(fact: string, form: string): boolean {
  const parts = form.replace(/_/g, ' ').trim().split(/\s+/).filter(Boolean);
  return findPhraseMatches(fact, parts).length > 0;
}

export function unslottedMatchesScope(fact: string, base: string, scope: string): boolean {
  if (scope) {
    if (factHasScopeForm(fact, scope)) return true;
    for (const [alias, canon] of Object.entries(SLOT_SCOPE_ALIASES)) {
      if (canon === scope && factHasScopeForm(fact, alias)) return true;
    }
    return false;
  }
  const subfunctions = KNOWN_SCOPED_SUBFUNCTIONS[base];
  if (!subfunctions) return true;
  return !subfunctions.some(fn => factHasScopeForm(fact, fn));
}

function restatesStintValue(fact: string, stint: readonly SlotRow[]): boolean {
  for (const row of stint) {
    const val = row.value?.trim();
    if (!val) continue;
    const words = val.split(/[\s_-]+/).filter(Boolean);
    for (const m of findPhraseMatches(fact, words)) {
      const prefix = fact.slice(Math.max(0, m.start - 40), m.start);
      if (!DEPARTURE_BEFORE_VALUE_RE.test(prefix)) return true;
    }
  }
  return false;
}

export const THIRD_PARTY_SUBJECT_RE = /(?:['’]s|\b(?:his|her|their|my|our|its))\s+(?:husband|wife|spouse|partner|fianc[eé]e?|boyfriend|girlfriend|sister|brother|sibling|mother|father|mom|dad|parent|son|daughter|child|kid|cousin|aunt|uncle|niece|nephew|grandmother|grandfather|friend|roommate|colleague|coworker|boss|manager|assistant|client|customer|neighbor|neighbour|mentor|advisor|teammate)\b/iu;
const REPORTING_INTRO_RE = /^.*\b(?:that|saying|stating|reporting|noting|mentioning|confirming)\s+/iu;
/** What an entity's possessive may own and still speak for the entity: "Acme's headquarters moved" does, "Acme's wiki moved" does not. */
const OWN_ATTRIBUTE_RE: Readonly<Record<string, RegExp>> = {
  employer: /^$/,
  role: /^$/,
  team: /^$/,
  manager: /^$/,
  location: /^(?:(?:new|main|global|corporate|company|registered)\s+)?(?:headquarters|hq|head\s+office|offices?|home|family|base|residence|team)$/iu,
  plan: /^(?:(?:current|own|company|annual|monthly)\s+)?(?:plan|subscription|tier|account|package|team)$/iu,
  status: /^(?:(?:current|project|funding)\s+)?(?:status|stage|phase|team)$/iu,
};
/** "The team at Acme" speaks for Acme; "the VP at Acme" does not. */
const OWN_STAFF_RE = /^(?:the\s+)?(?:(?:whole|entire)\s+)?(?:team|folks|people|everyone)\s+(?:at|from)\s/iu;
const GENERIC_ENTITY_START_RE = /^(?:he|she|they|it|i|we|(?:the\s+)?(?:user|company|org|organi[sz]ation|team|project|office|hq|headquarters))\b/iu;
const PRONOUN_START_RE = /^(?:he|she|they|it|his|her|their|its)\b/iu;
const REPORTING_VERB_RE = /\s(?:said|says|told|mentioned|announced|reported|heard|shared|confirmed|wrote|posted|noted|stated|explained|replied|added|clarified)\b/iu;
/** "the server", "her flight": a thing named without the entity, unless it is the entity's own attribute or a plain word for the entity. */
const UNNAMED_THING_RE = /^(?:the|an?|this|that|my|our|his|her|their|its)\s+([\p{L}\p{N}\s-]+)$/iu;
const ENTITY_NOUN_RE = /\b(?:user|company|startup|firm|business|org|organi[sz]ation|agency|studio|fund|group|nonprofit|team|project|product|client|customer|founder|ceo|couple)$/iu;
const AUXILIARIES: ReadonlySet<string> = new Set(['just', 'now', 'recently', 'already', 'finally', 'also', 'since', 'officially', 'been', 'was', 'were', 'is', 'has', 'have', 'had', 'got']);
const OBJECT_OF_PREPOSITION_RE = /\b(?:with|of|for|about|by|from|to|at|in|near|like|than)\s+(?:the\s+)?$/iu;
const LEADING_ADVERBIAL_RE = new RegExp(
  String.raw`^(?:(?:in|on|as\s+of|since|by|from|after|before|during|around|earlier\s+in|late|early|mid)\s+(?:the\s+)?(?:${TIME_WORD_PAT}(?:\s+\d{1,2}(?:st|nd|rd|th)?)?(?:,?\s+\d{4})?|\d{4}(?:-\d{2}(?:-\d{2})?)?|q[1-4](?:\s+\d{4})?|spring|summer|fall|autumn|winter)(?:\s+\d{4})?,?\s+|(?:last|this|next)\s+(?:week|month|year|quarter|spring|summer|fall|autumn|winter|${TIME_WORD_PAT}),?\s+|(?:in|on|as\s+of|since|by|from|after|before|during|around|earlier|last|this)\s+[^,;]{1,30},\s*|(?:recently|earlier|yesterday|today|apparently|reportedly|also|now|then|actually|meanwhile|however|later|eventually),?\s+)+`,
  'iu',
);
const PRONOUN_OR_GENERIC_SUBJECT_RE = /^(?:he|she|they|it|i|we|user|the\s+user|the\s+company|the\s+org|the\s+organization|the\s+team|the\s+project|the\s+office|the\s+hq|the\s+headquarters|headquarters|hq|the\s+salary|salary|pay|compensation|the\s+budget|budget|spending\s+limit|spend\s+cap|the\s+valuation|valuation|market\s+cap|the\s+plan|plan|status|the\s+role|role|title|his|her|their|its|our)$/iu;
const COORD_CONJ_RE = /\b(?:and|but|while|whereas)\b/giu;
const LEAD_PASSIVE_OR_ORG_SUBJECT_RE = /^(?:(?:is|are|was|were|been)\s+(?:now\s+)?(?:led|headed)\s+by|(?:appointed|named)\s+)/iu;
const LEAD_EXPLICIT_OBJECT_RE = /(?:\b(?:leads|heads|runs|oversees)\s+|\b(?:lead|leader|head)\s+(?:of|on|for|at)\s+)(?:the\s+)?(?-i:\p{Lu})[\p{L}\p{N}&.'’-]+/iu;

const ORG_SUFFIX_RE = /^(?:inc|llc|corp|corporation|ltd|labs|group|co|company|technologies|systems|solutions|holdings|partners|ventures|studios)$/i;
const ORG_STEM_GENERIC_RE = /^(?:the|new|first|general|global|united|national|american|pacific|atlantic|north|south|east|west|central|capital|digital|cloud|data|open)$/i;

export function deriveEntitySurfacePhrases(slug: string, explicit: readonly string[] | null | undefined, base: string): { phrases: string[]; exactOrgStems: string[] } {
  const phrases: string[] = [];
  const exactOrgStems: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const clean = p.trim();
    if (!clean) return;
    const k = clean.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    phrases.push(clean);
  };
  for (const p of explicit ?? []) add(p);
  const tail = slug.includes('/') ? slug.slice(slug.lastIndexOf('/') + 1) : slug;
  const full = tail.replace(/[-_]+/g, ' ').trim();
  add(full);
  const words = full.split(/\s+/).filter(Boolean);
  const isPersonLike = slug.startsWith('people/') || (!slug.includes('/') && words.length >= 2 && (base === 'employer' || base === 'location' || base === 'role' || base === 'team' || base === 'manager' || base === 'compensation'));
  if (isPersonLike && words[0] && words[0].length >= 3) add(words[0]);
  if (!slug.startsWith('people/') && words.length >= 2 && ORG_SUFFIX_RE.test(words[words.length - 1]!)) {
    const stem = words.slice(0, -1).join(' ');
    if (stem.length >= 3 && !ORG_STEM_GENERIC_RE.test(stem)) exactOrgStems.push(stem.toLowerCase());
  }
  return { phrases, exactOrgStems };
}

function textHasAnyEntityPhrase(text: string, phrases: readonly string[]): boolean {
  for (const p of phrases) {
    const words = p.split(/[\s_-]+/).filter(Boolean);
    if (words.length && findPhraseMatches(text, words).length > 0) return true;
  }
  return false;
}

function withoutTrailingAuxiliaries(text: string): string {
  const words = text.trim().split(' ');
  while (words.length && AUXILIARIES.has(words.at(-1)!.toLowerCase())) words.pop();
  return words.join(' ');
}

/** Cues read per pattern in one fact, and the longest sentence read around one, so a hostile or repetitive text stays cheap. */
const MAX_CUES_READ = 16;
const MAX_SENTENCE_CHARS = 1000;

/** The cue the subject and scope checks read: the first direct one, or else the first "joined <Org>". */
function findUnslottedCueMatch(fact: string, base: string): RegExpExecArray | null {
  const cue = UNSLOTTED_TRANSITION_CUES[base];
  if (!cue) return null;
  cue.lastIndex = 0;
  const direct = cue.exec(fact);
  if (direct) {
    if (base === 'location') {
      const { afterClause } = extractClauseParts(fact, direct.index);
      if (UNSLOTTED_LOCATION_NON_PLACE_RE.test(afterClause)) return null;
    }
    return direct;
  }
  if (base === 'employer') {
    UNSLOTTED_EMPLOYER_JOINED_RE.lastIndex = 0;
    let joined: RegExpExecArray | null;
    for (let read = 0; read < MAX_CUES_READ && (joined = UNSLOTTED_EMPLOYER_JOINED_RE.exec(fact)) !== null; read++) {
      const { afterClause } = extractClauseParts(fact, joined.index);
      if (!UNSLOTTED_EMPLOYER_NON_ORG_JOIN_RE.test(afterClause)) return joined;
    }
  }
  return null;
}

export function allCues(fact: string, base: string): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  for (const each of base === 'employer' ? [UNSLOTTED_TRANSITION_CUES.employer!, UNSLOTTED_EMPLOYER_JOINED_RE] : [UNSLOTTED_TRANSITION_CUES[base]!]) {
    each.lastIndex = 0;
    for (let m = each.exec(fact), read = 0; m && read < MAX_CUES_READ; m = each.exec(fact), read++) {
      each.lastIndex = m.index + 1;
      out.push(m);
    }
  }
  return out;
}

function sentenceAround(fact: string, at: number): { start: number; text: string } {
  const ends = (i: number) => '.;!?\n'.includes(fact[i]!);
  let start = at;
  while (start > 0 && !ends(start - 1)) start--;
  let end = at;
  while (end < fact.length && !ends(end)) end++;
  return { start, text: fact.slice(start, end) };
}

/** The words before and after a cue in its clause; `clauseBefore` is what precedes that clause's own subject ("Bob quit" in "Bob quit and he joined Globex", "Bob said" in "Bob said that he joined Globex"). */
function extractClauseParts(fact: string, matchStart: number, cueEnd = matchStart): { subjectPart: string; afterClause: string; clauseBefore: string } {
  const { start, text } = sentenceAround(fact, matchStart);
  const sentLeft = text.slice(0, matchStart - start);
  let from = 0;
  let to = sentLeft.length;
  COORD_CONJ_RE.lastIndex = 0;
  let lastCoord: { start: number; end: number } | null = null;
  let cm: RegExpExecArray | null;
  while ((cm = COORD_CONJ_RE.exec(sentLeft)) !== null) lastCoord = { start: cm.index, end: cm.index + cm[0].length };
  if (lastCoord) {
    if (sentLeft.slice(lastCoord.end).replace(LEADING_ADVERBIAL_RE, '').trim()) from = lastCoord.end;
    else to = lastCoord.start;
  }
  const own = sentLeft.slice(from, to);
  from += REPORTING_INTRO_RE.exec(own)?.[0].length ?? 0;
  const subjectPart = sentLeft.slice(from, to).replace(LEADING_ADVERBIAL_RE, '').trim();
  const afterSent = text.slice(matchStart - start);
  COORD_CONJ_RE.lastIndex = Math.max(0, cueEnd - matchStart);
  const nextCoord = COORD_CONJ_RE.exec(afterSent);
  return { subjectPart, afterClause: nextCoord ? afterSent.slice(0, nextCoord.index) : afterSent, clauseBefore: sentLeft.slice(0, from).trim().replace(LEADING_ADVERBIAL_RE, '') };
}

function subjectMatchesEntity(subjectPart: string, phrases: readonly string[], requireExplicitMatch: boolean, exactOrgStems: readonly string[] = []): boolean {
  if (!subjectPart) return !requireExplicitMatch;
  if (THIRD_PARTY_SUBJECT_RE.test(subjectPart)) return false;
  const comma = subjectPart.indexOf(',');
  if (comma > 0) {
    const leadBeforeComma = subjectPart.slice(0, comma).trim();
    if (/^\p{Lu}/u.test(leadBeforeComma) && !textHasAnyEntityPhrase(leadBeforeComma, phrases) && !exactOrgStems.includes(leadBeforeComma.toLowerCase())) return false;
  }
  // Strip trailing attribute noun on own-entity possessive (e.g. "Acme's headquarters" -> "Acme")
  const ownerHead = subjectPart.replace(/['’]s\s+[\p{L}\p{N}\s-]+$/u, '').trim();
  if (textHasAnyEntityPhrase(ownerHead, phrases) || exactOrgStems.includes(ownerHead.toLowerCase())) return true;
  if (requireExplicitMatch) return false;
  if (PRONOUN_OR_GENERIC_SUBJECT_RE.test(subjectPart)) return true;
  // If the subject starts with a capitalized name that is not our entity, treat it as a third-party subject.
  if (/^\p{Lu}/u.test(ownerHead)) return false;
  return true;
}

/** True when the clause names a subject other than the entity: something it owns, a thing or person beside it, or whoever "he" or "she" was just said of. */
export function isAboutSomethingElse(fact: string, cue: RegExpExecArray, base: string, phrases: readonly string[], exactOrgStems: readonly string[]): boolean {
  const { subjectPart, afterClause, clauseBefore } = extractClauseParts(fact, cue.index, cue.index + cue[0].length);
  if (base === 'employer' && /^joined/iu.test(cue[0]) && UNSLOTTED_EMPLOYER_NON_ORG_JOIN_RE.test(extractClauseParts(fact, cue.index).afterClause)) return true;
  const named = (text: string) => subjectMatchesEntity(text, phrases, true, exactOrgStems);
  const mentions = phrases.flatMap(p => findPhraseMatches(subjectPart, p.split(/[\s_-]+/).filter(Boolean)));
  const onlyBeside = mentions.length > 0 && !OWN_STAFF_RE.test(subjectPart) && mentions.every(m => OBJECT_OF_PREPOSITION_RE.test(subjectPart.slice(0, m.start)));
  if (base === 'lead') {
    // "Acme now leads the market": the entity, or a thing of its, leads something else; nobody new leads the entity.
    return !textHasAnyEntityPhrase(afterClause, phrases) && !LEAD_PASSIVE_OR_ORG_SUBJECT_RE.test(afterClause) && named(subjectPart) && !onlyBeside && !JOB_TITLE_RE.test(subjectPart);
  }
  if (!subjectMatchesEntity(subjectPart, phrases, false, exactOrgStems)) return true;
  if (base === 'vendor') return false;
  const subject = withoutTrailingAuxiliaries(subjectPart);
  if (onlyBeside && !PRONOUN_OR_GENERIC_SUBJECT_RE.test(withoutTrailingAuxiliaries(subject.slice(subject.lastIndexOf(',') + 1)))) return true;
  const own = OWN_ATTRIBUTE_RE[base];
  const owned = /['’]s\s+([\p{L}\p{N}\s-]+)$/u.exec(subject)?.[1];
  if (own && owned && !own.test(owned)) return true;
  const thing = UNNAMED_THING_RE.exec(subject)?.[1];
  if (own && thing && !mentions.length && !own.test(thing) && !ENTITY_NOUN_RE.test(thing) && !PRONOUN_OR_GENERIC_SUBJECT_RE.test(subject)) return true;
  // "Alice said Bob joined Globex", "Bob said that he joined Globex", "Bob quit and he joined Globex"
  const said = subject.replace(/\btold\s+(?-i:\p{Lu})[\p{L}'’-]*(?:\s+(?-i:\p{Lu})[\p{L}'’-]*)?/iu, 'told').split(REPORTING_VERB_RE);
  const told = said.length > 1 ? said.at(-1)!.replace(/^\s*(?:me|us|him|her|them|(?:the\s+)?user)\s+/iu, '').trim() : '';
  if (/^\p{Lu}/u.test(told) && !named(told) && !/\s(?:he|she|they|it)$/u.test(told)) return true;
  if (told && THIRD_PARTY_SUBJECT_RE.test(told)) return true;
  if (!clauseBefore || !(PRONOUN_START_RE.test(subject) || /^(?:then|later|also|soon)?$/iu.test(subject))) return false;
  const spoken = clauseBefore.split(REPORTING_VERB_RE);
  const speaker = (/\bthat$/iu.test(clauseBefore) ? spoken.at(-2) ?? spoken[0]! : spoken[0]!).replace(/^\s*that\s+/iu, '').trim();
  return THIRD_PARTY_SUBJECT_RE.test(speaker) || (/^\p{Lu}/u.test(speaker) && !GENERIC_ENTITY_START_RE.test(speaker) && !named(speaker) && !phrases.some(p => p.toLowerCase().startsWith(`${speaker.toLowerCase()} `)) && !/^(?:After|Before|Note|Please|Remember|Confirmed|Turns|Everyone|Everybody|HR)\b/u.test(speaker));
}

function unslottedTransitionMatchesSlot(u: UnslottedTransitionRow, stint: readonly SlotRow[]): boolean {
  if (u.attributed_to === 'assistant') return false;
  if (u.kind != null && u.kind !== 'fact' && u.kind !== 'event') return false;
  if (!u.fact || SPECULATIVE_OR_NEGATED_TRANSITION_RE.test(u.fact)) return false;
  const dim = stint[0]!.dimension;
  const base = slotBaseDimension(dim);
  if (u.allowed_dimensions && !u.allowed_dimensions.includes(base)) return false;
  const cueMatch = findUnslottedCueMatch(u.fact, base);
  if (!cueMatch) return false;
  const { phrases, exactOrgStems } = deriveEntitySurfacePhrases(stint[0]!.entity_slug, u.entity_phrases, base);
  const { subjectPart, afterClause } = extractClauseParts(u.fact, cueMatch.index);
  if (base === 'lead') {
    const targetInAfter = textHasAnyEntityPhrase(afterClause, phrases);
    const targetAsSubject = LEAD_PASSIVE_OR_ORG_SUBJECT_RE.test(afterClause) && subjectMatchesEntity(subjectPart, phrases, true, exactOrgStems);
    if (u.cross_entity && !targetInAfter && !targetAsSubject) return false;
    if (!u.cross_entity && !targetInAfter && !targetAsSubject && LEAD_EXPLICIT_OBJECT_RE.test(afterClause)) return false;
  } else if (base === 'vendor') {
    if (!subjectMatchesEntity(subjectPart, phrases, Boolean(u.cross_entity), exactOrgStems)) return false;
  } else {
    if (u.cross_entity) return false;
    if (!subjectMatchesEntity(subjectPart, phrases, false, exactOrgStems)) return false;
  }
  if (SCOPED_SLOT_BASES.has(base)) {
    const colon = dim.indexOf(':');
    const scope = colon >= 0 ? dim.slice(colon + 1) : '';
    if (!unslottedMatchesScope(`${subjectPart} ${afterClause}`, base, scope)) return false;
  }
  if (restatesStintValue(u.fact, stint)) return false;
  // #13161: the checks above find a candidate. What follows only turns candidates down, so no sentence ends a value on its own that the checks above keep.
  const fact = u.fact.replace(/[^\S\n]+/g, ' ');
  return allCues(fact, base).some(cue => sentenceAround(fact, cue.index).text.length <= MAX_SENTENCE_CHARS
    && !isAboutSomethingElse(fact, cue, base, phrases, exactOrgStems) && !cueIsUnrelated(fact, cue, dim, stint));
}

/**
 * Derived ends by fact id. Rows of one (source, entity, dimension) are walked in valid_from order; consecutive rows of
 * one value are one stint (a restatement continues it). A stint ends where the next distinct value starts when that
 * value's first row is on a page one of the stint's rows came from, or its fact matches CHANGE_CUE, and only when it
 * starts later than the stint. When `unslottedTransitions` are provided (active, readable, unslotted conversation facts
 * on the same entity), an earlier non-assistant, non-speculative transition that unambiguously updates the same
 * dimension (and scope, without restating the stint's value) also closes the stint so an older slotted value never
 * spans across an unslotted update. A row with no event date (#10288) has no place in the walk and is skipped. Callers
 * pass only rows the reader may see.
 */
export function deriveSlotEnds(
  rows: readonly SlotRow[],
  unslottedTransitions?: readonly UnslottedTransitionRow[],
): Map<number, Date> {
  const ends = new Map<number, Date>();
  const groups = new Map<string, SlotRow[]>();
  for (const r of rows) {
    if (r.valid_from == null || !isSlotDimension(r.dimension)) continue;
    const key = [r.source_id, r.entity_slug, r.dimension].join('\u0000');
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  const time = (r: { valid_from: Date | string | null }) => new Date(r.valid_from!).getTime();
  const unslottedByEntity = new Map<string, UnslottedTransitionRow[]>();
  if (unslottedTransitions?.length) {
    for (const u of unslottedTransitions) {
      if (u.valid_from == null || u.attributed_to === 'assistant') continue;
      if (u.kind != null && u.kind !== 'fact' && u.kind !== 'event') continue;
      const eKey = [u.source_id, u.entity_slug].join('\u0000');
      const list = unslottedByEntity.get(eKey);
      if (list) list.push(u);
      else unslottedByEntity.set(eKey, [u]);
    }
    for (const list of unslottedByEntity.values()) {
      list.sort((a, b) => time(a) - time(b) || Number(a.id) - Number(b.id));
    }
  }
  for (const group of groups.values()) {
    group.sort((a, b) => time(a) - time(b) || a.value_hash.localeCompare(b.value_hash) || Number(a.id) - Number(b.id));
    const entityKey = [group[0]!.source_id, group[0]!.entity_slug].join('\u0000');
    const entityUnslotted = unslottedByEntity.get(entityKey);
    const stints: SlotRow[][] = [];
    for (const r of group) {
      const last = stints.at(-1);
      if (last && last[0]!.value_hash === r.value_hash) {
        const lastMs = time(last[last.length - 1]!);
        const rMs = time(r);
        const splitByUnslotted = Boolean(entityUnslotted?.some(u => {
          const uMs = time(u);
          return uMs > lastMs && uMs < rMs && unslottedTransitionMatchesSlot(u, last);
        }));
        if (splitByUnslotted) stints.push([r]);
        else last.push(r);
      } else stints.push([r]);
    }
    for (let i = 0; i < stints.length; i++) {
      const stint = stints[i]!;
      const stintLast = time(stint[stint.length - 1]!);
      const stintHasNonAssistant = stint.some(r => r.attributed_to !== 'assistant');
      let endTime: Date | null = null;
      for (let j = i + 1; j < stints.length; j++) {
        const cand = stints[j]!;
        const eligible = stintHasNonAssistant ? cand.filter(r => r.attributed_to !== 'assistant') : cand;
        if (!eligible.length) continue;
        if (cand[0]!.value_hash === stint[0]!.value_hash) break;
        const next = eligible[0]!;
        if (time(next) > stintLast) {
          const samePage = next.source_markdown_slug != null && stint.some(r => r.source_markdown_slug === next.source_markdown_slug);
          if (samePage || CHANGE_CUE.test(next.fact)) {
            endTime = new Date(next.valid_from!);
          }
        }
        break;
      }
      if (entityUnslotted?.length) {
        const endMs = endTime?.getTime() ?? Number.POSITIVE_INFINITY;
        for (const u of entityUnslotted) {
          const uMs = time(u);
          if (uMs <= stintLast) continue;
          if (uMs >= endMs) break;
          if (unslottedTransitionMatchesSlot(u, stint)) {
            endTime = new Date(u.valid_from!);
            break;
          }
        }
      }
      if (endTime) {
        for (const r of stint) ends.set(Number(r.id), endTime);
      }
    }
  }
  return ends;
}
