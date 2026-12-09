/**
 * Frozen JSON Schema literals for the relay MCP surface: the six tools and the
 * thirteen `bobochang.*.v1` intents.
 *
 * They mirror docs/contracts/bobochang-relay-v1.schema.json with `$ref`s
 * inlined; test/relay-security.test.ts pins every one against the vendored
 * file, so a drift on either side fails.
 */
import {
  RELAY_ALL_INTENTS,
  RELAY_ALLOWED_TOOLS,
  RELAY_INTENTS,
  RELAY_MESSAGE_STATUSES,
  RELAY_V1_1_INTENTS,
  type RelayAnyIntentName,
  type RelayIntentName,
  type RelayToolName,
  type RelayV11IntentName,
} from './types.ts';

export type RelaySchema = { readonly [key: string]: unknown };

const str = (extra: Record<string, unknown> = {}): RelaySchema => ({ type: 'string', ...extra });
const int = (minimum?: number, maximum?: number): RelaySchema => ({
  type: 'integer',
  ...(minimum === undefined ? {} : { minimum }),
  ...(maximum === undefined ? {} : { maximum }),
});
const num = (minimum?: number, maximum?: number): RelaySchema => ({
  type: 'number',
  ...(minimum === undefined ? {} : { minimum }),
  ...(maximum === undefined ? {} : { maximum }),
});
const bool: RelaySchema = { type: 'boolean' };
const arr = (items: RelaySchema, extra: Record<string, unknown> = {}): RelaySchema => ({ type: 'array', ...extra, items });
const obj = (properties: Record<string, RelaySchema> | null, required: string[] = []): RelaySchema => ({
  type: 'object',
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
  ...(properties ? { properties } : {}),
});
const pair = (a: string, b: string, first: RelaySchema, second: RelaySchema): RelaySchema => obj({ [a]: first, [b]: second }, [a, b]);
const nullable = (type: string, extra: Record<string, unknown> = {}): RelaySchema => ({ type: [type, 'null'], ...extra });

const DATE_TIME = str({ format: 'date-time' });
const LOCAL_DATE = str({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const CHANNEL_ID = str({ pattern: '^UC[A-Za-z0-9_-]{22}$' });
const VIDEO_ID = str({ pattern: '^[A-Za-z0-9_-]{11}$' });
const UUID = str({ pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' });
const SAFE_ID = str({ pattern: '^[A-Za-z0-9._:-]{1,128}$' });
const YT_THUMBNAIL_URL = str({
  pattern: '^https://(?:i\\d*\\.ytimg\\.com|img\\.youtube\\.com)/[A-Za-z0-9_./-]+$',
  maxLength: 300,
});
const MESSAGE_STATUS = str({ enum: [...RELAY_MESSAGE_STATUSES] });
const MESSAGE_KIND = str({ enum: ['workflow', 'chat'] });
const INTENT_NAME = str({ enum: [...RELAY_INTENTS] });
const ANY_INTENT_NAME = str({ enum: [...RELAY_ALL_INTENTS] });

const RELAY_EVENT = obj(
  {
    event_id: str(),
    message_id: str(),
    thread_id: str(),
    lane: str(),
    status: MESSAGE_STATUS,
    kind: MESSAGE_KIND,
    intent: nullable('string'),
    payload: nullable('object'),
    text: nullable('string'),
    result_ref: nullable('string'),
    result_parts: nullable('integer', { minimum: 1 }),
    created_at: DATE_TIME,
  },
  ['event_id', 'message_id', 'thread_id', 'lane', 'status', 'kind', 'created_at'],
);

export const TOOL_SCHEMAS: Record<RelayToolName, { input: RelaySchema; output: RelaySchema }> = {
  relay_capabilities: {
    input: obj(null),
    output: obj(
      {
        caller_id: str({ minLength: 1 }),
        child_id: str({ minLength: 1 }),
        role: str({ enum: ['kid_agent', 'parent_device'] }),
        upstream_status: str({ enum: ['online', 'asleep', 'offline'] }),
        last_seen_at: nullable('string', { format: 'date-time' }),
        supported_intents: arr(INTENT_NAME),
        max_payload_bytes: int(1024, 32768),
        rate_limit: obj({ remaining: int(0), reset_at: DATE_TIME }, ['remaining', 'reset_at']),
      },
      ['caller_id', 'child_id', 'role', 'upstream_status', 'supported_intents', 'max_payload_bytes', 'rate_limit'],
    ),
  },
  relay_send: {
    input: obj(
      {
        thread_id: str({ minLength: 1, maxLength: 128 }),
        lane: str({ minLength: 1, maxLength: 64 }),
        kind: MESSAGE_KIND,
        intent: INTENT_NAME,
        payload: { type: 'object' },
        text: str({ maxLength: 4000 }),
        idempotency_key: str({ minLength: 8, maxLength: 128 }),
        reply_to: str({ minLength: 1, maxLength: 128 }),
        wait_ms: int(0, 15000),
        ttl_seconds: int(30, 604800),
      },
      ['kind', 'idempotency_key'],
    ),
    output: obj(
      {
        message_id: str({ minLength: 1 }),
        thread_id: str({ minLength: 1 }),
        lane: str({ minLength: 1 }),
        status: MESSAGE_STATUS,
        response: nullable('object'),
        result_ref: nullable('string'),
        result_parts: nullable('integer', { minimum: 1 }),
      },
      ['message_id', 'thread_id', 'lane', 'status'],
    ),
  },
  relay_poll: {
    input: obj({ cursor: str(), thread_id: str(), lane: str(), wait_ms: int(0, 25000), limit: int(1, 50) }),
    output: obj({ cursor: str(), has_more: bool, events: arr(RELAY_EVENT) }, ['cursor', 'events', 'has_more']),
  },
  relay_history: {
    input: obj({ thread_id: str({ minLength: 1 }), lane: str(), before: str(), limit: int(1, 50) }, ['thread_id']),
    output: obj({ thread_id: str(), has_more: bool, messages: arr(RELAY_EVENT) }, ['thread_id', 'messages', 'has_more']),
  },
  relay_result: {
    input: obj({ result_ref: str({ minLength: 1 }), part: int(1) }, ['result_ref']),
    output: obj({ result_ref: str(), part: int(1), total_parts: int(1), content: str() }, ['result_ref', 'part', 'total_parts', 'content']),
  },
  relay_cancel: {
    input: obj({ message_id: str({ minLength: 1 }), reason: str({ maxLength: 256 }) }, ['message_id']),
    output: obj({ message_id: str(), status: MESSAGE_STATUS, cancelled: bool }, ['message_id', 'status', 'cancelled']),
  },
};

export type IntentContract =
  | { shape: 'request_response'; request: RelaySchema; response: RelaySchema }
  | { shape: 'response_flat'; flat: RelaySchema }
  | { shape: 'request_flat'; flat: RelaySchema };

export const INTENT_CONTRACTS: Record<RelayIntentName, IntentContract> = {
  'bobochang.watch_seed.fetch.v1': {
    shape: 'request_response',
    request: obj({ catalog_version: str() }),
    response: obj(
      {
        catalog_version: str(),
        allowed_channel_ids: arr(CHANNEL_ID),
        blocked_channel_ids: arr(CHANNEL_ID),
        blocked_keywords: arr(str()),
        daily_limit_minutes: int(5, 240),
      },
      ['catalog_version', 'allowed_channel_ids', 'blocked_channel_ids', 'daily_limit_minutes'],
    ),
  },
  'bobochang.schedule.sync.v1': {
    shape: 'request_response',
    request: obj({ schedule_version: int(0) }),
    response: obj(
      {
        schedule_version: int(0),
        weekday_limit_minutes: int(5, 240),
        weekend_limit_minutes: int(5, 300),
        bedtime_hour_24: int(17, 23),
        bedtime_minute: int(0, 59),
      },
      ['schedule_version', 'weekday_limit_minutes', 'weekend_limit_minutes', 'bedtime_hour_24', 'bedtime_minute'],
    ),
  },
  'bobochang.chore.list.v1': {
    shape: 'response_flat',
    flat: obj(
      {
        schedule_version: int(1),
        chores: arr(
          obj(
            {
              rule_id: str({ minLength: 1, maxLength: 64 }),
              title: str({ minLength: 1, maxLength: 80 }),
              stars: int(1, 50),
              cadence: str({ enum: ['daily', 'weekday', 'weekend', 'weekly'] }),
            },
            ['rule_id', 'title', 'stars', 'cadence'],
          ),
        ),
      },
      ['schedule_version', 'chores'],
    ),
  },
  'bobochang.chore.checkin.v1': {
    shape: 'request_response',
    request: obj(
      {
        rule_id: str({ minLength: 1 }),
        local_date: LOCAL_DATE,
        completed_at: DATE_TIME,
        evidence_kind: str({ enum: ['on_time_stop', 'chore_tap', 'parent_confirmed'] }),
      },
      ['rule_id', 'local_date', 'completed_at'],
    ),
    response: obj(
      { accepted: bool, stars_awarded: int(0), balance_version: int(0), total_stars: int(0), streak_days: int(0) },
      ['accepted', 'stars_awarded', 'balance_version', 'total_stars'],
    ),
  },
  'bobochang.rewards.balance.v1': {
    shape: 'request_response',
    request: obj(null),
    response: obj(
      {
        balance_version: int(0),
        total_stars: int(0),
        streak_days: int(0),
        available_rewards: arr(obj({ reward_id: str(), title: str(), cost_stars: int(1) }, ['reward_id', 'title', 'cost_stars'])),
      },
      ['balance_version', 'total_stars', 'streak_days'],
    ),
  },
  'bobochang.reward.redeem.v1': {
    shape: 'request_flat',
    flat: obj(
      { redemption_id: str({ minLength: 8, maxLength: 128 }), reward_id: str({ minLength: 1, maxLength: 64 }), cost_stars: int(1, 500) },
      ['redemption_id', 'reward_id', 'cost_stars'],
    ),
  },
  'bobochang.games.allowlist.v1': {
    shape: 'response_flat',
    flat: obj(
      {
        allowlist_version: int(1),
        origins: arr(
          obj(
            {
              id: str({ minLength: 1, maxLength: 64 }),
              title: str({ minLength: 1, maxLength: 80 }),
              origin: str({ pattern: '^https://' }),
              allowed_path_prefixes: arr(str()),
              allow_selfies: bool,
            },
            ['id', 'title', 'origin', 'allowed_path_prefixes', 'allow_selfies'],
          ),
        ),
      },
      ['allowlist_version', 'origins'],
    ),
  },
  'bobochang.youtube.channel_request.v1': {
    shape: 'request_response',
    request: obj({ channel_id: CHANNEL_ID, sample_video_id: VIDEO_ID, reason: str({ minLength: 1, maxLength: 300 }) }, ['channel_id', 'reason']),
    response: obj(
      {
        decision: str({ enum: ['approved', 'declined', 'awaiting_parent'] }),
        channel_id: CHANNEL_ID,
        channel_title: str(),
        parent_note: nullable('string', { maxLength: 300 }),
      },
      ['decision', 'channel_id'],
    ),
  },
  'bobochang.youtube.steering_action.v1': {
    shape: 'request_flat',
    flat: obj(
      {
        action: str({ enum: ['not_interested', 'dont_recommend_channel', 'history_scrub', 'boost_stem_channel'] }),
        target_id: str({ minLength: 1, maxLength: 64 }),
        reason_code: str({ enum: ['parent_downvote', 'shorts_slop', 'age_mismatch', 'parent_boost'] }),
      },
      ['action', 'target_id'],
    ),
  },
  'bobochang.watch_digest.submit.v1': {
    shape: 'request_flat',
    flat: obj(
      {
        date_iso: LOCAL_DATE,
        total_minutes: int(0, 1440),
        non_mfk_video_ids: arr(VIDEO_ID, { maxItems: 100 }),
        topic_slugs: arr(
          str({ enum: ['math', 'science', 'space', 'engineering', 'coding', 'history', 'art', 'music', 'nature', 'puzzles', 'reading', 'other'] }),
          { maxItems: 20 },
        ),
        safety_flag_codes: arr(
          str({ enum: ['pii_blocked', 'topic_blocked', 'jailbreak_blocked', 'crisis_triggered', 'mirror_schema_drift'] }),
          { maxItems: 20 },
        ),
      },
      ['date_iso', 'total_minutes', 'non_mfk_video_ids', 'topic_slugs', 'safety_flag_codes'],
    ),
  },
  'bobochang.crisis.alert.v1': {
    shape: 'request_flat',
    flat: obj({ flag_code: str({ enum: ['self_harm', 'stranger_danger', 'emergency_help'] }), occurred_at: str() }, ['flag_code', 'occurred_at']),
  },
  'bobochang.ask_dad.note.v1': {
    shape: 'request_flat',
    flat: obj({ note_id: str({ minLength: 8, maxLength: 128 }), text: str({ minLength: 1, maxLength: 280 }) }, ['note_id', 'text']),
  },
  'bobochang.device_check.report.v1': {
    shape: 'request_response',
    request: obj(
      {
        report_id: str({ minLength: 1 }),
        app_version: str({ minLength: 1 }),
        all_passed: bool,
        checks: arr({ type: 'object' }),
        sha256: str({ pattern: '^[a-f0-9]{64}$' }),
      },
      ['report_id', 'app_version', 'all_passed', 'checks', 'sha256'],
    ),
    response: obj({ recorded: bool, report_id: str() }, ['recorded', 'report_id']),
  },
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** Contract `$defs` shape per tool (`{ input, output }`), `$ref`s inlined. */
export const RELAY_TOOL_CONTRACTS: Readonly<Record<RelayToolName, RelaySchema>> = deepFreeze(
  Object.fromEntries(RELAY_ALLOWED_TOOLS.map((name) => [name, pair('input', 'output', TOOL_SCHEMAS[name].input, TOOL_SCHEMAS[name].output)])) as Record<RelayToolName, RelaySchema>,
);

const KARMA_PILLAR = str({ enum: ['kindness', 'responsibility', 'health', 'curiosity', 'honesty'] });
const KARMA_PILLAR_SCORES = obj(
  {
    kindness: int(0, 100000),
    responsibility: int(0, 100000),
    health: int(0, 100000),
    curiosity: int(0, 100000),
    honesty: int(0, 100000),
  },
  ['kindness', 'responsibility', 'health', 'curiosity', 'honesty'],
);

/** Additive v1.1 intent contracts (kept separate from frozen v1.0.0 INTENT_CONTRACTS). */
export const V1_1_INTENT_CONTRACTS: Record<RelayV11IntentName, IntentContract> = {
  'bobochang.youtube.video_permission.v1': {
    shape: 'request_response',
    request: obj(
      {
        request_id: UUID,
        video_id: VIDEO_ID,
        video_title: str({ minLength: 1, maxLength: 160 }),
        channel_id: CHANNEL_ID,
        channel_title: str({ minLength: 1, maxLength: 100 }),
        duration_seconds: int(0, 86400),
        thumbnail_url: YT_THUMBNAIL_URL,
        explanation_mode: str({ enum: ['written', 'voice_transcript'] }),
        explanation_text: str({ minLength: 10, maxLength: 500 }),
        intelligibility_score: num(0, 1),
        safety_scan: obj(
          {
            risk_level: str({ enum: ['low', 'medium', 'high', 'blocked'] }),
            profanity_count: int(0, 10000),
            profanity_per_minute: num(0, 1000),
            flags: arr(
              str({
                enum: [
                  'profanity_excessive',
                  'dangerous_activity',
                  'inappropriate_mature',
                  'violence',
                  'clickbait_slop',
                  'unverified_channel',
                ],
              }),
              { maxItems: 16 },
            ),
          },
          ['risk_level', 'profanity_count', 'profanity_per_minute', 'flags'],
        ),
        allow_ai_instant_decision: bool,
      },
      [
        'request_id',
        'video_id',
        'video_title',
        'channel_title',
        'duration_seconds',
        'thumbnail_url',
        'explanation_mode',
        'explanation_text',
        'intelligibility_score',
        'safety_scan',
        'allow_ai_instant_decision',
      ],
    ),
    response: obj(
      {
        decision: str({
          enum: ['approved_by_dad', 'declined_by_dad', 'approved_by_ai', 'declined_by_ai', 'awaiting_parent'],
        }),
        decided_by: str({ enum: ['parent', 'ai_policy'] }),
        reply_message: nullable('string', { maxLength: 300 }),
        undoable_until: nullable('string', { format: 'date-time' }),
        video_id: VIDEO_ID,
      },
      ['decision', 'decided_by', 'reply_message', 'video_id'],
    ),
  },
  'bobochang.activity.detailed_digest.v1': {
    shape: 'request_response',
    request: obj(
      {
        digest_id: UUID,
        window_start_iso: DATE_TIME,
        window_end_iso: DATE_TIME,
        child_age_band: str({ enum: ['age_6_8', 'age_9_12'] }),
        total_watch_minutes: int(0, 10080),
        watched_items: arr(
          obj(
            {
              video_id: VIDEO_ID,
              title: str({ minLength: 1, maxLength: 160 }),
              channel_title: str({ minLength: 1, maxLength: 100 }),
              watched_seconds: int(0, 86400),
              duration_seconds: int(0, 86400),
              completion_ratio: num(0, 1),
              topics: arr(str({ minLength: 1, maxLength: 48 }), { maxItems: 10 }),
            },
            ['video_id', 'title', 'channel_title', 'watched_seconds', 'duration_seconds', 'completion_ratio', 'topics'],
          ),
          { maxItems: 25 },
        ),
        interactions: obj(
          {
            searches: arr(str({ minLength: 1, maxLength: 120 }), { maxItems: 50 }),
            likes_count: int(0, 10000),
            not_interested_count: int(0, 10000),
            permission_requests_count: int(0, 1000),
            ask_bobo_topics: arr(str({ minLength: 1, maxLength: 80 }), { maxItems: 30 }),
            games_played: arr(
              obj(
                {
                  id: str({ minLength: 1, maxLength: 64 }),
                  title: str({ minLength: 1, maxLength: 80 }),
                  minutes: int(0, 1440),
                },
                ['id', 'title', 'minutes'],
              ),
              { maxItems: 30 },
            ),
            chores_completed: int(0, 500),
          },
          [
            'searches',
            'likes_count',
            'not_interested_count',
            'permission_requests_count',
            'ask_bobo_topics',
            'games_played',
            'chores_completed',
          ],
        ),
        emerging_interests: arr(
          obj(
            {
              topic: str({ minLength: 1, maxLength: 80 }),
              summary: str({ minLength: 1, maxLength: 240 }),
              confidence: num(0, 1),
            },
            ['topic', 'summary', 'confidence'],
          ),
          { maxItems: 8 },
        ),
        blocked_moderation_summary: obj(
          {
            total_blocked: int(0, 10000),
            by_reason: obj(
              {
                profanity: int(0, 10000),
                dangerous: int(0, 10000),
                inappropriate: int(0, 10000),
                shorts_stripped: int(0, 10000),
              },
              ['profanity', 'dangerous', 'inappropriate', 'shorts_stripped'],
            ),
            sample_blocked_titles: arr(str({ minLength: 1, maxLength: 160 }), { maxItems: 20 }),
          },
          ['total_blocked', 'by_reason', 'sample_blocked_titles'],
        ),
      },
      [
        'digest_id',
        'window_start_iso',
        'window_end_iso',
        'child_age_band',
        'total_watch_minutes',
        'watched_items',
        'interactions',
        'emerging_interests',
        'blocked_moderation_summary',
      ],
    ),
    response: obj({ recorded: bool, digest_id: UUID }, ['recorded', 'digest_id']),
  },
  'bobochang.homework.sync.v1': {
    shape: 'request_response',
    request: obj({
      since_iso: DATE_TIME,
      checkins: arr(
        obj(
          {
            assignment_id: SAFE_ID,
            completed_at: DATE_TIME,
            self_checked: bool,
            needs_parent_review: bool,
          },
          ['assignment_id', 'completed_at', 'self_checked'],
        ),
        { maxItems: 50 },
      ),
    }),
    response: obj(
      {
        child_id: SAFE_ID,
        synced_at_iso: DATE_TIME,
        assignments: arr(
          obj(
            {
              assignment_id: SAFE_ID,
              source: str({ enum: ['schoology', 'parent'] }),
              course_name: str({ minLength: 1, maxLength: 100 }),
              title: str({ minLength: 1, maxLength: 160 }),
              due_at_iso: nullable('string', { format: 'date-time' }),
              status: str({ enum: ['pending', 'overdue', 'submitted_by_kid', 'verified_done'] }),
              estimated_minutes: int(0, 600),
              reward_karma_points: int(0, 500),
              reward_bonus_watch_minutes: int(0, 180),
              url_redacted: { type: 'boolean', const: true },
            },
            [
              'assignment_id',
              'source',
              'course_name',
              'title',
              'due_at_iso',
              'status',
              'estimated_minutes',
              'reward_karma_points',
              'reward_bonus_watch_minutes',
              'url_redacted',
            ],
          ),
          { maxItems: 100 },
        ),
      },
      ['child_id', 'synced_at_iso', 'assignments'],
    ),
  },
  'bobochang.karma.sync.v1': {
    shape: 'request_response',
    request: obj(
      {
        child_id: SAFE_ID,
        total_karma: int(0, 1000000),
        level_title: str({ minLength: 1, maxLength: 80 }),
        pillar_scores: KARMA_PILLAR_SCORES,
        bedtime_9pm_streak: int(0, 3650),
        tomorrow_bonus_watch_minutes: int(0, 180),
        meals_completed_today: int(0, 10),
        recent_events: arr(
          obj(
            {
              event_id: SAFE_ID,
              pillar: KARMA_PILLAR,
              title: str({ minLength: 1, maxLength: 120 }),
              points: int(-100, 500),
              occurred_at_iso: DATE_TIME,
            },
            ['event_id', 'pillar', 'title', 'points', 'occurred_at_iso'],
          ),
          { maxItems: 50 },
        ),
      },
      [
        'total_karma',
        'level_title',
        'pillar_scores',
        'bedtime_9pm_streak',
        'tomorrow_bonus_watch_minutes',
        'meals_completed_today',
        'recent_events',
      ],
    ),
    response: obj(
      {
        recorded: bool,
        child_id: SAFE_ID,
        total_karma: int(0, 1000000),
        level_title: str({ minLength: 1, maxLength: 80 }),
        pillar_scores: KARMA_PILLAR_SCORES,
        bedtime_9pm_streak: int(0, 3650),
        tomorrow_bonus_watch_minutes: int(0, 180),
        meals_completed_today: int(0, 10),
        synced_at_iso: DATE_TIME,
      },
      [
        'recorded',
        'child_id',
        'total_karma',
        'level_title',
        'pillar_scores',
        'bedtime_9pm_streak',
        'tomorrow_bonus_watch_minutes',
        'meals_completed_today',
        'synced_at_iso',
      ],
    ),
  },
};

export const ALL_INTENT_CONTRACTS: Record<RelayAnyIntentName, IntentContract> = {
  ...INTENT_CONTRACTS,
  ...V1_1_INTENT_CONTRACTS,
};

/** Runtime tool schemas accepting both frozen v1.0.0 and additive v1.1 intents. */
export const RUNTIME_TOOL_SCHEMAS: Record<RelayToolName, { input: RelaySchema; output: RelaySchema }> = {
  ...TOOL_SCHEMAS,
  relay_capabilities: {
    input: TOOL_SCHEMAS.relay_capabilities.input,
    output: obj(
      {
        ...(TOOL_SCHEMAS.relay_capabilities.output.properties as Record<string, RelaySchema>),
        supported_intents: arr(ANY_INTENT_NAME),
      },
      TOOL_SCHEMAS.relay_capabilities.output.required as string[],
    ),
  },
  relay_send: {
    input: obj(
      {
        ...(TOOL_SCHEMAS.relay_send.input.properties as Record<string, RelaySchema>),
        intent: ANY_INTENT_NAME,
      },
      TOOL_SCHEMAS.relay_send.input.required as string[],
    ),
    output: TOOL_SCHEMAS.relay_send.output,
  },
};

/** Contract `$defs` shape per intent (`{ request, response }` or the flat payload), `$ref`s inlined. */
export const RELAY_INTENT_CONTRACTS: Readonly<Record<RelayIntentName, RelaySchema>> = deepFreeze(
  Object.fromEntries(
    RELAY_INTENTS.map((name) => {
      const c = INTENT_CONTRACTS[name];
      return [name, c.shape === 'request_response' ? pair('request', 'response', c.request, c.response) : c.flat];
    }),
  ) as Record<RelayIntentName, RelaySchema>,
);

/** Additive v1.1 intent contract shapes. */
export const RELAY_V1_1_INTENT_CONTRACTS: Readonly<Record<RelayV11IntentName, RelaySchema>> = deepFreeze(
  Object.fromEntries(
    RELAY_V1_1_INTENTS.map((name) => {
      const c = V1_1_INTENT_CONTRACTS[name];
      return [name, c.shape === 'request_response' ? pair('request', 'response', c.request, c.response) : c.flat];
    }),
  ) as Record<RelayV11IntentName, RelaySchema>,
);

/** Which side of the wire each frozen v1.0.0 intent's payload travels on. */
export const RELAY_INTENT_SHAPES: Readonly<Record<RelayIntentName, IntentContract['shape']>> = Object.freeze(
  Object.fromEntries(RELAY_INTENTS.map((name) => [name, INTENT_CONTRACTS[name].shape])) as Record<RelayIntentName, IntentContract['shape']>,
);

/** Which side of the wire each v1.0.0 + v1.1 intent's payload travels on. */
export const RELAY_ALL_INTENT_SHAPES: Readonly<Record<RelayAnyIntentName, IntentContract['shape']>> = Object.freeze(
  Object.fromEntries(RELAY_ALL_INTENTS.map((name) => [name, ALL_INTENT_CONTRACTS[name].shape])) as Record<RelayAnyIntentName, IntentContract['shape']>,
);

const TOOL_DESCRIPTIONS: Record<RelayToolName, string> = {
  relay_capabilities: 'Report the caller identity derived from the bearer token, upstream status, supported intents, and limits.',
  relay_send: 'Send one typed workflow intent (or chat message, when enabled) to the parent side. Idempotent per idempotency_key.',
  relay_poll: 'Read new events for the caller after a cursor, optionally waiting for the next one.',
  relay_history: 'Read earlier events of one of the caller\'s threads, newest first.',
  relay_result: 'Read one part of a chunked result named by a result_ref.',
  relay_cancel: 'Cancel one of the caller\'s messages that has not finished yet.',
};

export interface RelayToolDefinition {
  readonly name: RelayToolName;
  readonly description: string;
  readonly inputSchema: RelaySchema;
}

/** The six MCP tools, canonical order, with frozen draft-2020-12 input schemas. */
export const RELAY_FROZEN_TOOL_DEFINITIONS: readonly RelayToolDefinition[] = deepFreeze(
  RELAY_ALLOWED_TOOLS.map((name) => ({
    name,
    description: TOOL_DESCRIPTIONS[name],
    inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', ...TOOL_SCHEMAS[name].input },
  })),
);
