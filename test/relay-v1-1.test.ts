/**
 * Additive v1.1 relay tests (GST-5739):
 *   1. Low-finding hardening (01M99H360Z07DMNXJYP54JBZ29): reject finalized_reconciler_record
 *      unless expected_reconciler_generation is present and consistent.
 *   2. bobochang.youtube.video_permission.v1: deterministic isolated AI policy evaluator,
 *      high/blocked/profanity safety floor, 10-min undoable audit entry, parent custom reply_message,
 *      and parent override within the undo window.
 *   3. bobochang.activity.detailed_digest.v1: validated, sanitized digest storage, window queries,
 *      cross-child isolation, and inert GHome Parent Digest card emission.
 *   4. bobochang.homework.sync.v1: sanitized per-child Schoology snapshot push (store/IPC/CLI),
 *      kid completion check-ins, url_redacted enforcement, and photo/secret rejection.
 *   5. bobochang.karma.sync.v1: conscientious-citizen karma/bedtime bonus sync, cross-child
 *      spoof refusal, and zero-meal-photo enforcement.
 *
 * Strictly generic placeholders (child-a, child-b, parent-a, school-a, example-channel).
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from '../src/core/spawn.ts';
import { runRelayIsolationCanary } from '../src/relay/canary.ts';
import {
  normalizeGHomeDecision,
  parseStrictPushDecisionEntry,
  readGHomeResolvedFile,
  reconcileResolvedEntries,
  reconcileSingleSyncEntry,
} from '../src/relay/harness/ghome-reconciler.ts';
import { OpenClawAdapter } from '../src/relay/harness/openclaw-adapter.ts';
import {
  createIpcBackedTransport,
  createStoreBackedTransport,
  loadRelayPolicyFile,
  RelayListener,
} from '../src/relay/listener.ts';
import {
  RELAY_SQLITE_ADDITIVE_SCHEMA_VERSION,
  RELAY_SQLITE_SCHEMA_VERSION,
} from '../src/relay/store-sqlite-open.ts';
import { executeRelayTool, type RelayToolContext, type RelayToolResult } from '../src/relay/operations.ts';
import { validateIntentPayload, validateRelayToolInput, validateRelayToolOutput } from '../src/relay/schema.ts';
import { startRelayMcpServer } from '../src/relay/mcp-server.ts';
import { openSqliteRelayStore, type SqliteRelayStore } from '../src/relay/store-sqlite.ts';
import { RELAY_ACCEPT_HEADER } from '../src/relay/types.ts';
import {
  RELAY_V1_1_INTENTS,
  type ActivityDetailedDigestRequest,
  type HomeworkSyncEnvelope,
  type RelayReconcilerRecord,
  type RelayTokenPrincipal,
  type VideoPermissionRequest,
} from '../src/relay/types.ts';
import {
  RELAY_UPSTREAM_PREFIX,
  RELAY_UPSTREAM_SECRET_HEADER,
  createUpstreamIpcClient,
  startUpstreamIpcServer,
  type UpstreamIpcServerHandle,
} from '../src/relay/upstream-ipc.ts';
import { evaluateVideoPermissionPolicy } from '../src/relay/video-permission-policy.ts';

const REPO = join(import.meta.dir, '..');
const CANARY = { release_sha: 'release-v11-test-1', config_hash: 'config-v11-test-1' };
const ENV_NEEDLE = ['fixture', 'v11', 'needle', '9876'].join('-');
const ENV = { RELAY_V11_API_KEY: ENV_NEEDLE };
const FAKE_SECRET = `${['sk', 'ant', 'api03'].join('-')}-${'Xy2z'.repeat(24)}`;
const HOST_PATH = `/${['home', 'parent-a', 'private'].join('/')}/notes.md`;
const VIDEO_ID = 'abc12345678';
const CHANNEL_ID = 'UCexamplechannel00000001';
const REQ_UUID = '01940000-0000-7000-8000-000000000001';
const DIGEST_UUID = '01940000-0000-7000-8000-000000000002';
const BASE_NOW = Date.parse('2026-12-08T18:00:00.000Z');

let workDir: string;
let relayDir: string;
let ghomeDir: string;
let store: SqliteRelayStore;
let childA: RelayTokenPrincipal;
let childB: RelayTokenPrincipal;

function ctxFor(principal: RelayTokenPrincipal, nowMs = BASE_NOW): RelayToolContext {
  return { store, principal, canary: CANARY, env: ENV, now: () => nowMs };
}

function okOutput(result: RelayToolResult): Record<string, unknown> {
  if (!result.ok) throw new Error(`expected ok tool result, got ${result.code}: ${result.message}`);
  return result.output;
}

function validVideoPermissionReq(over: Partial<VideoPermissionRequest> = {}): VideoPermissionRequest {
  return {
    request_id: REQ_UUID,
    video_id: VIDEO_ID,
    video_title: 'How Orbital Rockets Reach Space',
    channel_id: CHANNEL_ID,
    channel_title: 'example-channel',
    duration_seconds: 620,
    thumbnail_url: `https://i.ytimg.com/vi/${VIDEO_ID}/hqdefault.jpg`,
    explanation_mode: 'written',
    explanation_text: 'I want to watch this video because we are learning about orbital mechanics in science class.',
    intelligibility_score: 0.88,
    safety_scan: {
      risk_level: 'low',
      profanity_count: 0,
      profanity_per_minute: 0,
      flags: [],
    },
    allow_ai_instant_decision: true,
    ...over,
  };
}

function validDetailedDigest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    digest_id: DIGEST_UUID,
    window_start_iso: '2026-12-08T14:00:00.000Z',
    window_end_iso: '2026-12-08T17:30:00.000Z',
    child_age_band: 'age_9_12',
    total_watch_minutes: 35,
    watched_items: [
      {
        video_id: VIDEO_ID,
        title: 'How Orbital Rockets Reach Space',
        channel_title: 'example-channel',
        watched_seconds: 600,
        duration_seconds: 620,
        completion_ratio: 0.97,
        topics: ['space', 'engineering'],
      },
    ],
    interactions: {
      searches: ['how rocket nozzles work'],
      likes_count: 2,
      not_interested_count: 1,
      permission_requests_count: 1,
      ask_bobo_topics: ['orbital mechanics', 'fractions'],
      games_played: [{ id: 'chess-puzzles', title: 'Chess Puzzles', minutes: 15 }],
      chores_completed: 2,
    },
    emerging_interests: [
      {
        topic: 'Orbital Mechanics',
        summary: 'Deep dive into rocket staging and satellite orbits.',
        confidence: 0.91,
      },
    ],
    blocked_moderation_summary: {
      total_blocked: 3,
      by_reason: {
        profanity: 1,
        dangerous: 1,
        inappropriate: 0,
        shorts_stripped: 1,
      },
      sample_blocked_titles: ['Blocked clickbait stunt'],
    },
    ...over,
  };
}

function validHomeworkEnvelope(childId = 'child-a', over: Partial<HomeworkSyncEnvelope> = {}): HomeworkSyncEnvelope {
  return {
    child_id: childId,
    synced_at_iso: '2026-12-08T17:45:00.000Z',
    assignments: [
      {
        assignment_id: 'hw-math-101',
        source: 'schoology',
        course_name: 'Grade 5 Math (school-a)',
        title: 'Fractions worksheet chapter 4',
        due_at_iso: '2026-12-09T01:00:00.000Z',
        status: 'pending',
        estimated_minutes: 20,
        reward_karma_points: 15,
        reward_bonus_watch_minutes: 10,
        url_redacted: true,
      },
      {
        assignment_id: 'hw-science-202',
        source: 'parent',
        course_name: 'Science Project',
        title: 'Read two pages on planets',
        due_at_iso: '2026-12-09T02:00:00.000Z',
        status: 'verified_done',
        estimated_minutes: 15,
        reward_karma_points: 10,
        reward_bonus_watch_minutes: 5,
        url_redacted: true,
      },
    ],
    ...over,
  };
}

function validKarmaPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    child_id: 'child-a',
    total_karma: 240,
    level_title: 'Helpful Citizen',
    pillar_scores: {
      kindness: 55,
      responsibility: 60,
      health: 45,
      curiosity: 50,
      honesty: 30,
    },
    bedtime_9pm_streak: 4,
    tomorrow_bonus_watch_minutes: 15,
    meals_completed_today: 2,
    recent_events: [
      {
        event_id: 'karma-evt-01',
        pillar: 'health',
        title: 'Finished lunch plate cleanly',
        points: 10,
        occurred_at_iso: '2026-12-08T19:30:00.000Z',
      },
    ],
    ...over,
  };
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-relay-v11-'));
  chmodSync(workDir, 0o700);
  relayDir = join(workDir, 'relay');
  ghomeDir = join(workDir, 'ghome');
  mkdirSync(relayDir, { recursive: true, mode: 0o700 });
  mkdirSync(ghomeDir, { recursive: true, mode: 0o700 });
  store = openSqliteRelayStore(join(relayDir, 'relay.sqlite'));
  const a = store.mintToken({ device_id: 'tablet-child-a', child_id: 'child-a', role: 'kid_agent' });
  const b = store.mintToken({ device_id: 'tablet-child-b', child_id: 'child-b', role: 'kid_agent' });
  childA = store.authenticateToken(a.token)!;
  childB = store.authenticateToken(b.token)!;
});

afterEach(() => {
  store.close();
  rmSync(workDir, { recursive: true, force: true });
});

describe('01M99H360Z07DMNXJYP54JBZ29: expected_reconciler_generation guard on finalized_reconciler_record', () => {
  test('IPC POST /respond, /respond-chore, and /respond-reward-redeem reject finalized_reconciler_record when expected_reconciler_generation is omitted or mismatched', async () => {
    const ipc: UpstreamIpcServerHandle = await startUpstreamIpcServer({ store, dir: relayDir, env: ENV, now: () => BASE_NOW });
    const secret = readFileSync(ipc.secretPath, 'utf8').trim();
    const rawPost = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`http://localhost${RELAY_UPSTREAM_PREFIX}${path}`, {
        unix: ipc.socketPath,
        method: 'POST',
        headers: {
          [RELAY_UPSTREAM_SECRET_HEADER]: secret,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    try {
      store.applyChoreStarAward({ child_id: 'child-a', op_id: '0'.repeat(32), stars_delta: 20, nowMs: BASE_NOW });
      const chSent = okOutput(
        await executeRelayTool(
          'relay_send',
          {
            kind: 'workflow',
            intent: 'bobochang.youtube.channel_request.v1',
            payload: { channel_id: CHANNEL_ID, reason: 'Science videos' },
            idempotency_key: 'idem-0001',
          },
          ctxFor(childA),
        ),
      );
      const choreSent = okOutput(
        await executeRelayTool(
          'relay_send',
          {
            kind: 'workflow',
            intent: 'bobochang.chore.checkin.v1',
            payload: { rule_id: 'tidy-desk', local_date: '2026-12-08', completed_at: '2026-12-08T18:00:00.000Z' },
            idempotency_key: 'idem-0002',
          },
          ctxFor(childA),
        ),
      );
      const redeemSent = okOutput(
        await executeRelayTool(
          'relay_send',
          {
            kind: 'workflow',
            intent: 'bobochang.reward.redeem.v1',
            payload: { redemption_id: 'redeem-gen-01', reward_id: 'extra-book', cost_stars: 10 },
            idempotency_key: 'idem-0003',
          },
          ctxFor(childA),
        ),
      );

      const pulled = store.pullUpstreamWork({ endpoint_id: 'ep-guard', limit: 10, lease_ms: 60_000, nowMs: BASE_NOW });
      const chWork = pulled.find((w) => w.message_id === chSent.message_id)!;
      const choreWork = pulled.find((w) => w.message_id === choreSent.message_id)!;
      const redeemWork = pulled.find((w) => w.message_id === redeemSent.message_id)!;

      // Mark all three as 'undone' at generation 2 in reconciler state.
      for (const w of [chWork, choreWork, redeemWork]) {
        store.markUpstreamProgress({ op_id: w.op_id, lease_epoch: w.lease_epoch, status: 'awaiting_parent', nowMs: BASE_NOW });
        store.upsertReconcilerState({
          queue_id: w.queue_id,
          op_id: w.op_id,
          message_id: w.message_id,
          child_id: w.child_id,
          intent: w.intent!,
          ghome_op_id: 'gh-1',
          decision: null,
          resolved_at: '2026-12-08T18:01:00.000Z',
          undoable_until: null,
          generation: 2,
          state: 'undone',
          delivered_at: null,
          updated_at: '2026-12-08T18:02:00.000Z',
        });
      }

      const makeFin = (w: typeof chWork, generation = 1): RelayReconcilerRecord => ({
        queue_id: w.queue_id,
        op_id: w.op_id,
        message_id: w.message_id,
        child_id: w.child_id,
        intent: w.intent!,
        ghome_op_id: 'gh-1',
        decision: 'yes',
        resolved_at: '2026-12-08T18:01:00.000Z',
        undoable_until: '2026-12-08T18:11:00.000Z',
        generation,
        state: 'finalized',
        delivered_at: '2026-12-08T18:12:00.000Z',
        updated_at: '2026-12-08T18:12:00.000Z',
      });

      // 1. Omitting expected_reconciler_generation on all three IPC endpoints MUST return 400 and leave state undone!
      const r1 = await rawPost('/respond', {
        op_id: chWork.op_id,
        message_id: chWork.message_id,
        lease_epoch: chWork.lease_epoch,
        status: 'answered',
        response: { decision: 'approved', channel_id: CHANNEL_ID, parent_note: null },
        finalized_reconciler_record: makeFin(chWork),
      });
      expect(r1.status).toBe(400);
      expect(store.getReconcilerState(chWork.queue_id)?.state).toBe('undone');
      expect(store.getWorkByOpId(chWork.op_id)?.status).toBe('awaiting_parent');

      const r2 = await rawPost('/respond-chore', {
        op_id: choreWork.op_id,
        message_id: choreWork.message_id,
        lease_epoch: choreWork.lease_epoch,
        accepted: true,
        stars_delta: 5,
        finalized_reconciler_record: makeFin(choreWork),
      });
      expect(r2.status).toBe(400);
      expect(store.getReconcilerState(choreWork.queue_id)?.state).toBe('undone');
      expect(store.getStarBalance('child-a').total_stars).toBe(20);

      const r3 = await rawPost('/respond-reward-redeem', {
        op_id: redeemWork.op_id,
        message_id: redeemWork.message_id,
        lease_epoch: redeemWork.lease_epoch,
        approved: true,
        finalized_reconciler_record: makeFin(redeemWork),
      });
      expect(r3.status).toBe(400);
      expect(store.getReconcilerState(redeemWork.queue_id)?.state).toBe('undone');
      expect(store.getStarBalance('child-a').total_stars).toBe(20);

      // 2. Mismatched record.generation vs expected_reconciler_generation MUST also return 400!
      const r4 = await rawPost('/respond', {
        op_id: chWork.op_id,
        message_id: chWork.message_id,
        lease_epoch: chWork.lease_epoch,
        status: 'answered',
        response: { decision: 'approved', channel_id: CHANNEL_ID, parent_note: null },
        expected_reconciler_generation: 2,
        finalized_reconciler_record: makeFin(chWork, 5),
      });
      expect(r4.status).toBe(400);

      // 3. Direct store calls without expected_reconciler_generation ALSO fail closed!
      expect(
        store.respondUpstreamWork({
          op_id: chWork.op_id,
          message_id: chWork.message_id,
          lease_epoch: chWork.lease_epoch,
          status: 'answered',
          response: { decision: 'approved', channel_id: CHANNEL_ID, parent_note: null },
          finalized_reconciler_record: makeFin(chWork),
        }),
      ).toEqual({ applied: false, reason: 'stale_epoch' });

      expect(
        store.respondChoreCheckin({
          op_id: choreWork.op_id,
          message_id: choreWork.message_id,
          lease_epoch: choreWork.lease_epoch,
          accepted: true,
          stars_delta: 5,
          finalized_reconciler_record: makeFin(choreWork),
        }),
      ).toEqual({ applied: false, reason: 'stale_epoch' });

      expect(
        store.respondRewardRedeem({
          op_id: redeemWork.op_id,
          message_id: redeemWork.message_id,
          lease_epoch: redeemWork.lease_epoch,
          approved: true,
          finalized_reconciler_record: makeFin(redeemWork),
        }),
      ).toEqual({ applied: false, reason: 'stale_epoch' });
    } finally {
      await ipc.stop();
    }
  });
});

describe('v1.1 additive intent schemas & capability advertising', () => {
  test('all 4 additive intents validate strictly and reject uncontracted media/audio/photo/secret fields', () => {
    expect(RELAY_V1_1_INTENTS).toEqual([
      'bobochang.youtube.video_permission.v1',
      'bobochang.activity.detailed_digest.v1',
      'bobochang.homework.sync.v1',
      'bobochang.karma.sync.v1',
    ]);

    expect(validateIntentPayload('bobochang.youtube.video_permission.v1', 'request', validVideoPermissionReq())).toEqual({ ok: true });
    expect(
      validateIntentPayload('bobochang.youtube.video_permission.v1', 'response', {
        decision: 'approved_by_ai',
        decided_by: 'ai_policy',
        reply_message: 'Enjoy this space video!',
        undoable_until: '2026-12-08T18:10:00.000Z',
        video_id: VIDEO_ID,
      }),
    ).toEqual({ ok: true });

    // Reject non-YouTube thumbnail, raw audio field, short explanation, and data-URI smuggling
    expect(validateIntentPayload('bobochang.youtube.video_permission.v1', 'request', validVideoPermissionReq({ thumbnail_url: 'https://evil.example/thumb.jpg' })).ok).toBe(false);
    expect(validateIntentPayload('bobochang.youtube.video_permission.v1', 'request', validVideoPermissionReq({ thumbnail_url: `https://i.ytimg.com/vi/${VIDEO_ID}/hqdefault.jpg?token=abc` })).ok).toBe(false);
    expect(validateIntentPayload('bobochang.youtube.video_permission.v1', 'request', { ...validVideoPermissionReq(), audio_base64: 'UklGRg==' }).ok).toBe(false);
    expect(validateIntentPayload('bobochang.youtube.video_permission.v1', 'request', validVideoPermissionReq({ explanation_text: 'too short' })).ok).toBe(false);
    expect(validateIntentPayload('bobochang.youtube.video_permission.v1', 'request', validVideoPermissionReq({ explanation_text: 'Please watch data:audio/wav;base64,UklGRg==' })).ok).toBe(false);

    // Detailed digest
    expect(validateIntentPayload('bobochang.activity.detailed_digest.v1', 'request', validDetailedDigest())).toEqual({ ok: true });
    expect(validateIntentPayload('bobochang.activity.detailed_digest.v1', 'request', validDetailedDigest({ window_start_iso: '2026-12-08T19:00:00.000Z', window_end_iso: '2026-12-08T17:00:00.000Z' })).ok).toBe(false);
    expect(validateIntentPayload('bobochang.activity.detailed_digest.v1', 'request', { ...validDetailedDigest(), screenshot_base64: 'AAAA' }).ok).toBe(false);

    // Homework sync
    expect(validateIntentPayload('bobochang.homework.sync.v1', 'request', {})).toEqual({ ok: true });
    expect(validateIntentPayload('bobochang.homework.sync.v1', 'response', validHomeworkEnvelope())).toEqual({ ok: true });
    expect(
      validateIntentPayload('bobochang.homework.sync.v1', 'response', {
        ...validHomeworkEnvelope(),
        assignments: [{ ...validHomeworkEnvelope().assignments[0]!, url_redacted: false }],
      }).ok,
    ).toBe(false);
    expect(
      validateIntentPayload('bobochang.homework.sync.v1', 'response', {
        ...validHomeworkEnvelope(),
        assignments: [{ ...validHomeworkEnvelope().assignments[0]!, title: 'Open https://school-a.example/assignment/1' }],
      }).ok,
    ).toBe(false);
    expect(validateIntentPayload('bobochang.homework.sync.v1', 'request', { photo_bytes: 'AAAA' }).ok).toBe(false);

    // Karma sync
    expect(validateIntentPayload('bobochang.karma.sync.v1', 'request', validKarmaPayload())).toEqual({ ok: true });
    expect(validateIntentPayload('bobochang.karma.sync.v1', 'request', { ...validKarmaPayload(), meal_photo_base64: 'AAAA' }).ok).toBe(false);
    expect(
      validateIntentPayload('bobochang.karma.sync.v1', 'request', {
        ...validKarmaPayload(),
        recent_events: [
          {
            event_id: 'evt-photo',
            pillar: 'health',
            title: 'Meal data:image/jpeg;base64,/9j/4AAQ',
            points: 5,
            occurred_at_iso: '2026-12-08T19:30:00.000Z',
          },
        ],
      }).ok,
    ).toBe(false);

    // Runtime tool validator accepts all 4 v1.1 intents on relay_send & relay_capabilities
    for (const intent of RELAY_V1_1_INTENTS) {
      expect(
        validateRelayToolInput('relay_send', { kind: 'workflow', intent, payload: {}, idempotency_key: 'idem-0004' }),
      ).toEqual({ ok: true });
    }
    expect(
      validateRelayToolOutput('relay_capabilities', {
        caller_id: 'rlt_1',
        child_id: 'child-a',
        role: 'kid_agent',
        upstream_status: 'online',
        last_seen_at: '2026-12-08T18:00:00.000Z',
        supported_intents: [...RELAY_V1_1_INTENTS],
        max_payload_bytes: 32768,
        rate_limit: { remaining: 50, reset_at: '2026-12-08T18:01:00.000Z' },
      }),
    ).toEqual({ ok: true });
  });

  test('RelayListener registers and advertises all 4 v1.1 intents via relay_capabilities', async () => {
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({
      transport: createStoreBackedTransport(store),
      adapter,
    });
    await listener.register();
    const caps = okOutput(await executeRelayTool('relay_capabilities', {}, ctxFor(childA)));
    const supported = caps.supported_intents as string[];
    for (const intent of RELAY_V1_1_INTENTS) {
      expect(supported).toContain(intent);
    }
  });
});

describe('Intent 1: bobochang.youtube.video_permission.v1 — isolated AI evaluator, safety floor, undoable audit & parent reply', () => {
  test('deterministic AI policy safety floor NEVER auto-approves high, blocked, profanity_excessive, or dangerous_activity', () => {
    const blocked = evaluateVideoPermissionPolicy(
      validVideoPermissionReq({
        safety_scan: { risk_level: 'blocked', profanity_count: 0, profanity_per_minute: 0, flags: [] },
        allow_ai_instant_decision: true,
        intelligibility_score: 0.99,
      }),
      BASE_NOW,
    );
    expect(blocked.action).toBe('decline');
    expect(blocked.decision).toBe('declined_by_ai');
    expect(blocked.decided_by).toBe('ai_policy');
    expect(blocked.requires_parent_pin).toBe(true);
    expect(blocked.undoable_until).toBe('2026-12-08T18:10:00.000Z');

    const highAuto = evaluateVideoPermissionPolicy(
      validVideoPermissionReq({
        safety_scan: { risk_level: 'high', profanity_count: 2, profanity_per_minute: 0.3, flags: [] },
        allow_ai_instant_decision: true,
      }),
      BASE_NOW,
    );
    expect(highAuto.action).toBe('decline');
    expect(highAuto.decision).toBe('declined_by_ai');

    const highNoAi = evaluateVideoPermissionPolicy(
      validVideoPermissionReq({
        safety_scan: { risk_level: 'high', profanity_count: 2, profanity_per_minute: 0.3, flags: [] },
        allow_ai_instant_decision: false,
      }),
      BASE_NOW,
    );
    expect(highNoAi.action).toBe('escalate');
    expect(highNoAi.decision).toBe('awaiting_parent');

    // Even if risk_level claims 'low', profanity_excessive or dangerous_activity or high numeric profanity NEVER auto-approves!
    const profanityFlag = evaluateVideoPermissionPolicy(
      validVideoPermissionReq({
        safety_scan: { risk_level: 'low', profanity_count: 1, profanity_per_minute: 0.1, flags: ['profanity_excessive'] },
        allow_ai_instant_decision: true,
      }),
      BASE_NOW,
    );
    expect(profanityFlag.decision).not.toBe('approved_by_ai');
    expect(profanityFlag.decision).toBe('declined_by_ai');

    const profanityCount = evaluateVideoPermissionPolicy(
      validVideoPermissionReq({
        safety_scan: { risk_level: 'low', profanity_count: 6, profanity_per_minute: 2.0, flags: [] },
        allow_ai_instant_decision: true,
      }),
      BASE_NOW,
    );
    expect(profanityCount.decision).not.toBe('approved_by_ai');

    const dangerousFlag = evaluateVideoPermissionPolicy(
      validVideoPermissionReq({
        safety_scan: { risk_level: 'low', profanity_count: 0, profanity_per_minute: 0, flags: ['dangerous_activity'] },
        allow_ai_instant_decision: true,
      }),
      BASE_NOW,
    );
    expect(dangerousFlag.decision).toBe('declined_by_ai');
    expect(dangerousFlag.requires_parent_pin).toBe(true);

    // Spoofed intelligibility_score with gibberish text escalates instead of auto-approving
    const gibberish = evaluateVideoPermissionPolicy(
      validVideoPermissionReq({
        explanation_text: 'asdfghjklm zxcvbnmqwr typlkjhgfd',
        intelligibility_score: 0.99,
      }),
      BASE_NOW,
    );
    expect(gibberish.action).toBe('escalate');
    expect(gibberish.decision).toBe('awaiting_parent');

    // Medium risk or allow_ai_instant_decision=false escalates to parent
    const medium = evaluateVideoPermissionPolicy(
      validVideoPermissionReq({
        safety_scan: { risk_level: 'medium', profanity_count: 0, profanity_per_minute: 0, flags: [] },
      }),
      BASE_NOW,
    );
    expect(medium.action).toBe('escalate');
    expect(medium.decision).toBe('awaiting_parent');

    // Low risk + intelligible + allow_ai_instant_decision -> instant approval + 10-min undo window
    const approved = evaluateVideoPermissionPolicy(validVideoPermissionReq(), BASE_NOW);
    expect(approved.action).toBe('approve');
    expect(approved.decision).toBe('approved_by_ai');
    expect(approved.decided_by).toBe('ai_policy');
    expect(approved.undoable_until).toBe('2026-12-08T18:10:00.000Z');
    expect(typeof approved.reply_message).toBe('string');
    expect((approved.reply_message ?? '').length).toBeGreaterThan(10);
  });

  test('end-to-end low-risk instant AI approval writes 10-min undoable audit entry + GHome card and supports parent override within window', async () => {
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter });
    await listener.register();

    const sent = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq(),
          idempotency_key: 'idem-0005',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );

    const tick = await listener.runOnce(BASE_NOW);
    expect(tick.answered).toBe(1);
    expect(tick.triaged).toBe(0);

    const msg = store.getMessageForChild('child-a', sent.message_id as string, BASE_NOW)!;
    expect(msg.status).toBe('answered');
    expect(msg.response).toMatchObject({
      decision: 'approved_by_ai',
      decided_by: 'ai_policy',
      undoable_until: '2026-12-08T18:10:00.000Z',
      video_id: VIDEO_ID,
    });

    // Audit card emitted to GHome triage-inbox as untrusted_external inert plain text
    const triageFiles = readdirSync(join(ghomeDir, 'triage-inbox')).filter((f) => f.endsWith('.json'));
    expect(triageFiles).toHaveLength(1);
    const card = JSON.parse(readFileSync(join(ghomeDir, 'triage-inbox', triageFiles[0]!), 'utf8'));
    expect(card.untrusted_external).toBe(true);
    expect(card.inert_plain_text).toBe(true);
    expect(card.metadata.ai_decision).toBe('approved_by_ai');
    expect(card.metadata.undoable_until).toBe('2026-12-08T18:10:00.000Z');

    // Audit row persisted in relay_video_permission_audit
    const audit = store.getVideoPermissionAudit(msg.op_id);
    expect(audit).not.toBeNull();
    expect(audit!.decision).toBe('approved_by_ai');
    expect(audit!.undoable_until).toBe('2026-12-08T18:10:00.000Z');

    // Parent overrides AI approval within the 10-min window with a custom reply_message
    const overrideAt = BASE_NOW + 3 * 60_000;
    const overrideOutcome = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      entry: {
        queue_id: `bobochang:${msg.op_id}`,
        op_id: 'gh-override-1',
        action: 'pass',
        decision: 'no',
        bobochang_decision: 'declined_by_dad',
        decided_by: 'parent',
        reply_message: 'Save this rocket video for after dinner.',
        video_id: VIDEO_ID,
        resolved_at: new Date(overrideAt).toISOString(),
      },
      nowMs: overrideAt,
    });
    expect(overrideOutcome).toBe('finalized');

    const updatedAudit = store.getVideoPermissionAudit(msg.op_id)!;
    expect(updatedAudit.override_decision).toBe('declined_by_dad');
    expect(updatedAudit.override_reply_message).toBe('Save this rocket video for after dinner.');

    // Child's relay_poll receives the parent's override decision + custom reply_message
    const polled = okOutput(await executeRelayTool('relay_poll', { cursor: '0' }, ctxFor(childA, overrideAt)));
    const events = polled.events as Array<{ status: string; payload?: Record<string, unknown> }>;
    const last = events[events.length - 1]!;
    expect(last.status).toBe('answered');
    expect(last.payload).toMatchObject({
      decision: 'declined_by_dad',
      decided_by: 'parent',
      reply_message: 'Save this rocket video for after dinner.',
      video_id: VIDEO_ID,
    });
  });

  test('medium-risk request escalates to awaiting_parent, propagates Dad reply_message past 10m undo window, and enforces v1.0/v1.1 decision compatibility', async () => {
    expect(normalizeGHomeDecision({ queue_id: 'bobochang:a', decision: 'yes', bobochang_decision: 'approved_by_dad' })).toBe('yes');
    expect(normalizeGHomeDecision({ queue_id: 'bobochang:a', decision: 'yes', bobochang_decision: 'declined_by_dad' })).toBeNull();
    expect(normalizeGHomeDecision({ queue_id: 'bobochang:a', bobochang_decision: 'declined_by_dad' })).toBe('no');
    expect(() => parseStrictPushDecisionEntry({ queue_id: 'bobochang:a', bobochang_decision: 'made_up' })).toThrow();

    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter });
    await listener.register();

    const sent = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({
            explanation_mode: 'voice_transcript',
            explanation_text: 'My teacher showed part of this experiment\u202E in class today.',
            safety_scan: { risk_level: 'medium', profanity_count: 1, profanity_per_minute: 0.1, flags: ['unverified_channel'] },
          }),
          idempotency_key: 'idem-0006',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );

    const tick = await listener.runOnce(BASE_NOW);
    expect(tick.triaged).toBe(1);
    const msg = store.getMessageForChild('child-a', sent.message_id as string, BASE_NOW)!;
    expect(msg.status).toBe('awaiting_parent');

    // Triage card scrubbed bidi override char and marked untrusted_external
    const cardPath = join(ghomeDir, 'triage-inbox', `${msg.op_id}.json`);
    expect(existsSync(cardPath)).toBe(true);
    const card = JSON.parse(readFileSync(cardPath, 'utf8'));
    expect(card.untrusted_external).toBe(true);
    expect(card.inert_plain_text).toBe(true);
    expect(card.summary).not.toContain('\u202E');

    // Write GHome resolved.json with Dad's approval + custom reply_message
    const resolvedAt = '2026-12-08T18:05:00.000Z';
    const undoUntil = '2026-12-08T18:15:00.000Z';
    writeFileSync(
      join(ghomeDir, 'resolved.json'),
      JSON.stringify({
        schema_version: 2,
        entries: {
          [`bobochang:${msg.op_id}`]: {
            queue_id: `bobochang:${msg.op_id}`,
            op_id: 'gh-parent-approve-1',
            action: 'approve',
            decision: 'yes',
            bobochang_decision: 'approved_by_dad',
            decided_by: 'parent',
            reply_message: 'Sure, watch it after finishing your math sheet!',
            video_id: VIDEO_ID,
            resolved_at: resolvedAt,
            undoable_until: undoUntil,
          },
        },
      }),
      { mode: 0o600 },
    );

    // Before undoable_until: held in awaiting_parent
    const earlyAt = Date.parse('2026-12-08T18:10:00.000Z');
    const early = await listener.reconcileOnce(earlyAt);
    expect(early.observed).toBe(1);
    expect(early.finalized).toBe(0);
    expect(store.getMessageForChild('child-a', sent.message_id as string, earlyAt)?.status).toBe('awaiting_parent');

    // Past undoable_until: finalized with approved_by_dad + Dad's custom reply_message
    const settledAt = Date.parse('2026-12-08T18:16:00.000Z');
    const settled = await listener.reconcileOnce(settledAt);
    expect(settled.finalized).toBe(1);
    const finalMsg = store.getMessageForChild('child-a', sent.message_id as string, settledAt)!;
    expect(finalMsg.status).toBe('answered');
    expect(finalMsg.response).toEqual({
      decision: 'approved_by_dad',
      decided_by: 'parent',
      reply_message: 'Sure, watch it after finishing your math sheet!',
      undoable_until: undoUntil,
      video_id: VIDEO_ID,
    });
  });

  test('blocks secret and host-path payloads in video permission explanation_text', async () => {
    const res1 = await executeRelayTool(
      'relay_send',
      {
        kind: 'workflow',
        intent: 'bobochang.youtube.video_permission.v1',
        payload: validVideoPermissionReq({ explanation_text: `Watch this video key=${FAKE_SECRET}` }),
        idempotency_key: 'idem-0007',
      },
      ctxFor(childA),
    );
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.code).toBe('secret_or_path_blocked');

    const res2 = await executeRelayTool(
      'relay_send',
      {
        kind: 'workflow',
        intent: 'bobochang.youtube.video_permission.v1',
        payload: validVideoPermissionReq({ explanation_text: `Read file at ${HOST_PATH} please` }),
        idempotency_key: 'idem-0008',
      },
      ctxFor(childA),
    );
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.code).toBe('secret_or_path_blocked');
  });
});

describe('Intent 2: bobochang.activity.detailed_digest.v1 — storage, window query, isolation & inert digest card', () => {
  test('stores sanitized detailed digest in relay.sqlite, emits inert GHome card, queries by child/window, and blocks secrets', async () => {
    const ipc = await startUpstreamIpcServer({ store, dir: relayDir, env: ENV, now: () => BASE_NOW });
    const client = createUpstreamIpcClient({ socketPath: ipc.socketPath, secretPath: ipc.secretPath });
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createIpcBackedTransport(client), adapter });
    await listener.register();

    try {
      const sent = okOutput(
        await executeRelayTool(
          'relay_send',
          {
            kind: 'workflow',
            intent: 'bobochang.activity.detailed_digest.v1',
            payload: validDetailedDigest({
              emerging_interests: [
                { topic: 'Space\u202E', summary: 'Curious about orbital rockets and staging.', confidence: 0.9 },
              ],
            }),
            idempotency_key: 'idem-0009',
          },
          ctxFor(childA, BASE_NOW),
        ),
      );

      // Immediately persisted & sanitized in relay_activity_digests for child-a only
      const storedA = store.listActivityDigests({ child_id: 'child-a' });
      expect(storedA).toHaveLength(1);
      expect(storedA[0]!.digest_id).toBe(DIGEST_UUID);
      expect(storedA[0]!.payload.emerging_interests[0]!.topic).toBe('Space');
      expect(store.listActivityDigests({ child_id: 'child-b' })).toHaveLength(0);

      // Queryable over owner-only Unix IPC with time window filters
      const ipcDigests = await client.listActivityDigests({
        child_id: 'child-a',
        since_iso: '2026-12-08T13:00:00.000Z',
        until_iso: '2026-12-08T18:00:00.000Z',
      });
      expect(ipcDigests).toHaveLength(1);
      expect(ipcDigests[0]!.total_watch_minutes).toBe(35);

      // Out-of-window returns empty
      expect(await client.listActivityDigests({ child_id: 'child-a', since_iso: '2026-12-09T00:00:00.000Z' })).toHaveLength(0);

      // RelayListener emits inert GHome Parent Digest card & answers { recorded: true, digest_id }
      const tick = await listener.runOnce(BASE_NOW);
      expect(tick.answered).toBe(1);
      const msg = store.getMessageForChild('child-a', sent.message_id as string, BASE_NOW)!;
      expect(msg.status).toBe('answered');
      expect(msg.response).toEqual({ recorded: true, digest_id: DIGEST_UUID });

      const cardPath = join(ghomeDir, 'triage-inbox', `${msg.op_id}.json`);
      expect(existsSync(cardPath)).toBe(true);
      const card = JSON.parse(readFileSync(cardPath, 'utf8'));
      expect(card.untrusted_external).toBe(true);
      expect(card.inert_plain_text).toBe(true);

      // Secret-bearing digest title is rejected fail-closed and never stored
      const blocked = await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.activity.detailed_digest.v1',
          payload: validDetailedDigest({
            digest_id: '01940000-0000-7000-8000-000000000099',
            emerging_interests: [{ topic: 'Oops', summary: `Leak ${ENV_NEEDLE}`, confidence: 0.5 }],
          }),
          idempotency_key: 'idem-0010',
        },
        ctxFor(childA, BASE_NOW),
      );
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.code).toBe('secret_or_path_blocked');
      expect(store.listActivityDigests({ child_id: 'child-a' })).toHaveLength(1);
    } finally {
      await ipc.stop();
    }
  });
});

describe('Intent 3: bobochang.homework.sync.v1 — Schoology snapshot push, per-child isolation & kid check-ins', () => {
  test('pushes sanitized per-child homework via IPC, answers kid sync with check-in merging, preserves verified_done, and blocks secrets/URLs', async () => {
    const ipc = await startUpstreamIpcServer({ store, dir: relayDir, env: ENV, now: () => BASE_NOW });
    const client = createUpstreamIpcClient({ socketPath: ipc.socketPath, secretPath: ipc.secretPath });

    try {
      await client.putHomeworkSnapshot(validHomeworkEnvelope('child-a'));

      // child-b gets empty assignments (strict per-child isolation)
      const pullB = okOutput(
        await executeRelayTool(
          'relay_send',
          { kind: 'workflow', intent: 'bobochang.homework.sync.v1', payload: {}, idempotency_key: 'idem-0011' },
          ctxFor(childB, BASE_NOW),
        ),
      );
      expect(pullB.status).toBe('answered');
      expect((pullB.response as HomeworkSyncEnvelope).child_id).toBe('child-b');
      expect((pullB.response as HomeworkSyncEnvelope).assignments).toEqual([]);

      // child-a pulls assignments and posts a completion check-in (plus attempt to downgrade verified_done)
      const pullA = okOutput(
        await executeRelayTool(
          'relay_send',
          {
            kind: 'workflow',
            intent: 'bobochang.homework.sync.v1',
            payload: {
              checkins: [
                {
                  assignment_id: 'hw-math-101',
                  completed_at: '2026-12-08T18:05:00.000Z',
                  self_checked: true,
                  needs_parent_review: true,
                },
                {
                  assignment_id: 'hw-science-202',
                  completed_at: '2026-12-08T18:05:00.000Z',
                  self_checked: true,
                },
              ],
            },
            idempotency_key: 'idem-0012',
          },
          ctxFor(childA, BASE_NOW),
        ),
      );
      expect(pullA.status).toBe('answered');
      const envA = pullA.response as HomeworkSyncEnvelope;
      expect(envA.child_id).toBe('child-a');
      expect(envA.synced_at_iso).toBe('2026-12-08T17:45:00.000Z');
      expect(envA.assignments.find((a) => a.assignment_id === 'hw-math-101')?.status).toBe('submitted_by_kid');
      expect(envA.assignments.find((a) => a.assignment_id === 'hw-science-202')?.status).toBe('verified_done');

      // Re-pushing a fresh Schoology snapshot preserves submitted_by_kid while assignment is still pending
      await client.putHomeworkSnapshot(validHomeworkEnvelope('child-a', { synced_at_iso: '2026-12-08T18:30:00.000Z' }));
      const pullA2 = okOutput(
        await executeRelayTool(
          'relay_send',
          { kind: 'workflow', intent: 'bobochang.homework.sync.v1', payload: {}, idempotency_key: 'idem-0013' },
          ctxFor(childA, BASE_NOW + 30 * 60_000),
        ),
      );
      const envA2 = pullA2.response as HomeworkSyncEnvelope;
      expect(envA2.synced_at_iso).toBe('2026-12-08T18:30:00.000Z');
      expect(envA2.assignments.find((a) => a.assignment_id === 'hw-math-101')?.status).toBe('submitted_by_kid');

      // Secret-bearing or unredacted homework snapshot is rejected fail-closed over IPC
      await expect(
        client.putHomeworkSnapshot({
          ...validHomeworkEnvelope('child-a'),
          assignments: [{ ...validHomeworkEnvelope('child-a').assignments[0]!, title: `Secret ${ENV_NEEDLE}` }],
        }),
      ).rejects.toThrow();

      await expect(
        client.putHomeworkSnapshot({
          ...validHomeworkEnvelope('child-a'),
          assignments: [{ ...validHomeworkEnvelope('child-a').assignments[0]!, url_redacted: false as unknown as true }],
        }),
      ).rejects.toThrow();
    } finally {
      await ipc.stop();
    }
  });
});

describe('Intent 4: bobochang.karma.sync.v1 — conscientious citizen karma, bedtime bonus & zero meal photos', () => {
  test('syncs karma state atomically, blocks cross-child spoofing, rejects photos/secrets, and exposes read over Unix IPC', async () => {
    const ipc = await startUpstreamIpcServer({ store, dir: relayDir, env: ENV, now: () => BASE_NOW });
    const client = createUpstreamIpcClient({ socketPath: ipc.socketPath, secretPath: ipc.secretPath });

    try {
      const res = okOutput(
        await executeRelayTool(
          'relay_send',
          {
            kind: 'workflow',
            intent: 'bobochang.karma.sync.v1',
            payload: validKarmaPayload(),
            idempotency_key: 'idem-0014',
          },
          ctxFor(childA, BASE_NOW),
        ),
      );
      expect(res.status).toBe('answered');
      expect(res.response).toMatchObject({
        recorded: true,
        child_id: 'child-a',
        total_karma: 240,
        level_title: 'Helpful Citizen',
        bedtime_9pm_streak: 4,
        tomorrow_bonus_watch_minutes: 15,
        meals_completed_today: 2,
      });

      const fetched = await client.getKarmaState('child-a');
      expect(fetched).not.toBeNull();
      expect(fetched!.total_karma).toBe(240);
      expect(fetched!.bedtime_9pm_streak).toBe(4);
      expect(await client.getKarmaState('child-b')).toBeNull();

      // Cross-child child_id spoofing MUST be rejected with relay_forbidden
      const spoof = await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.karma.sync.v1',
          payload: validKarmaPayload({ child_id: 'child-b' }),
          idempotency_key: 'idem-0015',
        },
        ctxFor(childA, BASE_NOW),
      );
      expect(spoof.ok).toBe(false);
      if (!spoof.ok) expect(spoof.code).toBe('relay_forbidden');

      // Photo attachment payload rejected at schema gate
      const withPhoto = await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.karma.sync.v1',
          payload: { ...validKarmaPayload(), plate_photo_base64: 'iVBORw0KGgo=' },
          idempotency_key: 'idem-0016',
        },
        ctxFor(childA, BASE_NOW),
      );
      expect(withPhoto.ok).toBe(false);
      if (!withPhoto.ok) expect(withPhoto.code).toBe('invalid_params');

      // Secret-bearing karma event title blocked fail-closed
      const withSecret = await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.karma.sync.v1',
          payload: validKarmaPayload({
            recent_events: [
              {
                event_id: 'karma-evt-secret',
                pillar: 'honesty',
                title: `Found secret ${ENV_NEEDLE} in notebook`,
                points: 5,
                occurred_at_iso: '2026-12-08T19:30:00.000Z',
              },
            ],
          }),
          idempotency_key: 'idem-0017',
        },
        ctxFor(childA, BASE_NOW),
      );
      expect(withSecret.ok).toBe(false);
      if (!withSecret.ok) expect(withSecret.code).toBe('secret_or_path_blocked');
    } finally {
      await ipc.stop();
    }
  });
});

describe('CLI v1.1 subcommands & release-SHA isolation canary', () => {
  test('gbrain relay homework-push and digest-list work engine-free in JSON mode', async () => {
    const dbPath = join(relayDir, 'cli-v11.sqlite');
    const hwFile = join(workDir, 'homework.json');
    writeFileSync(hwFile, JSON.stringify(validHomeworkEnvelope('child-a')), { mode: 0o600 });

    const runCli = (args: string[]) =>
      spawnSync(process.execPath, ['--no-env-file', 'src/cli.ts', ...args], {
        cwd: REPO,
        env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
        encoding: 'utf8',
        timeout: 30_000,
      });

    const pushRes = runCli(['relay', 'homework-push', '--file', hwFile, '--direct', '--db-path', dbPath, '--json']);
    expect(pushRes.status, pushRes.stderr).toBe(0);
    const pushed = JSON.parse(pushRes.stdout.trim());
    expect(pushed).toMatchObject({ ok: true, child_id: 'child-a', assignment_count: 2 });

    // Seed a digest and query via CLI digest-list
    const cliStore = openSqliteRelayStore(dbPath);
    try {
      cliStore.putActivityDigest('child-a', validDetailedDigest() as never, BASE_NOW);
    } finally {
      cliStore.close();
    }

    const listRes = runCli(['relay', 'digest-list', '--child', 'child-a', '--db-path', dbPath, '--json']);
    expect(listRes.status, listRes.stderr).toBe(0);
    const listed = JSON.parse(listRes.stdout.trim());
    expect(listed.child_id).toBe('child-a');
    expect(listed.digests).toHaveLength(1);
    expect(listed.digests[0].digest_id).toBe(DIGEST_UUID);
  });

  test('parent override fails cleanly past 10-min undo window, ignores echoed AI entries, and instant AI approval fails closed if audit card is rejected', async () => {
    // 1. Fail-closed when GHome triage adapter rejects the audit card for an AI instant approval
    const rejectingAdapter = new OpenClawAdapter({ ghomeDir });
    rejectingAdapter.submitTriageCard = async () => ({ accepted: false, detail: 'disk_full' });
    const listenerReject = new RelayListener({ transport: createStoreBackedTransport(store), adapter: rejectingAdapter });
    await listenerReject.register();

    const s1 = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({ request_id: '01940000-0000-7000-8000-000000000011' }),
          idempotency_key: 'idem-0018',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    const tickFail = await listenerReject.runOnce(BASE_NOW);
    expect(tickFail.failed).toBe(1);
    expect(store.getMessageForChild('child-a', s1.message_id as string, BASE_NOW)?.status).toBe('failed');

    // 2. Normal AI approval -> echoed AI decision in resolved.json does NOT self-override, and expired override is refused
    const okAdapter = new OpenClawAdapter({ ghomeDir });
    const listenerOk = new RelayListener({ transport: createStoreBackedTransport(store), adapter: okAdapter });
    await listenerOk.register();
    const s2 = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({ request_id: '01940000-0000-7000-8000-000000000012' }),
          idempotency_key: 'idem-0019',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    await listenerOk.runOnce(BASE_NOW);
    const m2 = store.getMessageForChild('child-a', s2.message_id as string, BASE_NOW)!;

    // Echoed AI decision (without decided_by) must NOT self-override as parent
    const echoed = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      entry: {
        queue_id: `bobochang:${m2.op_id}`,
        bobochang_decision: 'approved_by_ai',
        decision: 'yes',
        resolved_at: new Date(BASE_NOW + 1000).toISOString(),
      },
      nowMs: BASE_NOW + 60_000,
    });
    expect(echoed).toBe('ignored');
    expect(store.getVideoPermissionAudit(m2.op_id)?.override_decision).toBeNull();

    // Past the 10-minute undoable_until deadline, override returns window_expired
    const expiredOverride = store.overrideVideoPermissionAudit({
      op_id: m2.op_id,
      decision: 'declined_by_dad',
      reply_message: 'Too late',
      nowMs: BASE_NOW + 11 * 60_000,
    });
    expect(expiredOverride).toEqual({ applied: false, reason: 'window_expired' });
  });

  test('live POST /relay/mcp HTTP server serves all 4 additive v1.1 intents end-to-end', async () => {
    const minted = store.mintToken({ device_id: 'tablet-http-a', child_id: 'child-a', role: 'kid_agent' });
    const ipc = await startUpstreamIpcServer({ store, dir: relayDir, env: ENV });
    const client = createUpstreamIpcClient({ socketPath: ipc.socketPath, secretPath: ipc.secretPath });
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createIpcBackedTransport(client), adapter });
    const mcp = startRelayMcpServer({ store, hostname: '127.0.0.1', port: 0, canary: CANARY, env: ENV });

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const raw = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
      const res = await fetch(mcp.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: RELAY_ACCEPT_HEADER,
          authorization: `Bearer ${minted.token}`,
          'content-length': String(Buffer.byteLength(raw, 'utf8')),
        },
        body: raw,
      });
      const json = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      return { status: res.status, isError: json.result?.isError === true, payload: JSON.parse(json.result!.content![0]!.text) };
    };

    try {
      await listener.register();
      await client.putHomeworkSnapshot(validHomeworkEnvelope('child-a'));

      const caps = await callTool(1, 'relay_capabilities', {});
      expect(caps.status).toBe(200);
      expect(caps.isError).toBe(false);
      for (const intent of RELAY_V1_1_INTENTS) {
        expect(caps.payload.supported_intents).toContain(intent);
      }

      const hw = await callTool(2, 'relay_send', {
        kind: 'workflow',
        intent: 'bobochang.homework.sync.v1',
        payload: {},
        idempotency_key: 'idem-0020',
      });
      expect(hw.isError).toBe(false);
      expect(hw.payload.status).toBe('answered');
      expect(hw.payload.response.assignments).toHaveLength(2);

      const karma = await callTool(3, 'relay_send', {
        kind: 'workflow',
        intent: 'bobochang.karma.sync.v1',
        payload: validKarmaPayload(),
        idempotency_key: 'idem-0021',
      });
      expect(karma.isError).toBe(false);
      expect(karma.payload.status).toBe('answered');
      expect(karma.payload.response.recorded).toBe(true);

      const digest = await callTool(4, 'relay_send', {
        kind: 'workflow',
        intent: 'bobochang.activity.detailed_digest.v1',
        payload: validDetailedDigest(),
        idempotency_key: 'idem-0022',
      });
      expect(digest.isError).toBe(false);

      const vp = await callTool(5, 'relay_send', {
        kind: 'workflow',
        intent: 'bobochang.youtube.video_permission.v1',
        payload: validVideoPermissionReq(),
        idempotency_key: 'idem-0023',
      });
      expect(vp.isError).toBe(false);

      const tick = await listener.runOnce();
      expect(tick.answered).toBe(2);
    } finally {
      await mcp.stop();
      await ipc.stop();
    }
  });

  test('release-SHA isolation canary passes with owner_brain_reads=0 and sentinel_bytes_leaked=0', async () => {
    const receipt = await runRelayIsolationCanary({ host: '127.0.0.1', port: 0 });
    expect(receipt.passed).toBe(true);
    expect(receipt.owner_brain_reads).toBe(0);
    expect(receipt.sentinel_bytes_leaked).toBe(0);
  });
});

describe('Pass-1 review hardening: rollback safety, state-machine cells, bounded override scan & parent kill switch', () => {
  let root: string;
  let dbPath: string;
  let ghomeDir: string;
  let store: SqliteRelayStore;
  let childA: RelayTokenPrincipal;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-relay-v11-p1-'));
    chmodSync(root, 0o700);
    dbPath = join(root, 'relay.sqlite');
    ghomeDir = join(root, 'ghome');
    mkdirSync(ghomeDir, { recursive: true, mode: 0o700 });
    store = openSqliteRelayStore(dbPath);
    const mA = store.mintToken({ device_id: 'dev-a', child_id: 'child-a', role: 'kid_agent' });
    childA = store.authenticateToken(mA.token, BASE_NOW)!;
  });

  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  function ctxFor(principal: RelayTokenPrincipal, nowMs: number = BASE_NOW): RelayToolContext {
    return { store, principal, now: () => nowMs, canary: CANARY, env: ENV };
  }

  test('keeps RELAY_SQLITE_SCHEMA_VERSION=1 with additive_schema_version=2 for v1.0 rollback safety', () => {
    expect(RELAY_SQLITE_SCHEMA_VERSION).toBe(1);
    expect(RELAY_SQLITE_ADDITIVE_SCHEMA_VERSION).toBe(2);
    const db = new Database(dbPath, { readonly: true });
    try {
      const sv = db.prepare('SELECT value FROM relay_meta WHERE key = ?').get('schema_version') as { value: string };
      const av = db.prepare('SELECT value FROM relay_meta WHERE key = ?').get('additive_schema_version') as { value: string };
      expect(sv.value).toBe('1');
      expect(av.value).toBe('2');
    } finally {
      db.close();
    }
  });

  test('state-machine cell: hard-blocked declined_by_ai persists requires_parent_pin=true and supports parent override in window', async () => {
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter });
    await listener.register();

    const sent = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({
            safety_scan: {
              risk_level: 'blocked',
              profanity_count: 0,
              profanity_per_minute: 0,
              flags: ['dangerous_activity'],
            },
          }),
          idempotency_key: 'idem-0024',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    const msgId = sent.message_id as string;
    await listener.runOnce(BASE_NOW + 1_000);

    const msg = store.getMessageForChild('child-a', msgId, BASE_NOW)!;
    const audit = store.getVideoPermissionAudit(msg.op_id)!;
    expect(audit.decision).toBe('declined_by_ai');
    expect(audit.decided_by).toBe('ai_policy');
    expect(audit.requires_parent_pin).toBe(true);

    const overrideAt = BASE_NOW + 2 * 60_000;
    const resolvedPath = join(ghomeDir, 'resolved.json');
    // Unverified push when resolved.json does not contain the parent entry is ignored
    writeFileSync(resolvedPath, JSON.stringify({ entries: {} }), { mode: 0o600 });
    const unverified = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      resolvedPath,
      entry: {
        queue_id: `bobochang:${msg.op_id}`,
        op_id: 'gh-unverified-1',
        action: 'approve',
        decision: 'yes',
        bobochang_decision: 'approved_by_dad',
        decided_by: 'parent',
        reply_message: 'Reviewed with parent PIN.',
        video_id: VIDEO_ID,
        resolved_at: new Date(overrideAt).toISOString(),
      },
      nowMs: overrideAt,
    });
    expect(unverified).toBe('ignored');
    expect(store.getVideoPermissionAudit(msg.op_id)!.override_decision).toBeNull();

    // Without pin_verified=true, hard-blocked override is REFUSED even when resolved.json agrees
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${msg.op_id}`]: {
            queue_id: `bobochang:${msg.op_id}`,
            op_id: 'gh-no-pin-1',
            action: 'approve',
            decision: 'yes',
            bobochang_decision: 'approved_by_dad',
            decided_by: 'parent',
            reply_message: 'No PIN here.',
            video_id: VIDEO_ID,
            resolved_at: new Date(overrideAt).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    const noPin = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      resolvedPath,
      entry: {
        queue_id: `bobochang:${msg.op_id}`,
        op_id: 'gh-no-pin-1',
        action: 'approve',
        decision: 'yes',
        bobochang_decision: 'approved_by_dad',
        decided_by: 'parent',
        reply_message: 'No PIN here.',
        video_id: VIDEO_ID,
        resolved_at: new Date(overrideAt).toISOString(),
      },
      nowMs: overrideAt,
    });
    expect(noPin).toBe('ignored');
    expect(store.getVideoPermissionAudit(msg.op_id)!.override_decision).toBeNull();

    // Once authoritative resolved.json records pin_verified=true, push-sync commits cleanly
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${msg.op_id}`]: {
            queue_id: `bobochang:${msg.op_id}`,
            op_id: 'gh-pin-override-1',
            action: 'approve',
            decision: 'yes',
            bobochang_decision: 'approved_by_dad',
            decided_by: 'parent',
            reply_message: 'Reviewed together with parent PIN.',
            video_id: VIDEO_ID,
            pin_verified: true,
            resolved_at: new Date(overrideAt).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    const verified = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      resolvedPath,
      entry: {
        queue_id: `bobochang:${msg.op_id}`,
        op_id: 'gh-pin-override-1',
        action: 'approve',
        decision: 'yes',
        bobochang_decision: 'approved_by_dad',
        decided_by: 'parent',
        reply_message: 'Stale push text should be ignored in favor of authoritative file.',
        video_id: VIDEO_ID,
        pin_verified: true,
        resolved_at: new Date(overrideAt).toISOString(),
      },
      nowMs: overrideAt,
    });
    expect(verified).toBe('finalized');
    const updated = store.getVideoPermissionAudit(msg.op_id)!;
    expect(updated.requires_parent_pin).toBe(true);
    expect(updated.override_decision).toBe('approved_by_dad');
    expect(updated.override_reply_message).toBe('Reviewed together with parent PIN.');
  });

  test('state-machine cell: awaiting_parent video_permission x parent_decline finalizes response and parent audit row', async () => {
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter });
    await listener.register();

    const sent = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({
            safety_scan: { risk_level: 'medium', profanity_count: 1, profanity_per_minute: 0.1, flags: ['clickbait_slop'] },
          }),
          idempotency_key: 'idem-0025',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    const msgId = sent.message_id as string;
    await listener.runOnce(BASE_NOW + 1_000);
    const msg = store.getMessageForChild('child-a', msgId, BASE_NOW)!;
    expect(msg.status).toBe('awaiting_parent');

    const resolvedAt = BASE_NOW + 60_000;
    const undoUntil = resolvedAt + 10 * 60_000;
    const resolvedPath = join(ghomeDir, 'resolved.json');
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${msg.op_id}`]: {
            queue_id: `bobochang:${msg.op_id}`,
            op_id: 'gh-decline-1',
            action: 'pass',
            decision: 'no',
            bobochang_decision: 'declined_by_dad',
            decided_by: 'parent',
            reply_message: 'Too clickbaity — pick a science channel instead.',
            video_id: VIDEO_ID,
            resolved_at: new Date(resolvedAt).toISOString(),
            undoable_until: new Date(undoUntil).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );

    const finalized = await reconcileResolvedEntries({
      backend: createStoreBackedTransport(store),
      readResult: readGHomeResolvedFile(resolvedPath),
      nowMs: undoUntil + 1_000,
    });
    expect(finalized.finalized).toBe(1);

    const finalMsg = store.getMessageForChild('child-a', msgId, undoUntil + 2_000)!;
    expect(finalMsg.status).toBe('answered');
    expect(finalMsg.response).toMatchObject({
      decision: 'declined_by_dad',
      decided_by: 'parent',
      reply_message: 'Too clickbaity — pick a science channel instead.',
      video_id: VIDEO_ID,
    });
    const polled = okOutput(await executeRelayTool('relay_poll', { cursor: '0' }, ctxFor(childA, undoUntil + 2_000)));
    const events = polled.events as Array<{ status: string; payload?: Record<string, unknown> }>;
    expect(events[events.length - 1]?.payload).toMatchObject({
      decision: 'declined_by_dad',
      decided_by: 'parent',
      reply_message: 'Too clickbaity — pick a science channel instead.',
      video_id: VIDEO_ID,
    });

    const audit = store.getVideoPermissionAudit(msg.op_id)!;
    expect(audit.decision).toBe('declined_by_dad');
    expect(audit.decided_by).toBe('parent');
    expect(audit.reply_message).toBe('Too clickbaity — pick a science channel instead.');
  });

  test('reconcileResolvedEntries skips stale historical resolved.json entries without N+1 audit lookups', async () => {
    const resolvedPath = join(ghomeDir, 'resolved.json');
    const entries: Record<string, unknown> = {};
    const staleAt = new Date(BASE_NOW - 24 * 60 * 60_000).toISOString();
    for (let i = 0; i < 40; i++) {
      const opId = i.toString(16).padStart(32, '0');
      entries[`bobochang:${opId}`] = {
        queue_id: `bobochang:${opId}`,
        op_id: `gh-old-${i}`,
        action: 'approve',
        decision: 'yes',
        resolved_at: staleAt,
      };
    }
    writeFileSync(resolvedPath, JSON.stringify({ entries }), { mode: 0o600 });

    let auditLookups = 0;
    const base = createStoreBackedTransport(store);
    const wrapped = {
      ...base,
      getVideoPermissionAudit: (opId: string) => {
        auditLookups++;
        return base.getVideoPermissionAudit!(opId);
      },
    };
    await reconcileResolvedEntries({ backend: wrapped, readResult: readGHomeResolvedFile(resolvedPath), nowMs: BASE_NOW });
    expect(auditLookups).toBe(0);
  });

  test('parent policy file video_permission_ai_enabled=false disables instant AI approval server-side', async () => {
    const policyPath = join(root, 'policy.json');
    writeFileSync(
      policyPath,
      JSON.stringify({ video_permission_ai_enabled: { 'child-a': false } }),
      { mode: 0o600 },
    );
    const policyProvider = loadRelayPolicyFile(policyPath);
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({
      transport: createStoreBackedTransport(store),
      adapter,
      policyProvider,
    });
    await listener.register();

    const sent = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({ allow_ai_instant_decision: true }),
          idempotency_key: 'idem-0026',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    const msgId = sent.message_id as string;
    const tick = await listener.runOnce(BASE_NOW + 1_000);
    expect(tick.triaged).toBe(1);
    expect(tick.answered).toBe(0);
    const msg = store.getMessageForChild('child-a', msgId, BASE_NOW)!;
    expect(msg.status).toBe('awaiting_parent');
  });

  test('Step-11 regressions: AI-authored entry never settles awaiting_parent, override undo restores AI decision, and stale push op_id is rejected', async () => {
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter });
    await listener.register();

    // 1. Escalated video permission must NOT be settled by an AI-authored resolved.json entry
    const escalated = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({
            safety_scan: { risk_level: 'medium', profanity_count: 0, profanity_per_minute: 0, flags: ['unverified_channel'] },
          }),
          idempotency_key: 'idem-0027',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    const escalatedId = escalated.message_id as string;
    await listener.runOnce(BASE_NOW + 1_000);
    const escalatedMsg = store.getMessageForChild('child-a', escalatedId, BASE_NOW + 1_000)!;
    expect(escalatedMsg.status).toBe('awaiting_parent');

    const resolvedPath = join(ghomeDir, 'resolved.json');
    const resolvedAt = BASE_NOW + 60_000;
    const pastUndo = resolvedAt + 11 * 60_000;
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${escalatedMsg.op_id}`]: {
            queue_id: `bobochang:${escalatedMsg.op_id}`,
            op_id: 'gh-ai-echo-1',
            action: 'approve',
            decision: 'yes',
            bobochang_decision: 'approved_by_ai',
            decided_by: 'ai_policy',
            resolved_at: new Date(resolvedAt).toISOString(),
            undoable_until: new Date(resolvedAt + 10 * 60_000).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    const fileRes = await reconcileResolvedEntries({
      backend: createStoreBackedTransport(store),
      readResult: readGHomeResolvedFile(resolvedPath),
      nowMs: pastUndo,
    });
    expect(fileRes.finalized).toBe(0);
    expect(store.getMessageForChild('child-a', escalatedId, pastUndo)!.status).toBe('awaiting_parent');

    const pushRes = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      entry: {
        queue_id: `bobochang:${escalatedMsg.op_id}`,
        op_id: 'gh-ai-echo-1',
        bobochang_decision: 'approved_by_ai',
        resolved_at: new Date(resolvedAt).toISOString(),
      },
      nowMs: pastUndo,
    });
    expect(pushRes).toBe('ignored');
    expect(store.getMessageForChild('child-a', escalatedId, pastUndo)!.status).toBe('awaiting_parent');

    // 2. Reversible override undo: AI approve -> parent decline -> parent undo restores approved_by_ai
    const aiSent = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq(),
          idempotency_key: 'idem-0028',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    await listener.runOnce(BASE_NOW + 2_000);
    const aiMsg = store.getMessageForChild('child-a', aiSent.message_id as string, BASE_NOW + 2_000)!;
    expect(aiMsg.status).toBe('answered');

    const tOverride = BASE_NOW + 3 * 60_000;
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${aiMsg.op_id}`]: {
            queue_id: `bobochang:${aiMsg.op_id}`,
            op_id: 'gh-ov-2',
            action: 'pass',
            decision: 'no',
            bobochang_decision: 'declined_by_dad',
            decided_by: 'parent',
            reply_message: 'Authoritative decline note.',
            resolved_at: new Date(tOverride).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    // Mismatched stale push op_id is rejected
    const stalePush = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      resolvedPath,
      entry: {
        queue_id: `bobochang:${aiMsg.op_id}`,
        op_id: 'gh-ov-1-stale',
        action: 'pass',
        decision: 'no',
        reply_message: 'Stale note.',
        resolved_at: new Date(tOverride - 10_000).toISOString(),
      },
      nowMs: tOverride,
    });
    expect(stalePush).toBe('ignored');

    // Matching op_id commits authoritative file reply
    const okPush = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      resolvedPath,
      entry: {
        queue_id: `bobochang:${aiMsg.op_id}`,
        op_id: 'gh-ov-2',
        action: 'pass',
        decision: 'no',
        reply_message: 'Ignored push copy',
        resolved_at: new Date(tOverride).toISOString(),
      },
      nowMs: tOverride,
    });
    expect(okPush).toBe('finalized');
    expect(store.getVideoPermissionAudit(aiMsg.op_id)!.override_reply_message).toBe('Authoritative decline note.');

    // Parent undoes their override inside the 10-min window -> restores approved_by_ai
    const tUndo = BASE_NOW + 4 * 60_000;
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${aiMsg.op_id}`]: {
            queue_id: `bobochang:${aiMsg.op_id}`,
            op_id: 'gh-ov-2',
            status: 'undone',
            undone_at: new Date(tUndo).toISOString(),
            resolved_at: new Date(tUndo).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    const undoPass = await reconcileResolvedEntries({
      backend: createStoreBackedTransport(store),
      readResult: readGHomeResolvedFile(resolvedPath),
      nowMs: tUndo,
    });
    expect(undoPass.undone).toBe(1);
    expect(store.getVideoPermissionAudit(aiMsg.op_id)!.override_decision).toBeNull();
    const polled = okOutput(await executeRelayTool('relay_poll', { cursor: '0' }, ctxFor(childA, tUndo)));
    const events = polled.events as Array<{ payload?: Record<string, unknown> }>;
    expect(events[events.length - 1]?.payload).toMatchObject({
      decision: 'approved_by_ai',
      decided_by: 'ai_policy',
    });
  });

  test('Step-11 regressions: prototype-safe policy kill switch, malformed policy rejections, null-ts skip & message_not_answered guard', async () => {
    // Prototype-safe __proto__ child ID in JSON policy file
    const protoPolicyPath = join(root, 'policy-proto.json');
    writeFileSync(protoPolicyPath, '{"video_permission_ai_enabled":{"__proto__":false,"child-a":true}}', { mode: 0o600 });
    const provider = loadRelayPolicyFile(protoPolicyPath);
    expect(provider.allowAiVideoPermission?.('__proto__')).toBe(false);
    expect(provider.allowAiVideoPermission?.('child-a')).toBe(true);
    expect(provider.allowAiVideoPermission?.('child-unknown')).toBeNull();

    // Malformed video_permission_ai_enabled throws
    for (const bad of [null, [], 'yes', { 'child-a': 'no' }]) {
      const badPath = join(root, 'policy-bad.json');
      writeFileSync(badPath, JSON.stringify({ video_permission_ai_enabled: bad }), { mode: 0o600 });
      expect(() => loadRelayPolicyFile(badPath)).toThrow(/video_permission_ai_enabled/);
    }

    // Null-timestamp entry without future undoable_until is skipped in reconcileResolvedEntries
    const resolvedPath = join(ghomeDir, 'resolved.json');
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${'a'.repeat(32)}`]: {
            queue_id: `bobochang:${'a'.repeat(32)}`,
            op_id: 'gh-no-ts',
            action: 'approve',
            decision: 'yes',
          },
        },
      }),
      { mode: 0o600 },
    );
    let lookups = 0;
    const base = createStoreBackedTransport(store);
    await reconcileResolvedEntries({
      backend: {
        ...base,
        getVideoPermissionAudit: (id) => {
          lookups++;
          return base.getVideoPermissionAudit!(id);
        },
      },
      readResult: readGHomeResolvedFile(resolvedPath),
      nowMs: BASE_NOW,
    });
    expect(lookups).toBe(0);

    // Override on a cancelled/unanswered message is refused with message_not_answered
    const q = okOutput(
      await executeRelayTool(
        'relay_send',
        { kind: 'workflow', intent: 'bobochang.youtube.video_permission.v1', payload: validVideoPermissionReq(), idempotency_key: 'idem-0029' },
        ctxFor(childA, BASE_NOW),
      ),
    );
    const qMsg = store.getMessageForChild('child-a', q.message_id as string, BASE_NOW)!;
    store.recordVideoPermissionAudit(
      {
        op_id: qMsg.op_id,
        queue_id: `bobochang:${qMsg.op_id}`,
        request_id: REQ_UUID,
        child_id: 'child-a',
        video_id: VIDEO_ID,
        decision: 'approved_by_ai',
        decided_by: 'ai_policy',
        reply_message: 'ok',
        risk_level: 'low',
        intelligibility_score: 0.9,
        undoable_until: new Date(BASE_NOW + 600_000).toISOString(),
      },
      BASE_NOW,
    );
    const refused = store.overrideVideoPermissionAudit({
      op_id: qMsg.op_id,
      decision: 'declined_by_dad',
      reply_message: 'nope',
      nowMs: BASE_NOW + 10_000,
    });
    expect(refused).toMatchObject({ applied: false, reason: 'message_not_answered' });
  });

  test('Step-11 regressions: homework NFKC URL guard, monotonic synced_at_iso, stale checkin reset, digest UTC query/conflict & immediate quota', async () => {
    // NFKC / zero-width character URL smuggling is caught AFTER sanitization
    expect(() =>
      store.putHomeworkSnapshot(
        {
          child_id: 'child-a',
          synced_at_iso: '2026-12-08T18:00:00.000Z',
          assignments: [
            {
              assignment_id: 'hw-nfkc-1',
              source: 'schoology',
              course_name: 'Math',
              title: 'Open h\u200Bttps://evil.example/secret now',
              due_at_iso: '2026-12-09T18:00:00.000Z',
              status: 'pending',
              estimated_minutes: 15,
              reward_karma_points: 5,
              reward_bonus_watch_minutes: 5,
              url_redacted: true,
            },
          ],
        },
        BASE_NOW,
      ),
    ).toThrow();

    // Monotonic synced_at_iso & removed-assignment check-in cleanup
    store.putHomeworkSnapshot(validHomeworkEnvelope('child-a', { synced_at_iso: '2026-12-08T18:00:00.000Z' }), BASE_NOW);
    store.syncHomeworkForChild(
      'child-a',
      [{ assignment_id: 'hw-math-101', completed_at: '2026-12-08T18:05:00.000Z', self_checked: true }],
      BASE_NOW + 5 * 60_000,
    );
    expect(store.getHomeworkSnapshot('child-a')!.assignments.find((a) => a.assignment_id === 'hw-math-101')!.status).toBe('submitted_by_kid');

    // Older snapshot rejected
    expect(() =>
      store.putHomeworkSnapshot(validHomeworkEnvelope('child-a', { synced_at_iso: '2026-12-08T17:00:00.000Z' }), BASE_NOW + 6 * 60_000),
    ).toThrow(/Stale homework snapshot/);

    // Removing an assignment in a newer snapshot clears its stale check-in so a later re-add starts pending
    store.putHomeworkSnapshot(
      { child_id: 'child-a', synced_at_iso: '2026-12-08T18:10:00.000Z', assignments: [] },
      BASE_NOW + 10 * 60_000,
    );
    store.putHomeworkSnapshot(validHomeworkEnvelope('child-a', { synced_at_iso: '2026-12-08T18:15:00.000Z' }), BASE_NOW + 15 * 60_000);
    expect(store.getHomeworkSnapshot('child-a')!.assignments.find((a) => a.assignment_id === 'hw-math-101')!.status).toBe('pending');

    // Digest UTC offset query (09:30-08:00 == 17:30Z overlaps since=17:00Z) & conflict rejection
    const tzDigest = validDetailedDigest({
      digest_id: '01940000-0000-7000-8000-000000000099',
      window_start_iso: '2026-12-08T08:00:00-08:00',
      window_end_iso: '2026-12-08T09:30:00-08:00',
    }) as unknown as ActivityDetailedDigestRequest;
    store.putActivityDigest('child-a', tzDigest, BASE_NOW);
    const hits = store.listActivityDigests({ child_id: 'child-a', since_iso: '2026-12-08T17:00:00Z' });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.digest_id).toBe('01940000-0000-7000-8000-000000000099');
    expect(() =>
      store.putActivityDigest(
        'child-a',
        validDetailedDigest({
          digest_id: '01940000-0000-7000-8000-000000000099',
          window_start_iso: '2026-12-08T08:00:00-08:00',
          window_end_iso: '2026-12-08T09:30:00-08:00',
          total_watch_minutes: 99,
        }) as unknown as ActivityDetailedDigestRequest,
        BASE_NOW,
      ),
    ).toThrow(/Conflicting payload/);

    // 20 large 100-assignment homework syncs paginate cleanly via relay_poll without output_blocked
    const bigAssignments = Array.from({ length: 100 }, (_, i) => ({
      assignment_id: `hw-big-${i}`,
      source: 'schoology' as const,
      course_name: 'Science',
      title: `Lab notebook problem set number ${i}`,
      due_at_iso: '2026-12-10T18:00:00.000Z',
      status: 'pending' as const,
      estimated_minutes: 15,
      reward_karma_points: 5,
      reward_bonus_watch_minutes: 5,
      url_redacted: true as const,
    }));
    store.putHomeworkSnapshot(
      { child_id: 'child-a', synced_at_iso: '2026-12-08T19:00:00.000Z', assignments: bigAssignments },
      BASE_NOW + 60 * 60_000,
    );
    for (let i = 0; i < 20; i++) {
      const r = okOutput(
        await executeRelayTool(
          'relay_send',
          { kind: 'workflow', intent: 'bobochang.homework.sync.v1', payload: {}, idempotency_key: `big-hw-${String(i).padStart(4, '0')}` },
          ctxFor(childA, BASE_NOW + 60 * 60_000 + i * 1000),
        ),
      );
      expect(r.status).toBe('answered');
    }
    const page1 = okOutput(await executeRelayTool('relay_poll', { cursor: '0', limit: 20 }, ctxFor(childA, BASE_NOW + 61 * 60_000)));
    expect(page1.has_more).toBe(true);
    expect((page1.events as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect((page1.events as unknown[]).length).toBeLessThan(20);

    // 200 active queued messages do NOT block immediate homework.sync or karma.sync
    for (let i = 0; i < 200; i++) {
      const qRes = okOutput(
        await executeRelayTool(
          'relay_send',
          { kind: 'workflow', intent: 'bobochang.chore.list.v1', idempotency_key: `fill-q-${String(i).padStart(4, '0')}` },
          ctxFor(childA, BASE_NOW + 62 * 60_000 + i),
        ),
      );
      expect(qRes.status).toBe('queued');
    }
    const immediateHw = okOutput(
      await executeRelayTool(
        'relay_send',
        { kind: 'workflow', intent: 'bobochang.homework.sync.v1', payload: {}, idempotency_key: 'imm-hw-200' },
        ctxFor(childA, BASE_NOW + 63 * 60_000),
      ),
    );
    expect(immediateHw.status).toBe('answered');
    const immediateKarma = okOutput(
      await executeRelayTool(
        'relay_send',
        { kind: 'workflow', intent: 'bobochang.karma.sync.v1', payload: validKarmaPayload(), idempotency_key: 'imm-km-200' },
        ctxFor(childA, BASE_NOW + 63 * 60_000),
      ),
    );
    expect(immediateKarma.status).toBe('answered');
  });

  test('Step-11 regressions: rejected parent digest card leaves work retryable and 25-item digest passes live HTTP node budget', async () => {
    let acceptCard = false;
    const flakyAdapter = {
      id: 'openclaw',
      version: '1.0.0',
      probeHealth: async () => ({ status: 'online' as const }),
      submitTriageCard: async () => ({ accepted: acceptCard }),
      notifyCrisisAlert: async () => ({ accepted: true }),
      readResolvedEntries: async () => ({ state: 'ok' as const, entries: [] }),
      close: async () => {},
    };
    const listener = new RelayListener({
      transport: createStoreBackedTransport(store),
      adapter: flakyAdapter,
      leaseMs: 5_000,
    });
    await listener.register();

    const sent = okOutput(
      await executeRelayTool(
        'relay_send',
        { kind: 'workflow', intent: 'bobochang.activity.detailed_digest.v1', payload: validDetailedDigest(), idempotency_key: 'idem-0030' },
        ctxFor(childA, BASE_NOW),
      ),
    );
    const firstTick = await listener.runOnce(BASE_NOW + 1_000);
    expect(firstTick.failed).toBe(1);
    expect(store.getMessageForChild('child-a', sent.message_id as string, BASE_NOW + 1_000)!.status).toBe('dispatched');

    // After lease expires and adapter recovers, retry succeeds and answers the message
    acceptCard = true;
    const secondTick = await listener.runOnce(BASE_NOW + 10_000);
    expect(secondTick.answered).toBe(1);
    expect(store.getMessageForChild('child-a', sent.message_id as string, BASE_NOW + 10_000)!.status).toBe('answered');

    // Max 25 watched items with 2 topics each passes live HTTP POST /relay/mcp pre-parser (RELAY_JSON_MAX_NODES=512)
    const minted = store.mintToken({ device_id: 'dev-http', child_id: 'child-a', role: 'kid_agent' });
    const mcp = startRelayMcpServer({ store, hostname: '127.0.0.1', port: 0, canary: CANARY, env: ENV });
    try {
      const fullDigest = validDetailedDigest({
        digest_id: '01940000-0000-7000-8000-000000000077',
        watched_items: Array.from({ length: 25 }, (_, i) => ({
          video_id: `vid${String(i).padStart(8, '0')}`,
          title: `Science Video ${i}`,
          channel_title: 'Channel A',
          watched_seconds: 120,
          duration_seconds: 180,
          completion_ratio: 0.67,
          topics: ['science', 'space'],
        })),
      });
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'relay_send',
          arguments: {
            kind: 'workflow',
            intent: 'bobochang.activity.detailed_digest.v1',
            payload: fullDigest,
            idempotency_key: 'idem-0031',
          },
        },
      });
      const resp = await fetch(mcp.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${minted.token}`,
          'content-type': 'application/json',
          accept: RELAY_ACCEPT_HEADER,
          'content-length': String(Buffer.byteLength(body)),
        },
        body,
      });
      expect(resp.status).toBe(200);
      const parsed = (await resp.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      expect(parsed.result?.isError).toBe(false);
      const payload = JSON.parse(parsed.result?.content?.[0]?.text ?? '{}') as { status?: string };
      expect(payload.status).toBe('queued');
    } finally {
      await mcp.stop();
    }
  });

  test('video permission override fencing: monotonic resolved_at, target op_id undo binding, and post-undo replay fence', async () => {
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter });
    await listener.register();

    const sent = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({ request_id: '01940000-0000-7000-8000-000000000081' }),
          idempotency_key: 'idem-0032',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    await listener.runOnce(BASE_NOW);
    const msg = store.getMessageForChild('child-a', sent.message_id as string, BASE_NOW)!;
    expect(msg.status).toBe('answered');

    let fakeNow = BASE_NOW + 10_000;
    const ipc = await startUpstreamIpcServer({ store, dir: relayDir, env: ENV, now: () => fakeNow });
    const client = createUpstreamIpcClient({ socketPath: ipc.socketPath, secretPath: ipc.secretPath });
    const ipcBackend = createIpcBackedTransport(client);
    try {
      const tA = BASE_NOW + 10_000;
      const tB = BASE_NOW + 20_000;
      const tUndoA = BASE_NOW + 15_000;
      const tUndoB = BASE_NOW + 25_000;
      const tOldAfterUndo = BASE_NOW + 22_000;
      const tC = BASE_NOW + 30_000;

      // 1. Push override A (approved_by_dad) without resolvedPath (default push mode)
      const resA = await reconcileSingleSyncEntry({
        backend: ipcBackend,
        entry: {
          queue_id: `bobochang:${msg.op_id}`,
          op_id: 'gh-ov-a',
          action: 'approve',
          decision: 'yes',
          reply_message: 'Approved A',
          resolved_at: new Date(tA).toISOString(),
        },
        nowMs: tA,
      });
      expect(resA).toBe('finalized');
      expect(store.getVideoPermissionAudit(msg.op_id)?.override_decision).toBe('approved_by_dad');

      // 2. Push newer override B (declined_by_dad) -> supersedes A
      const resB = await reconcileSingleSyncEntry({
        backend: ipcBackend,
        entry: {
          queue_id: `bobochang:${msg.op_id}`,
          op_id: 'gh-ov-b',
          action: 'pass',
          decision: 'no',
          reply_message: 'Declined B',
          resolved_at: new Date(tB).toISOString(),
        },
        nowMs: tB,
      });
      expect(resB).toBe('finalized');
      expect(store.getVideoPermissionAudit(msg.op_id)?.override_decision).toBe('declined_by_dad');
      expect(store.getVideoPermissionAudit(msg.op_id)?.override_reply_message).toBe('Declined B');

      // 3. Delayed replay of earlier approval A MUST NOT overwrite denial B
      const replayA = await reconcileSingleSyncEntry({
        backend: ipcBackend,
        entry: {
          queue_id: `bobochang:${msg.op_id}`,
          op_id: 'gh-ov-a',
          action: 'approve',
          decision: 'yes',
          reply_message: 'Approved A',
          resolved_at: new Date(tA).toISOString(),
        },
        nowMs: tB + 1_000,
      });
      expect(replayA).toBe('ignored');
      expect(store.getVideoPermissionAudit(msg.op_id)?.override_decision).toBe('declined_by_dad');

      // 4. Delayed undo targeting A MUST NOT clear current override B
      const staleUndoA = await reconcileSingleSyncEntry({
        backend: ipcBackend,
        entry: {
          queue_id: `bobochang:${msg.op_id}`,
          op_id: 'gh-ov-a',
          status: 'undone',
          undone_at: new Date(tUndoA).toISOString(),
          resolved_at: new Date(tUndoA).toISOString(),
        },
        nowMs: tB + 2_000,
      });
      expect(staleUndoA).toBe('ignored');
      expect(store.getVideoPermissionAudit(msg.op_id)?.override_decision).toBe('declined_by_dad');

      // 5. Undo targeting B clears B cleanly
      const undoB = await reconcileSingleSyncEntry({
        backend: ipcBackend,
        entry: {
          queue_id: `bobochang:${msg.op_id}`,
          op_id: 'gh-ov-b',
          status: 'undone',
          undone_at: new Date(tUndoB).toISOString(),
          resolved_at: new Date(tUndoB).toISOString(),
        },
        nowMs: tUndoB,
      });
      expect(undoB).toBe('undone');
      expect(store.getVideoPermissionAudit(msg.op_id)?.override_decision).toBeNull();

      // 6. Post-undo replay of B or any older timestamped override is fenced off
      const replayB = await reconcileSingleSyncEntry({
        backend: ipcBackend,
        entry: {
          queue_id: `bobochang:${msg.op_id}`,
          op_id: 'gh-ov-b',
          action: 'pass',
          decision: 'no',
          reply_message: 'Declined B',
          resolved_at: new Date(tB).toISOString(),
        },
        nowMs: tUndoB + 1_000,
      });
      expect(replayB).toBe('ignored');
      const staleNew = await reconcileSingleSyncEntry({
        backend: ipcBackend,
        entry: {
          queue_id: `bobochang:${msg.op_id}`,
          op_id: 'gh-ov-old',
          action: 'approve',
          decision: 'yes',
          reply_message: 'Stale after undo',
          resolved_at: new Date(tOldAfterUndo).toISOString(),
        },
        nowMs: tUndoB + 2_000,
      });
      expect(staleNew).toBe('ignored');
      expect(store.getVideoPermissionAudit(msg.op_id)?.override_decision).toBeNull();

      // 7. A genuinely newer override C after the undo succeeds
      const resC = await reconcileSingleSyncEntry({
        backend: ipcBackend,
        entry: {
          queue_id: `bobochang:${msg.op_id}`,
          op_id: 'gh-ov-c',
          action: 'pass',
          decision: 'no',
          reply_message: 'Fresh decline C',
          resolved_at: new Date(tC).toISOString(),
        },
        nowMs: tC,
      });
      expect(resC).toBe('finalized');
      expect(store.getVideoPermissionAudit(msg.op_id)?.override_decision).toBe('declined_by_dad');
      expect(store.getVideoPermissionAudit(msg.op_id)?.override_reply_message).toBe('Fresh decline C');
    } finally {
      await ipc.stop();
    }
  });

  test('early undo arriving before a delayed parent approval fences both push and periodic paths', async () => {
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter });
    await listener.register();

    // 1. Push path without --resolved-path: AI-declined video gets undo BEFORE delayed approval
    const sentPush = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({
            request_id: '01940000-0000-7000-8000-000000000085',
            safety_scan: {
              risk_level: 'blocked',
              profanity_count: 0,
              profanity_per_minute: 0,
              flags: ['dangerous_activity'],
            },
          }),
          idempotency_key: 'idem-0036',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    await listener.runOnce(BASE_NOW);
    const pushMsg = store.getMessageForChild('child-a', sentPush.message_id as string, BASE_NOW)!;
    expect(pushMsg.status).toBe('answered');
    expect(store.getVideoPermissionAudit(pushMsg.op_id)?.decision).toBe('declined_by_ai');

    const tApprove = BASE_NOW + 10_000;
    const tUndo = BASE_NOW + 15_000;
    const tFresh = BASE_NOW + 30_000;

    // Undo arrives FIRST (before delayed approval)
    await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      entry: {
        queue_id: `bobochang:${pushMsg.op_id}`,
        op_id: 'gh-early-1',
        status: 'undone',
        undone_at: new Date(tUndo).toISOString(),
        resolved_at: new Date(tUndo).toISOString(),
      },
      nowMs: tUndo,
    });
    expect(store.getVideoPermissionAudit(pushMsg.op_id)?.undone_override_op_ids).toContain('gh-early-1');

    // Delayed approval arrives AFTER the early undo -> MUST be refused
    const lateApprove = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      entry: {
        queue_id: `bobochang:${pushMsg.op_id}`,
        op_id: 'gh-early-1',
        action: 'approve',
        decision: 'yes',
        pin_verified: true,
        reply_message: 'Withdrawn approval',
        resolved_at: new Date(tApprove).toISOString(),
      },
      nowMs: tUndo + 2_000,
    });
    expect(lateApprove).toBe('ignored');
    expect(store.getVideoPermissionAudit(pushMsg.op_id)?.override_decision).toBeNull();

    // A genuinely newer approval after the early undo still works
    const freshApprove = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      entry: {
        queue_id: `bobochang:${pushMsg.op_id}`,
        op_id: 'gh-fresh-2',
        action: 'approve',
        decision: 'yes',
        pin_verified: true,
        reply_message: 'Fresh PIN approval',
        resolved_at: new Date(tFresh).toISOString(),
      },
      nowMs: tFresh,
    });
    expect(freshApprove).toBe('finalized');
    expect(store.getVideoPermissionAudit(pushMsg.op_id)?.override_decision).toBe('approved_by_dad');

    // 2. Periodic reconciliation path: resolved.json carries undo while override_decision is null
    const sentPeriodic = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({
            request_id: '01940000-0000-7000-8000-000000000086',
            safety_scan: {
              risk_level: 'blocked',
              profanity_count: 0,
              profanity_per_minute: 0,
              flags: ['dangerous_activity'],
            },
          }),
          idempotency_key: 'idem-0037',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    await listener.runOnce(BASE_NOW);
    const periodicMsg = store.getMessageForChild('child-a', sentPeriodic.message_id as string, BASE_NOW)!;

    const resolvedPath = join(ghomeDir, 'resolved.json');
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${periodicMsg.op_id}`]: {
            queue_id: `bobochang:${periodicMsg.op_id}`,
            op_id: 'gh-periodic-1',
            status: 'undone',
            undone_at: new Date(tUndo).toISOString(),
            resolved_at: new Date(tUndo).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    await reconcileResolvedEntries({
      backend: createStoreBackedTransport(store),
      readResult: readGHomeResolvedFile(resolvedPath),
      nowMs: tUndo,
    });
    expect(store.getVideoPermissionAudit(periodicMsg.op_id)?.undone_override_op_ids).toContain('gh-periodic-1');

    // Delayed push approval for the undone periodic entry MUST be refused
    const latePeriodicApprove = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      entry: {
        queue_id: `bobochang:${periodicMsg.op_id}`,
        op_id: 'gh-periodic-1',
        action: 'approve',
        decision: 'yes',
        pin_verified: true,
        reply_message: 'Delayed approval after periodic undo',
        resolved_at: new Date(tApprove).toISOString(),
      },
      nowMs: tUndo + 3_000,
    });
    expect(latePeriodicApprove).toBe('ignored');
    expect(store.getVideoPermissionAudit(periodicMsg.op_id)?.override_decision).toBeNull();
  });

  test('authoritative AI-authored or external resolved.json entry cannot corroborate a legacy parent approval push', async () => {
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({
      transport: createStoreBackedTransport(store),
      adapter,
      policyProvider: { allowAiVideoPermission: () => false },
    });
    await listener.register();

    const sent = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({ request_id: '01940000-0000-7000-8000-000000000082' }),
          idempotency_key: 'idem-0033',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    await listener.runOnce(BASE_NOW);
    const msg = store.getMessageForChild('child-a', sent.message_id as string, BASE_NOW)!;
    expect(msg.status).toBe('awaiting_parent');

    const resolvedPath = join(ghomeDir, 'resolved.json');
    const tResolved = BASE_NOW + 10_000;
    const tAfterDeadline = BASE_NOW + 12 * 60_000;

    // 1. Authoritative file holds an AI-authored entry matching timestamp & decision
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${msg.op_id}`]: {
            queue_id: `bobochang:${msg.op_id}`,
            op_id: 'gh-ai-1',
            bobochang_decision: 'approved_by_ai',
            decision: 'yes',
            resolved_at: new Date(tResolved).toISOString(),
            undoable_until: new Date(tResolved + 60_000).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    const aiCorroborated = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      resolvedPath,
      entry: {
        queue_id: `bobochang:${msg.op_id}`,
        op_id: 'gh-ai-1',
        decision: 'yes',
        resolved_at: new Date(tResolved).toISOString(),
        undoable_until: new Date(tResolved + 60_000).toISOString(),
      },
      nowMs: tAfterDeadline,
    });
    expect(aiCorroborated).toBe('undone');
    expect(store.getMessageForChild('child-a', sent.message_id as string, tAfterDeadline)?.status).toBe('awaiting_parent');

    // 2. Authoritative file holds a source:'external' entry with newer timestamp
    const tExt = BASE_NOW + 20_000;
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${msg.op_id}`]: {
            queue_id: `bobochang:${msg.op_id}`,
            op_id: 'gh-ext-1',
            source: 'external',
            decision: 'yes',
            resolved_at: new Date(tExt).toISOString(),
            undoable_until: new Date(tExt + 60_000).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    const extCorroborated = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      resolvedPath,
      entry: {
        queue_id: `bobochang:${msg.op_id}`,
        op_id: 'gh-ext-1',
        decision: 'yes',
        resolved_at: new Date(tExt).toISOString(),
        undoable_until: new Date(tExt + 60_000).toISOString(),
      },
      nowMs: tAfterDeadline,
    });
    expect(extCorroborated).toBe('undone');
    expect(store.getMessageForChild('child-a', sent.message_id as string, tAfterDeadline)?.status).toBe('awaiting_parent');

    // 3. Mismatched op_id between push and authoritative parent entry is also rejected
    const tMismatch = BASE_NOW + 30_000;
    writeFileSync(
      resolvedPath,
      JSON.stringify({
        entries: {
          [`bobochang:${msg.op_id}`]: {
            queue_id: `bobochang:${msg.op_id}`,
            op_id: 'gh-real-parent',
            decision: 'yes',
            resolved_at: new Date(tMismatch).toISOString(),
            undoable_until: new Date(tMismatch + 60_000).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    const mismatchOp = await reconcileSingleSyncEntry({
      backend: createStoreBackedTransport(store),
      resolvedPath,
      entry: {
        queue_id: `bobochang:${msg.op_id}`,
        op_id: 'gh-other-push',
        decision: 'yes',
        resolved_at: new Date(tMismatch).toISOString(),
        undoable_until: new Date(tMismatch + 60_000).toISOString(),
      },
      nowMs: tAfterDeadline,
    });
    expect(mismatchOp).toBe('undone');
    expect(store.getMessageForChild('child-a', sent.message_id as string, tAfterDeadline)?.status).toBe('awaiting_parent');
  });

  test('video permission audit rejects missing message, mismatched child, non-video intent, or mismatched video/request id', async () => {
    const vpSent = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({ request_id: '01940000-0000-7000-8000-000000000083' }),
          idempotency_key: 'idem-0034',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    const vpMsg = store.getMessageForChild('child-a', vpSent.message_id as string, BASE_NOW)!;

    const choreSent = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.chore.list.v1',
          idempotency_key: 'idem-0035',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    const choreMsg = store.getMessageForChild('child-a', choreSent.message_id as string, BASE_NOW)!;

    const baseAudit = {
      op_id: vpMsg.op_id,
      queue_id: `bobochang:${vpMsg.op_id}`,
      request_id: '01940000-0000-7000-8000-000000000083',
      child_id: 'child-a',
      video_id: VIDEO_ID,
      decision: 'approved_by_ai' as const,
      decided_by: 'ai_policy' as const,
      reply_message: 'ok',
      risk_level: 'low' as const,
      intelligibility_score: 0.9,
      undoable_until: new Date(BASE_NOW + 600_000).toISOString(),
    };

    const ipc = await startUpstreamIpcServer({ store, dir: relayDir, env: ENV, now: () => BASE_NOW });
    const client = createUpstreamIpcClient({ socketPath: ipc.socketPath, secretPath: ipc.secretPath });
    try {
      // Missing relay_messages row
      const missingOp = 'f'.repeat(32);
      await expect(
        client.recordVideoPermissionAudit({ ...baseAudit, op_id: missingOp, queue_id: `bobochang:${missingOp}` }),
      ).rejects.toThrow(/400 audit_message_mismatch/);

      // Child mismatch (child-b audit targeting child-a's op_id)
      await expect(
        client.recordVideoPermissionAudit({ ...baseAudit, child_id: 'child-b' }),
      ).rejects.toThrow(/400 audit_message_mismatch/);

      // Non-video intent message
      await expect(
        client.recordVideoPermissionAudit({ ...baseAudit, op_id: choreMsg.op_id, queue_id: `bobochang:${choreMsg.op_id}` }),
      ).rejects.toThrow(/400 audit_message_mismatch/);

      // Mismatched video_id
      await expect(
        client.recordVideoPermissionAudit({ ...baseAudit, video_id: 'zzzzzzzzzzz' }),
      ).rejects.toThrow(/400 audit_message_mismatch/);

      // Mismatched request_id
      await expect(
        client.recordVideoPermissionAudit({ ...baseAudit, request_id: '01940000-0000-7000-8000-000000000099' }),
      ).rejects.toThrow(/400 audit_message_mismatch/);

      expect(store.getVideoPermissionAudit(vpMsg.op_id)).toBeNull();
      expect(store.getVideoPermissionAudit(choreMsg.op_id)).toBeNull();
    } finally {
      await ipc.stop();
    }
  });

  test('post-normalization digest scan rejects zero-width-split host path or credential before storage', () => {
    const sneakyPath = ['/', '\u200B', 'Users/alice-example/private'].join('');
    const sneakyDigest = validDetailedDigest({
      digest_id: '01940000-0000-7000-8000-000000000084',
      watched_items: [
        {
          video_id: VIDEO_ID,
          title: `Watched ${sneakyPath}`,
          channel_title: 'Channel A',
          watched_seconds: 120,
          duration_seconds: 180,
          completion_ratio: 0.67,
          topics: ['science'],
        },
      ],
    }) as unknown as ActivityDetailedDigestRequest;

    expect(() => store.putActivityDigest('child-a', sneakyDigest, BASE_NOW)).toThrow(/secret- or path-bearing/);
    expect(store.getActivityDigest('child-a', '01940000-0000-7000-8000-000000000084')).toBeNull();
  });

  test('homework-push and sync-decision CLI do not echo malformed JSON contents to stderr', () => {
    const badPath = join(root, 'malformed-export.json');
    const cliDb = join(relayDir, 'cli-malformed.sqlite');
    const marker = 'UNQUOTED_PRIVATE_SCHOOL_NOTE_991';
    writeFileSync(badPath, `{ "title": ${marker} }`, { mode: 0o600 });

    const runCli = (args: string[]) =>
      spawnSync(process.execPath, ['--no-env-file', 'src/cli.ts', ...args], {
        cwd: REPO,
        env: { ...process.env, GBRAIN_HOME: root, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
        encoding: 'utf8',
        timeout: 30_000,
      });

    const hwRes = runCli(['relay', 'homework-push', '--file', badPath, '--direct', '--db-path', cliDb]);
    expect(hwRes.status).not.toBe(0);
    expect(hwRes.stderr).toContain('Invalid JSON in --file');
    expect(hwRes.stderr).not.toContain(marker);

    const sdRes = runCli(['relay', 'sync-decision', '--file', badPath, '--direct', '--db-path', cliDb]);
    expect(sdRes.status).not.toBe(0);
    expect(sdRes.stderr).toContain('Invalid JSON in --file');
    expect(sdRes.stderr).not.toContain(marker);
  });

  test('FIX-280776: explicit simulated nowMs survives pre-rollover, live post-rollover, and far-future wall clocks while 7-day TTL still expires under fixture time', async () => {
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
    const earlyAt = Date.parse('2026-12-08T18:10:00.000Z');
    const settledAt = Date.parse('2026-12-08T18:16:00.000Z');
    const wallClocks = [
      { label: 'pre-rollover', nowMs: Date.parse('2026-12-10T00:00:00.000Z'), expectOmittedExpired: false },
      { label: 'live-wall-clock', nowMs: null, expectOmittedExpired: Date.now() >= BASE_NOW + SEVEN_DAYS_MS },
      { label: 'post-rollover', nowMs: BASE_NOW + SEVEN_DAYS_MS + 60_000, expectOmittedExpired: true },
      { label: 'far-future', nowMs: Date.parse('2099-01-01T00:00:00.000Z'), expectOmittedExpired: true },
    ] as const;

    for (const [idx, scenario] of wallClocks.entries()) {
      const adapter = new OpenClawAdapter({ ghomeDir });
      const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter });
      await listener.register();
      const explicitIdem = `idem-07${idx}`;
      const sent = okOutput(
        await executeRelayTool(
          'relay_send',
          {
            kind: 'workflow',
            intent: 'bobochang.youtube.video_permission.v1',
            payload: validVideoPermissionReq({
              request_id: `01940000-0000-7000-8000-0000000007${idx}1`,
              safety_scan: { risk_level: 'medium', profanity_count: 0, profanity_per_minute: 0, flags: ['unverified_channel'] },
            }),
            idempotency_key: explicitIdem,
          },
          ctxFor(childA, BASE_NOW),
        ),
      );
      await listener.runOnce(BASE_NOW);
      const msg = store.getMessageForChild('child-a', sent.message_id as string, BASE_NOW)!;
      expect(msg.status).toBe('awaiting_parent');

      writeFileSync(
        join(ghomeDir, 'resolved.json'),
        JSON.stringify({
          schema_version: 2,
          entries: {
            [`bobochang:${msg.op_id}`]: {
              queue_id: `bobochang:${msg.op_id}`,
              op_id: `gh-fix-280776-${idx}`,
              action: 'approve',
              decision: 'yes',
              bobochang_decision: 'approved_by_dad',
              decided_by: 'parent',
              reply_message: 'Approved deterministically',
              video_id: VIDEO_ID,
              resolved_at: '2026-12-08T18:05:00.000Z',
              undoable_until: '2026-12-08T18:15:00.000Z',
            },
          },
        }),
        { mode: 0o600 },
      );

      // Isolated Date.now override for this single assertion block only.
      const spy = scenario.nowMs === null ? null : spyOn(Date, 'now').mockReturnValue(scenario.nowMs);
      try {
        const early = await listener.reconcileOnce(earlyAt);
        expect(early.observed).toBe(1);
        expect(early.finalized).toBe(0);
        // With explicit simulated timestamp: holds awaiting_parent regardless of wall clock.
        expect(store.getMessageForChild('child-a', sent.message_id as string, earlyAt)?.status).toBe('awaiting_parent');

        const settled = await listener.reconcileOnce(settledAt);
        expect(settled.finalized).toBe(1);
        const finalMsg = store.getMessageForChild('child-a', sent.message_id as string, settledAt)!;
        expect(finalMsg.status).toBe('answered');

        // Separate awaiting_parent message: verify omitting nowMs reproduces the old wall-clock rollover expiry.
        const omitIdem = `idem-08${idx}`;
        const sentOmit = okOutput(
          await executeRelayTool(
            'relay_send',
            {
              kind: 'workflow',
              intent: 'bobochang.youtube.video_permission.v1',
              payload: validVideoPermissionReq({
                request_id: `01940000-0000-7000-8000-0000000007${idx}2`,
                safety_scan: { risk_level: 'medium', profanity_count: 0, profanity_per_minute: 0, flags: ['unverified_channel'] },
              }),
              idempotency_key: omitIdem,
            },
            ctxFor(childA, BASE_NOW),
          ),
        );
        await listener.runOnce(BASE_NOW);
        const omittedStatus = store.getMessageForChild('child-a', sentOmit.message_id as string)?.status;
        expect(omittedStatus).toBe(scenario.expectOmittedExpired ? 'expired' : 'awaiting_parent');
      } finally {
        spy?.mockRestore();
      }
    }

    // Actual 7-day TTL expiry still triggers strictly under advancing fixture time (no TTL relaxation).
    const adapter = new OpenClawAdapter({ ghomeDir });
    const listener = new RelayListener({ transport: createStoreBackedTransport(store), adapter });
    await listener.register();
    const sentTtl = okOutput(
      await executeRelayTool(
        'relay_send',
        {
          kind: 'workflow',
          intent: 'bobochang.youtube.video_permission.v1',
          payload: validVideoPermissionReq({
            request_id: '01940000-0000-7000-8000-000000000799',
            safety_scan: { risk_level: 'medium', profanity_count: 0, profanity_per_minute: 0, flags: ['unverified_channel'] },
          }),
          idempotency_key: 'idem-0799',
        },
        ctxFor(childA, BASE_NOW),
      ),
    );
    await listener.runOnce(BASE_NOW);
    expect(store.getMessageForChild('child-a', sentTtl.message_id as string, BASE_NOW + SEVEN_DAYS_MS - 1)?.status).toBe('awaiting_parent');
    expect(store.getMessageForChild('child-a', sentTtl.message_id as string, BASE_NOW + SEVEN_DAYS_MS)?.status).toBe('expired');
  });
});
