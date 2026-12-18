export type EpisodeOrigin = 'openclaw-file' | 'openclaw-gateway' | 'capy' | 'agentrun' | 'portable' | 'junit';
export type EpisodeStatus = 'unknown' | 'running' | 'pending' | 'waiting' | 'blocked' | 'ok' | 'error' | 'timeout' | 'cancelled' | 'crashed' | 'failed' | 'discarded' | 'passed' | 'completed' | 'abandoned' | 'reverted';
export type EpisodeKind = 'run' | 'delegation' | 'handoff' | 'tool_call' | 'tool_result' | 'experiment_attempt' | 'verification' | 'correction' | 'regression_link' | 'skill_event' | 'restart' | 'recurrence' | 'artifact' | 'test' | 'compaction';

export interface EpisodeScope {
  source_id: string;
  tenant: string;
  project: string;
  room: string;
}

export interface EpisodeEvent extends EpisodeScope {
  schema_version: 'engineering-event/v1';
  event_id: string;
  producer_stream: string;
  seq: number | null;
  occurred_at: string | null;
  kind: EpisodeKind;
  status: EpisodeStatus;
  provenance: 'observed' | 'agent_reported' | 'derived';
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
  stage?: 'suggested' | 'read' | 'applied';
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
  verdict?: 'supports' | 'contradicts' | 'unknown';
  applicability?: string;
  valid_until?: string;
  domain?: string;
  subject?: string;
  counterexample?: string;
  voice_ref?: string;
  cited_event_ids: string[];
  unknown_fields: string[];
}

export interface EpisodeInput {
  id: string;
  origin: EpisodeOrigin;
  producer: string;
  principal: string;
  verifier?: boolean;
  path?: string;
  session_key?: string;
  session_id?: string;
  worker_id?: string;
  run_id?: string;
  project_id?: string;
  format?: string;
}

export interface EpisodePolicy extends EpisodeScope {
  inputs: EpisodeInput[];
  dictionary: string[];
  readers: string[];
  retention_days?: number;
  daily_events?: number;
  daily_bytes?: number;
  retained_bytes?: number;
  retained_events?: number;
}

export interface EpisodeObservation extends EpisodeEvent {
  origin: EpisodeOrigin;
  producer: string;
  principal: string;
  verifier: boolean;
  input_id: string;
  first_available_at: string;
  redacted: boolean;
}

export type EpisodeFormat = 'compact' | 'full';
export type EpisodeEligibilityFilter = 'all' | 'eligible';

export interface EpisodeQuery {
  view: 'timeline' | 'tree' | 'search' | 'recurrence' | 'event';
  source_id: string;
  project: string;
  run?: string;
  event?: string;
  since?: string;
  until?: string;
  tool?: string;
  skill?: string;
  revision?: string;
  outcome?: EpisodeStatus;
  experiment?: string;
  domain?: string;
  subject?: string;
  voice_ref?: string;
  term?: string;
  format?: EpisodeFormat;
  eligibility?: EpisodeEligibilityFilter;
  cursor?: string;
  limit?: number;
}

export interface EpisodeSlice {
  events: EpisodeEvent[];
  cursor: Record<string, unknown>;
  gaps: Record<string, number>;
  bytes: number;
  more: boolean;
  retry?: 'busy' | 'unreachable' | 'auth' | 'failed' | 'audit_unavailable' | 'invalid_input' | 'generation_changed';
}

export interface EpisodeRead {
  cursorKey?: Buffer;
  scope: EpisodeScope;
  input: EpisodeInput;
  cursor: Record<string, unknown>;
  dictionary: string[];
  maxBytes: number;
  maxEvents: number;
  deadline: number;
  since: string;
  until: string;
  live: boolean;
}
