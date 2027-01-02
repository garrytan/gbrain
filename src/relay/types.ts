/**
 * Canonical types and frozen contract constants for the standalone GBrain MCP
 * relay surface (`surface: "relay"`, `POST /relay/mcp`).
 *
 * Strictly disjoint from `BrainEngine`, `src/core/operations.ts`,
 * `OPERATION_MANIFEST`, and `MCP_SURFACES`.
 */

export const RELAY_CONTRACT_VERSION = '1.0.0' as const;
export const RELAY_V1_1_CONTRACT_VERSION = '1.1.0' as const;
export const RELAY_SURFACE_NAME = 'relay' as const;
export const RELAY_ENDPOINT_PATH = '/relay/mcp' as const;
export const RELAY_MAX_BODY_BYTES = 32768 as const;
export const RELAY_ACCEPT_HEADER = 'application/json, text/event-stream' as const;
export const RELAY_SCHEMA_SHA256 = '9778d5898f62875bdcabee596cfda6bf6df4eaf7e341cc1735d8bbc8778faad1' as const;
export const RELAY_DEFAULT_RESULT_CHUNK_BYTES = 24000 as const;

export const RELAY_ALLOWED_TOOLS = [
  'relay_capabilities',
  'relay_send',
  'relay_poll',
  'relay_history',
  'relay_result',
  'relay_cancel',
] as const;

export type RelayToolName = (typeof RELAY_ALLOWED_TOOLS)[number];

export const RELAY_FORBIDDEN_METHODS = [
  'resources/*',
  'prompts/*',
  'completion/*',
] as const;

export const RELAY_INTENTS = [
  'bobochang.watch_seed.fetch.v1',
  'bobochang.schedule.sync.v1',
  'bobochang.chore.list.v1',
  'bobochang.chore.checkin.v1',
  'bobochang.rewards.balance.v1',
  'bobochang.reward.redeem.v1',
  'bobochang.games.allowlist.v1',
  'bobochang.youtube.channel_request.v1',
  'bobochang.youtube.steering_action.v1',
  'bobochang.watch_digest.submit.v1',
  'bobochang.crisis.alert.v1',
  'bobochang.ask_dad.note.v1',
  'bobochang.device_check.report.v1',
] as const;

export type RelayIntentName = (typeof RELAY_INTENTS)[number];

/** Additive v1.1 companion intents (never alter frozen v1.0.0 RELAY_INTENTS). */
export const RELAY_V1_1_INTENTS = [
  'bobochang.youtube.video_permission.v1',
  'bobochang.activity.detailed_digest.v1',
  'bobochang.homework.sync.v1',
  'bobochang.karma.sync.v1',
] as const;

export type RelayV11IntentName = (typeof RELAY_V1_1_INTENTS)[number];

export const RELAY_ALL_INTENTS = [...RELAY_INTENTS, ...RELAY_V1_1_INTENTS] as const;
export type RelayAnyIntentName = (typeof RELAY_ALL_INTENTS)[number];

export const RELAY_MESSAGE_STATUSES = [
  'queued',
  'dispatched',
  'awaiting_parent',
  'answered',
  'failed',
  'expired',
  'cancelled',
] as const;

export type RelayMessageStatus = (typeof RELAY_MESSAGE_STATUSES)[number];
export type RelayMessageKind = 'workflow' | 'chat';
export type RelayRole = 'kid_agent' | 'parent_device';
export type RelayUpstreamStatus = 'online' | 'asleep' | 'offline';

export interface RelayRateLimitInfo {
  remaining: number;
  reset_at: string;
}

export interface RelayEvent {
  event_id: string;
  message_id: string;
  thread_id: string;
  lane: string;
  status: RelayMessageStatus;
  kind: RelayMessageKind;
  intent?: string | null;
  payload?: Record<string, unknown> | null;
  text?: string | null;
  result_ref?: string | null;
  result_parts?: number | null;
  created_at: string;
}

export type RelayCapabilitiesInput = Record<string, never>;

export interface RelayCapabilitiesOutput {
  caller_id: string;
  child_id: string;
  role: RelayRole;
  upstream_status: RelayUpstreamStatus;
  last_seen_at?: string | null;
  supported_intents: RelayAnyIntentName[];
  max_payload_bytes: number;
  rate_limit: RelayRateLimitInfo;
}

export interface RelaySendInput {
  thread_id?: string;
  lane?: string;
  kind: RelayMessageKind;
  intent?: RelayAnyIntentName;
  payload?: Record<string, unknown>;
  text?: string;
  idempotency_key: string;
  reply_to?: string;
  wait_ms?: number;
  ttl_seconds?: number;
}

export interface RelaySendOutput {
  message_id: string;
  thread_id: string;
  lane: string;
  status: RelayMessageStatus;
  response?: Record<string, unknown> | null;
  result_ref?: string | null;
  result_parts?: number | null;
}

export interface RelayPollInput {
  cursor?: string;
  thread_id?: string;
  lane?: string;
  wait_ms?: number;
  limit?: number;
}

export interface RelayPollOutput {
  cursor: string;
  has_more: boolean;
  events: RelayEvent[];
}

export interface RelayHistoryInput {
  thread_id: string;
  lane?: string;
  before?: string;
  limit?: number;
}

export interface RelayHistoryOutput {
  thread_id: string;
  has_more: boolean;
  messages: RelayEvent[];
}

export interface RelayResultInput {
  result_ref: string;
  part?: number;
}

export interface RelayResultOutput {
  result_ref: string;
  part: number;
  total_parts: number;
  content: string;
}

export interface RelayCancelInput {
  message_id: string;
  reason?: string;
}

export interface RelayCancelOutput {
  message_id: string;
  status: RelayMessageStatus;
  cancelled: boolean;
}

// ---------------------------------------------------------------------------
// 13 Canonical bobochang.*.v1 Intent Contracts
// ---------------------------------------------------------------------------

export interface WatchSeedFetchRequest {
  catalog_version?: string;
}

export interface WatchSeedFetchResponse {
  catalog_version: string;
  allowed_channel_ids: string[];
  blocked_channel_ids: string[];
  blocked_keywords?: string[];
  daily_limit_minutes: number;
}

export interface ChoreCheckinRequest {
  rule_id: string;
  local_date: string;
  completed_at: string;
  evidence_kind?: 'on_time_stop' | 'chore_tap' | 'parent_confirmed';
}

export interface ChoreCheckinResponse {
  accepted: boolean;
  stars_awarded: number;
  balance_version: number;
  total_stars: number;
  streak_days?: number;
}

export type RewardsBalanceRequest = Record<string, never>;

export interface RewardsBalanceResponse {
  balance_version: number;
  total_stars: number;
  streak_days: number;
  available_rewards?: Array<{
    reward_id: string;
    title: string;
    cost_stars: number;
  }>;
}

export interface YoutubeChannelRequestInput {
  channel_id: string;
  sample_video_id?: string;
  reason: string;
}

export interface YoutubeChannelRequestResponse {
  decision: 'approved' | 'declined' | 'awaiting_parent';
  channel_id: string;
  channel_title?: string;
  parent_note?: string | null;
}

export interface ScheduleSyncRequest {
  schedule_version?: number;
}

export interface ScheduleSyncResponse {
  schedule_version: number;
  weekday_limit_minutes: number;
  weekend_limit_minutes: number;
  bedtime_hour_24: number;
  bedtime_minute: number;
}

export interface DeviceCheckReportRequest {
  report_id: string;
  app_version: string;
  all_passed: boolean;
  checks: Array<Record<string, unknown>>;
  sha256: string;
}

export interface DeviceCheckReportResponse {
  recorded: boolean;
  report_id: string;
}

export interface ChoreListPayload {
  schedule_version: number;
  chores: Array<{
    rule_id: string;
    title: string;
    stars: number;
    cadence: 'daily' | 'weekday' | 'weekend' | 'weekly';
  }>;
}

export interface RewardRedeemPayload {
  redemption_id: string;
  reward_id: string;
  cost_stars: number;
}

export interface GamesAllowlistPayload {
  allowlist_version: number;
  origins: Array<{
    id: string;
    title: string;
    origin: string;
    allowed_path_prefixes: string[];
    allow_selfies: boolean;
  }>;
}

export interface YoutubeSteeringActionPayload {
  action: 'not_interested' | 'dont_recommend_channel' | 'history_scrub' | 'boost_stem_channel';
  target_id: string;
  reason_code?: 'parent_downvote' | 'shorts_slop' | 'age_mismatch' | 'parent_boost';
}

export type WatchDigestTopicSlug =
  | 'math'
  | 'science'
  | 'space'
  | 'engineering'
  | 'coding'
  | 'history'
  | 'art'
  | 'music'
  | 'nature'
  | 'puzzles'
  | 'reading'
  | 'other';

export type WatchDigestSafetyFlag =
  | 'pii_blocked'
  | 'topic_blocked'
  | 'jailbreak_blocked'
  | 'crisis_triggered'
  | 'mirror_schema_drift';

export interface WatchDigestSubmitPayload {
  date_iso: string;
  total_minutes: number;
  non_mfk_video_ids: string[];
  topic_slugs: WatchDigestTopicSlug[];
  safety_flag_codes: WatchDigestSafetyFlag[];
}

export interface CrisisAlertPayload {
  flag_code: 'self_harm' | 'stranger_danger' | 'emergency_help';
  occurred_at: string;
}

export interface AskDadNotePayload {
  note_id: string;
  text: string;
}

// ---------------------------------------------------------------------------
// 4 Additive v1.1 bobochang.*.v1 Companion Intent Contracts
// ---------------------------------------------------------------------------

export type VideoPermissionRiskLevel = 'low' | 'medium' | 'high' | 'blocked';

export type VideoPermissionSafetyFlag =
  | 'profanity_excessive'
  | 'dangerous_activity'
  | 'inappropriate_mature'
  | 'violence'
  | 'clickbait_slop'
  | 'unverified_channel';

export type VideoPermissionDecision =
  | 'approved_by_dad'
  | 'declined_by_dad'
  | 'approved_by_ai'
  | 'declined_by_ai'
  | 'awaiting_parent';

export type VideoPermissionDecidedBy = 'parent' | 'ai_policy';

export interface VideoPermissionSafetyScan {
  risk_level: VideoPermissionRiskLevel;
  profanity_count: number;
  profanity_per_minute: number;
  flags: VideoPermissionSafetyFlag[];
}

export interface VideoPermissionRequest {
  request_id: string;
  video_id: string;
  video_title: string;
  channel_id?: string;
  channel_title: string;
  duration_seconds: number;
  thumbnail_url: string;
  explanation_mode: 'written' | 'voice_transcript';
  explanation_text: string;
  intelligibility_score: number;
  safety_scan: VideoPermissionSafetyScan;
  allow_ai_instant_decision: boolean;
}

export interface VideoPermissionResponse {
  decision: VideoPermissionDecision;
  decided_by: VideoPermissionDecidedBy;
  reply_message: string | null;
  undoable_until?: string | null;
  video_id: string;
}

export interface RelayVideoPermissionAuditInput {
  op_id: string;
  queue_id: string;
  request_id: string;
  child_id: string;
  video_id: string;
  decision: VideoPermissionDecision;
  decided_by: VideoPermissionDecidedBy;
  reply_message: string | null;
  risk_level: VideoPermissionRiskLevel;
  intelligibility_score: number;
  requires_parent_pin?: boolean;
  undoable_until: string | null;
}

export interface RelayVideoPermissionAuditRecord {
  op_id: string;
  queue_id: string;
  request_id: string;
  child_id: string;
  video_id: string;
  decision: VideoPermissionDecision;
  decided_by: VideoPermissionDecidedBy;
  reply_message: string | null;
  risk_level: VideoPermissionRiskLevel;
  intelligibility_score: number;
  requires_parent_pin: boolean;
  undoable_until: string | null;
  override_decision: 'approved_by_dad' | 'declined_by_dad' | null;
  override_reply_message: string | null;
  overridden_at: string | null;
  override_op_id: string | null;
  override_resolved_at: string | null;
  undone_override_op_ids: string[];
  created_at: string;
  updated_at: string;
}

export type VideoPermissionOverrideReason =
  | 'not_found'
  | 'not_ai_decision'
  | 'message_not_answered'
  | 'window_expired'
  | 'already_overridden'
  | 'not_overridden'
  | 'parent_pin_required'
  | 'stale_override';

export type ActivityDetailedDigestAgeBand = 'age_6_8' | 'age_9_12';

export interface ActivityWatchedItem {
  video_id: string;
  title: string;
  channel_title: string;
  watched_seconds: number;
  duration_seconds: number;
  completion_ratio: number;
  topics: string[];
}

export interface ActivityInteractions {
  searches: string[];
  likes_count: number;
  not_interested_count: number;
  permission_requests_count: number;
  ask_bobo_topics: string[];
  games_played: Array<{ id: string; title: string; minutes: number }>;
  chores_completed: number;
}

export interface ActivityEmergingInterest {
  topic: string;
  summary: string;
  confidence: number;
}

export interface ActivityBlockedModerationSummary {
  total_blocked: number;
  by_reason: {
    profanity: number;
    dangerous: number;
    inappropriate: number;
    shorts_stripped: number;
  };
  sample_blocked_titles: string[];
}

export interface ActivityDetailedDigestRequest {
  digest_id: string;
  window_start_iso: string;
  window_end_iso: string;
  child_age_band: ActivityDetailedDigestAgeBand;
  total_watch_minutes: number;
  watched_items: ActivityWatchedItem[];
  interactions: ActivityInteractions;
  emerging_interests: ActivityEmergingInterest[];
  blocked_moderation_summary: ActivityBlockedModerationSummary;
}

export interface ActivityDetailedDigestResponse {
  recorded: boolean;
  digest_id: string;
}

export interface RelayStoredActivityDigest {
  child_id: string;
  digest_id: string;
  window_start_iso: string;
  window_end_iso: string;
  child_age_band: ActivityDetailedDigestAgeBand;
  total_watch_minutes: number;
  payload: ActivityDetailedDigestRequest;
  recorded_at: string;
}

export type HomeworkSource = 'schoology' | 'parent';
export type HomeworkStatus = 'pending' | 'overdue' | 'submitted_by_kid' | 'verified_done';

export interface HomeworkAssignment {
  assignment_id: string;
  source: HomeworkSource;
  course_name: string;
  title: string;
  due_at_iso: string | null;
  status: HomeworkStatus;
  estimated_minutes: number;
  reward_karma_points: number;
  reward_bonus_watch_minutes: number;
  url_redacted: true;
}

export interface HomeworkCheckinInput {
  assignment_id: string;
  completed_at: string;
  self_checked: boolean;
  needs_parent_review?: boolean;
}

export interface HomeworkSyncRequest {
  since_iso?: string;
  checkins?: HomeworkCheckinInput[];
}

export interface HomeworkSyncEnvelope {
  child_id: string;
  synced_at_iso: string;
  assignments: HomeworkAssignment[];
}

export type KarmaPillar = 'kindness' | 'responsibility' | 'health' | 'curiosity' | 'honesty';

export interface KarmaPillarScores {
  kindness: number;
  responsibility: number;
  health: number;
  curiosity: number;
  honesty: number;
}

export interface KarmaEventRecord {
  event_id: string;
  pillar: KarmaPillar;
  title: string;
  points: number;
  occurred_at_iso: string;
}

export interface KarmaSyncRequest {
  child_id?: string;
  total_karma: number;
  level_title: string;
  pillar_scores: KarmaPillarScores;
  bedtime_9pm_streak: number;
  tomorrow_bonus_watch_minutes: number;
  meals_completed_today: number;
  recent_events: KarmaEventRecord[];
}

export interface KarmaSyncResponse {
  recorded: boolean;
  child_id: string;
  total_karma: number;
  level_title: string;
  pillar_scores: KarmaPillarScores;
  bedtime_9pm_streak: number;
  tomorrow_bonus_watch_minutes: number;
  meals_completed_today: number;
  synced_at_iso: string;
}

export interface RelayStoredKarmaState {
  child_id: string;
  total_karma: number;
  level_title: string;
  pillar_scores: KarmaPillarScores;
  bedtime_9pm_streak: number;
  tomorrow_bonus_watch_minutes: number;
  meals_completed_today: number;
  recent_events: KarmaEventRecord[];
  synced_at_iso: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Principal, Token, Canary, Catalog, Reconciler & Store Contracts
// ---------------------------------------------------------------------------

/** Authenticated principal derived strictly from the bearer token; never carries the raw token. */
export interface RelayTokenPrincipal {
  token_id: string;
  device_id: string;
  child_id: string;
  role: RelayRole;
  expires_at: string;
}

/** A date that can't be read counts as expired. */
export const hasExpired = (row: { expires_at: string }, nowMs: number): boolean => !(Date.parse(row.expires_at) > nowMs);

export interface RelayTokenRecord {
  token_id: string;
  device_id: string;
  child_id: string;
  role: RelayRole;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface RelayMintedToken {
  token: string;
  record: RelayTokenRecord;
}

export interface RelayCanaryCheck {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface RelayCanaryReceipt {
  release_sha: string;
  adapter_sha: string;
  config_hash: string;
  version: string;
  harness_id: string;
  passed: boolean;
  passed_at: string;
  expires_at: string;
  owner_brain_reads: number;
  sentinel_bytes_leaked: number;
  checks: RelayCanaryCheck[];
}

export interface RelayCatalogVideo {
  video_id: string;
  channel_id: string;
  channel_title: string;
  title: string;
  published_at: string;
  duration_seconds?: number;
  made_for_kids?: boolean;
  age_bands?: string[];
}

export interface RelaySignedCatalogPayload {
  schema: 'bobochang.signed_catalog.v1';
  catalog_version: string;
  age_band: string;
  child_id?: string;
  generated_at: string;
  expires_at: string;
  allowed_channel_ids: string[];
  blocked_channel_ids: string[];
  blocked_keywords: string[];
  daily_limit_minutes: number;
  videos: RelayCatalogVideo[];
}

export interface RelaySignedCatalogEnvelope {
  schema: 'bobochang.signed_catalog.v1';
  key_id: string;
  public_key_b64url: string;
  signature_b64url: string;
  payload_jcs: string;
}

export interface RelayStoredCatalog {
  child_id: string;
  age_band: string;
  catalog_version: string;
  summary: WatchSeedFetchResponse;
  signed_envelope_json: string;
  generated_at: string;
  expires_at: string;
  generation?: number;
}

export interface RelayAwaitingParentCursor {
  created_at: string;
  op_id: string;
}

export interface RelayStarBalance {
  child_id: string;
  total_stars: number;
  balance_version: number;
  streak_days: number;
  last_credited_date?: string | null;
  updated_at: string;
}

export interface RelayRespondChoreCheckinInput {
  op_id: string;
  message_id: string;
  lease_epoch: number;
  accepted: boolean;
  stars_delta: number;
  local_date?: string | null;
  expected_reconciler_generation?: number;
  finalized_reconciler_record?: RelayReconcilerRecord;
}

export interface RelayRespondRewardRedeemInput {
  op_id: string;
  message_id: string;
  lease_epoch: number;
  approved: boolean;
  expected_reconciler_generation?: number;
  finalized_reconciler_record?: RelayReconcilerRecord;
}

export interface RelayEndpointRecord {
  endpoint_id: string;
  harness_id: string;
  status: RelayUpstreamStatus;
  last_seen_at: string;
  capabilities_json: string;
}

export interface RelayUpstreamWorkItem {
  op_id: string;
  queue_id: string;
  message_id: string;
  thread_id: string;
  lane: string;
  child_id: string;
  device_id: string;
  kind: RelayMessageKind;
  intent: RelayAnyIntentName | null;
  payload: Record<string, unknown> | null;
  text: string | null;
  status: RelayMessageStatus;
  lease_epoch: number;
  lease_expires_at: string;
  created_at: string;
  expires_at: string;
  channel_title?: string | null;
}

export interface RelayUpstreamRespondInput {
  op_id: string;
  message_id: string;
  lease_epoch: number;
  status: 'awaiting_parent' | 'answered' | 'failed';
  response?: Record<string, unknown> | null;
  result_chunks?: string[] | null;
  error_code?: string | null;
  expected_reconciler_generation?: number;
  finalized_reconciler_record?: RelayReconcilerRecord;
  video_permission_audit?: RelayVideoPermissionAuditInput;
}

export interface RelayReconcilerRecord {
  queue_id: string;
  op_id: string;
  message_id: string;
  child_id: string;
  intent: RelayAnyIntentName;
  ghome_op_id: string | null;
  decision: 'yes' | 'no' | 'delegated' | null;
  resolved_at: string | null;
  undoable_until: string | null;
  generation: number;
  state: 'awaiting_parent' | 'observed' | 'undone' | 'finalized' | 'expired_mismatch';
  delivered_at: string | null;
  updated_at: string;
  /** High-water resolved_at timestamp of any undone/superseded decision generation. */
  superseded_resolved_at?: string | null;
  /** Distinct GHome op_ids already undone for this queue item. */
  undone_ghome_op_ids?: string[];
  /** Where the currently observed pending decision was last confirmed ('file' vs 'push'). */
  observation_source?: 'file' | 'push';
  /** Parent note captured with an observed decision so later finalization preserves it. */
  parent_note?: string | null;
  /** Configured star reward resolved when a chore.checkin was triaged (1..50). */
  chore_stars?: number | null;
  /** Additive v1.1 decision code (keeps v1.0 decision backward-compatible). */
  bobochang_decision?: VideoPermissionDecision | null;
  /** Additive v1.1 decider attribution ('parent' | 'ai_policy'). */
  decided_by?: VideoPermissionDecidedBy | null;
  /** Additive v1.1 custom parent/AI reply message (<=300 chars, sanitized). */
  reply_message?: string | null;
  /** Additive v1.1 YouTube video_id for video_permission reconciliation. */
  video_id?: string | null;
}

export interface RelayAuditEntry {
  at: string;
  token_id: string | null;
  child_id: string | null;
  tool: string;
  intent: string | null;
  status: string;
  bytes: number;
  latency_ms: number;
}

export interface CreateRelayMessageInput {
  principal: RelayTokenPrincipal;
  thread_id?: string;
  lane?: string;
  kind: RelayMessageKind;
  intent: RelayAnyIntentName | null;
  payload: Record<string, unknown> | null;
  text: string | null;
  idempotency_key: string;
  request_hash: string;
  reply_to?: string;
  ttl_seconds: number;
  initial_status?: RelayMessageStatus;
  initial_response?: Record<string, unknown> | null;
  initial_result_chunks?: string[] | null;
  channel_title?: string | null;
}

export type CreateRelayMessageOutcome =
  | {
      kind: 'created' | 'replayed';
      op_id: string;
      output: RelaySendOutput;
    }
  | { kind: 'idempotency_conflict' }
  | { kind: 'forbidden_reply_to' }
  | { kind: 'quota_exceeded' };

export interface RelayMessageRecord {
  op_id: string;
  message_id: string;
  thread_id: string;
  lane: string;
  child_id: string;
  device_id: string;
  kind: RelayMessageKind;
  intent: RelayAnyIntentName | null;
  status: RelayMessageStatus;
  response: Record<string, unknown> | null;
  result_ref: string | null;
  result_parts: number | null;
  lease_epoch: number;
  created_at: string;
  expires_at: string;
}

export interface RelayStore {
  readonly kind: 'sqlite' | 'postgres';
  readonly location: string;

  // Token auth (hashed at rest only)
  mintToken(opts: {
    device_id: string;
    child_id: string;
    role: RelayRole;
    ttl_seconds?: number;
  }): RelayMintedToken;
  /** Null for an unknown, revoked or expired token. With `accept_expired` an expired one is returned too; the caller compares `expires_at`. */
  authenticateToken(rawBearer: string, nowMs?: number, opts?: { accept_expired?: boolean }): RelayTokenPrincipal | null;
  listTokens(opts?: { child_id?: string; include_revoked?: boolean }): RelayTokenRecord[];
  revokeToken(token_id: string, nowMs?: number): boolean;

  // Upstream endpoint status
  registerEndpoint(opts: {
    endpoint_id: string;
    harness_id: string;
    capabilities?: Record<string, unknown>;
    nowMs?: number;
  }): RelayEndpointRecord;
  touchEndpoint(endpoint_id: string, status?: RelayUpstreamStatus, nowMs?: number): void;
  touchEndpointSeen(endpoint_id: string, nowMs?: number): void;
  getUpstreamStatus(nowMs?: number): { status: RelayUpstreamStatus; last_seen_at: string | null };
  getAdvertisedIntents(nowMs?: number): RelayAnyIntentName[] | null;

  // Messages, idempotency, poll, history, results, cancel
  createMessage(input: CreateRelayMessageInput, nowMs?: number): CreateRelayMessageOutcome;
  getMessageForChild(child_id: string, message_id: string, nowMs?: number): RelayMessageRecord | null;
  pollEvents(opts: {
    child_id: string;
    cursor?: string;
    thread_id?: string;
    lane?: string;
    limit: number;
    nowMs?: number;
  }): RelayPollOutput;
  getHistory(opts: {
    child_id: string;
    thread_id: string;
    lane?: string;
    before?: string;
    limit: number;
    nowMs?: number;
  }): RelayHistoryOutput | null;
  getResultPart(opts: {
    child_id: string;
    result_ref: string;
    part: number;
  }): RelayResultOutput | null;
  cancelMessage(opts: {
    child_id: string;
    message_id: string;
    reason?: string;
    nowMs?: number;
  }): { found: false } | { found: true; output: RelayCancelOutput };
  expireStaleMessages(nowMs?: number): number;

  // Upstream leasing & replies
  pullUpstreamWork(opts: {
    endpoint_id: string;
    limit: number;
    lease_ms: number;
    nowMs?: number;
  }): RelayUpstreamWorkItem[];
  markUpstreamProgress(opts: {
    op_id: string;
    lease_epoch: number;
    status: 'dispatched' | 'awaiting_parent';
    lease_extend_ms?: number;
    nowMs?: number;
  }): boolean;
  respondUpstreamWork(input: RelayUpstreamRespondInput, nowMs?: number): {
    applied: boolean;
    reason?: 'not_found' | 'stale_epoch' | 'terminal_status';
  };
  getWorkByOpId(op_id: string): RelayUpstreamWorkItem | null;
  listAwaitingParentWork(limit?: number, after?: RelayAwaitingParentCursor): RelayUpstreamWorkItem[];

  // Canary receipts
  recordCanaryReceipt(receipt: RelayCanaryReceipt): void;
  getValidCanaryReceipt(opts: {
    release_sha: string;
    config_hash: string;
    nowMs?: number;
  }): RelayCanaryReceipt | null;
  getLatestCanaryReceipt(): RelayCanaryReceipt | null;

  // Signed catalogs (returns false when a stale/rollback write is refused)
  putCatalog(catalog: RelayStoredCatalog): boolean;
  getCatalogForChild(child_id: string): RelayStoredCatalog | null;

  // Authoritative per-child star ledger (idempotent per op_id) & atomic chore settlement
  getStarBalance(child_id: string): RelayStarBalance;
  applyChoreStarAward(opts: {
    child_id: string;
    op_id: string;
    stars_delta: number;
    local_date?: string | null;
    nowMs?: number;
  }): { stars_awarded: number; balance_version: number; total_stars: number; streak_days: number };
  respondChoreCheckin(
    input: RelayRespondChoreCheckinInput,
    nowMs?: number,
  ): {
    applied: boolean;
    reason?: 'not_found' | 'stale_epoch' | 'terminal_status' | 'intent_mismatch';
    response?: ChoreCheckinResponse;
  };
  respondRewardRedeem(
    input: RelayRespondRewardRedeemInput,
    nowMs?: number,
  ): {
    applied: boolean;
    reason?: 'not_found' | 'stale_epoch' | 'terminal_status' | 'intent_mismatch';
    insufficient_stars?: boolean;
    balance?: RelayStarBalance;
  };

  // YouTube channel title cache & per-child quota
  getCachedChannelTitle(channel_id: string, nowMs?: number): { hit: true; title: string | null } | { hit: false };
  putCachedChannelTitle(channel_id: string, title: string | null, ttlMs: number, nowMs?: number): void;
  countChannelRequestsSince(child_id: string, sinceIso: string): number;
  hasPendingChannelRequest(child_id: string, channel_id: string, nowMs?: number): boolean;

  // GHome resolved.json reconciler durable state
  getReconcilerState(queue_id: string): RelayReconcilerRecord | null;
  upsertReconcilerState(record: RelayReconcilerRecord): void;
  listPendingReconcilerStates(): RelayReconcilerRecord[];

  // Additive v1.1 video permission audit, detailed digests, homework & karma
  recordVideoPermissionAudit(record: RelayVideoPermissionAuditInput, nowMs?: number): RelayVideoPermissionAuditRecord;
  getVideoPermissionAudit(op_id: string): RelayVideoPermissionAuditRecord | null;
  listVideoPermissionAudits(child_id: string, limit?: number): RelayVideoPermissionAuditRecord[];
  overrideVideoPermissionAudit(input: {
    op_id: string;
    decision: 'approved_by_dad' | 'declined_by_dad' | 'undo';
    reply_message: string | null;
    pin_verified?: boolean;
    override_op_id?: string | null;
    override_resolved_at?: string | null;
    nowMs?: number;
  }): { applied: boolean; reason?: VideoPermissionOverrideReason; audit?: RelayVideoPermissionAuditRecord };

  putActivityDigest(child_id: string, digest: ActivityDetailedDigestRequest, nowMs?: number): RelayStoredActivityDigest;
  getActivityDigest(child_id: string, digest_id: string): RelayStoredActivityDigest | null;
  listActivityDigests(opts: { child_id: string; since_iso?: string; until_iso?: string; limit?: number }): RelayStoredActivityDigest[];

  putHomeworkSnapshot(snapshot: HomeworkSyncEnvelope, nowMs?: number): HomeworkSyncEnvelope;
  getHomeworkSnapshot(child_id: string): HomeworkSyncEnvelope | null;
  syncHomeworkForChild(child_id: string, checkins: HomeworkCheckinInput[], nowMs?: number): HomeworkSyncEnvelope;

  upsertKarmaState(child_id: string, payload: KarmaSyncRequest, nowMs?: number): RelayStoredKarmaState;
  getKarmaState(child_id: string): RelayStoredKarmaState | null;

  // Audit & event notifications
  appendAudit(entry: RelayAuditEntry): void;
  listAudit(limit?: number): RelayAuditEntry[];
  subscribeChildEvents(child_id: string, listener: () => void): () => void;

  close(): void;
}
