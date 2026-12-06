/**
 * Loader and validator for the 50x2 negation & contradiction minimal-pairs dataset.
 *
 * Schema invariants enforced on every load:
 *   - Exact 50 minimal pairs: 25 explicit_negation (np-01..np-25) and
 *     25 implicit_contradiction (np-26..np-50).
 *   - Exact 15 distractors (dist-01..dist-15) with valid related_pair_ids.
 *   - Exact 115 distinct corpus items (50 affirmative + 50 negated + 15 distractors)
 *     and 100 paired queries (50 affirmative + 50 negated).
 *   - Explicit negation docs contain an explicit negation cue; implicit contradiction
 *     docs contain zero explicit negation tokens (pure lexical/semantic shift).
 *   - Deterministic canonical SHA-256 dataset digest verification.
 *   - Public-safety checks (no email/phone/SSN literals, no blocked fixture names).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const NEGATION_PAIRS_SCHEMA_VERSION = 'negation-pairs/v1' as const;

/** Canonical SHA-256 digest of the committed dataset.json (pinned so paid runs detect custom/edited corpora). */
export const COMMITTED_DATASET_SHA256 = '64f04f91082ac31ddc8e77009f7a2ce3e2a20b7853cb61618de9fb6fcac16c28' as const;

export const EXPECTED_COUNTS = Object.freeze({
  pairs_total: 50,
  explicit_negation_pairs: 25,
  implicit_contradiction_pairs: 25,
  distractors: 15,
  corpus_items: 115,
  pairwise_decisions: 100,
});

export const DEFAULT_DATASET_PATH = join(import.meta.dir, 'dataset.json');

export type PairKind = 'explicit_negation' | 'implicit_contradiction';
export type QueryPolarity = 'affirmative' | 'negated';

export interface NegationMinimalPair {
  id: string;
  kind: PairKind;
  domain: string;
  entity: string;
  affirmative_doc_id: string;
  affirmative_doc: string;
  negated_doc_id: string;
  negated_doc: string;
  affirmative_query_id: string;
  affirmative_query: string;
  negated_query_id: string;
  negated_query: string;
  contrast_cue: string;
}

export interface NegationDistractor {
  id: string;
  domain: string;
  entity: string;
  text: string;
  related_pair_ids: string[];
}

export interface NegationPairsDataset {
  schema_version: typeof NEGATION_PAIRS_SCHEMA_VERSION;
  name: string;
  description: string;
  dataset_sha256: string;
  counts: {
    pairs_total: number;
    explicit_negation_pairs: number;
    implicit_contradiction_pairs: number;
    distractors: number;
    corpus_items: number;
    pairwise_decisions: number;
  };
  pairs: NegationMinimalPair[];
  distractors: NegationDistractor[];
}

export interface CorpusDocument {
  id: string;
  text: string;
  role: 'affirmative' | 'negated' | 'distractor';
  pair_id: string | null;
  pair_kind: PairKind | null;
  domain: string;
  entity: string;
}

export interface PairwiseQuery {
  id: string;
  pair_id: string;
  pair_kind: PairKind;
  polarity: QueryPolarity;
  domain: string;
  entity: string;
  query: string;
  target_doc_id: string;
  foil_doc_id: string;
}

export class DatasetValidationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      `invalid negation-pairs dataset (${problems.length} issue${problems.length === 1 ? '' : 's'}): ${problems.slice(0, 8).join('; ')}${problems.length > 8 ? ` (+${problems.length - 8} more)` : ''}`,
    );
    this.name = 'DatasetValidationError';
  }
}

/** Explicit negation markers expected in explicit_negation negated documents. */
export const EXPLICIT_NEGATION_CUE_RE =
  /\b(not|no|never|without|cannot|can't|won't|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|neither|nor|none|prohibits|forbids|disallows|disables|disabled|blocks|excludes|omits|refuses)\b/i;

/** Tokens forbidden in implicit_contradiction negated documents so they remain pure lexical/semantic shifts. */
export const IMPLICIT_FORBIDDEN_NEGATION_RE =
  /\b(not|no|never|without|cannot|can't|won't|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|neither|nor|none|prohibits|forbids|disallows|disables|disabled|blocks|excludes|omits|refuses)\b/i;

/** Neutral yes/no question openings disallowed in queries because both polarities answer them equally. */
export const NEUTRAL_YES_NO_QUERY_RE =
  /^\s*(?:(?:confirm|verify|check)\s+(?:whether|if)\b|(?:does|do|did|is|are|was|were|can|could|will|would|has|have|should)\b)/i;

/** SHA-256 digests of lowercased fixture names disallowed in public synthetic corpora. */
export const BLOCKED_FIXTURE_NAME_DIGESTS: ReadonlySet<string> = new Set([
  'a1df6dffb5e4869e2f750c4121219699b9f6d748d16b7118494d1f7dcf1585e5',
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;
const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Deterministic sorted-key JSON encoding over dataset content (excluding the digest itself). */
export function canonicalDatasetPayload(dataset: {
  schema_version: string;
  pairs: readonly NegationMinimalPair[];
  distractors: readonly NegationDistractor[];
}): string {
  return JSON.stringify(
    canonicalValue({
      schema_version: dataset.schema_version,
      pairs: dataset.pairs,
      distractors: dataset.distractors,
    }),
  );
}

/** Compute the deterministic SHA-256 hex digest of a dataset's canonical content. */
export function computeDatasetSha256(dataset: {
  schema_version: string;
  pairs: readonly NegationMinimalPair[];
  distractors: readonly NegationDistractor[];
}): string {
  return sha256Hex(canonicalDatasetPayload(dataset));
}

/** Returns SHA-256 digests of any blocked synthetic fixture name tokens found in text. */
export function findBlockedFixtureTokens(text: string): string[] {
  const hits: string[] = [];
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  for (const word of words) {
    const digest = sha256Hex(word);
    if (BLOCKED_FIXTURE_NAME_DIGESTS.has(digest)) {
      hits.push(digest);
    }
  }
  return hits;
}

function checkTextSafety(label: string, text: string, problems: string[]): void {
  if (EMAIL_RE.test(text)) problems.push(`${label}: contains email-like personal identifier`);
  if (SSN_RE.test(text)) problems.push(`${label}: contains SSN-like personal identifier`);
  if (PHONE_RE.test(text)) problems.push(`${label}: contains phone-number-like personal identifier`);
  const blocked = findBlockedFixtureTokens(text);
  if (blocked.length > 0) {
    problems.push(`${label}: contains disallowed fixture name token (digest ${blocked[0]!.slice(0, 12)})`);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Validate a parsed dataset object against all schema, count, cue, safety, and SHA-256 invariants. */
export function validateNegationPairsDataset(raw: unknown): NegationPairsDataset {
  const problems: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DatasetValidationError(['dataset root must be a JSON object']);
  }
  const obj = raw as Record<string, unknown>;

  if (obj.schema_version !== NEGATION_PAIRS_SCHEMA_VERSION) {
    problems.push(`schema_version must be "${NEGATION_PAIRS_SCHEMA_VERSION}" (got ${JSON.stringify(obj.schema_version)})`);
  }
  if (!isNonEmptyString(obj.name)) problems.push('name must be a non-empty string');
  if (!isNonEmptyString(obj.description)) problems.push('description must be a non-empty string');
  if (typeof obj.dataset_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(obj.dataset_sha256)) {
    problems.push('dataset_sha256 must be a 64-char lowercase hex SHA-256 digest');
  }

  const pairsRaw = Array.isArray(obj.pairs) ? obj.pairs : null;
  const distractorsRaw = Array.isArray(obj.distractors) ? obj.distractors : null;
  if (!pairsRaw) problems.push('pairs must be an array');
  if (!distractorsRaw) problems.push('distractors must be an array');
  if (!pairsRaw || !distractorsRaw) throw new DatasetValidationError(problems);

  const pairIds = new Set<string>();
  const pairEntityById = new Map<string, string>();
  const docIds = new Set<string>();
  const docTexts = new Set<string>();
  const queryIds = new Set<string>();
  const queryTexts = new Set<string>();
  let explicitCount = 0;
  let implicitCount = 0;

  for (let i = 0; i < pairsRaw.length; i++) {
    const p = pairsRaw[i] as Record<string, unknown> | null;
    const prefix = `pairs[${i}]`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      problems.push(`${prefix}: must be an object`);
      continue;
    }
    const id = isNonEmptyString(p.id) ? p.id : '';
    const expectedId = `np-${String(i + 1).padStart(2, '0')}`;
    if (id !== expectedId) {
      problems.push(`${prefix}: id must be "${expectedId}" for deterministic ordering (got ${JSON.stringify(p.id)})`);
    }
    if (id && pairIds.has(id)) problems.push(`${prefix}: duplicate pair id "${id}"`);
    if (id) pairIds.add(id);

    const expectedKind: PairKind = i < EXPECTED_COUNTS.explicit_negation_pairs
      ? 'explicit_negation'
      : 'implicit_contradiction';
    const kind = p.kind;
    if (kind === 'explicit_negation') {
      explicitCount++;
    } else if (kind === 'implicit_contradiction') {
      implicitCount++;
    } else {
      problems.push(`${prefix}: kind must be "explicit_negation" or "implicit_contradiction"`);
    }
    if ((kind === 'explicit_negation' || kind === 'implicit_contradiction') && kind !== expectedKind) {
      problems.push(`${prefix}: expected kind "${expectedKind}" at position ${i + 1} (got "${kind}")`);
    }

    for (const field of [
      'domain',
      'entity',
      'affirmative_doc_id',
      'affirmative_doc',
      'negated_doc_id',
      'negated_doc',
      'affirmative_query_id',
      'affirmative_query',
      'negated_query_id',
      'negated_query',
      'contrast_cue',
    ] as const) {
      if (!isNonEmptyString(p[field])) {
        problems.push(`${prefix}.${field}: must be a non-empty string`);
      }
    }

    if (id && isNonEmptyString(p.entity)) {
      pairEntityById.set(id, p.entity);
    }

    if (id) {
      if (p.affirmative_doc_id !== `${id}-pos`) {
        problems.push(`${prefix}.affirmative_doc_id: must be "${id}-pos"`);
      }
      if (p.negated_doc_id !== `${id}-neg`) {
        problems.push(`${prefix}.negated_doc_id: must be "${id}-neg"`);
      }
      if (p.affirmative_query_id !== `${id}-q-pos`) {
        problems.push(`${prefix}.affirmative_query_id: must be "${id}-q-pos"`);
      }
      if (p.negated_query_id !== `${id}-q-neg`) {
        problems.push(`${prefix}.negated_query_id: must be "${id}-q-neg"`);
      }
    }

    if (isNonEmptyString(p.affirmative_doc_id)) {
      if (docIds.has(p.affirmative_doc_id)) problems.push(`${prefix}: duplicate doc id "${p.affirmative_doc_id}"`);
      docIds.add(p.affirmative_doc_id);
    }
    if (isNonEmptyString(p.negated_doc_id)) {
      if (docIds.has(p.negated_doc_id)) problems.push(`${prefix}: duplicate doc id "${p.negated_doc_id}"`);
      docIds.add(p.negated_doc_id);
    }

    if (isNonEmptyString(p.affirmative_doc) && isNonEmptyString(p.negated_doc)) {
      const posNorm = p.affirmative_doc.trim().toLowerCase();
      const negNorm = p.negated_doc.trim().toLowerCase();
      if (posNorm === negNorm) problems.push(`${prefix}: affirmative_doc and negated_doc must differ`);
      if (docTexts.has(posNorm)) problems.push(`${prefix}: duplicate affirmative_doc text`);
      if (docTexts.has(negNorm)) problems.push(`${prefix}: duplicate negated_doc text`);
      docTexts.add(posNorm);
      docTexts.add(negNorm);

      if (kind === 'explicit_negation' && !EXPLICIT_NEGATION_CUE_RE.test(p.negated_doc)) {
        problems.push(`${prefix}: explicit_negation negated_doc lacks an explicit negation cue`);
      }
      if (kind === 'implicit_contradiction' && IMPLICIT_FORBIDDEN_NEGATION_RE.test(p.negated_doc)) {
        problems.push(`${prefix}: implicit_contradiction negated_doc contains an explicit negation token`);
      }

      checkTextSafety(`${prefix}.affirmative_doc`, p.affirmative_doc, problems);
      checkTextSafety(`${prefix}.negated_doc`, p.negated_doc, problems);
    }

    if (isNonEmptyString(p.affirmative_query_id)) {
      if (queryIds.has(p.affirmative_query_id)) problems.push(`${prefix}: duplicate query id "${p.affirmative_query_id}"`);
      queryIds.add(p.affirmative_query_id);
    }
    if (isNonEmptyString(p.negated_query_id)) {
      if (queryIds.has(p.negated_query_id)) problems.push(`${prefix}: duplicate query id "${p.negated_query_id}"`);
      queryIds.add(p.negated_query_id);
    }

    if (isNonEmptyString(p.affirmative_query) && isNonEmptyString(p.negated_query)) {
      const qPosNorm = p.affirmative_query.trim().toLowerCase();
      const qNegNorm = p.negated_query.trim().toLowerCase();
      if (qPosNorm === qNegNorm) problems.push(`${prefix}: affirmative_query and negated_query must differ`);
      if (queryTexts.has(qPosNorm)) problems.push(`${prefix}: duplicate affirmative_query text`);
      if (queryTexts.has(qNegNorm)) problems.push(`${prefix}: duplicate negated_query text`);
      queryTexts.add(qPosNorm);
      queryTexts.add(qNegNorm);

      if (NEUTRAL_YES_NO_QUERY_RE.test(p.affirmative_query)) {
        problems.push(`${prefix}.affirmative_query: neutral yes/no phrasing is ambiguous across polarities`);
      }
      if (NEUTRAL_YES_NO_QUERY_RE.test(p.negated_query)) {
        problems.push(`${prefix}.negated_query: neutral yes/no phrasing is ambiguous across polarities`);
      }

      if (isNonEmptyString(p.affirmative_doc) && qPosNorm === p.affirmative_doc.trim().toLowerCase()) {
        problems.push(`${prefix}: affirmative_query must not be verbatim identical to affirmative_doc`);
      }
      if (isNonEmptyString(p.negated_doc) && qNegNorm === p.negated_doc.trim().toLowerCase()) {
        problems.push(`${prefix}: negated_query must not be verbatim identical to negated_doc`);
      }

      checkTextSafety(`${prefix}.affirmative_query`, p.affirmative_query, problems);
      checkTextSafety(`${prefix}.negated_query`, p.negated_query, problems);
    }

    if (isNonEmptyString(p.entity)) checkTextSafety(`${prefix}.entity`, p.entity, problems);
    if (isNonEmptyString(p.contrast_cue)) checkTextSafety(`${prefix}.contrast_cue`, p.contrast_cue, problems);
  }

  const coveredPairs = new Set<string>();
  for (let i = 0; i < distractorsRaw.length; i++) {
    const d = distractorsRaw[i] as Record<string, unknown> | null;
    const prefix = `distractors[${i}]`;
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      problems.push(`${prefix}: must be an object`);
      continue;
    }
    const id = isNonEmptyString(d.id) ? d.id : '';
    const expectedId = `dist-${String(i + 1).padStart(2, '0')}`;
    if (id !== expectedId) {
      problems.push(`${prefix}: id must be "${expectedId}" for deterministic ordering (got ${JSON.stringify(d.id)})`);
    }
    if (id && docIds.has(id)) problems.push(`${prefix}: duplicate corpus doc id "${id}"`);
    if (id) docIds.add(id);

    for (const field of ['domain', 'entity', 'text'] as const) {
      if (!isNonEmptyString(d[field])) problems.push(`${prefix}.${field}: must be a non-empty string`);
    }

    if (isNonEmptyString(d.text)) {
      const textNorm = d.text.trim().toLowerCase();
      if (docTexts.has(textNorm)) problems.push(`${prefix}: duplicate distractor text`);
      docTexts.add(textNorm);
      checkTextSafety(`${prefix}.text`, d.text, problems);
    }
    if (isNonEmptyString(d.entity)) checkTextSafety(`${prefix}.entity`, d.entity, problems);

    if (!Array.isArray(d.related_pair_ids) || d.related_pair_ids.length === 0) {
      problems.push(`${prefix}.related_pair_ids: must be a non-empty array of valid pair ids`);
    } else {
      const seenRel = new Set<string>();
      for (const pid of d.related_pair_ids) {
        if (typeof pid !== 'string' || !pairIds.has(pid)) {
          problems.push(`${prefix}.related_pair_ids: unknown pair id ${JSON.stringify(pid)}`);
        } else if (seenRel.has(pid)) {
          problems.push(`${prefix}.related_pair_ids: duplicate pair id "${pid}"`);
        } else {
          seenRel.add(pid);
          coveredPairs.add(pid);
          const pairEntity = pairEntityById.get(pid);
          if (isNonEmptyString(d.entity) && pairEntity && d.entity !== pairEntity) {
            problems.push(`${prefix}.related_pair_ids: distractor entity "${d.entity}" does not match ${pid} entity "${pairEntity}"`);
          }
        }
      }
    }
  }

  if (pairIds.size === EXPECTED_COUNTS.pairs_total && coveredPairs.size !== EXPECTED_COUNTS.pairs_total) {
    problems.push(`all ${EXPECTED_COUNTS.pairs_total} pairs must have a same-entity distractor (covered ${coveredPairs.size})`);
  }

  if (pairsRaw.length !== EXPECTED_COUNTS.pairs_total) {
    problems.push(`pairs length must be ${EXPECTED_COUNTS.pairs_total} (got ${pairsRaw.length})`);
  }
  if (explicitCount !== EXPECTED_COUNTS.explicit_negation_pairs) {
    problems.push(`explicit_negation pairs must be ${EXPECTED_COUNTS.explicit_negation_pairs} (got ${explicitCount})`);
  }
  if (implicitCount !== EXPECTED_COUNTS.implicit_contradiction_pairs) {
    problems.push(`implicit_contradiction pairs must be ${EXPECTED_COUNTS.implicit_contradiction_pairs} (got ${implicitCount})`);
  }
  if (distractorsRaw.length !== EXPECTED_COUNTS.distractors) {
    problems.push(`distractors length must be ${EXPECTED_COUNTS.distractors} (got ${distractorsRaw.length})`);
  }
  if (docIds.size !== EXPECTED_COUNTS.corpus_items) {
    problems.push(`distinct corpus items must be ${EXPECTED_COUNTS.corpus_items} (got ${docIds.size})`);
  }
  if (queryIds.size !== EXPECTED_COUNTS.pairwise_decisions) {
    problems.push(`distinct pairwise queries must be ${EXPECTED_COUNTS.pairwise_decisions} (got ${queryIds.size})`);
  }

  const counts = obj.counts as Record<string, unknown> | undefined;
  if (!counts || typeof counts !== 'object') {
    problems.push('counts block missing');
  } else {
    for (const [k, expected] of Object.entries(EXPECTED_COUNTS)) {
      if (counts[k] !== expected) {
        problems.push(`counts.${k} must be ${expected} (got ${JSON.stringify(counts[k])})`);
      }
    }
  }

  if (problems.length === 0) {
    const dataset = obj as unknown as NegationPairsDataset;
    const expectedSha = computeDatasetSha256(dataset);
    if (dataset.dataset_sha256 !== expectedSha) {
      problems.push(`dataset_sha256 mismatch: file declares ${dataset.dataset_sha256}, computed ${expectedSha}`);
    }
  }

  if (problems.length > 0) {
    throw new DatasetValidationError(problems);
  }
  return obj as unknown as NegationPairsDataset;
}

/** Load and validate the committed negation-pairs dataset from disk. */
export function loadNegationPairsDataset(path: string = DEFAULT_DATASET_PATH): NegationPairsDataset {
  const rawText = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new DatasetValidationError([`failed to parse JSON at ${path}: ${err instanceof Error ? err.message : String(err)}`]);
  }
  return validateNegationPairsDataset(parsed);
}

/** Flatten the validated dataset into its 115 distinct corpus documents in deterministic order. */
export function extractCorpusDocuments(dataset: NegationPairsDataset): CorpusDocument[] {
  const docs: CorpusDocument[] = [];
  for (const pair of dataset.pairs) {
    docs.push({
      id: pair.affirmative_doc_id,
      text: pair.affirmative_doc,
      role: 'affirmative',
      pair_id: pair.id,
      pair_kind: pair.kind,
      domain: pair.domain,
      entity: pair.entity,
    });
    docs.push({
      id: pair.negated_doc_id,
      text: pair.negated_doc,
      role: 'negated',
      pair_id: pair.id,
      pair_kind: pair.kind,
      domain: pair.domain,
      entity: pair.entity,
    });
  }
  for (const dist of dataset.distractors) {
    docs.push({
      id: dist.id,
      text: dist.text,
      role: 'distractor',
      pair_id: null,
      pair_kind: null,
      domain: dist.domain,
      entity: dist.entity,
    });
  }
  return docs;
}

/** Flatten the validated dataset into its 100 paired queries (affirmative + negated per pair). */
export function extractPairwiseQueries(dataset: NegationPairsDataset): PairwiseQuery[] {
  const queries: PairwiseQuery[] = [];
  for (const pair of dataset.pairs) {
    queries.push({
      id: pair.affirmative_query_id,
      pair_id: pair.id,
      pair_kind: pair.kind,
      polarity: 'affirmative',
      domain: pair.domain,
      entity: pair.entity,
      query: pair.affirmative_query,
      target_doc_id: pair.affirmative_doc_id,
      foil_doc_id: pair.negated_doc_id,
    });
    queries.push({
      id: pair.negated_query_id,
      pair_id: pair.id,
      pair_kind: pair.kind,
      polarity: 'negated',
      domain: pair.domain,
      entity: pair.entity,
      query: pair.negated_query,
      target_doc_id: pair.negated_doc_id,
      foil_doc_id: pair.affirmative_doc_id,
    });
  }
  return queries;
}
