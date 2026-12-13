import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type OracleOrigin = 'openclaw-file' | 'openclaw-gateway' | 'capy' | 'agentrun' | 'portable' | 'junit';
export type OracleStatus = 'unknown' | 'running' | 'pending' | 'waiting' | 'blocked' | 'ok' | 'error' | 'timeout' | 'cancelled' | 'crashed' | 'failed' | 'discarded' | 'passed' | 'completed' | 'abandoned';
export type OracleKind = 'run' | 'delegation' | 'handoff' | 'tool_call' | 'tool_result' | 'experiment_attempt' | 'verification' | 'correction' | 'regression_link' | 'skill_event' | 'restart' | 'recurrence' | 'artifact' | 'test' | 'compaction';
export type OracleProvenance = 'observed' | 'agent_reported' | 'derived';
export type OracleVerdict = 'supports' | 'contradicts' | 'unknown';
export type OracleSkillStage = 'suggested' | 'read' | 'applied';
export type OracleTrustLevel = 'independent_verified' | 'same_origin_observed' | 'agent_claim' | 'derived_claim';
export type OracleTargetState = 'verified' | 'claimed' | 'disputed' | 'unknown';
export type OracleClaimState = 'verified' | 'claimed' | 'disputed' | 'contradicts' | 'unknown';
export type OracleApplicabilityStatus = 'active' | 'expired' | 'unspecified';

export interface OracleScope {
  source_id: string;
  tenant: string;
  project: string;
  room: string;
}

export interface OracleEvent extends OracleScope {
  schema_version: 'engineering-event/v1';
  event_id: string;
  producer_stream: string;
  seq: number | null;
  occurred_at: string | null;
  kind: OracleKind;
  status: OracleStatus;
  provenance: OracleProvenance;
  run_id: string | null;
  parent_event_id?: string | null;
  parent_run_id?: string | null;
  session_id?: string | null;
  turn_id?: string | null;
  task_id?: string | null;
  worker_id?: string | null;
  call_id?: string | null;
  tool?: string;
  duration_ms?: number;
  tool_exit_ok?: boolean;
  task_verified_ok?: boolean;
  attempt?: number;
  retry_of?: string;
  model?: string;
  runtime?: string;
  args?: Record<string, boolean | number>;
  result?: Record<string, boolean | number>;
  error_code?: string;
  skill_id?: string;
  revision?: string;
  stage?: OracleSkillStage;
  step_id?: string;
  artifact_ref?: string;
  artifact_hash?: string;
  test_id?: string;
  variant?: string;
  before_commit?: string;
  after_commit?: string;
  pr_number?: number;
  experiment_id?: string;
  objective?: string;
  hypothesis?: string;
  alternative?: string;
  setup?: string;
  control?: string;
  variable?: string;
  measurement?: number;
  unit?: string;
  reason?: string;
  target_id?: string;
  verifier_id?: string;
  verdict?: OracleVerdict;
  applicability?: string;
  valid_until?: string;
  cited_event_ids: string[];
  unknown_fields: string[];
}

export interface OracleFixtureRelease {
  event_id: string;
  first_available_at: string;
  producer_stream: string;
}

export interface OracleFixtureManifest {
  schema_version: 'engineering-fixture/v1';
  source_id: string;
  tenant: string;
  room: string;
  project: string;
  file: string;
  dictionary: string[];
  releases: OracleFixtureRelease[];
  from: string;
  until: string;
}

export interface OracleEnrolledStream {
  id: string;
  origin: OracleOrigin;
  producer: string;
  principal: string;
  verifier: boolean;
}

export interface OraclePolicy {
  scope: OracleScope;
  streams: Record<string, OracleEnrolledStream>;
  dictionary: string[];
  retention_days: number;
}

export interface OracleObservation extends OracleEvent {
  origin: OracleOrigin;
  producer: string;
  principal: string;
  verifier: boolean;
  input_id: string;
  first_available_at: string;
  redacted: boolean;
}

export interface OracleReplayOptions {
  availableThrough: string;
  asOf?: string;
  removedEventIds?: readonly string[];
  maxDepth?: number;
  maxVisited?: number;
}

export interface OracleValidationError {
  path: string;
  message: string;
}

export interface OracleValidationResult {
  ok: boolean;
  errors: OracleValidationError[];
}

export interface OracleTimelineCounts {
  total_input: number;
  visible: number;
  suppressed_derived: number;
  expired_retention: number;
  unreleased: number;
  removed: number;
  out_of_scope: number;
  dropped_links: number;
}

export interface OracleTimelineResult {
  event_ids: string[];
  events: OracleObservation[];
  counts: OracleTimelineCounts;
  incomplete: boolean;
}

export interface OracleTreeNode {
  event_id: string;
  parent_event_id: string | null;
  depth: number;
  kind: OracleKind;
  status: OracleStatus;
  provenance: OracleProvenance;
  producer_stream: string;
  children: string[];
  tool_exit_ok: boolean | null;
  task_verified_ok: boolean | null;
}

export interface OracleTreeResult {
  run_id: string;
  roots: string[];
  nodes: OracleTreeNode[];
  child_run_ids: string[];
  visited: number;
  gaps: number;
  cycle: boolean;
  partial: boolean;
  continuation: string | null;
}

export interface OracleExperimentAttempt {
  event_id: string;
  kind: 'experiment_attempt' | 'correction';
  status: OracleStatus;
  attempt: number | null;
  objective: string | null;
  hypothesis: string | null;
  alternative: string | null;
  setup: string | null;
  control: string | null;
  variable: string | null;
  measurement: number | null;
  unit: string | null;
  reason: string | null;
  tool_exit_ok: boolean | null;
  task_verified_ok: boolean | null;
  before_commit: string | null;
  after_commit: string | null;
  pr_number: number | null;
  artifact_ref: string | null;
  artifact_hash: string | null;
  cited_event_ids: string[];
}

export interface OracleExperimentGroup {
  experiment_id: string;
  attempts: OracleExperimentAttempt[];
  verification_ids: string[];
}

export interface OracleVerifierSummary {
  event_id: string;
  verifier_id: string | null;
  enrolled_principal: string;
  independent: boolean;
  trust_level: OracleTrustLevel;
  verdict: OracleVerdict;
}

export interface OracleTargetConclusion {
  target_id: string;
  original_status: OracleStatus;
  state: OracleTargetState;
  disputed: boolean;
  independent_verified: boolean;
  independent_contradicted: boolean;
  supporting_citations: string[];
  contradicting_citations: string[];
  verifiers: OracleVerifierSummary[];
}

export interface OracleClaimConclusion {
  event_id: string;
  target_id: string | null;
  missing_target: boolean;
  verdict: OracleVerdict;
  provenance: OracleProvenance;
  independent: boolean;
  trust_level: OracleTrustLevel;
  verifier_id: string | null;
  enrolled_principal: string;
  claim_state: OracleClaimState;
  supporting_citations: string[];
  contradicting_citations: string[];
  applicability: string | null;
  valid_until: string | null;
  applicability_status: OracleApplicabilityStatus;
  storage_expires_at: string;
}

export interface OracleConclusionsResult {
  experiments: OracleExperimentGroup[];
  targets: OracleTargetConclusion[];
  claims: OracleClaimConclusion[];
  incomplete: boolean;
}

export interface OracleSkillRecord {
  event_id: string;
  run_id: string | null;
  skill_id: string | null;
  revision: string | null;
  stage: OracleSkillStage | null;
  step_id: string | null;
  applied: boolean;
}

export interface OracleSkillsResult {
  applied: OracleSkillRecord[];
  not_applied: OracleSkillRecord[];
}

export interface OracleFailureTuple {
  key_kind: 'test' | 'experiment';
  subject_id: string;
  variant: string | null;
  tool: string;
  error_code: string;
  unit: string | null;
}

export interface OracleRecurrenceMatch {
  event_id: string;
  run_id: string;
  occurred_at: string | null;
  order_basis: 'run_and_commit_ancestry' | 'run_ancestry' | 'commit_ancestry' | 'unproved_order';
  match_basis: 'exact_and_explicit_edge' | 'exact_tuple';
  intermediate_fixes: string[];
  explicit_edges: string[];
  citations: string[];
  skill_context: { skill_id: string | null; revision: string | null };
}

export interface OracleRecurrenceExclusion {
  event_id: string;
  run_id: string;
  reason: 'same_run_retry' | 'duplicate_run_or_provenance';
}

export interface OracleRecurrenceResult {
  anchor_event_id: string;
  found: boolean;
  status: 'ok' | 'unknown';
  tuple: OracleFailureTuple | null;
  recurrence_count: number;
  prior: OracleRecurrenceMatch[];
  later: OracleRecurrenceMatch[];
  unordered: OracleRecurrenceMatch[];
  excluded: OracleRecurrenceExclusion[];
  incomplete: boolean;
}

export interface OracleTimelineSummary {
  event_ids: string[];
  counts: OracleTimelineCounts;
  incomplete: boolean;
}

export interface OracleReplayReport {
  available_through: string;
  as_of: string;
  timeline: OracleTimelineSummary;
  trees: Record<string, OracleTreeResult>;
  conclusions: OracleConclusionsResult;
  skills: OracleSkillsResult;
  recurrence: Record<string, OracleRecurrenceResult>;
}

export interface OracleExpectedScenario {
  description: string;
  input: {
    available_through: string;
    as_of: string;
    removed_event_ids?: string[];
    tree_runs: string[];
    recurrence_anchors: string[];
  };
  expected: OracleReplayReport;
}

export interface OracleExpectedFile {
  schema_version: 'engineering-expected/v1';
  scope: OracleScope;
  external_policy: OraclePolicy;
  scenarios: Record<string, OracleExpectedScenario>;
}

export interface OracleSnapshot {
  availableThrough: string;
  availableThroughMs: number;
  asOf: string;
  asOfMs: number;
  retentionMs: number;
  maxDepth: number;
  maxVisited: number;
  observations: OracleObservation[];
  byId: Map<string, OracleObservation>;
  orderIndex: Map<string, number>;
  counts: OracleTimelineCounts;
  incomplete: boolean;
  missingTargetEvents: Set<string>;
  missingCitationEvents: Set<string>;
  droppedParentEvents: Set<string>;
}

const VALID_KINDS = new Set<OracleKind>([
  'run', 'delegation', 'handoff', 'tool_call', 'tool_result', 'experiment_attempt',
  'verification', 'correction', 'regression_link', 'skill_event', 'restart',
  'recurrence', 'artifact', 'test', 'compaction',
]);
const VALID_STATUSES = new Set<OracleStatus>([
  'unknown', 'running', 'pending', 'waiting', 'blocked', 'ok', 'error', 'timeout',
  'cancelled', 'crashed', 'failed', 'discarded', 'passed', 'completed', 'abandoned',
]);
const VALID_PROVENANCE = new Set<OracleProvenance>(['observed', 'agent_reported', 'derived']);
const VALID_VERDICTS = new Set<OracleVerdict>(['supports', 'contradicts', 'unknown']);
const VALID_STAGES = new Set<OracleSkillStage>(['suggested', 'read', 'applied']);
const FAILURE_STATUSES = new Set<OracleStatus>(['error', 'failed', 'timeout', 'crashed']);
const FAILURE_KINDS = new Set<OracleKind>(['tool_result', 'test', 'experiment_attempt', 'verification']);

const DICT_TOKEN_RE = /^[a-z][a-z0-9-]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT40_RE = /^[0-9a-f]{40}$/;
const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

const DICTIONARY_FIELDS: readonly (keyof OracleEvent)[] = [
  'tool', 'error_code', 'model', 'runtime', 'skill_id', 'test_id', 'variant',
  'objective', 'hypothesis', 'alternative', 'setup', 'control', 'variable',
  'unit', 'reason', 'applicability',
];

export const DEFAULT_FIXTURE_DICTIONARY: readonly string[] = [
  'alt-no-cache', 'cond-cache-enabled', 'cond-linux-x64', 'ctrl-baseline', 'exit-nonzero',
  'hyp-alt-index', 'hyp-cache-warm', 'hyp-pool-bound', 'metric-regression', 'model-sim-a',
  'ms', 'obj-reduce-latency', 'reason-high-latency', 'reason-pool-bounded', 'runtime-bun',
  'setup-isolated', 'skill-cache-fix', 'suite-core-alpha', 'suite-core-beta', 'test-runner',
  'var-cache-size', 'var-index-mode', 'var-pool-limit', 'variant-default',
];

export const DEFAULT_FIXTURE_POLICY: OraclePolicy = {
  scope: { source_id: 'build', tenant: 'lab', project: 'demo', room: 'dev' },
  streams: {
    main: { id: 'main', origin: 'portable', producer: 'prod-main', principal: 'p-main', verifier: false },
    check: { id: 'check', origin: 'portable', producer: 'prod-check', principal: 'p-check', verifier: true },
  },
  dictionary: [...DEFAULT_FIXTURE_DICTIONARY],
  retention_days: 30,
};

function parseUtcStrict(ts: string, label: string): number {
  if (!UTC_ISO_RE.test(ts)) throw new Error(`Invalid UTC timestamp for ${label}: ${ts}`);
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) throw new Error(`Unparseable UTC timestamp for ${label}: ${ts}`);
  return ms;
}

function formatUtcSeconds(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareObservations(a: OracleObservation, b: OracleObservation): number {
  if (a.occurred_at !== b.occurred_at) {
    if (a.occurred_at === null) return 1;
    if (b.occurred_at === null) return -1;
    const diff = Date.parse(a.occurred_at) - Date.parse(b.occurred_at);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  const streamCmp = cmpStr(a.producer_stream, b.producer_stream);
  if (streamCmp !== 0) return streamCmp;
  if (a.seq !== b.seq) {
    if (a.seq === null) return 1;
    if (b.seq === null) return -1;
    return a.seq < b.seq ? -1 : 1;
  }
  return cmpStr(a.event_id, b.event_id);
}

export function parseEventsJsonl(text: string): OracleEvent[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  const lines = trimmed.split('\n');
  const events: OracleEvent[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(`Malformed JSONL at line ${i + 1}: ${String(err)}`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Expected JSON object at line ${i + 1}`);
    }
    events.push(parsed as OracleEvent);
  }
  return events;
}

export function loadEpisodeFixture(dir: string): {
  manifest: OracleFixtureManifest;
  events: OracleEvent[];
  expected: OracleExpectedFile;
} {
  const manifest = JSON.parse(readFileSync(resolve(dir, 'fixture.json'), 'utf8')) as OracleFixtureManifest;
  const events = parseEventsJsonl(readFileSync(resolve(dir, manifest.file), 'utf8'));
  const expected = JSON.parse(readFileSync(resolve(dir, 'expected.json'), 'utf8')) as OracleExpectedFile;
  return { manifest, events, expected };
}

export function validateFixtureData(
  manifest: OracleFixtureManifest,
  events: readonly OracleEvent[],
  policy?: OraclePolicy,
): OracleValidationResult {
  const errors: OracleValidationError[] = [];
  const push = (path: string, message: string) => errors.push({ path, message });

  if (manifest.schema_version !== 'engineering-fixture/v1') {
    push('manifest.schema_version', `unexpected schema_version: ${String(manifest.schema_version)}`);
  }
  if (!UTC_ISO_RE.test(manifest.from)) push('manifest.from', `invalid UTC timestamp: ${manifest.from}`);
  if (!UTC_ISO_RE.test(manifest.until)) push('manifest.until', `invalid UTC timestamp: ${manifest.until}`);

  const dictSet = new Set<string>();
  for (let i = 0; i < manifest.dictionary.length; i += 1) {
    const tok = manifest.dictionary[i]!;
    if (!DICT_TOKEN_RE.test(tok)) push(`manifest.dictionary[${i}]`, `non-kebab token: ${tok}`);
    if (dictSet.has(tok)) push(`manifest.dictionary[${i}]`, `duplicate token: ${tok}`);
    dictSet.add(tok);
  }

  const releaseById = new Map<string, OracleFixtureRelease>();
  for (let i = 0; i < manifest.releases.length; i += 1) {
    const rel = manifest.releases[i]!;
    if (releaseById.has(rel.event_id)) push(`manifest.releases[${i}]`, `duplicate release for ${rel.event_id}`);
    if (!UTC_ISO_RE.test(rel.first_available_at)) push(`manifest.releases[${i}].first_available_at`, `invalid UTC: ${rel.first_available_at}`);
    if (policy && !policy.streams[rel.producer_stream]) push(`manifest.releases[${i}].producer_stream`, `unenrolled stream: ${rel.producer_stream}`);
    releaseById.set(rel.event_id, rel);
  }

  const seenEventIds = new Set<string>();
  const eventById = new Map<string, OracleEvent>();

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    const p = `events[${i}](${ev.event_id})`;
    if (ev.schema_version !== 'engineering-event/v1') push(`${p}.schema_version`, `unexpected schema_version: ${String(ev.schema_version)}`);
    if (seenEventIds.has(ev.event_id)) push(`${p}.event_id`, `duplicate event_id: ${ev.event_id}`);
    seenEventIds.add(ev.event_id);
    eventById.set(ev.event_id, ev);

    if (
      ev.source_id !== manifest.source_id ||
      ev.tenant !== manifest.tenant ||
      ev.project !== manifest.project ||
      ev.room !== manifest.room
    ) {
      push(p, 'event scope does not match manifest scope');
    }
    if (!VALID_KINDS.has(ev.kind)) push(`${p}.kind`, `invalid kind: ${String(ev.kind)}`);
    if (!VALID_STATUSES.has(ev.status)) push(`${p}.status`, `invalid status: ${String(ev.status)}`);
    if (!VALID_PROVENANCE.has(ev.provenance)) push(`${p}.provenance`, `invalid provenance: ${String(ev.provenance)}`);
    if (ev.verdict !== undefined && !VALID_VERDICTS.has(ev.verdict)) push(`${p}.verdict`, `invalid verdict: ${String(ev.verdict)}`);
    if (ev.stage !== undefined && !VALID_STAGES.has(ev.stage)) push(`${p}.stage`, `invalid stage: ${String(ev.stage)}`);
    if (ev.occurred_at !== null && !UTC_ISO_RE.test(ev.occurred_at)) push(`${p}.occurred_at`, `invalid UTC: ${ev.occurred_at}`);
    if (ev.valid_until !== undefined && !UTC_ISO_RE.test(ev.valid_until)) push(`${p}.valid_until`, `invalid UTC: ${ev.valid_until}`);
    if (ev.artifact_hash !== undefined && !SHA256_RE.test(ev.artifact_hash)) push(`${p}.artifact_hash`, `invalid sha256: ${ev.artifact_hash}`);
    if (ev.revision !== undefined && !SHA256_RE.test(ev.revision)) push(`${p}.revision`, `invalid sha256 revision: ${ev.revision}`);
    if (ev.before_commit !== undefined && !COMMIT40_RE.test(ev.before_commit)) push(`${p}.before_commit`, `invalid commit: ${ev.before_commit}`);
    if (ev.after_commit !== undefined && !COMMIT40_RE.test(ev.after_commit)) push(`${p}.after_commit`, `invalid commit: ${ev.after_commit}`);
    if (ev.provenance === 'derived' && (!Array.isArray(ev.cited_event_ids) || ev.cited_event_ids.length === 0)) {
      push(`${p}.cited_event_ids`, 'derived event requires non-empty cited_event_ids');
    }

    for (const field of DICTIONARY_FIELDS) {
      const val = ev[field];
      if (typeof val === 'string') {
        if (!DICT_TOKEN_RE.test(val)) push(`${p}.${field}`, `non-kebab dictionary value: ${val}`);
        if (!dictSet.has(val)) push(`${p}.${field}`, `value not in manifest dictionary: ${val}`);
        if (policy && !policy.dictionary.includes(val)) push(`${p}.${field}`, `value not in policy dictionary: ${val}`);
      }
    }

    const rel = releaseById.get(ev.event_id);
    if (!rel) push(p, `missing release entry for ${ev.event_id}`);
    else if (rel.producer_stream !== ev.producer_stream) push(p, `release stream mismatch (${rel.producer_stream} vs ${ev.producer_stream})`);
    if (policy && !policy.streams[ev.producer_stream]) push(`${p}.producer_stream`, `unenrolled stream: ${ev.producer_stream}`);
  }

  const lastSeqByStream = new Map<string, number>();
  const sortedReleases = [...manifest.releases].sort((a, b) => {
    const diff = Date.parse(a.first_available_at) - Date.parse(b.first_available_at);
    return diff !== 0 ? (diff < 0 ? -1 : 1) : cmpStr(a.event_id, b.event_id);
  });
  for (const rel of sortedReleases) {
    const ev = eventById.get(rel.event_id);
    if (!ev || ev.seq === null) continue;
    const prev = lastSeqByStream.get(rel.producer_stream);
    if (prev !== undefined && ev.seq <= prev) {
      push(`events(${ev.event_id}).seq`, `non-monotonic seq ${ev.seq} after ${prev} on stream ${rel.producer_stream}`);
    }
    lastSeqByStream.set(rel.producer_stream, ev.seq);
  }

  return { ok: errors.length === 0, errors };
}

export function failureTupleOf(event: OracleEvent): OracleFailureTuple | null {
  if (!FAILURE_KINDS.has(event.kind) || !FAILURE_STATUSES.has(event.status)) return null;
  if (event.run_id === null || !event.tool || !event.error_code) return null;
  const keyKind = event.test_id ? 'test' : event.experiment_id ? 'experiment' : null;
  const key = event.test_id ?? event.experiment_id ?? null;
  if (!keyKind || !key) return null;
  return {
    key_kind: keyKind,
    subject_id: key,
    variant: event.variant ?? null,
    tool: event.tool,
    error_code: event.error_code,
    unit: event.measurement !== undefined ? (event.unit ?? null) : null,
  };
}

function sameTuple(a: OracleFailureTuple, b: OracleFailureTuple): boolean {
  return (
    a.key_kind === b.key_kind &&
    a.subject_id === b.subject_id &&
    a.variant === b.variant &&
    a.tool === b.tool &&
    a.error_code === b.error_code &&
    a.unit === b.unit
  );
}

export function buildSnapshot(
  manifest: OracleFixtureManifest,
  events: readonly OracleEvent[],
  policy: OraclePolicy,
  options: OracleReplayOptions,
): OracleSnapshot {
  const availableThroughMs = parseUtcStrict(options.availableThrough, 'availableThrough');
  const asOf = options.asOf ?? options.availableThrough;
  const asOfMs = parseUtcStrict(asOf, 'asOf');
  const maxDepth = options.maxDepth ?? 8;
  const maxVisited = options.maxVisited ?? 1000;
  const retentionMs = policy.retention_days * 86_400_000;
  const removedSet = new Set(options.removedEventIds ?? []);

  const counts: OracleTimelineCounts = {
    total_input: events.length,
    visible: 0,
    suppressed_derived: 0,
    expired_retention: 0,
    unreleased: 0,
    removed: 0,
    out_of_scope: 0,
    dropped_links: 0,
  };

  const releaseById = new Map<string, OracleFixtureRelease>();
  for (const rel of manifest.releases) {
    if (!releaseById.has(rel.event_id)) releaseById.set(rel.event_id, rel);
  }

  const candidates = new Map<string, OracleObservation>();
  for (const ev of events) {
    const enrolled = policy.streams[ev.producer_stream];
    const inScope =
      ev.source_id === policy.scope.source_id &&
      ev.tenant === policy.scope.tenant &&
      ev.project === policy.scope.project &&
      ev.room === policy.scope.room &&
      enrolled !== undefined;
    if (!inScope) {
      counts.out_of_scope += 1;
      continue;
    }

    const rel = releaseById.get(ev.event_id);
    if (!rel || rel.producer_stream !== ev.producer_stream) {
      counts.unreleased += 1;
      continue;
    }

    const availableAtMs = parseUtcStrict(rel.first_available_at, `release(${ev.event_id})`);
    if (availableAtMs > availableThroughMs) {
      counts.unreleased += 1;
      continue;
    }
    if (asOfMs >= availableAtMs + retentionMs) {
      counts.expired_retention += 1;
      continue;
    }
    if (removedSet.has(ev.event_id)) {
      counts.removed += 1;
      continue;
    }

    candidates.set(ev.event_id, {
      ...ev,
      cited_event_ids: [...ev.cited_event_ids],
      unknown_fields: [...ev.unknown_fields],
      origin: enrolled.origin,
      producer: enrolled.producer,
      principal: enrolled.principal,
      verifier: enrolled.verifier,
      input_id: enrolled.id,
      first_available_at: rel.first_available_at,
      redacted: false,
    });
  }

  let incomplete = false;
  const checkDerived = (id: string, visiting: Set<string>, depth: number): boolean => {
    if (visiting.has(id) || depth > maxDepth) return false;
    const node = candidates.get(id);
    if (!node) return false;
    if (node.provenance !== 'derived') return true;
    if (node.cited_event_ids.length === 0) return false;
    if (node.target_id !== undefined && !candidates.has(node.target_id)) return false;

    visiting.add(id);
    for (const cid of node.cited_event_ids) {
      if (!checkDerived(cid, visiting, depth + 1)) {
        visiting.delete(id);
        return false;
      }
    }
    if (node.target_id !== undefined && !checkDerived(node.target_id, visiting, depth + 1)) {
      visiting.delete(id);
      return false;
    }
    visiting.delete(id);
    return true;
  };

  const active = new Map<string, OracleObservation>();
  for (const [id, obs] of candidates) {
    if (obs.provenance === 'derived' && !checkDerived(id, new Set<string>(), 0)) {
      counts.suppressed_derived += 1;
      incomplete = true;
      continue;
    }
    active.set(id, obs);
  }

  const missingTargetEvents = new Set<string>();
  const missingCitationEvents = new Set<string>();
  const droppedParentEvents = new Set<string>();

  const sanitized: OracleObservation[] = [];
  for (const obs of active.values()) {
    const copy: OracleObservation = { ...obs };
    if (copy.parent_event_id !== undefined && copy.parent_event_id !== null && !active.has(copy.parent_event_id)) {
      copy.parent_event_id = null;
      droppedParentEvents.add(copy.event_id);
      counts.dropped_links += 1;
      incomplete = true;
    }
    if (copy.retry_of !== undefined && !active.has(copy.retry_of)) {
      delete copy.retry_of;
      counts.dropped_links += 1;
      incomplete = true;
    }
    if (copy.target_id !== undefined && !active.has(copy.target_id)) {
      delete copy.target_id;
      missingTargetEvents.add(copy.event_id);
      counts.dropped_links += 1;
      incomplete = true;
    }
    const filteredCitations = copy.cited_event_ids.filter((cid) => active.has(cid));
    if (filteredCitations.length !== copy.cited_event_ids.length) {
      counts.dropped_links += copy.cited_event_ids.length - filteredCitations.length;
      missingCitationEvents.add(copy.event_id);
      incomplete = true;
    }
    copy.cited_event_ids = filteredCitations;
    sanitized.push(copy);
  }

  sanitized.sort(compareObservations);
  counts.visible = sanitized.length;

  const byId = new Map<string, OracleObservation>();
  const orderIndex = new Map<string, number>();
  for (let i = 0; i < sanitized.length; i += 1) {
    const obs = sanitized[i]!;
    byId.set(obs.event_id, obs);
    orderIndex.set(obs.event_id, i);
  }
  for (const obs of sanitized) {
    const unique = [...new Set(obs.cited_event_ids)];
    unique.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
    obs.cited_event_ids = unique;
  }

  return {
    availableThrough: options.availableThrough,
    availableThroughMs,
    asOf,
    asOfMs,
    retentionMs,
    maxDepth,
    maxVisited,
    observations: sanitized,
    byId,
    orderIndex,
    counts,
    incomplete,
    missingTargetEvents,
    missingCitationEvents,
    droppedParentEvents,
  };
}

function canonicalSortIds(ids: Iterable<string>, orderIndex: Map<string, number>): string[] {
  const unique = [...new Set(ids)];
  unique.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
  return unique;
}

export function projectTimeline(snapshot: OracleSnapshot): OracleTimelineResult {
  return {
    event_ids: snapshot.observations.map((o) => o.event_id),
    events: snapshot.observations,
    counts: { ...snapshot.counts },
    incomplete: snapshot.incomplete,
  };
}

export function projectTree(
  snapshot: OracleSnapshot,
  runId: string,
  opts?: { maxDepth?: number; maxVisited?: number },
): OracleTreeResult {
  const maxDepth = opts?.maxDepth ?? snapshot.maxDepth;
  const maxVisited = opts?.maxVisited ?? snapshot.maxVisited;
  const direct = snapshot.observations.filter((o) => o.run_id === runId);
  const directIds = new Set(direct.map((o) => o.event_id));
  const childrenByParent = new Map<string, string[]>();
  const roots: string[] = [];
  let gaps = 0;

  for (const obs of direct) {
    if (snapshot.droppedParentEvents.has(obs.event_id)) gaps += 1;
    const parent = obs.parent_event_id ?? null;
    if (parent !== null && directIds.has(parent)) {
      const list = childrenByParent.get(parent) ?? [];
      list.push(obs.event_id);
      childrenByParent.set(parent, list);
    } else {
      roots.push(obs.event_id);
    }
  }

  const reachableFromRoots = new Set<string>();
  const reachQueue = [...roots];
  while (reachQueue.length > 0) {
    const cur = reachQueue.shift()!;
    if (reachableFromRoots.has(cur)) continue;
    reachableFromRoots.add(cur);
    for (const childId of childrenByParent.get(cur) ?? []) {
      if (!reachableFromRoots.has(childId)) reachQueue.push(childId);
    }
  }

  const visitedSet = new Set<string>();
  const nodes: OracleTreeNode[] = [];
  let cycle = false;
  let partial = false;
  let continuation: string | null = null;

  const visit = (id: string, depth: number, stack: Set<string>): void => {
    if (stack.has(id)) {
      cycle = true;
      return;
    }
    if (visitedSet.has(id)) return;
    if (visitedSet.size >= maxVisited || depth > maxDepth) {
      partial = true;
      if (continuation === null) continuation = id;
      return;
    }

    const obs = snapshot.byId.get(id)!;
    visitedSet.add(id);
    const children = childrenByParent.get(id) ?? [];
    const parent = obs.parent_event_id && directIds.has(obs.parent_event_id) ? obs.parent_event_id : null;

    nodes.push({
      event_id: obs.event_id,
      parent_event_id: parent,
      depth,
      kind: obs.kind,
      status: obs.status,
      provenance: obs.provenance,
      producer_stream: obs.producer_stream,
      children: [...children],
      tool_exit_ok: obs.tool_exit_ok ?? null,
      task_verified_ok: obs.task_verified_ok ?? null,
    });

    stack.add(id);
    for (const childId of children) visit(childId, depth + 1, stack);
    stack.delete(id);
  };

  for (const rootId of roots) visit(rootId, 0, new Set<string>());

  for (const obs of direct) {
    if (!visitedSet.has(obs.event_id)) {
      if (!reachableFromRoots.has(obs.event_id)) {
        cycle = true;
        if (visitedSet.size < maxVisited) {
          visit(obs.event_id, 0, new Set<string>());
        } else {
          partial = true;
          if (continuation === null) continuation = obs.event_id;
        }
      } else {
        partial = true;
        if (continuation === null) continuation = obs.event_id;
      }
    }
  }

  const childRunSet = new Set<string>();
  for (const obs of snapshot.observations) {
    if (obs.parent_run_id === runId && obs.run_id !== null && obs.run_id !== runId) {
      childRunSet.add(obs.run_id);
    }
  }

  return {
    run_id: runId,
    roots,
    nodes,
    child_run_ids: [...childRunSet].sort(cmpStr),
    visited: visitedSet.size,
    gaps,
    cycle,
    partial,
    continuation,
  };
}

function classifyVerification(
  v: OracleObservation,
  target: OracleObservation | undefined,
  missingTarget: boolean,
): { independent: boolean; trust_level: OracleTrustLevel } {
  const independent =
    !missingTarget &&
    target !== undefined &&
    v.verifier === true &&
    v.provenance === 'observed' &&
    v.principal !== target.principal &&
    v.producer !== target.producer &&
    v.worker_id !== undefined &&
    v.worker_id !== null &&
    target.worker_id !== undefined &&
    target.worker_id !== null &&
    v.worker_id !== target.worker_id &&
    (target.artifact_hash === undefined || v.artifact_hash === target.artifact_hash) &&
    (target.after_commit === undefined || v.after_commit === target.after_commit) &&
    (target.test_id === undefined || v.test_id === target.test_id);

  if (independent) return { independent: true, trust_level: 'independent_verified' };
  if (v.provenance === 'agent_reported') return { independent: false, trust_level: 'agent_claim' };
  if (v.provenance === 'derived') return { independent: false, trust_level: 'derived_claim' };
  return { independent: false, trust_level: 'same_origin_observed' };
}

export function projectConclusions(snapshot: OracleSnapshot): OracleConclusionsResult {
  const verifications = snapshot.observations.filter((o) => o.kind === 'verification');
  const verifClass = new Map<string, { independent: boolean; trust_level: OracleTrustLevel }>();
  const supportsByTarget = new Map<string, OracleObservation[]>();
  const contradictsByTarget = new Map<string, OracleObservation[]>();

  for (const v of verifications) {
    const missingTarget = snapshot.missingTargetEvents.has(v.event_id);
    const target = v.target_id ? snapshot.byId.get(v.target_id) : undefined;
    verifClass.set(v.event_id, classifyVerification(v, target, missingTarget));
    if (!missingTarget && v.target_id && target) {
      const bucket = v.verdict === 'supports' ? supportsByTarget : v.verdict === 'contradicts' ? contradictsByTarget : null;
      if (bucket) {
        const list = bucket.get(v.target_id) ?? [];
        list.push(v);
        bucket.set(v.target_id, list);
      }
    }
  }

  const expAttempts = new Map<string, OracleExperimentAttempt[]>();
  const expVerifs = new Map<string, Set<string>>();
  for (const obs of snapshot.observations) {
    if ((obs.kind === 'experiment_attempt' || obs.kind === 'correction') && obs.experiment_id) {
      const list = expAttempts.get(obs.experiment_id) ?? [];
      list.push({
        event_id: obs.event_id,
        kind: obs.kind,
        status: obs.status,
        attempt: obs.attempt ?? null,
        objective: obs.objective ?? null,
        hypothesis: obs.hypothesis ?? null,
        alternative: obs.alternative ?? null,
        setup: obs.setup ?? null,
        control: obs.control ?? null,
        variable: obs.variable ?? null,
        measurement: obs.measurement ?? null,
        unit: obs.unit ?? null,
        reason: obs.reason ?? null,
        tool_exit_ok: obs.tool_exit_ok ?? null,
        task_verified_ok: obs.task_verified_ok ?? null,
        before_commit: obs.before_commit ?? null,
        after_commit: obs.after_commit ?? null,
        pr_number: obs.pr_number ?? null,
        artifact_ref: obs.artifact_ref ?? null,
        artifact_hash: obs.artifact_hash ?? null,
        cited_event_ids: [...obs.cited_event_ids],
      });
      expAttempts.set(obs.experiment_id, list);
    }
  }

  for (const v of verifications) {
    const target = v.target_id ? snapshot.byId.get(v.target_id) : undefined;
    const expId = v.experiment_id ?? target?.experiment_id;
    if (expId && expAttempts.has(expId)) {
      const set = expVerifs.get(expId) ?? new Set<string>();
      set.add(v.event_id);
      expVerifs.set(expId, set);
    }
  }

  const experiments: OracleExperimentGroup[] = [...expAttempts.keys()]
    .sort(cmpStr)
    .map((experiment_id) => ({
      experiment_id,
      attempts: expAttempts.get(experiment_id)!,
      verification_ids: canonicalSortIds(expVerifs.get(experiment_id) ?? [], snapshot.orderIndex),
    }));

  const targetIdSet = new Set<string>();
  for (const obs of snapshot.observations) {
    if (obs.kind === 'correction') targetIdSet.add(obs.event_id);
  }
  for (const v of verifications) {
    if (v.target_id && snapshot.byId.has(v.target_id)) targetIdSet.add(v.target_id);
  }

  const targets: OracleTargetConclusion[] = canonicalSortIds(targetIdSet, snapshot.orderIndex).map((tid) => {
    const target = snapshot.byId.get(tid)!;
    const supports = supportsByTarget.get(tid) ?? [];
    const contradicts = contradictsByTarget.get(tid) ?? [];
    const independent_verified = supports.some((v) => verifClass.get(v.event_id)!.independent);
    const independent_contradicted = contradicts.some((v) => verifClass.get(v.event_id)!.independent);
    const disputed = contradicts.length > 0;

    let state: OracleTargetState = 'unknown';
    if (disputed) state = 'disputed';
    else if (independent_verified) state = 'verified';
    else if (supports.length > 0 || (target.kind === 'correction' && (target.status === 'passed' || target.status === 'ok'))) {
      state = 'claimed';
    }

    const supportIds = [...(target.status === 'passed' || target.status === 'ok' ? [target.event_id] : []), ...supports.map((s) => s.event_id)];
    const allVerifs = canonicalSortIds(
      [...supports.map((s) => s.event_id), ...contradicts.map((c) => c.event_id)],
      snapshot.orderIndex,
    ).map((vid): OracleVerifierSummary => {
      const vo = snapshot.byId.get(vid)!;
      const cls = verifClass.get(vid)!;
      return {
        event_id: vo.event_id,
        verifier_id: vo.verifier_id ?? null,
        enrolled_principal: vo.principal,
        independent: cls.independent,
        trust_level: cls.trust_level,
        verdict: vo.verdict ?? 'unknown',
      };
    });

    return {
      target_id: target.event_id,
      original_status: target.status,
      state,
      disputed,
      independent_verified,
      independent_contradicted,
      supporting_citations: canonicalSortIds(supportIds, snapshot.orderIndex),
      contradicting_citations: canonicalSortIds(contradicts.map((c) => c.event_id), snapshot.orderIndex),
      verifiers: allVerifs,
    };
  });

  const collectDeps = (start: OracleObservation): Set<string> => {
    const deps = new Set<string>();
    const queue: string[] = [];
    if (start.target_id && snapshot.byId.has(start.target_id)) queue.push(start.target_id);
    for (const cid of start.cited_event_ids) {
      if (snapshot.byId.has(cid)) queue.push(cid);
    }
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (deps.has(cur) || cur === start.event_id) continue;
      deps.add(cur);
      const node = snapshot.byId.get(cur);
      if (!node) continue;
      if (node.target_id && snapshot.byId.has(node.target_id)) queue.push(node.target_id);
      for (const cid of node.cited_event_ids) {
        if (snapshot.byId.has(cid)) queue.push(cid);
      }
    }
    return deps;
  };

  const claims: OracleClaimConclusion[] = verifications.map((v) => {
    const cls = verifClass.get(v.event_id)!;
    const missing_target = snapshot.missingTargetEvents.has(v.event_id);
    const missingEvidence = missing_target || snapshot.missingCitationEvents.has(v.event_id);
    const verdict: OracleVerdict = v.verdict ?? 'unknown';
    const deps = collectDeps(v);

    const relatedContradictions: string[] = [];
    for (const depId of deps) {
      for (const c of contradictsByTarget.get(depId) ?? []) relatedContradictions.push(c.event_id);
    }

    let claim_state: OracleClaimState = 'unknown';
    if (missingEvidence) claim_state = 'unknown';
    else if (verdict === 'supports' && relatedContradictions.length > 0) claim_state = 'disputed';
    else if (verdict === 'contradicts') claim_state = 'contradicts';
    else if (verdict === 'supports' && cls.independent) claim_state = 'verified';
    else if (verdict === 'supports') claim_state = 'claimed';

    const directSupportIds: string[] = [];
    if (v.target_id && snapshot.byId.has(v.target_id)) directSupportIds.push(v.target_id);
    for (const cid of v.cited_event_ids) {
      if (snapshot.byId.has(cid)) directSupportIds.push(cid);
    }
    if (verdict === 'supports') directSupportIds.push(v.event_id);

    const supporting_citations = missingEvidence
      ? []
      : canonicalSortIds(
          directSupportIds.filter((id) => {
            const node = snapshot.byId.get(id);
            return node !== undefined && node.verdict !== 'contradicts';
          }),
          snapshot.orderIndex,
        );

    const contradicting_citations = missingEvidence
      ? []
      : canonicalSortIds(
          verdict === 'contradicts' ? [v.event_id, ...relatedContradictions] : relatedContradictions,
          snapshot.orderIndex,
        );

    const applicability_status: OracleApplicabilityStatus =
      v.valid_until === undefined
        ? 'unspecified'
        : snapshot.asOfMs > Date.parse(v.valid_until)
          ? 'expired'
          : 'active';

    return {
      event_id: v.event_id,
      target_id: v.target_id ?? null,
      missing_target,
      verdict,
      provenance: v.provenance,
      independent: cls.independent,
      trust_level: cls.trust_level,
      verifier_id: v.verifier_id ?? null,
      enrolled_principal: v.principal,
      claim_state,
      supporting_citations,
      contradicting_citations,
      applicability: v.applicability ?? null,
      valid_until: v.valid_until ?? null,
      applicability_status,
      storage_expires_at: formatUtcSeconds(Date.parse(v.first_available_at) + snapshot.retentionMs),
    };
  });

  return { experiments, targets, claims, incomplete: snapshot.incomplete };
}

export function projectSkills(snapshot: OracleSnapshot): OracleSkillsResult {
  const applied: OracleSkillRecord[] = [];
  const not_applied: OracleSkillRecord[] = [];
  for (const obs of snapshot.observations) {
    if (obs.kind !== 'skill_event') continue;
    const isApplied =
      obs.stage === 'applied' &&
      typeof obs.step_id === 'string' &&
      obs.step_id.length > 0 &&
      typeof obs.revision === 'string' &&
      SHA256_RE.test(obs.revision);
    const rec: OracleSkillRecord = {
      event_id: obs.event_id,
      run_id: obs.run_id,
      skill_id: obs.skill_id ?? null,
      revision: obs.revision ?? null,
      stage: obs.stage ?? null,
      step_id: obs.step_id ?? null,
      applied: isApplied,
    };
    if (isApplied) applied.push(rec);
    else not_applied.push(rec);
  }
  return { applied, not_applied };
}

function strictlyReaches(adj: Map<string, Set<string>>, from: string, to: string): boolean {
  const visited = new Set<string>();
  const queue = [...(adj.get(from) ?? [])];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur === to) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return false;
}

export function projectRecurrence(snapshot: OracleSnapshot, anchorEventId: string): OracleRecurrenceResult {
  const anchor = snapshot.byId.get(anchorEventId);
  if (!anchor) {
    return {
      anchor_event_id: anchorEventId,
      found: false,
      status: 'unknown',
      tuple: null,
      recurrence_count: 0,
      prior: [],
      later: [],
      unordered: [],
      excluded: [],
      incomplete: true,
    };
  }

  const tuple = failureTupleOf(anchor);
  if (!tuple || anchor.run_id === null) {
    return {
      anchor_event_id: anchorEventId,
      found: true,
      status: 'unknown',
      tuple: null,
      recurrence_count: 0,
      prior: [],
      later: [],
      unordered: [],
      excluded: [],
      incomplete: snapshot.incomplete,
    };
  }

  const runAdj = new Map<string, Set<string>>();
  const commitAdj = new Map<string, Set<string>>();
  for (const obs of snapshot.observations) {
    if (obs.parent_run_id && obs.run_id && obs.parent_run_id !== obs.run_id) {
      const set = runAdj.get(obs.parent_run_id) ?? new Set<string>();
      set.add(obs.run_id);
      runAdj.set(obs.parent_run_id, set);
    }
    if (obs.before_commit && obs.after_commit && obs.before_commit !== obs.after_commit) {
      const set = commitAdj.get(obs.before_commit) ?? new Set<string>();
      set.add(obs.after_commit);
      commitAdj.set(obs.before_commit, set);
    }
  }

  const runPrecedes = (a: OracleObservation, b: OracleObservation): boolean =>
    a.run_id !== null && b.run_id !== null && strictlyReaches(runAdj, a.run_id, b.run_id);

  const commitPrecedes = (a: OracleObservation, b: OracleObservation): boolean => {
    if (!b.before_commit) return false;
    if (a.before_commit && strictlyReaches(commitAdj, a.before_commit, b.before_commit)) return true;
    if (
      a.after_commit &&
      a.before_commit !== a.after_commit &&
      (a.after_commit === b.before_commit || strictlyReaches(commitAdj, a.after_commit, b.before_commit))
    ) {
      return true;
    }
    return false;
  };

  const classifyOrder = (
    a: OracleObservation,
    b: OracleObservation,
  ): { relation: 'later' | 'prior' | 'unordered'; basis: OracleRecurrenceMatch['order_basis'] } => {
    const abRun = runPrecedes(a, b);
    const abCommit = commitPrecedes(a, b);
    const baRun = runPrecedes(b, a);
    const baCommit = commitPrecedes(b, a);
    const ab = abRun || abCommit;
    const ba = baRun || baCommit;
    if ((ab && ba) || (!ab && !ba)) return { relation: 'unordered', basis: 'unproved_order' };
    if (ab) {
      if (a.occurred_at !== null && b.occurred_at !== null && Date.parse(a.occurred_at) > Date.parse(b.occurred_at)) {
        return { relation: 'unordered', basis: 'unproved_order' };
      }
      return {
        relation: 'later',
        basis: abRun && abCommit ? 'run_and_commit_ancestry' : abRun ? 'run_ancestry' : 'commit_ancestry',
      };
    }
    if (a.occurred_at !== null && b.occurred_at !== null && Date.parse(b.occurred_at) > Date.parse(a.occurred_at)) {
      return { relation: 'unordered', basis: 'unproved_order' };
    }
    return {
      relation: 'prior',
      basis: baRun && baCommit ? 'run_and_commit_ancestry' : baRun ? 'run_ancestry' : 'commit_ancestry',
    };
  };

  const prior: OracleRecurrenceMatch[] = [];
  const later: OracleRecurrenceMatch[] = [];
  const unordered: OracleRecurrenceMatch[] = [];
  const excluded: OracleRecurrenceExclusion[] = [];
  const seenRuns = new Set<string>();

  for (const obs of snapshot.observations) {
    if (obs.event_id === anchor.event_id) continue;
    const candTuple = failureTupleOf(obs);
    if (!candTuple || !sameTuple(tuple, candTuple) || obs.run_id === null) continue;
    if (obs.run_id === anchor.run_id) {
      excluded.push({ event_id: obs.event_id, run_id: obs.run_id, reason: 'same_run_retry' });
      continue;
    }
    if (seenRuns.has(obs.run_id)) {
      excluded.push({ event_id: obs.event_id, run_id: obs.run_id, reason: 'duplicate_run_or_provenance' });
      continue;
    }
    seenRuns.add(obs.run_id);

    const { relation, basis } = classifyOrder(anchor, obs);
    const earlier = relation === 'prior' ? obs : anchor;
    const subsequent = relation === 'prior' ? anchor : obs;

    const intermediate_fixes =
      relation === 'unordered'
        ? []
        : snapshot.observations
            .filter(
              (c) =>
                c.kind === 'correction' &&
                (c.target_id === earlier.event_id || c.cited_event_ids.includes(earlier.event_id)) &&
                c.after_commit !== undefined &&
                subsequent.before_commit !== undefined &&
                (c.after_commit === subsequent.before_commit ||
                  strictlyReaches(commitAdj, c.after_commit, subsequent.before_commit)),
            )
            .map((c) => c.event_id);

    const explicit_edges = snapshot.observations
      .filter(
        (e) =>
          (e.kind === 'recurrence' || e.kind === 'regression_link') &&
          e.cited_event_ids.includes(anchor.event_id) &&
          e.cited_event_ids.includes(obs.event_id),
      )
      .map((e) => e.event_id);

    const match: OracleRecurrenceMatch = {
      event_id: obs.event_id,
      run_id: obs.run_id,
      occurred_at: obs.occurred_at,
      order_basis: basis,
      match_basis: explicit_edges.length > 0 ? 'exact_and_explicit_edge' : 'exact_tuple',
      intermediate_fixes,
      explicit_edges,
      citations: canonicalSortIds(
        [anchor.event_id, ...intermediate_fixes, obs.event_id, ...explicit_edges],
        snapshot.orderIndex,
      ),
      skill_context: { skill_id: obs.skill_id ?? null, revision: obs.revision ?? null },
    };

    if (relation === 'prior') prior.push(match);
    else if (relation === 'later') later.push(match);
    else unordered.push(match);
  }

  return {
    anchor_event_id: anchor.event_id,
    found: true,
    status: 'ok',
    tuple,
    recurrence_count: later.length,
    prior,
    later,
    unordered,
    excluded,
    incomplete: snapshot.incomplete,
  };
}

export function replayFixture(
  manifest: OracleFixtureManifest,
  events: readonly OracleEvent[],
  policy: OraclePolicy,
  options: OracleReplayOptions & { treeRuns?: readonly string[]; recurrenceAnchors?: readonly string[] },
): OracleReplayReport {
  const snapshot = buildSnapshot(manifest, events, policy, options);
  const trees: Record<string, OracleTreeResult> = {};
  for (const runId of options.treeRuns ?? ['r1']) trees[runId] = projectTree(snapshot, runId);
  const recurrence: Record<string, OracleRecurrenceResult> = {};
  for (const anchorId of options.recurrenceAnchors ?? ['e2']) recurrence[anchorId] = projectRecurrence(snapshot, anchorId);
  const tl = projectTimeline(snapshot);
  return {
    available_through: snapshot.availableThrough,
    as_of: snapshot.asOf,
    timeline: { event_ids: tl.event_ids, counts: tl.counts, incomplete: tl.incomplete },
    trees,
    conclusions: projectConclusions(snapshot),
    skills: projectSkills(snapshot),
    recurrence,
  };
}
