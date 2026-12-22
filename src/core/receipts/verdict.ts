/**
 * Pure fail-closed validator and verdict evaluator for gbrain.revision_receipt.v1
 * (contract_revision '1.3'). Zero I/O or engine dependencies.
 */
import {
  REVISION_RECEIPT_CONTRACT_REVISION,
  REVISION_RECEIPT_SCHEMA_VERSION,
  type DerivedViewsCleared,
  type PathAppliedEvidence,
  type ReceiptVerdict,
  type RevisionEffectName,
  type RevisionReceipt,
  type RevisionReceiptPathEntry,
  type RevisionReceiptPathSet,
} from './types.ts';

const EFFECT_NAMES: readonly RevisionEffectName[] = [
  'git',
  'worktree',
  'index',
  'embed',
  'facts_backstop',
  'loops',
];

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

const ISO_8601 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;

function parseIsoMs(v: unknown): number | null {
  if (typeof v !== 'string' || !ISO_8601.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/** Every field of a receipt and what it may hold; `null` is allowed only through `orNull`. */
type Shape = ((v: unknown) => boolean) | { [field: string]: Shape } | [Shape];

const flag = (v: unknown) => typeof v === 'boolean';
const count = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
const time = (v: unknown) => parseIsoMs(v) !== null;
const orNull = (shape: Shape): Shape => (v: unknown) => v === null || shapeViolations(v, shape, '').length === 0;
const oneOf = (...values: string[]) => (v: unknown) => values.includes(v as string);
const text = nonEmptyString;
const hash = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
const FULL_COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/i;

const EFFECT: Shape = { state: oneOf('pending', 'complete', 'failed', 'not_applicable', 'unknown'), applied_version: orNull(text), covered_revision: orNull(text), updated_at: orNull(time), error_code: orNull(text) };
const STAGE = { state: oneOf('applied', 'pending', 'stale', 'failed', 'not_applicable', 'unknown'), applied_version: orNull(text), applied_content_sha256: orNull(text), matched: flag };
const HOLD = { kind: oneOf('held', 'skipped'), reason_code: text, recoverable: flag };
const PATH: Shape = {
  path: (v) => typeof v === 'string',
  page_id: orNull(text),
  bound_revision: orNull(text),
  revision_matched: flag,
  status: oneOf('held', 'skipped', 'absent', 'deleted', 'indexed', 'embedding_pending', 'embedding_complete', 'unknown'),
  content_sha256: orNull(hash),
  replay_eligible: flag,
  reason_code: orNull(text),
  hold_or_skip: orNull(HOLD),
  applied_evidence: orNull({ expected_content_sha256: orNull(hash), index: STAGE, embed: { ...STAGE, model_id: orNull(text) } }),
  deletion_proof: orNull({
    kind: oneOf('tombstone', 'physical_purge', 'never_present'),
    deleted_at_revision: text,
    deleted_at_utc: orNull(time),
    tombstone_id: text,
    purge_receipt_id: orNull(text),
    prior_page_id: orNull(text),
    prior_content_sha256: orNull(hash),
    proof_sha256: hash,
    derived_views_cleared: { chunks: flag, timeline_entries: flag, links_csr: flag, vectors: flag, takes_and_facts: flag, raw_data: flag },
    verified_absent: flag,
  }),
};
const RECEIPT: Shape = {
  schema_version: oneOf(REVISION_RECEIPT_SCHEMA_VERSION),
  contract_revision: oneOf(REVISION_RECEIPT_CONTRACT_REVISION),
  brain_id: text,
  expected_brain_id: orNull(text),
  write_request_id: orNull(text),
  expected_write_request_id: orNull(text),
  source_id: text,
  source_incarnation: text,
  expected_source_incarnation: orNull(text),
  requested_revision: text,
  resolved_revision: orNull(text),
  observed_at_utc: time,
  scope: {
    caller_principals: [text],
    caller_role: oneOf('owner', 'member', 'collaborator', 'world', 'service'),
    grant_epoch: count,
    confidential_opt_in: flag,
    authority_mode: oneOf('read_only', 'mutate'),
    scope_filtered: flag,
  },
  generation: { generation_id: text, generation_seq: count, expected_min_generation_seq: orNull(count), activated_at_utc: time },
  checkpoint_coverage: { head_revision: orNull(text), covered_through_revision: orNull(text), git_published_rev: orNull(text), complete: flag, as_of_utc: time },
  path_set: {
    covers: oneOf('named_paths', 'whole_source'),
    completeness: oneOf('exhaustive', 'sampled', 'unknown'),
    exhaustive: flag,
    requested_count: count,
    returned_count: count,
    omitted_count: count,
    truncated: flag,
    cursor: orNull(text),
  },
  effects: Object.fromEntries(EFFECT_NAMES.map((name) => [name, EFFECT])),
  holds_and_skips: [{ path: text, bound_revision: orNull(text), ...HOLD }],
  degraded: flag,
  paths: [PATH],
};
/** What the producer concluded. It is checked too, but only the evidence decides. */
const CONCLUSION: Shape = { verified_complete: flag, verdict: oneOf('pass', 'incomplete', 'fail_closed') };
const FIELDS = new Set([...Object.keys(RECEIPT), ...Object.keys(CONCLUSION)]);

/** The fields of `value` that are missing, that the contract does not have, or that hold something it does not define. */
function shapeViolations(value: unknown, shape: Shape, at: string, fields: Set<string> = new Set(Object.keys(shape))): string[] {
  if (typeof shape === 'function') return shape(value) ? [] : [`${at || 'receipt'} is missing or holds a value this contract does not define`];
  const list = Array.isArray(shape);
  if (typeof value !== 'object' || value === null || Array.isArray(value) !== list) return [`${at || 'receipt'} must be ${list ? 'a list' : 'an object'}`];
  if (list) return (value as unknown[]).flatMap((item, i) => shapeViolations(item, shape[0], `${at}[${i}]`));
  const added = Object.keys(value).filter((field) => !fields.has(field));
  return [...added.map((field) => `${at ? `${at}.${field}` : field} is not a field of this contract`), ...Object.entries(shape).flatMap(([field, inner]) => shapeViolations(Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined, inner, at ? `${at}.${field}` : field))];
}

/**
 * True iff index evidence proves state='applied', non-null applied_version,
 * non-null expected_content_sha256, matching applied_content_sha256, and matched=true.
 */
export function isIndexEvidenceMatched(evidence: PathAppliedEvidence): boolean {
  return (
    evidence.index.matched === true &&
    evidence.index.state === 'applied' &&
    nonEmptyString(evidence.index.applied_version) &&
    nonEmptyString(evidence.expected_content_sha256) &&
    evidence.index.applied_content_sha256 === evidence.expected_content_sha256
  );
}

/**
 * True iff embed evidence proves state='applied', non-null applied_version,
 * non-null expected_content_sha256, matching applied_content_sha256, and matched=true.
 */
export function isEmbedEvidenceMatched(evidence: PathAppliedEvidence): boolean {
  return (
    evidence.embed.matched === true &&
    evidence.embed.state === 'applied' &&
    nonEmptyString(evidence.embed.applied_version) &&
    nonEmptyString(evidence.expected_content_sha256) &&
    evidence.embed.applied_content_sha256 === evidence.expected_content_sha256
  );
}

/** True iff ALL SIX mandatory derived views are positively verified cleared. */
export function areAllDerivedViewsCleared(cleared: DerivedViewsCleared): boolean {
  return (
    cleared.chunks === true &&
    cleared.timeline_entries === true &&
    cleared.links_csr === true &&
    cleared.vectors === true &&
    cleared.takes_and_facts === true &&
    cleared.raw_data === true
  );
}

function hasAppliedEvidenceIntegrityViolation(entry: RevisionReceiptPathEntry): string | null {
  const ev = entry.applied_evidence;
  if (!ev) return null;
  if (ev.index.matched && !isIndexEvidenceMatched(ev)) {
    return `path '${entry.path}' sets index.matched=true without valid applied state, non-null applied_version, and matching content sha256`;
  }
  if (ev.index.state === 'applied' && !nonEmptyString(ev.index.applied_version)) {
    return `path '${entry.path}' sets index.state='applied' with null/empty applied_version`;
  }
  if (ev.embed.matched && !isEmbedEvidenceMatched(ev)) {
    return `path '${entry.path}' sets embed.matched=true without valid applied state, non-null applied_version, and matching content sha256`;
  }
  if (ev.embed.state === 'applied' && !nonEmptyString(ev.embed.applied_version)) {
    return `path '${entry.path}' sets embed.state='applied' with null/empty applied_version`;
  }
  return null;
}

/**
 * Validate structural & security invariants on a RevisionReceipt.
 * Returns an empty array when valid; non-empty violation strings otherwise.
 */
export function validateRevisionReceiptShape(receipt: Omit<RevisionReceipt, 'verdict' | 'verified_complete'> | RevisionReceipt): string[] {
  const malformed = shapeViolations(receipt, RECEIPT, '', FIELDS);
  return malformed.length > 0 ? malformed : contradictions(receipt);
}

/** What a receipt whose fields are all well formed says that cannot be true. */
function contradictions(receipt: Omit<RevisionReceipt, 'verdict' | 'verified_complete'>): string[] {
  const violations: string[] = [];
  if (receipt.scope.caller_principals.length === 0) {
    violations.push('scope.caller_principals must be a non-empty array');
  }
  if ('allowed_sources' in (receipt.scope as unknown as Record<string, unknown>)) {
    violations.push('scope must not expose allowed_sources');
  }

  if (receipt.scope.scope_filtered) {
    if (receipt.write_request_id !== null) {
      violations.push('unauthorized/scope_filtered response must set write_request_id=null');
    }
    if (receipt.holds_and_skips.length > 0) {
      violations.push('unauthorized/scope_filtered response must set holds_and_skips=[]');
    }
    for (const p of receipt.paths) {
      if (
        p.status !== 'absent' ||
        p.page_id !== null ||
        p.bound_revision !== null ||
        p.revision_matched !== false ||
        p.content_sha256 !== null ||
        p.replay_eligible !== false ||
        p.reason_code !== null ||
        p.hold_or_skip !== null ||
        p.applied_evidence !== null ||
        p.deletion_proof !== null
      ) {
        violations.push(`unauthorized/scope_filtered path '${p.path}' leaked non-absent state or evidence`);
      }
    }
  }

  const earlier: Array<[string, string | null | undefined]> = [
    ['checkpoint_coverage.as_of_utc', receipt.checkpoint_coverage.as_of_utc],
    ['generation.activated_at_utc', receipt.generation.activated_at_utc],
    ...EFFECT_NAMES.map((name): [string, string | null] => [`effects.${name}.updated_at`, receipt.effects[name].updated_at]),
    ...receipt.paths.map((entry): [string, string | null | undefined] => [`deletion_proof.deleted_at_utc on '${entry.path}'`, entry.deletion_proof?.deleted_at_utc]),
  ];
  for (const [field, at] of earlier) {
    if (at && parseIsoMs(receipt.observed_at_utc)! < parseIsoMs(at)!) violations.push(`invalid chronology: observed_at_utc < ${field}`);
  }

  for (const entry of receipt.paths) {
    if (!nonEmptyString(entry.path) && entry.status !== 'absent') violations.push('a path that names nothing can only be absent');
    const evErr = hasAppliedEvidenceIntegrityViolation(entry);
    if (evErr) violations.push(evErr);
  }

  return violations;
}

/**
 * Whether what a receipt says it covers cannot be what its entries list. The only absent entry in a whole source is a
 * committed file without a page; any other is a name somebody asked for. A receipt for named paths names at least one.
 */
function coversContradictsPaths(receipt: Pick<RevisionReceipt, 'path_set' | 'paths'>): boolean {
  return receipt.path_set.covers === 'whole_source'
    ? receipt.paths.some((entry) => entry.status === 'absent' && entry.reason_code !== 'file_not_imported')
    : receipt.paths.length === 0;
}

export interface VerdictEvaluation {
  verdict: ReceiptVerdict;
  verified_complete: boolean;
  reasons: string[];
}

const refused = (reasons: string[]): VerdictEvaluation => ({ verdict: 'fail_closed', verified_complete: false, reasons });

/**
 * What a receipt proves to its reader, under the v1.3 canonical contract. The reader trusts nothing the producer should
 * have checked: a field that is missing, empty or unknown refuses the receipt, and its own verdict can only lower the
 * result. A reader passes the coverage it asked for, and a receipt that speaks for something else is refused.
 */
export function evaluateRevisionReceipt(receipt: RevisionReceipt, askedFor?: RevisionReceiptPathSet['covers']): VerdictEvaluation {
  const conclusion = shapeViolations(receipt, CONCLUSION, '', FIELDS);
  if (conclusion.length > 0) return refused(conclusion.map((v) => `shape_violation: ${v}`));
  const evaluation = judgeEvidence(receipt, askedFor);
  return evaluation.verdict === 'pass' && !(receipt.verdict === 'pass' && receipt.verified_complete) ? refused(['verdict_contradicts_evidence']) : evaluation;
}

/** The verdict that the evidence in a receipt supports, whatever verdict the receipt carries. */
export function judgeEvidence(receipt: Omit<RevisionReceipt, 'verdict' | 'verified_complete'>, askedFor?: RevisionReceiptPathSet['covers']): VerdictEvaluation {
  const failClosedReasons: string[] = [];
  const incompleteReasons: string[] = [];

  const malformed = shapeViolations(receipt, RECEIPT, '', FIELDS);
  if (malformed.length > 0) return refused(malformed.map((v) => `shape_violation: ${v}`));
  for (const v of contradictions(receipt)) {
    failClosedReasons.push(`shape_violation: ${v}`);
  }

  if (askedFor !== undefined && receipt.path_set.covers !== askedFor) {
    failClosedReasons.push('path_set_covers_mismatch');
  }
  if (coversContradictsPaths(receipt)) {
    failClosedReasons.push('path_set_covers_contradicts_paths');
  }
  if (receipt.expected_brain_id !== null && receipt.brain_id !== receipt.expected_brain_id) {
    failClosedReasons.push('brain_id_mismatch');
  }
  if (receipt.expected_write_request_id !== null && receipt.write_request_id !== receipt.expected_write_request_id) {
    failClosedReasons.push('write_request_id_mismatch');
  }
  if (!Number.isSafeInteger(receipt.generation.generation_seq)) {
    failClosedReasons.push('generation_seq_not_exact');
  }
  if (
    receipt.expected_source_incarnation !== null &&
    receipt.source_incarnation !== receipt.expected_source_incarnation
  ) {
    failClosedReasons.push('source_incarnation_mismatch');
  }
  if (
    receipt.generation.expected_min_generation_seq !== null &&
    receipt.generation.generation_seq < receipt.generation.expected_min_generation_seq
  ) {
    failClosedReasons.push('generation_seq_regression');
  }
  if (receipt.resolved_revision === null) {
    failClosedReasons.push('resolved_revision_null');
  }
  if (receipt.scope.scope_filtered) {
    failClosedReasons.push('scope_filtered');
  }
  if (receipt.degraded) {
    failClosedReasons.push('degraded');
  }
  if (
    receipt.path_set.completeness !== 'exhaustive' ||
    receipt.path_set.exhaustive !== true ||
    receipt.path_set.truncated ||
    receipt.path_set.cursor !== null ||
    receipt.path_set.omitted_count > 0 ||
    receipt.path_set.returned_count !== receipt.paths.length ||
    receipt.path_set.returned_count + receipt.path_set.omitted_count !== receipt.path_set.requested_count
  ) {
    failClosedReasons.push('path_set_not_exhaustive');
  }

  for (const effectName of EFFECT_NAMES) {
    const eff = receipt.effects[effectName];
    if (eff.state === 'unknown') {
      failClosedReasons.push(`effect_${effectName}_unknown`);
    } else if (eff.state !== 'complete' && eff.state !== 'not_applicable') {
      incompleteReasons.push(`effect_${effectName}_${eff.state}`);
    } else if (eff.covered_revision !== receipt.resolved_revision || (eff.state === 'complete' && (eff.applied_version === null || eff.updated_at === null))) {
      failClosedReasons.push(`effect_${effectName}_without_proof`);
    } else if (eff.state === 'complete' && eff.error_code !== null) {
      incompleteReasons.push(`effect_${effectName}_reports_error`);
    }
  }

  const live = receipt.paths.filter((entry) => entry.status === 'indexed' || entry.status === 'embedding_complete');
  const notApplicable = (name: RevisionEffectName) => receipt.effects[name].state === 'not_applicable';
  if (
    (notApplicable('git') && receipt.checkpoint_coverage.git_published_rev !== null) ||
    (receipt.effects.git.state === 'complete' && receipt.checkpoint_coverage.git_published_rev === null) ||
    (notApplicable('index') && live.length > 0) ||
    (notApplicable('embed') && live.some((entry) => entry.status === 'embedding_complete'))
  ) {
    failClosedReasons.push('effects_contradict_evidence');
  }
  if (FULL_COMMIT.test(receipt.requested_revision) && receipt.requested_revision !== receipt.resolved_revision) {
    failClosedReasons.push('requested_revision_not_resolved');
  }
  const { complete, head_revision, covered_through_revision } = receipt.checkpoint_coverage;
  if (complete && (head_revision !== receipt.resolved_revision || covered_through_revision !== receipt.resolved_revision)) {
    failClosedReasons.push('checkpoint_coverage_contradicts_revision');
  }

  for (const entry of receipt.paths) {
    if (entry.status === 'unknown') {
      failClosedReasons.push(`path_unknown:${entry.path}`);
      continue;
    }
    if (entry.applied_evidence) {
      if (entry.applied_evidence.index.state === 'unknown' || entry.applied_evidence.embed.state === 'unknown') {
        failClosedReasons.push(`path_applied_evidence_unknown:${entry.path}`);
        continue;
      }
      if (hasAppliedEvidenceIntegrityViolation(entry)) {
        failClosedReasons.push(`path_applied_evidence_invalid:${entry.path}`);
        continue;
      }
    }

    if (entry.status === 'held' || entry.status === 'skipped' || entry.status === 'absent' || entry.status === 'embedding_pending') {
      incompleteReasons.push(`path_${entry.status}:${entry.path}`);
      continue;
    }

    if (entry.revision_matched && entry.bound_revision !== receipt.resolved_revision) {
      failClosedReasons.push(`path_bound_revision_contradicts_receipt:${entry.path}`);
      continue;
    }
    if (entry.applied_evidence && entry.applied_evidence.expected_content_sha256 !== entry.content_sha256) {
      failClosedReasons.push(`path_evidence_for_other_content:${entry.path}`);
      continue;
    }

    if (!entry.revision_matched) {
      incompleteReasons.push(`path_revision_unmatched:${entry.path}`);
      continue;
    }

    if (entry.status === 'indexed') {
      const ev = entry.applied_evidence;
      if (!ev || !isIndexEvidenceMatched(ev) || ev.embed.state !== 'not_applicable') {
        incompleteReasons.push(`path_indexed_missing_evidence_or_embed_required:${entry.path}`);
      }
    } else if (entry.status === 'embedding_complete') {
      const ev = entry.applied_evidence;
      if (!ev || !isIndexEvidenceMatched(ev) || !isEmbedEvidenceMatched(ev) || ev.embed.model_id === null) {
        incompleteReasons.push(`path_embedding_evidence_unmatched:${entry.path}`);
      }
    } else if (entry.status === 'deleted') {
      const proof = entry.deletion_proof;
      if (!proof || proof.verified_absent !== true || !areAllDerivedViewsCleared(proof.derived_views_cleared)) {
        incompleteReasons.push(`path_deletion_proof_incomplete:${entry.path}`);
      }
    } else {
      failClosedReasons.push(`path_status_not_known:${entry.path}`);
    }
    if (entry.hold_or_skip !== null) incompleteReasons.push(`path_held_or_skipped:${entry.path}`);
    if (entry.status !== 'deleted' && (entry.page_id === null || entry.reason_code !== null)) incompleteReasons.push(`path_not_settled:${entry.path}`);
  }

  if (failClosedReasons.length > 0) return refused(failClosedReasons);

  if (receipt.paths.length === 0) {
    incompleteReasons.push('no_paths_listed');
  }
  if (new Set(receipt.paths.map((entry) => entry.path)).size !== receipt.paths.length) {
    incompleteReasons.push('path_listed_twice');
  }

  if (!complete) {
    incompleteReasons.push('checkpoint_coverage_incomplete');
  }
  if (covered_through_revision !== receipt.resolved_revision || head_revision !== receipt.resolved_revision) {
    incompleteReasons.push('checkpoint_coverage_lagging');
  }
  if (receipt.holds_and_skips.length > 0) {
    incompleteReasons.push('holds_or_skips_present');
  }

  if (incompleteReasons.length > 0) {
    return { verdict: 'incomplete', verified_complete: false, reasons: incompleteReasons };
  }

  return { verdict: 'pass', verified_complete: true, reasons: [] };
}

/**
 * Whether a receipt proves its whole source. A pass alone does not: one for named paths is just as exhaustive, and speaks
 * for those paths only. A copy that lost `path_set.covers` on the way proves nothing.
 */
export function provesWholeSource(receipt: RevisionReceipt): boolean {
  return evaluateRevisionReceipt(receipt, 'whole_source').verified_complete;
}
