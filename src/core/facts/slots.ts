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
  if (!cleaned) return '';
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
}

/**
 * Derived ends by fact id. Rows of one (source, entity, dimension) are walked in valid_from order; consecutive rows of
 * one value are one stint (a restatement continues it). A stint ends where the next distinct value starts when that
 * value's first row is on a page one of the stint's rows came from, or its fact matches CHANGE_CUE, and only when it
 * starts later than the stint. A row with no event date (#10288) has no place in the walk and is skipped. Callers pass
 * only rows the reader may see.
 */
export function deriveSlotEnds(rows: readonly SlotRow[]): Map<number, Date> {
  const ends = new Map<number, Date>();
  const groups = new Map<string, SlotRow[]>();
  for (const r of rows) {
    if (r.valid_from == null || !isSlotDimension(r.dimension)) continue;
    const key = [r.source_id, r.entity_slug, r.dimension].join('\u0000');
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  const time = (r: SlotRow) => new Date(r.valid_from!).getTime();
  for (const group of groups.values()) {
    group.sort((a, b) => time(a) - time(b) || a.value_hash.localeCompare(b.value_hash) || Number(a.id) - Number(b.id));
    const stints: SlotRow[][] = [];
    for (const r of group) {
      const last = stints.at(-1);
      if (last && last[0]!.value_hash === r.value_hash) last.push(r);
      else stints.push([r]);
    }
    for (let i = 0; i + 1 < stints.length; i++) {
      const stint = stints[i]!;
      const next = stints[i + 1]![0]!;
      if (time(next) <= time(stint[0]!)) continue;
      const samePage = next.source_markdown_slug != null && stint.some(r => r.source_markdown_slug === next.source_markdown_slug);
      if (!samePage && !CHANGE_CUE.test(next.fact)) continue;
      for (const r of stint) ends.set(Number(r.id), new Date(next.valid_from!));
    }
  }
  return ends;
}
