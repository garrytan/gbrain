/**
 * S9 `conflict` (hot-memory contradiction): the question, the evidence items
 * and the ONE pair reducer shared by the sweep, calibration and evals.
 *
 * Each swept fact is the request state; each eligible neighbour gets one
 * `choice` question (duplicate | supersede | independent). Per pair,
 * independently: `duplicate` chosen at or above threshold -> duplicate
 * (receipt only); else P(supersede) at or above decide.slots.conflict.
 * proposal_floor -> proposal (a pending supersede in `on` mode only; v1 never
 * supersedes automatically); else independent. Pure: no I/O.
 */
import type { ChoiceAnswer, DecideQuestion, EvidenceItem } from './types.ts';
import { thresholdValue } from './types.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from '../../facts/audit-sources.ts';

export const CONFLICT_OPTIONS: Readonly<Record<'duplicate' | 'supersede' | 'independent', string>> = {
  duplicate: '`fact` and `candidate` state the same claim',
  supersede: '`fact` is a newer or corrected version of the same claim, so `candidate` is no longer true',
  independent: '`fact` and `candidate` can both be true',
};

export const CONFLICT_INSTRUCTIONS = 'How does `fact` relate to `candidate`, an earlier stored fact about the same entity?';

/** Neighbours judged per swept fact, and the cosine floor they must clear. */
export const CONFLICT_NEIGHBOURS = 5;
export const CONFLICT_MIN_COSINE = 0.8;
/** S9-only per-embedding-model cosine band overrides: JSON {"provider:model@dims": {"min": 0..1, "max": (min..1 | null)}}. */
export const S9_CONFLICT_BANDS_KEY = 'decide.slots.conflict.cosine_bands';

export interface S9ConflictBand {
  min: number;
  /** Exclusive upper bound (`similarity < max`), or `null` for unbounded above. */
  max: number | null;
}

export type S9ConflictBandSource = 'override' | 'calibrated' | 'default';

export interface ResolvedS9ConflictBand extends S9ConflictBand {
  key: string;
  source: S9ConflictBandSource;
}

export const DEFAULT_S9_CONFLICT_BAND: Readonly<S9ConflictBand> = {
  min: CONFLICT_MIN_COSINE,
  max: null,
};

/**
 * Live-calibrated S9-only cosine bands keyed by `<provider:model>@<dims>`
 * (gbrain-evals#759, 50x2 explicit + implicit contradiction benchmark:
 * voyage-4@1024 -> 100.0% recall, 87.0% precision, 0.971 F2;
 * text-embedding-3-large@1536 -> 100.0% recall, 95.2% precision, 0.990 F2).
 * Uncalibrated/unknown models and other widths fall back to DEFAULT_S9_CONFLICT_BAND.
 */
export const CALIBRATED_S9_CONFLICT_BANDS: Readonly<Record<string, Readonly<S9ConflictBand>>> = {
  'voyage:voyage-4@1024': { min: 0.7, max: null },
  'openai:text-embedding-3-large@1536': { min: 0.65, max: null },
};

const S9_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  'azure-openai': 'openai',
  voyageai: 'voyage',
};

const S9_ROUTER_PROVIDERS = new Set(['openrouter']);

const S9_BARE_MODEL_PROVIDERS: Readonly<Record<string, string>> = {
  'voyage-4': 'voyage',
  'text-embedding-3-large': 'openai',
};

function canonicalizeS9EmbeddingModel(normalizedModel: string): { transport: string; canonical: string; bare: string | null } {
  // Match gateway parseModelId separator rules: colon wins over slash, slash also separates provider/model.
  const colon = normalizedModel.indexOf(':');
  const sepIdx = colon !== -1 ? colon : normalizedModel.indexOf('/');
  if (sepIdx === -1) {
    const provider = S9_BARE_MODEL_PROVIDERS[normalizedModel];
    return provider
      ? { transport: normalizedModel, canonical: `${provider}:${normalizedModel}`, bare: normalizedModel }
      : { transport: normalizedModel, canonical: normalizedModel, bare: null };
  }
  const provider = normalizedModel.slice(0, sepIdx).trim();
  const rest = normalizedModel.slice(sepIdx + 1).trim();
  if (!provider || !rest) {
    return { transport: normalizedModel, canonical: normalizedModel, bare: null };
  }
  const transport = `${provider}:${rest}`;
  let resolvedProvider = S9_PROVIDER_ALIASES[provider] ?? provider;
  let resolvedModel = rest;
  if (S9_ROUTER_PROVIDERS.has(provider)) {
    const slash = rest.indexOf('/');
    if (slash > 0 && slash < rest.length - 1) {
      const nestedProvider = rest.slice(0, slash);
      const nestedModel = rest.slice(slash + 1);
      const mappedNested = S9_PROVIDER_ALIASES[nestedProvider] ?? nestedProvider;
      if (S9_BARE_MODEL_PROVIDERS[nestedModel] === mappedNested) {
        resolvedProvider = mappedNested;
        resolvedModel = nestedModel;
      }
    }
  }
  const canonical = `${resolvedProvider}:${resolvedModel}`;
  const bare = S9_BARE_MODEL_PROVIDERS[resolvedModel] === resolvedProvider ? resolvedModel : null;
  return { transport, canonical, bare };
}

function isValidBandEntry(entry: unknown): entry is S9ConflictBand {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const { min, max } = entry as { min?: unknown; max?: unknown };
  if (typeof min !== 'number' || !Number.isFinite(min) || min < 0 || min > 1) return false;
  if (max === null || max === undefined) return true;
  return typeof max === 'number' && Number.isFinite(max) && max > min && max <= 1;
}

export function validateS9ConflictBandsValue(raw: string): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return 'must be a JSON object mapping "<model>@<dims>" to { "min": 0..1, "max": (min..1 | null) }'; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'must be a JSON object mapping "<model>@<dims>" to { "min": 0..1, "max": (min..1 | null) }';
  }
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[^\s@]+@[1-9]\d*$/.test(key.trim())) {
      return `has invalid band key '${key}' (expected "<provider:model>@<dims>")`;
    }
    if (!isValidBandEntry(entry)) {
      return `has invalid band for '${key}' (expected { "min": 0..1, "max": null | number in (min, 1] })`;
    }
  }
  return null;
}

export function parseS9ConflictBandOverrides(raw: string | null | undefined): Record<string, S9ConflictBand> {
  const out: Record<string, S9ConflictBand> = {};
  if (!raw?.trim()) return out;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return out; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  for (const [k, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const key = k.trim().toLowerCase();
    if (!/^[^\s@]+@[1-9]\d*$/.test(key) || !isValidBandEntry(entry)) continue;
    const rawMax = (entry as { max?: number | null }).max;
    out[key] = { min: entry.min, max: rawMax === undefined ? null : rawMax };
  }
  return out;
}

export function resolveS9ConflictBand(
  embeddingModel: string | null | undefined,
  dims: number | null | undefined,
  overrides?: Readonly<Record<string, S9ConflictBand>>,
): ResolvedS9ConflictBand {
  const normalizedModel = embeddingModel?.trim().toLowerCase() ?? '';
  if (!normalizedModel || typeof dims !== 'number' || !Number.isInteger(dims) || dims <= 0) {
    return { key: 'unknown', min: DEFAULT_S9_CONFLICT_BAND.min, max: DEFAULT_S9_CONFLICT_BAND.max, source: 'default' };
  }
  const key = `${normalizedModel}@${dims}`;
  const { transport, canonical, bare } = canonicalizeS9EmbeddingModel(normalizedModel);
  const transportKey = `${transport}@${dims}`;
  const canonicalKey = `${canonical}@${dims}`;
  const isCalibrated = Object.hasOwn(CALIBRATED_S9_CONFLICT_BANDS, canonicalKey);
  const bareKey = isCalibrated && bare ? `${bare}@${dims}` : null;
  if (overrides) {
    // Exact-key override always wins; transport-normalized, canonical, and bare fallbacks apply only to
    // calibrated model@dims pairs so uncalibrated models preserve exact-key-only matching.
    const candidates = isCalibrated ? [key, transportKey, canonicalKey, bareKey] : [key];
    for (const candidateKey of candidates) {
      if (candidateKey && Object.hasOwn(overrides, candidateKey)) {
        const ov = overrides[candidateKey]!;
        return { key, min: ov.min, max: ov.max ?? null, source: 'override' };
      }
    }
  }
  if (isCalibrated) {
    const cal = CALIBRATED_S9_CONFLICT_BANDS[canonicalKey]!;
    return { key, min: cal.min, max: cal.max, source: 'calibrated' };
  }
  return { key, min: DEFAULT_S9_CONFLICT_BAND.min, max: DEFAULT_S9_CONFLICT_BAND.max, source: 'default' };
}

export function inS9ConflictBand(similarity: number, band: S9ConflictBand = DEFAULT_S9_CONFLICT_BAND): boolean {
  return similarity >= band.min && (band.max === null || similarity < band.max);
}

/** The watermark only advances past facts created at least this long ago (commit-order lag). */
export const CONFLICT_WATERMARK_LAG_MS = 60_000;
export const DEFAULT_PROPOSAL_FLOOR = 0.5;

export type ConflictOutcome = 'duplicate' | 'proposal' | 'independent';

export interface ConflictFact {
  id: number;
  source_id: string;
  fact: string;
  visibility: 'private' | 'world';
}

export function factEvidence(f: ConflictFact): EvidenceItem {
  return { text: f.fact, class: 'facts', fact_id: f.id, source_id: f.source_id, visibility: f.visibility };
}

/** A fact with the timestamps the sweep orders a pair by. */
export interface DatedConflictFact extends ConflictFact {
  /** Null: the event date is unknown (#10288); ordering then uses created_at. */
  valid_from: Date | string | null;
  created_at: Date | string;
}

const iso = (v: Date | string) => new Date(v).toISOString();

/** The fact's timestamps as evidence with the fact's own provenance (egress judges it exactly like the fact). */
function timeEvidence(f: DatedConflictFact): EvidenceItem {
  return { ...factEvidence(f), text: `valid from ${f.valid_from == null ? 'unknown' : iso(f.valid_from)}; recorded ${iso(f.created_at)}` };
}

/**
 * True when `a` is older than `b`: valid_from (created_at when unknown), then created_at, then id. The sweep presents the newer fact of a pair
 * as `fact`, so a proposal always retires the older one, even when the older fact is the one being swept (a fact
 * that just gained an entity through `gbrain facts relink`).
 */
export function isOlderFact(a: DatedConflictFact, b: DatedConflictFact): boolean {
  const ms = (v: Date | string) => new Date(v).getTime();
  return (ms(a.valid_from ?? a.created_at) - ms(b.valid_from ?? b.created_at) || ms(a.created_at) - ms(b.created_at) || a.id - b.id) < 0;
}

export function conflictState(f: ConflictFact): Record<string, EvidenceItem> {
  return { fact: factEvidence(f) };
}

export function conflictQuestion(id: string, rank: number, candidate: ConflictFact): DecideQuestion {
  return { id, kind: 'choice', rank, instructions: CONFLICT_INSTRUCTIONS, options: { ...CONFLICT_OPTIONS }, inputs: { candidate: factEvidence(candidate) } };
}

/** The state of a pair the sweep reordered by chronology: the newer fact plus its timestamps (`fact_time`). */
export function datedConflictState(f: DatedConflictFact): Record<string, EvidenceItem> {
  return { ...conflictState(f), fact_time: timeEvidence(f) };
}

/** The question of a reordered pair: the older (swept) fact as `candidate` plus its timestamps (`candidate_time`). */
export function datedConflictQuestion(id: string, rank: number, candidate: DatedConflictFact): DecideQuestion {
  const q = conflictQuestion(id, rank, candidate);
  return { ...q, inputs: { ...q.inputs, candidate_time: timeEvidence(candidate) } };
}

/** P(supersede) for the proposal floor: the reported probability, else the confidence when supersede was chosen. */
export function supersedeProbability(answer: ChoiceAnswer): number {
  return answer.probabilities.supersede ?? (answer.choice === 'supersede' ? answer.confidence : 0);
}

/**
 * The pair reducer. `threshold` is the calibrated (or override) duplicate
 * threshold; without one (shadow diagnostics) the chosen label decides.
 */
export function reduceConflict(answer: ChoiceAnswer, policy: { threshold?: number; proposalFloor: number }): ConflictOutcome {
  if (answer.choice === 'duplicate' && thresholdValue(answer) >= (policy.threshold ?? 0)) return 'duplicate';
  if (supersedeProbability(answer) >= policy.proposalFloor) return 'proposal';
  return 'independent';
}

/** Unordered pair identity (pair dedup across and within sweeps). */
export function pairKey(sourceId: string, a: number, b: number): string {
  return `conflict:${sourceId}:${Math.min(a, b)}:${Math.max(a, b)}`;
}

/** Which way a proposal points: the superseding fact is newer (larger id) or older than the one it would expire. */
export function proposalDirection(supersedingId: number, expiredId: number): 'new_supersedes_old' | 'old_supersedes_new' {
  return supersedingId > expiredId ? 'new_supersedes_old' : 'old_supersedes_new';
}

/**
 * The prefix of `facts` (ascending id, all above the watermark) a sweep may
 * process: it stops at the first fact created less than `lagMs` ago, so a
 * lower id that commits late is never skipped by an advanced watermark.
 */
export function sweepWindow<T extends { id: number; created_at: Date | string }>(facts: readonly T[], nowMs: number, lagMs = CONFLICT_WATERMARK_LAG_MS): T[] {
  const out: T[] = [];
  for (const f of facts) {
    if (nowMs - new Date(f.created_at).getTime() < lagMs) break;
    out.push(f);
  }
  return out;
}

/** True when a fact row was extracted by the conversation-facts pipeline (DB-only derived row, not fence-owned). */
export function isConversationDerivedFactSource(source: string | null | undefined): boolean {
  return typeof source === 'string' && source.startsWith(CONVERSATION_FACTS_SOURCE_PREFIX);
}

/** Eligibility beyond the SQL prefilter: the guards decideSingleFact applies, re-checked on the returned rows. */
export function eligibleCandidate(
  fact: { id: number; source_id: string; entity_slug: string | null; visibility: string },
  c: { id: number; source_id: string; entity_slug: string | null; visibility: string; expired_at: Date | string | null; valid_until: Date | string | null; source_markdown_slug: string | null; source?: string | null; similarity: number },
  nowMs: number,
  band: S9ConflictBand = DEFAULT_S9_CONFLICT_BAND,
): boolean {
  return c.id !== fact.id && c.source_id === fact.source_id && c.entity_slug === fact.entity_slug && c.visibility === fact.visibility
    && c.expired_at === null && (c.valid_until === null || new Date(c.valid_until).getTime() > nowMs)
    && (!c.source_markdown_slug || c.source_markdown_slug === fact.entity_slug || isConversationDerivedFactSource(c.source))
    && inS9ConflictBand(c.similarity, band);
}
