import type { EpisodeEvent, EpisodeKind, EpisodeScope, EpisodeStatus } from './types.ts';
import { opaqueId } from './identity.ts';
import {
  EpisodeReportError,
  type EpisodeReportErrorCode,
  type ParsedJUnitCase,
  parseBunJUnitXml,
} from './report-xml.ts';

export { EpisodeReportError, type EpisodeReportErrorCode };

export type EpisodeReportThresholdOp = 'lt' | 'lte' | 'gt' | 'gte' | 'eq';
export type EpisodeReportRecipeOutcome = 'passed' | 'failed' | 'discarded' | 'abandoned' | 'unknown';
export type EpisodeReportVerdict = 'supports' | 'contradicts' | 'unknown';

export interface EpisodeReportManifest {
  release_order: number;
  producer_stream: string;
  producer?: string;
  scope?: Partial<EpisodeScope>;
  run_id: string;
  parent_run_id?: string | null;
  session_id: string;
  worker_id: string;
  attempt: number;
  variant: string;
  commit: string;
  before_commit?: string;
  after_commit?: string;
  predecessor_event_id?: string | null;
  retry_of?: string;
  pipeline?: string;
  occurred_at?: string | null;
  seq_start?: number;
  pr_number?: number;
  artifact_ref?: string;
  artifact_hash?: string;
  model?: string;
  runtime?: string;
  revision?: string;
  task_id?: string;
  turn_id?: string;
  call_id?: string;
  step_id?: string;
  strict_dictionary?: boolean;
}

export interface EpisodeReportThreshold {
  op: EpisodeReportThresholdOp;
  value: number;
  unit: string;
}

export interface EpisodeReportRecipe {
  experiment_id: string;
  objective?: string;
  hypothesis: string;
  alternative?: string;
  setup?: string;
  control: string;
  variable?: string;
  measurement: number;
  unit: string;
  threshold?: EpisodeReportThreshold;
  outcome?: EpisodeReportRecipeOutcome;
  reason?: string | null;
  provenance?: 'observed' | 'agent_reported';
  cited_test_ids?: string[];
  applicability?: string;
  valid_until?: string;
}

export interface EpisodeReportCorrection {
  target_id: string;
  reason?: string | null;
  applicability?: string;
  valid_until?: string;
  cited_test_ids?: string[];
}

export interface EpisodeReportVerification {
  target_id: string;
  verdict?: EpisodeReportVerdict;
  applicability?: string;
  valid_until?: string;
  cited_test_ids?: string[];
}

export interface EpisodeReportSkill {
  skill_id: string;
  revision: string;
  stage: 'suggested' | 'read' | 'applied';
  step_id?: string;
}

export interface EpisodeReportJob {
  schema_version: 'engineering-report-job/v1';
  manifest: EpisodeReportManifest;
  test_map?: Record<string, string>;
  recipe?: EpisodeReportRecipe;
  correction?: EpisodeReportCorrection;
  verification?: EpisodeReportVerification;
  skill?: EpisodeReportSkill;
}

const MAX_JOB_BYTES = 64 * 1024;
const MAX_JOB_DEPTH = 8;
const MAX_NORMALIZED_EVENT_BYTES = 4096;
const MAX_LINKS = 32;
const RELEASE_SEQ_STRIDE = 100_000;
const MAX_TEST_MAP_ENTRIES = 4096;
const MAX_TEST_MAP_KEY_LEN = 512;

const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

const TOP_KEYS = new Set([
  'schema_version',
  'manifest',
  'test_map',
  'recipe',
  'correction',
  'verification',
  'skill',
]);

const MANIFEST_KEYS = new Set([
  'release_order',
  'producer_stream',
  'producer',
  'scope',
  'run_id',
  'parent_run_id',
  'session_id',
  'worker_id',
  'attempt',
  'variant',
  'commit',
  'before_commit',
  'after_commit',
  'predecessor_event_id',
  'retry_of',
  'pipeline',
  'occurred_at',
  'seq_start',
  'pr_number',
  'artifact_ref',
  'artifact_hash',
  'model',
  'runtime',
  'revision',
  'task_id',
  'turn_id',
  'call_id',
  'step_id',
  'strict_dictionary',
]);

const SCOPE_KEYS = new Set(['source_id', 'tenant', 'project', 'room']);

const RECIPE_KEYS = new Set([
  'experiment_id',
  'objective',
  'hypothesis',
  'alternative',
  'setup',
  'control',
  'variable',
  'measurement',
  'unit',
  'threshold',
  'outcome',
  'reason',
  'provenance',
  'cited_test_ids',
  'applicability',
  'valid_until',
]);

const THRESHOLD_KEYS = new Set(['op', 'value', 'unit']);
const CORRECTION_KEYS = new Set(['target_id', 'reason', 'applicability', 'valid_until', 'cited_test_ids']);
const VERIFICATION_KEYS = new Set(['target_id', 'verdict', 'applicability', 'valid_until', 'cited_test_ids']);
const SKILL_KEYS = new Set(['skill_id', 'revision', 'stage', 'step_id']);

const THRESHOLD_OPS = new Set<EpisodeReportThresholdOp>(['lt', 'lte', 'gt', 'gte', 'eq']);
const RECIPE_OUTCOMES = new Set<EpisodeReportRecipeOutcome>(['passed', 'failed', 'discarded', 'abandoned', 'unknown']);
const VERDICTS = new Set<EpisodeReportVerdict>(['supports', 'contradicts', 'unknown']);
const SKILL_STAGES = new Set<'suggested' | 'read' | 'applied'>(['suggested', 'read', 'applied']);

interface ValidatedManifest {
  release_order: number;
  producer_stream: string;
  producer: string;
  run_id: string;
  parent_run_id: string | null | undefined;
  session_id: string;
  worker_id: string;
  attempt: number;
  variant: string;
  commit: string;
  before_commit?: string;
  predecessor_event_id: string | null | undefined;
  retry_of?: string;
  pipeline?: string;
  occurred_at: string | null;
  seq_start?: number;
  pr_number?: number;
  artifact_ref?: string;
  artifact_hash?: string;
  model?: string;
  runtime?: string;
  revision?: string;
  task_id?: string;
  turn_id?: string;
  call_id?: string;
  step_id?: string;
  strict_dictionary: boolean;
}

interface ValidatedJob {
  manifest: ValidatedManifest;
  testMap: Map<string, string>;
  recipe?: EpisodeReportRecipe;
  correction?: EpisodeReportCorrection;
  verification?: EpisodeReportVerification;
  skill?: EpisodeReportSkill;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !allowed.has(key)) {
      throw new EpisodeReportError('invalid_job', `unexpected key in ${label}`);
    }
  }
}

function assertDepthAndShape(value: unknown, depth: number, seen: Set<unknown>): void {
  if (depth > MAX_JOB_DEPTH) {
    throw new EpisodeReportError('invalid_job', 'job payload exceeds maximum nesting depth');
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) {
    throw new EpisodeReportError('invalid_job', 'job payload contains circular reference');
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertDepthAndShape(item, depth + 1, seen);
  } else {
    if (!isPlainRecord(value)) {
      throw new EpisodeReportError('invalid_job', 'job payload contains non-plain object');
    }
    for (const v of Object.values(value)) assertDepthAndShape(v, depth + 1, seen);
  }
  seen.delete(value);
}

function isSafeToken(value: unknown): value is string {
  return typeof value === 'string' && SAFE_TOKEN_RE.test(value);
}

function requireSafeHandle(value: unknown, field: string): string {
  if (!isSafeToken(value)) {
    throw new EpisodeReportError('invalid_job', `invalid safe handle for ${field}`);
  }
  return value;
}

function optionalSafeHandle(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireSafeHandle(value, field);
}

function optionalNullableHandle(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return requireSafeHandle(value, field);
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new EpisodeReportError('invalid_job', `${field} must be a positive safe integer`);
  }
  return value;
}

function requireDictToken(value: unknown, field: string, dict: ReadonlySet<string>): string {
  if (!isSafeToken(value)) {
    throw new EpisodeReportError('invalid_job', `invalid token format for ${field}`);
  }
  if (!dict.has(value)) {
    throw new EpisodeReportError('unmapped_token', `${field} is not present in project dictionary`);
  }
  return value;
}

function optionalDictToken(value: unknown, field: string, dict: ReadonlySet<string>): string | undefined {
  if (value === undefined || value === null) return undefined;
  return requireDictToken(value, field, dict);
}

function requireCommitSha(value: unknown, field: string): string {
  if (typeof value !== 'string' || !COMMIT_SHA_RE.test(value)) {
    throw new EpisodeReportError('invalid_job', `${field} must be a 40-character lowercase hex commit SHA`);
  }
  return value;
}

function requireSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
    throw new EpisodeReportError('invalid_job', `${field} must be a 64-character lowercase hex SHA-256 digest`);
  }
  return value;
}

function validateUtcIso(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new EpisodeReportError('invalid_job', `${field} must be a UTC ISO-8601 timestamp`);
  }
  const match = UTC_ISO_RE.exec(value);
  if (!match) {
    throw new EpisodeReportError('invalid_job', `${field} must be a UTC ISO-8601 timestamp ending in Z`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day ||
    dt.getUTCHours() !== hour ||
    dt.getUTCMinutes() !== minute ||
    dt.getUTCSeconds() !== second
  ) {
    throw new EpisodeReportError('invalid_job', `${field} is not a valid UTC calendar timestamp`);
  }
  return value;
}

function validateScope(scope: EpisodeScope): EpisodeScope {
  if (!isPlainRecord(scope)) {
    throw new EpisodeReportError('invalid_scope', 'scope must be an object');
  }
  const fields: Array<keyof EpisodeScope> = ['source_id', 'tenant', 'project', 'room'];
  for (const field of fields) {
    if (!isSafeToken(scope[field])) {
      throw new EpisodeReportError('invalid_scope', `invalid scope field: ${field}`);
    }
  }
  return {
    source_id: scope.source_id,
    tenant: scope.tenant,
    project: scope.project,
    room: scope.room,
  };
}

function validateDictionary(dictionary: string[]): Set<string> {
  if (!Array.isArray(dictionary)) {
    throw new EpisodeReportError('invalid_dictionary', 'dictionary must be an array of safe tokens');
  }
  const set = new Set<string>();
  for (let i = 0; i < dictionary.length; i++) {
    const entry = dictionary[i];
    if (!isSafeToken(entry)) {
      throw new EpisodeReportError('invalid_dictionary', `invalid dictionary token at index ${i}`);
    }
    set.add(entry);
  }
  return set;
}

function validateCitedTestIds(raw: unknown, field: string, dict: ReadonlySet<string>): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LINKS) {
    throw new EpisodeReportError('invalid_job', `${field} must be a non-empty array of at most ${MAX_LINKS} tokens`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const tok = requireDictToken(raw[i], `${field}[${i}]`, dict);
    if (!seen.has(tok)) {
      seen.add(tok);
      result.push(tok);
    }
  }
  return result;
}

function validateManifest(raw: unknown, scope: EpisodeScope, dict: ReadonlySet<string>): ValidatedManifest {
  if (!isPlainRecord(raw)) {
    throw new EpisodeReportError('invalid_job', 'job.manifest must be an object');
  }
  assertAllowedKeys(raw, MANIFEST_KEYS, 'job.manifest');

  if (raw.scope !== undefined) {
    if (!isPlainRecord(raw.scope)) {
      throw new EpisodeReportError('invalid_job', 'job.manifest.scope must be an object');
    }
    assertAllowedKeys(raw.scope, SCOPE_KEYS, 'job.manifest.scope');
    for (const key of ['source_id', 'tenant', 'project', 'room'] as const) {
      if (raw.scope[key] !== undefined && raw.scope[key] !== scope[key]) {
        throw new EpisodeReportError('scope_mismatch', `job.manifest.scope.${key} does not match target scope`);
      }
    }
  }

  const commit = requireCommitSha(raw.commit, 'manifest.commit');
  const beforeCommit =
    raw.before_commit === undefined ? undefined : requireCommitSha(raw.before_commit, 'manifest.before_commit');
  if (raw.after_commit !== undefined) {
    const afterCommit = requireCommitSha(raw.after_commit, 'manifest.after_commit');
    if (afterCommit !== commit) {
      throw new EpisodeReportError('invalid_job', 'manifest.after_commit must match manifest.commit when both are set');
    }
  }

  const occurredAt =
    raw.occurred_at === undefined || raw.occurred_at === null
      ? null
      : validateUtcIso(raw.occurred_at, 'manifest.occurred_at');

  const strictDictionary = raw.strict_dictionary === undefined ? false : raw.strict_dictionary;
  if (typeof strictDictionary !== 'boolean') {
    throw new EpisodeReportError('invalid_job', 'manifest.strict_dictionary must be a boolean');
  }

  return {
    release_order: requirePositiveInt(raw.release_order, 'manifest.release_order'),
    producer_stream: requireSafeHandle(raw.producer_stream, 'manifest.producer_stream'),
    producer: raw.producer === undefined ? 'junit' : requireSafeHandle(raw.producer, 'manifest.producer'),
    run_id: requireSafeHandle(raw.run_id, 'manifest.run_id'),
    parent_run_id: optionalNullableHandle(raw.parent_run_id, 'manifest.parent_run_id'),
    session_id: requireSafeHandle(raw.session_id, 'manifest.session_id'),
    worker_id: requireSafeHandle(raw.worker_id, 'manifest.worker_id'),
    attempt: requirePositiveInt(raw.attempt, 'manifest.attempt'),
    variant: requireDictToken(raw.variant, 'manifest.variant', dict),
    commit,
    before_commit: beforeCommit,
    predecessor_event_id: optionalNullableHandle(raw.predecessor_event_id, 'manifest.predecessor_event_id'),
    retry_of: optionalSafeHandle(raw.retry_of, 'manifest.retry_of'),
    pipeline: optionalDictToken(raw.pipeline, 'manifest.pipeline', dict),
    occurred_at: occurredAt,
    seq_start: raw.seq_start === undefined ? undefined : requirePositiveInt(raw.seq_start, 'manifest.seq_start'),
    pr_number: raw.pr_number === undefined ? undefined : requirePositiveInt(raw.pr_number, 'manifest.pr_number'),
    artifact_ref: optionalSafeHandle(raw.artifact_ref, 'manifest.artifact_ref'),
    artifact_hash:
      raw.artifact_hash === undefined ? undefined : requireSha256(raw.artifact_hash, 'manifest.artifact_hash'),
    model: optionalDictToken(raw.model, 'manifest.model', dict),
    runtime: optionalDictToken(raw.runtime, 'manifest.runtime', dict),
    revision: optionalSafeHandle(raw.revision, 'manifest.revision'),
    task_id: optionalSafeHandle(raw.task_id, 'manifest.task_id'),
    turn_id: optionalSafeHandle(raw.turn_id, 'manifest.turn_id'),
    call_id: optionalSafeHandle(raw.call_id, 'manifest.call_id'),
    step_id: optionalSafeHandle(raw.step_id, 'manifest.step_id'),
    strict_dictionary: strictDictionary,
  };
}

function validateTestMap(raw: unknown, dict: ReadonlySet<string>): Map<string, string> {
  const map = new Map<string, string>();
  if (raw === undefined) return map;
  if (!isPlainRecord(raw)) {
    throw new EpisodeReportError('invalid_job', 'job.test_map must be a plain object');
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_TEST_MAP_ENTRIES) {
    throw new EpisodeReportError('invalid_job', 'job.test_map exceeds maximum allowed entries');
  }
  for (let i = 0; i < entries.length; i++) {
    const [key, val] = entries[i]!;
    if (key.length === 0 || key.length > MAX_TEST_MAP_KEY_LEN) {
      throw new EpisodeReportError('invalid_job', `job.test_map key length invalid at index ${i}`);
    }
    const mapped = requireDictToken(val, `job.test_map[${i}]`, dict);
    map.set(key, mapped);
  }
  return map;
}

function validateRecipe(raw: unknown, dict: ReadonlySet<string>): EpisodeReportRecipe | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new EpisodeReportError('invalid_job', 'job.recipe must be an object');
  }
  assertAllowedKeys(raw, RECIPE_KEYS, 'job.recipe');

  if (typeof raw.measurement !== 'number' || !Number.isFinite(raw.measurement)) {
    throw new EpisodeReportError('invalid_job', 'job.recipe.measurement must be a finite number');
  }
  const unit = requireDictToken(raw.unit, 'recipe.unit', dict);

  let threshold: EpisodeReportThreshold | undefined;
  if (raw.threshold !== undefined) {
    if (!isPlainRecord(raw.threshold)) {
      throw new EpisodeReportError('invalid_job', 'job.recipe.threshold must be an object');
    }
    assertAllowedKeys(raw.threshold, THRESHOLD_KEYS, 'job.recipe.threshold');
    const op = raw.threshold.op;
    if (typeof op !== 'string' || !THRESHOLD_OPS.has(op as EpisodeReportThresholdOp)) {
      throw new EpisodeReportError('invalid_job', 'job.recipe.threshold.op must be lt, lte, gt, gte, or eq');
    }
    if (typeof raw.threshold.value !== 'number' || !Number.isFinite(raw.threshold.value)) {
      throw new EpisodeReportError('invalid_job', 'job.recipe.threshold.value must be a finite number');
    }
    const thresholdUnit = requireDictToken(raw.threshold.unit, 'recipe.threshold.unit', dict);
    if (thresholdUnit !== unit) {
      throw new EpisodeReportError(
        'unit_mismatch',
        'job.recipe.threshold.unit must exactly match job.recipe.unit (no unit conversion)',
      );
    }
    threshold = {
      op: op as EpisodeReportThresholdOp,
      value: raw.threshold.value === 0 ? 0 : raw.threshold.value,
      unit: thresholdUnit,
    };
  }

  let outcome: EpisodeReportRecipeOutcome | undefined;
  if (raw.outcome !== undefined) {
    if (typeof raw.outcome !== 'string' || !RECIPE_OUTCOMES.has(raw.outcome as EpisodeReportRecipeOutcome)) {
      throw new EpisodeReportError('invalid_job', 'job.recipe.outcome has unsupported value');
    }
    outcome = raw.outcome as EpisodeReportRecipeOutcome;
  }

  let provenance: 'observed' | 'agent_reported' | undefined;
  if (raw.provenance !== undefined) {
    if (raw.provenance !== 'observed' && raw.provenance !== 'agent_reported') {
      throw new EpisodeReportError('invalid_job', 'job.recipe.provenance must be observed or agent_reported');
    }
    provenance = raw.provenance;
  }

  return {
    experiment_id: requireSafeHandle(raw.experiment_id, 'recipe.experiment_id'),
    objective: optionalDictToken(raw.objective, 'recipe.objective', dict),
    hypothesis: requireDictToken(raw.hypothesis, 'recipe.hypothesis', dict),
    alternative: optionalDictToken(raw.alternative, 'recipe.alternative', dict),
    setup: optionalDictToken(raw.setup, 'recipe.setup', dict),
    control: requireDictToken(raw.control, 'recipe.control', dict),
    variable: optionalDictToken(raw.variable, 'recipe.variable', dict),
    measurement: raw.measurement === 0 ? 0 : raw.measurement,
    unit,
    threshold,
    outcome,
    reason: raw.reason === undefined || raw.reason === null ? undefined : requireDictToken(raw.reason, 'recipe.reason', dict),
    provenance,
    cited_test_ids: validateCitedTestIds(raw.cited_test_ids, 'recipe.cited_test_ids', dict),
    applicability: optionalDictToken(raw.applicability, 'recipe.applicability', dict),
    valid_until: raw.valid_until === undefined ? undefined : validateUtcIso(raw.valid_until, 'recipe.valid_until'),
  };
}

function validateCorrection(raw: unknown, dict: ReadonlySet<string>): EpisodeReportCorrection | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new EpisodeReportError('invalid_job', 'job.correction must be an object');
  }
  assertAllowedKeys(raw, CORRECTION_KEYS, 'job.correction');
  return {
    target_id: requireSafeHandle(raw.target_id, 'correction.target_id'),
    reason:
      raw.reason === undefined || raw.reason === null ? undefined : requireDictToken(raw.reason, 'correction.reason', dict),
    applicability: optionalDictToken(raw.applicability, 'correction.applicability', dict),
    valid_until: raw.valid_until === undefined ? undefined : validateUtcIso(raw.valid_until, 'correction.valid_until'),
    cited_test_ids: validateCitedTestIds(raw.cited_test_ids, 'correction.cited_test_ids', dict),
  };
}

function validateVerification(raw: unknown, dict: ReadonlySet<string>): EpisodeReportVerification | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new EpisodeReportError('invalid_job', 'job.verification must be an object');
  }
  assertAllowedKeys(raw, VERIFICATION_KEYS, 'job.verification');
  let verdict: EpisodeReportVerdict | undefined;
  if (raw.verdict !== undefined) {
    if (typeof raw.verdict !== 'string' || !VERDICTS.has(raw.verdict as EpisodeReportVerdict)) {
      throw new EpisodeReportError('invalid_job', 'job.verification.verdict must be supports, contradicts, or unknown');
    }
    verdict = raw.verdict as EpisodeReportVerdict;
  }
  return {
    target_id: requireSafeHandle(raw.target_id, 'verification.target_id'),
    verdict,
    applicability: optionalDictToken(raw.applicability, 'verification.applicability', dict),
    valid_until: raw.valid_until === undefined ? undefined : validateUtcIso(raw.valid_until, 'verification.valid_until'),
    cited_test_ids: validateCitedTestIds(raw.cited_test_ids, 'verification.cited_test_ids', dict),
  };
}

function validateSkill(raw: unknown, dict: ReadonlySet<string>): EpisodeReportSkill | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new EpisodeReportError('invalid_job', 'job.skill must be an object');
  }
  assertAllowedKeys(raw, SKILL_KEYS, 'job.skill');
  const stage = raw.stage;
  if (typeof stage !== 'string' || !SKILL_STAGES.has(stage as 'suggested' | 'read' | 'applied')) {
    throw new EpisodeReportError('invalid_job', 'job.skill.stage must be suggested, read, or applied');
  }
  const stepId = optionalSafeHandle(raw.step_id, 'skill.step_id');
  if (stage === 'applied' && !stepId) {
    throw new EpisodeReportError('invalid_job', 'job.skill with stage applied requires an explicit step_id');
  }
  return {
    skill_id: requireDictToken(raw.skill_id, 'skill.skill_id', dict),
    revision: requireSafeHandle(raw.revision, 'skill.revision'),
    stage: stage as 'suggested' | 'read' | 'applied',
    step_id: stepId,
  };
}

function validateJob(job: unknown, scope: EpisodeScope, dict: ReadonlySet<string>): ValidatedJob {
  if (!isPlainRecord(job)) {
    throw new EpisodeReportError('invalid_job', 'job must be a plain object');
  }
  assertDepthAndShape(job, 0, new Set());
  let serializedBytes: number;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(job), 'utf8');
  } catch {
    throw new EpisodeReportError('invalid_job', 'job payload is not serializable JSON');
  }
  if (serializedBytes > MAX_JOB_BYTES) {
    throw new EpisodeReportError('invalid_job', 'job payload exceeds 64 KiB limit');
  }
  assertAllowedKeys(job, TOP_KEYS, 'job');
  if (job.schema_version !== 'engineering-report-job/v1') {
    throw new EpisodeReportError('invalid_job', 'job.schema_version must be engineering-report-job/v1');
  }

  return {
    manifest: validateManifest(job.manifest, scope, dict),
    testMap: validateTestMap(job.test_map, dict),
    recipe: validateRecipe(job.recipe, dict),
    correction: validateCorrection(job.correction, dict),
    verification: validateVerification(job.verification, dict),
    skill: validateSkill(job.skill, dict),
  };
}

function resolveTestId(
  parsed: ParsedJUnitCase,
  testMap: ReadonlyMap<string, string>,
  dict: ReadonlySet<string>,
  strict: boolean,
): string | undefined {
  const candidates: string[] = [];
  if (parsed.describeNames.length > 0) {
    candidates.push(`${parsed.describeNames.join(' > ')} > ${parsed.name}`);
  }
  if (parsed.fileSuiteName) {
    candidates.push(`${parsed.fileSuiteName} > ${parsed.name}`);
  }
  if (parsed.classname.length > 0) {
    const byClass = `${parsed.classname} > ${parsed.name}`;
    if (!candidates.includes(byClass)) candidates.push(byClass);
  }
  candidates.push(parsed.name);

  for (const key of candidates) {
    const mapped = testMap.get(key);
    if (mapped !== undefined) return mapped;
  }

  if (isSafeToken(parsed.name) && dict.has(parsed.name)) {
    return parsed.name;
  }

  if (strict) {
    throw new EpisodeReportError('unmapped_token', `unmapped JUnit testcase at index ${parsed.index}`);
  }
  return undefined;
}

function makeEventId(
  scope: EpisodeScope,
  manifest: ValidatedManifest,
  kind: EpisodeKind,
  suffix: string,
): string {
  const nativeId = `junit:${manifest.run_id}:${manifest.attempt}:${manifest.release_order}:${manifest.variant}:${manifest.commit}:${suffix}`;
  return opaqueId('event', scope.source_id, scope.tenant, scope.project, scope.room, manifest.producer, nativeId, kind);
}

function commonFields(
  scope: EpisodeScope,
  manifest: ValidatedManifest,
  kind: EpisodeKind,
  status: EpisodeStatus,
  provenance: 'observed' | 'agent_reported' | 'derived',
  seq: number,
  suffix: string,
): EpisodeEvent {
  const ev: EpisodeEvent = {
    schema_version: 'engineering-event/v1',
    source_id: scope.source_id,
    tenant: scope.tenant,
    project: scope.project,
    room: scope.room,
    event_id: makeEventId(scope, manifest, kind, suffix),
    producer_stream: manifest.producer_stream,
    seq,
    occurred_at: manifest.occurred_at,
    kind,
    status,
    provenance,
    run_id: manifest.run_id,
    session_id: manifest.session_id,
    worker_id: manifest.worker_id,
    attempt: manifest.attempt,
    variant: manifest.variant,
    after_commit: manifest.commit,
    cited_event_ids: [],
    unknown_fields: manifest.occurred_at === null ? ['occurred_at'] : [],
  };
  if (manifest.parent_run_id !== undefined) ev.parent_run_id = manifest.parent_run_id;
  if (manifest.predecessor_event_id !== undefined) ev.parent_event_id = manifest.predecessor_event_id;
  if (manifest.before_commit !== undefined) ev.before_commit = manifest.before_commit;
  if (manifest.retry_of !== undefined) ev.retry_of = manifest.retry_of;
  if (manifest.pr_number !== undefined) ev.pr_number = manifest.pr_number;
  if (manifest.artifact_ref !== undefined) ev.artifact_ref = manifest.artifact_ref;
  if (manifest.artifact_hash !== undefined) ev.artifact_hash = manifest.artifact_hash;
  if (manifest.model !== undefined) ev.model = manifest.model;
  if (manifest.runtime !== undefined) ev.runtime = manifest.runtime;
  if (manifest.revision !== undefined) ev.revision = manifest.revision;
  if (manifest.task_id !== undefined) ev.task_id = manifest.task_id;
  if (manifest.turn_id !== undefined) ev.turn_id = manifest.turn_id;
  if (manifest.call_id !== undefined) ev.call_id = manifest.call_id;
  if (manifest.step_id !== undefined) ev.step_id = manifest.step_id;
  return ev;
}

function addUnknown(ev: EpisodeEvent, field: string): void {
  if (!ev.unknown_fields.includes(field)) ev.unknown_fields.push(field);
}

function buildTestEvent(
  parsed: ParsedJUnitCase,
  testId: string | undefined,
  scope: EpisodeScope,
  manifest: ValidatedManifest,
  dict: ReadonlySet<string>,
  seq: number,
  experimentId?: string,
): EpisodeEvent {
  const status: EpisodeStatus =
    parsed.outcome === 'passed'
      ? 'passed'
      : parsed.outcome === 'failed'
        ? 'failed'
        : parsed.outcome === 'error'
          ? 'error'
          : 'unknown';

  const suffix = testId ? `case:${parsed.index}:${testId}` : `unmapped:${parsed.index}`;
  const ev = commonFields(scope, manifest, 'test', status, 'observed', seq, suffix);

  if (dict.has('junit')) {
    ev.tool = 'junit';
  } else {
    addUnknown(ev, 'tool');
  }

  if (testId !== undefined) {
    ev.test_id = testId;
  } else {
    addUnknown(ev, 'test_id');
  }

  if (parsed.durationMs !== undefined) {
    ev.duration_ms = parsed.durationMs;
  }

  const args: Record<string, boolean | number> = { release_order: manifest.release_order };
  if (manifest.pipeline !== undefined) args.certified_serial = true;
  ev.args = args;

  const result: Record<string, boolean | number> = {};
  if (parsed.assertions !== undefined) result.assertions = parsed.assertions;
  if (parsed.outcome === 'skipped') {
    result.skipped = true;
    if (parsed.todo) result.todo = true;
  }
  if (Object.keys(result).length > 0) ev.result = result;

  if (parsed.outcome === 'passed') {
    ev.tool_exit_ok = true;
  } else if (parsed.outcome === 'failed') {
    ev.tool_exit_ok = false;
    if (dict.has('test_failed')) ev.error_code = 'test_failed';
    else addUnknown(ev, 'error_code');
    addUnknown(ev, 'reason');
  } else if (parsed.outcome === 'error') {
    ev.tool_exit_ok = false;
    if (dict.has('test_error')) ev.error_code = 'test_error';
    else addUnknown(ev, 'error_code');
    addUnknown(ev, 'reason');
  }

  if (experimentId !== undefined) {
    ev.experiment_id = experimentId;
  }

  return ev;
}

function selectCitedTestEvents(
  testEvents: EpisodeEvent[],
  requestedTestIds: string[] | undefined,
): { events: EpisodeEvent[]; ids: string[]; truncated: boolean } {
  let matched: EpisodeEvent[];
  if (requestedTestIds !== undefined) {
    const requestedSet = new Set(requestedTestIds);
    matched = testEvents.filter((e) => e.test_id !== undefined && requestedSet.has(e.test_id));
    const foundTokens = new Set(matched.map((e) => e.test_id));
    for (const token of requestedTestIds) {
      if (!foundTokens.has(token)) {
        throw new EpisodeReportError('invalid_job', 'cited_test_ids references a test not present in JUnit report');
      }
    }
  } else {
    matched = testEvents;
  }

  if (matched.length <= MAX_LINKS) {
    return { events: matched, ids: matched.map((e) => e.event_id), truncated: false };
  }

  const prioritized = [
    ...matched.filter((e) => e.status === 'failed' || e.status === 'error'),
    ...matched.filter((e) => e.status !== 'failed' && e.status !== 'error'),
  ].slice(0, MAX_LINKS);

  return { events: matched, ids: prioritized.map((e) => e.event_id), truncated: true };
}

function evaluateThreshold(measurement: number, threshold: EpisodeReportThreshold): boolean {
  switch (threshold.op) {
    case 'lt':
      return measurement < threshold.value;
    case 'lte':
      return measurement <= threshold.value;
    case 'gt':
      return measurement > threshold.value;
    case 'gte':
      return measurement >= threshold.value;
    case 'eq':
      return measurement === threshold.value;
  }
}

function buildRecipeEvents(
  recipe: EpisodeReportRecipe,
  testEvents: EpisodeEvent[],
  scope: EpisodeScope,
  manifest: ValidatedManifest,
  nextSeq: () => number,
): EpisodeEvent[] {
  const cited = selectCitedTestEvents(testEvents, recipe.cited_test_ids);
  const thresholdPassed =
    recipe.threshold !== undefined ? evaluateThreshold(recipe.measurement, recipe.threshold) : undefined;

  let status: EpisodeStatus;
  if (recipe.outcome !== undefined) {
    status = recipe.outcome;
  } else if (cited.events.some((e) => e.status === 'failed' || e.status === 'error')) {
    status = 'failed';
  } else if (cited.events.some((e) => e.status === 'unknown')) {
    status = 'unknown';
  } else if (thresholdPassed === false) {
    status = 'unknown';
  } else {
    status = 'passed';
  }

  const attempt = commonFields(
    scope,
    manifest,
    'experiment_attempt',
    status,
    recipe.provenance ?? 'observed',
    nextSeq(),
    `recipe:${recipe.experiment_id}`,
  );
  attempt.experiment_id = recipe.experiment_id;
  attempt.hypothesis = recipe.hypothesis;
  attempt.control = recipe.control;
  attempt.measurement = recipe.measurement;
  attempt.unit = recipe.unit;
  attempt.cited_event_ids = cited.ids;
  if (recipe.objective !== undefined) attempt.objective = recipe.objective;
  if (recipe.alternative !== undefined) attempt.alternative = recipe.alternative;
  if (recipe.setup !== undefined) attempt.setup = recipe.setup;
  if (recipe.variable !== undefined) attempt.variable = recipe.variable;
  if (recipe.applicability !== undefined) attempt.applicability = recipe.applicability;
  if (recipe.valid_until !== undefined) attempt.valid_until = recipe.valid_until;
  if (recipe.reason !== undefined && recipe.reason !== null) {
    attempt.reason = recipe.reason;
  } else {
    addUnknown(attempt, 'reason');
  }
  if (cited.truncated) addUnknown(attempt, 'cited_event_ids');
  if (recipe.threshold !== undefined) {
    attempt.args = { threshold_value: recipe.threshold.value };
  }

  const out: EpisodeEvent[] = [attempt];

  if (recipe.threshold !== undefined && thresholdPassed !== undefined) {
    const derived = commonFields(
      scope,
      manifest,
      'verification',
      thresholdPassed ? 'passed' : 'failed',
      'derived',
      nextSeq(),
      `recipe-threshold:${recipe.experiment_id}`,
    );
    derived.experiment_id = recipe.experiment_id;
    derived.target_id = attempt.event_id;
    derived.verdict = thresholdPassed ? 'supports' : 'contradicts';
    derived.measurement = recipe.measurement;
    derived.unit = recipe.unit;
    derived.result = {
      threshold_passed: thresholdPassed,
      threshold_value: recipe.threshold.value,
    };
    derived.cited_event_ids = [attempt.event_id];
    addUnknown(derived, 'reason');
    out.push(derived);
  }

  return out;
}

function buildCorrectionEvent(
  correction: EpisodeReportCorrection,
  testEvents: EpisodeEvent[],
  scope: EpisodeScope,
  manifest: ValidatedManifest,
  seq: number,
): EpisodeEvent {
  const cited = selectCitedTestEvents(testEvents, correction.cited_test_ids);
  const status: EpisodeStatus = cited.events.some((e) => e.status === 'failed' || e.status === 'error')
    ? 'failed'
    : cited.events.some((e) => e.status === 'unknown')
      ? 'unknown'
      : 'passed';

  const ev = commonFields(scope, manifest, 'correction', status, 'observed', seq, `correction:${correction.target_id}`);
  ev.target_id = correction.target_id;
  ev.parent_event_id = manifest.predecessor_event_id ?? correction.target_id;
  ev.cited_event_ids = cited.ids;
  if (correction.reason !== undefined && correction.reason !== null) {
    ev.reason = correction.reason;
  } else {
    addUnknown(ev, 'reason');
  }
  if (correction.applicability !== undefined) ev.applicability = correction.applicability;
  if (correction.valid_until !== undefined) ev.valid_until = correction.valid_until;
  if (cited.truncated) addUnknown(ev, 'cited_event_ids');
  return ev;
}

function buildVerificationEvent(
  verification: EpisodeReportVerification,
  testEvents: EpisodeEvent[],
  scope: EpisodeScope,
  manifest: ValidatedManifest,
  seq: number,
): EpisodeEvent {
  const cited = selectCitedTestEvents(testEvents, verification.cited_test_ids);
  const hasFailure = cited.events.some((e) => e.status === 'failed' || e.status === 'error');
  const hasUnknown = cited.events.some((e) => e.status === 'unknown');
  const verdict: EpisodeReportVerdict =
    verification.verdict ?? (hasFailure ? 'contradicts' : hasUnknown ? 'unknown' : 'supports');
  const status: EpisodeStatus = hasFailure ? 'failed' : hasUnknown ? 'unknown' : 'passed';

  const ev = commonFields(
    scope,
    manifest,
    'verification',
    status,
    'observed',
    seq,
    `verification:${verification.target_id}`,
  );
  ev.target_id = verification.target_id;
  ev.verdict = verdict;
  ev.cited_event_ids = cited.ids;
  if (verification.applicability !== undefined) ev.applicability = verification.applicability;
  if (verification.valid_until !== undefined) ev.valid_until = verification.valid_until;
  if (cited.truncated) addUnknown(ev, 'cited_event_ids');
  return ev;
}

function buildSkillEvent(
  skill: EpisodeReportSkill,
  scope: EpisodeScope,
  manifest: ValidatedManifest,
  seq: number,
): EpisodeEvent {
  const ev = commonFields(
    scope,
    manifest,
    'skill_event',
    'ok',
    'observed',
    seq,
    `skill:${skill.skill_id}:${skill.revision}:${skill.stage}`,
  );
  ev.skill_id = skill.skill_id;
  ev.revision = skill.revision;
  ev.stage = skill.stage;
  if (skill.step_id !== undefined) ev.step_id = skill.step_id;
  return ev;
}

function assertNormalizedBounds(events: EpisodeEvent[]): void {
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.cited_event_ids.length > MAX_LINKS) {
      throw new EpisodeReportError('oversized_event', `emitted event at index ${i} exceeds 32 link limit`);
    }
    const bytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
    if (bytes > MAX_NORMALIZED_EVENT_BYTES) {
      throw new EpisodeReportError('oversized_event', `emitted event at index ${i} exceeds 4 KiB normalized limit`);
    }
  }
}

export function buildEpisodeReport(
  xml: string,
  job: unknown,
  scope: EpisodeScope,
  dictionary: string[],
): EpisodeEvent[] {
  const validScope = validateScope(scope);
  const dict = validateDictionary(dictionary);
  const parsed = parseBunJUnitXml(xml);
  const validJob = validateJob(job, validScope, dict);
  const { manifest, testMap, recipe, correction, verification, skill } = validJob;

  const seqBase = manifest.seq_start ?? (manifest.release_order - 1) * RELEASE_SEQ_STRIDE + 1;
  let seqOffset = 0;
  const nextSeq = (): number => {
    if (manifest.seq_start === undefined && seqOffset >= RELEASE_SEQ_STRIDE) {
      throw new EpisodeReportError('invalid_job', 'report exceeds automatic sequence stride; specify manifest.seq_start');
    }
    const seq = seqBase + seqOffset;
    if (!Number.isSafeInteger(seq)) {
      throw new EpisodeReportError('invalid_job', 'computed event sequence exceeds safe integer range');
    }
    seqOffset += 1;
    return seq;
  };

  const recipeCitedSet = recipe?.cited_test_ids ? new Set(recipe.cited_test_ids) : undefined;
  const testEvents: EpisodeEvent[] = [];
  for (const c of parsed.cases) {
    const testId = resolveTestId(c, testMap, dict, manifest.strict_dictionary);
    const linkExperiment =
      recipe !== undefined &&
      (recipeCitedSet === undefined || (testId !== undefined && recipeCitedSet.has(testId)))
        ? recipe.experiment_id
        : undefined;
    testEvents.push(buildTestEvent(c, testId, validScope, manifest, dict, nextSeq(), linkExperiment));
  }

  const events: EpisodeEvent[] = [...testEvents];

  if (skill !== undefined) {
    events.push(buildSkillEvent(skill, validScope, manifest, nextSeq()));
  }
  if (recipe !== undefined) {
    events.push(...buildRecipeEvents(recipe, testEvents, validScope, manifest, nextSeq));
  }
  if (correction !== undefined) {
    events.push(buildCorrectionEvent(correction, testEvents, validScope, manifest, nextSeq()));
  }
  if (verification !== undefined) {
    events.push(buildVerificationEvent(verification, testEvents, validScope, manifest, nextSeq()));
  }

  assertNormalizedBounds(events);
  return events;
}
