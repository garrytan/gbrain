/**
 * The six relay tools (`RELAY_OPERATIONS`) and their one entry point.
 *
 * Standalone by design: nothing here imports the brain engine, the brain's
 * operation table, or the brain MCP dispatch. Caller identity (`caller_id`,
 * `child_id`, role) comes only from the authenticated principal; no tool
 * argument can name another child. Inputs are validated and secret-scanned
 * before any store write, outputs before they leave.
 */
import { createHash } from 'node:crypto';
import type { RateLimiter } from '../mcp/rate-limit.ts';
import { CRISIS_ALERT_INTENT } from './parent-card-intents.ts';
import { relaySanitize, type RelaySanitizeOpts } from './sanitize.ts';
import { RELAY_ALL_INTENT_SHAPES, RELAY_FROZEN_TOOL_DEFINITIONS, isRfc3339DateTime, validateIntentPayload, validateRelayToolInput, validateRelayToolOutput } from './schema.ts';
import {
  RELAY_ALL_INTENTS,
  RELAY_ALLOWED_TOOLS,
  RELAY_DEFAULT_RESULT_CHUNK_BYTES,
  RELAY_INTENTS,
  RELAY_MAX_BODY_BYTES,
  type RelayAnyIntentName,
  type RelayCancelInput,
  type RelayEvent,
  type RelayHistoryInput,
  type RelayMessageRecord,
  type RelayPollInput,
  type RelayPollOutput,
  type RelayRateLimitInfo,
  type RelayResultInput,
  type RelaySendInput,
  type RelaySendOutput,
  type RelayStore,
  type RelayStoredCatalog,
  type RelayTokenPrincipal,
  type RelayToolName,
  type WatchSeedFetchResponse,
} from './types.ts';
import { YOUTUBE_LOOKUPS_PER_CHILD_PER_DAY, lookupYoutubeChannelTitle, type YoutubeFetchImpl } from './youtube-channel.ts';

export const RELAY_TOOL_ERRORS = {
  invalid_params: 'Arguments do not match the relay contract',
  relay_forbidden: 'Not permitted',
  intent_not_enabled: 'This intent is not enabled',
  chat_not_enabled: 'Chat is not enabled for this caller',
  idempotency_conflict: 'This idempotency_key was already used for a different request',
  quota_exceeded: 'Too many messages; try again later',
  channel_request_pending: 'A request for this channel is already waiting',
  channel_request_limit: 'Daily channel request limit reached',
  secret_or_path_blocked: 'Content was blocked',
  output_blocked: 'Result was blocked',
  internal_error: 'Relay error',
} as const;

export type RelayToolErrorCode = keyof typeof RELAY_TOOL_ERRORS;
export type RelayToolResult = { ok: true; output: Record<string, unknown> } | { ok: false; code: RelayToolErrorCode; message: string };

export interface RelayToolContext {
  store: RelayStore;
  /** From the bearer token only. */
  principal: RelayTokenPrincipal;
  /** The deployed build and config a canary receipt must match before `ask_dad.note` is offered. */
  canary: { release_sha: string; config_hash: string };
  /** The device's token has expired: a safety alert is all it may still send. */
  alertsOnly?: boolean;
  rateLimit?: RelayRateLimitInfo;
  youtube?: { apiKey?: string; fetchImpl?: YoutubeFetchImpl; limiter?: RateLimiter };
  env?: Record<string, string | undefined>;
  extraNeedles?: string[];
  now?: () => number;
  /** Aborts a long-poll early (client went away, server stopping). */
  signal?: AbortSignal;
}

export interface RelayOperation {
  name: RelayToolName;
  description: string;
  handler: (args: Record<string, unknown>, ctx: RelayToolContext) => Promise<RelayToolResult>;
}

const ASK_DAD_INTENT = 'bobochang.ask_dad.note.v1';
const CHANNEL_REQUEST_INTENT = 'bobochang.youtube.channel_request.v1';
const WATCH_SEED_INTENT = 'bobochang.watch_seed.fetch.v1';
const DAY_MS = 24 * 60 * 60 * 1000;
const FETCH_TTL_SECONDS = 60 * 60;
const DECISION_TTL_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_PAGE = 20;
const SETTLED = new Set(['awaiting_parent', 'answered', 'failed', 'expired', 'cancelled']);

const fail = (code: RelayToolErrorCode, message: string = RELAY_TOOL_ERRORS[code]): RelayToolResult => ({ ok: false, code, message });
const done = (output: object): RelayToolResult => ({ ok: true, output: output as Record<string, unknown> });
const clock = (ctx: RelayToolContext): number => (ctx.now ?? Date.now)();
const sanitizeOpts = (ctx: RelayToolContext): RelaySanitizeOpts => ({ env: ctx.env, extraNeedles: ctx.extraNeedles });

/** True only while a clean, unexpired canary receipt exists for this exact release and config. */
export function isAskDadCertified(ctx: Pick<RelayToolContext, 'store' | 'canary' | 'now'>): boolean {
  try {
    const { release_sha, config_hash } = ctx.canary ?? {};
    if (typeof release_sha !== 'string' || release_sha === '' || typeof config_hash !== 'string' || config_hash === '') return false;
    return ctx.store.getValidCanaryReceipt({ release_sha, config_hash, nowMs: (ctx.now ?? Date.now)() }) !== null;
  } catch { // silent-read-ok: fail closed. A receipt that cannot be read leaves the gated intent off.
    return false;
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

/** What makes two sends "the same request": everything except how long the caller is willing to wait. */
function requestHash(input: RelaySendInput): string {
  const { wait_ms: _wait, idempotency_key: _key, ...semantic } = input;
  return createHash('sha256').update(canonicalJson(semantic)).digest('hex');
}

/** Split text into parts of at most `maxBytes` UTF-8 bytes without cutting a character. */
export function chunkUtf8(text: string, maxBytes: number = RELAY_DEFAULT_RESULT_CHUNK_BYTES): string[] {
  const bytes = Buffer.from(text, 'utf8');
  const chunks: string[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(bytes.length, start + maxBytes);
    while (end < bytes.length && end > start && (bytes[end]! & 0xc0) === 0x80) end--;
    chunks.push(bytes.subarray(start, end).toString('utf8'));
    start = end;
  }
  return chunks;
}

/**
 * Wait up to `waitMs` for `probe` to return a value. The subscription is in
 * place before each probe, so a commit between the probe and the wait still
 * wakes it; there is no polling interval.
 */
async function waitFor<T>(ctx: RelayToolContext, waitMs: number, probe: () => T | null): Promise<T | null> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    let wake: () => void = () => {};
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const unsubscribe = ctx.store.subscribeChildEvents(ctx.principal.child_id, wake);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const hit = probe();
      if (hit !== null) return hit;
      const remaining = deadline - performance.now();
      if (remaining <= 0 || ctx.signal?.aborted) return null;
      timer = setTimeout(wake, remaining);
      ctx.signal?.addEventListener('abort', wake, { once: true });
      await woken;
    } finally {
      unsubscribe();
      if (timer !== undefined) clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', wake);
    }
  }
}

const ENVELOPE_FIELDS: Record<string, RegExp> = {
  key_id: /^[A-Za-z0-9._:-]{1,128}$/,
  public_key_b64url: /^[A-Za-z0-9_-]{43}$/,
  signature_b64url: /^[A-Za-z0-9_-]{86}$/,
};

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The five-key watch_seed.fetch response derived directly from the stored
 * catalog's signed payload, or null when the catalog is malformed, names
 * another child, disagrees with its stored metadata/summary/expiry, or carries
 * anything the outbound scan refuses. The Ed25519 signature itself is verified
 * by the kid device against its pinned key.
 */
export function checkStoredCatalog(catalog: RelayStoredCatalog, child_id: string, opts: RelaySanitizeOpts = {}): WatchSeedFetchResponse | null {
  try {
    if (catalog.child_id !== child_id || typeof catalog.signed_envelope_json !== 'string') return null;
    const envelope = JSON.parse(catalog.signed_envelope_json) as Record<string, unknown> | null;
    if (envelope === null || typeof envelope !== 'object' || envelope.schema !== 'bobochang.signed_catalog.v1' || typeof envelope.payload_jcs !== 'string') return null;
    if (Object.keys(envelope).length !== 5) return null;
    for (const [field, shape] of Object.entries(ENVELOPE_FIELDS)) {
      const value = envelope[field];
      if (typeof value !== 'string' || !shape.test(value)) return null;
    }
    const payload = JSON.parse(envelope.payload_jcs) as Record<string, unknown> | null;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (payload.schema !== 'bobochang.signed_catalog.v1') return null;
    if (payload.catalog_version !== catalog.catalog_version) return null;
    if (payload.child_id !== child_id) return null;
    if (typeof payload.expires_at !== 'string' || !isRfc3339DateTime(payload.expires_at) || payload.expires_at !== catalog.expires_at) return null;

    const derived: WatchSeedFetchResponse = {
      catalog_version: payload.catalog_version as string,
      allowed_channel_ids: payload.allowed_channel_ids as string[],
      blocked_channel_ids: payload.blocked_channel_ids as string[],
      blocked_keywords: (payload.blocked_keywords as string[] | undefined) ?? [],
      daily_limit_minutes: payload.daily_limit_minutes as number,
    };
    if (!validateIntentPayload(WATCH_SEED_INTENT, 'response', derived).ok) return null;

    const summary = catalog.summary;
    if (
      !summary ||
      summary.catalog_version !== derived.catalog_version ||
      summary.daily_limit_minutes !== derived.daily_limit_minutes ||
      !Array.isArray(summary.allowed_channel_ids) ||
      !Array.isArray(summary.blocked_channel_ids) ||
      !arraysEqual(summary.allowed_channel_ids, derived.allowed_channel_ids) ||
      !arraysEqual(summary.blocked_channel_ids, derived.blocked_channel_ids) ||
      !arraysEqual(summary.blocked_keywords ?? [], derived.blocked_keywords ?? [])
    ) {
      return null;
    }

    return relaySanitize([derived, payload, envelope.key_id], 'outbound', opts).ok ? derived : null;
  } catch {
    // silent-read-ok: malformed or contradictory stored catalog fails closed to null
    return null;
  }
}

/**
 * The signed catalog a `watch_seed.fetch` can be answered from right away, or
 * null (none stored, expired, or refused by `checkStoredCatalog`), in which
 * case the request is queued for the parent side.
 */
function catalogAnswer(ctx: RelayToolContext, request: Record<string, unknown> | undefined): { response: WatchSeedFetchResponse; chunks: string[] | null } | null {
  try {
    const catalog = ctx.store.getCatalogForChild(ctx.principal.child_id);
    if (!catalog || !(Date.parse(catalog.expires_at) > clock(ctx))) return null;
    const response = checkStoredCatalog(catalog, ctx.principal.child_id, sanitizeOpts(ctx));
    if (!response) return null;
    const upToDate = request?.catalog_version === catalog.catalog_version;
    return { response, chunks: upToDate ? null : chunkUtf8(catalog.signed_envelope_json) };
  } catch { // silent-read-ok: no fast path. The request is queued for the parent side, which answers or fails it.
    return null;
  }
}

function sendOutputOf(record: RelayMessageRecord): RelaySendOutput {
  return {
    message_id: record.message_id,
    thread_id: record.thread_id,
    lane: record.lane,
    status: record.status,
    response: record.response,
    result_ref: record.result_ref,
    result_parts: record.result_parts,
  };
}

function supportedIntentsFor(ctx: RelayToolContext): RelayAnyIntentName[] {
  const advertised = ctx.store.getAdvertisedIntents(clock(ctx));
  const certified = isAskDadCertified(ctx);
  if (advertised === null) {
    // Preserve frozen v1.0.0 baseline when no upstream listener has registered yet.
    return RELAY_INTENTS.filter((intent) => intent !== ASK_DAD_INTENT || certified);
  }
  const allowed = new Set<RelayAnyIntentName>([...advertised, WATCH_SEED_INTENT]);
  return RELAY_ALL_INTENTS.filter((intent) => {
    if (intent === ASK_DAD_INTENT && !certified) return false;
    return allowed.has(intent);
  });
}

/** Checks that need no store write: role, canary/capability gate, kind/intent pairing, typed payload, secret scan. */
function refuseSend(input: RelaySendInput, ctx: RelayToolContext): RelayToolResult | null {
  if (input.kind === 'chat') {
    if (ctx.principal.role === 'kid_agent') return fail('chat_not_enabled');
    if (input.intent !== undefined || input.payload !== undefined || typeof input.text !== 'string' || input.text.length === 0) return fail('invalid_params');
  } else {
    if (input.intent === undefined || input.text !== undefined) return fail('invalid_params');
    if (input.intent === ASK_DAD_INTENT && !isAskDadCertified(ctx)) return fail('intent_not_enabled');
    const advertised = ctx.store.getAdvertisedIntents(clock(ctx));
    if (advertised !== null && !supportedIntentsFor(ctx).includes(input.intent)) return fail('intent_not_enabled');
    const typed = validateIntentPayload(input.intent, 'request', input.payload);
    if (!typed.ok) return fail('invalid_params', typed.message);
    if (
      input.intent === 'bobochang.karma.sync.v1' &&
      typeof input.payload?.child_id === 'string' &&
      input.payload.child_id !== ctx.principal.child_id
    ) {
      return fail('relay_forbidden');
    }
  }
  const { idempotency_key: _key, ...scanned } = input;
  return relaySanitize(scanned, 'inbound', sanitizeOpts(ctx)).ok ? null : fail('secret_or_path_blocked');
}

async function relaySend(args: Record<string, unknown>, ctx: RelayToolContext): Promise<RelayToolResult> {
  const input = args as unknown as RelaySendInput;
  const refusal = refuseSend(input, ctx);
  if (refusal) return refusal;
  const { store, principal } = ctx;
  const child = principal.child_id;
  const intent: RelayAnyIntentName | null = input.intent ?? null;
  const channelId = intent === CHANNEL_REQUEST_INTENT ? (input.payload!.channel_id as string) : null;
  const channelLimits = (): { pending: boolean; overLimit: boolean } => ({
    pending: channelId !== null && store.hasPendingChannelRequest(child, channelId, clock(ctx)),
    overLimit: channelId !== null && store.countChannelRequestsSince(child, new Date(clock(ctx) - DAY_MS).toISOString()) >= YOUTUBE_LOOKUPS_PER_CHILD_PER_DAY,
  });

  let channel_title: string | null = null;
  if (channelId !== null) {
    const limits = channelLimits();
    if (!limits.pending && !limits.overLimit) {
      channel_title = (await lookupYoutubeChannelTitle({ channelId, childId: child, store, nowMs: clock(ctx), env: ctx.env, ...ctx.youtube })).title;
    }
  }
  const immediate = intent === WATCH_SEED_INTENT ? catalogAnswer(ctx, input.payload) : null;
  const fetchLike =
    intent !== null &&
    (RELAY_ALL_INTENT_SHAPES[intent] === 'response_flat' ||
      intent === WATCH_SEED_INTENT ||
      intent === 'bobochang.schedule.sync.v1' ||
      intent === 'bobochang.rewards.balance.v1' ||
      intent === 'bobochang.homework.sync.v1' ||
      intent === 'bobochang.karma.sync.v1');

  const outcome = store.createMessage(
    {
      principal,
      thread_id: input.thread_id,
      lane: input.lane,
      kind: input.kind,
      intent,
      payload: input.payload ?? null,
      text: input.text ?? null,
      idempotency_key: input.idempotency_key,
      request_hash: requestHash(input),
      reply_to: input.reply_to,
      ttl_seconds: input.ttl_seconds ?? (fetchLike ? FETCH_TTL_SECONDS : DECISION_TTL_SECONDS),
      channel_title,
      ...(immediate ? { initial_status: 'answered' as const, initial_response: { ...immediate.response }, initial_result_chunks: immediate.chunks } : {}),
    },
    clock(ctx),
  );
  if (outcome.kind === 'idempotency_conflict') return fail('idempotency_conflict');
  if (outcome.kind === 'forbidden_reply_to') return fail('relay_forbidden');
  if (outcome.kind === 'quota_exceeded') {
    const limits = channelLimits();
    return fail(limits.pending ? 'channel_request_pending' : limits.overLimit ? 'channel_request_limit' : 'quota_exceeded');
  }
  const waitMs = input.wait_ms ?? 0;
  if (waitMs <= 0 || SETTLED.has(outcome.output.status)) return done(outcome.output);
  const message_id = outcome.output.message_id;
  const settled = await waitFor(ctx, waitMs, () => {
    const record = store.getMessageForChild(child, message_id, clock(ctx));
    return record && SETTLED.has(record.status) ? record : null;
  });
  const latest = settled ?? store.getMessageForChild(child, message_id, clock(ctx));
  return done(latest ? sendOutputOf(latest) : outcome.output);
}

/** An event the outbound scan refuses is delivered with its content removed, so the cursor still advances past it. */
function scrubEvents(events: RelayEvent[], ctx: RelayToolContext): RelayEvent[] {
  const opts = sanitizeOpts(ctx);
  return events.map((event) => (relaySanitize(event, 'outbound', opts).ok ? event : { ...event, payload: null, text: null, result_ref: null, result_parts: null }));
}

async function relayPoll(args: Record<string, unknown>, ctx: RelayToolContext): Promise<RelayToolResult> {
  const input = args as RelayPollInput;
  const read = (): RelayPollOutput =>
    ctx.store.pollEvents({ child_id: ctx.principal.child_id, cursor: input.cursor, thread_id: input.thread_id, lane: input.lane, limit: input.limit ?? DEFAULT_PAGE, nowMs: clock(ctx) });
  const first = read();
  const waitMs = input.wait_ms ?? 0;
  const nonEmpty = (): RelayPollOutput | null => {
    const next = read();
    return next.events.length > 0 ? next : null;
  };
  const page = first.events.length > 0 || waitMs <= 0 ? first : ((await waitFor(ctx, waitMs, nonEmpty)) ?? read());
  return done({ cursor: page.cursor, has_more: page.has_more, events: scrubEvents(page.events, ctx) });
}

async function relayCapabilities(_args: Record<string, unknown>, ctx: RelayToolContext): Promise<RelayToolResult> {
  const now = clock(ctx);
  const upstream = ctx.store.getUpstreamStatus(now);
  return done({
    caller_id: ctx.principal.token_id,
    child_id: ctx.principal.child_id,
    role: ctx.principal.role,
    upstream_status: upstream.status,
    last_seen_at: upstream.last_seen_at,
    supported_intents: supportedIntentsFor(ctx).filter((intent) => !ctx.alertsOnly || intent === CRISIS_ALERT_INTENT),
    max_payload_bytes: RELAY_MAX_BODY_BYTES,
    rate_limit: ctx.rateLimit ?? { remaining: 0, reset_at: new Date(now + 60_000).toISOString() },
  });
}

async function relayHistory(args: Record<string, unknown>, ctx: RelayToolContext): Promise<RelayToolResult> {
  const input = args as unknown as RelayHistoryInput;
  const page = ctx.store.getHistory({
    child_id: ctx.principal.child_id, thread_id: input.thread_id, lane: input.lane, before: input.before, limit: input.limit ?? DEFAULT_PAGE, nowMs: clock(ctx),
  });
  return page ? done({ thread_id: page.thread_id, has_more: page.has_more, messages: scrubEvents(page.messages, ctx) }) : fail('relay_forbidden');
}

async function relayResult(args: Record<string, unknown>, ctx: RelayToolContext): Promise<RelayToolResult> {
  const input = args as unknown as RelayResultInput;
  const part = ctx.store.getResultPart({ child_id: ctx.principal.child_id, result_ref: input.result_ref, part: input.part ?? 1 });
  return part ? done(part) : fail('relay_forbidden');
}

async function relayCancel(args: Record<string, unknown>, ctx: RelayToolContext): Promise<RelayToolResult> {
  const input = args as unknown as RelayCancelInput;
  if (input.reason !== undefined && !relaySanitize(input.reason, 'inbound', sanitizeOpts(ctx)).ok) return fail('secret_or_path_blocked');
  const outcome = ctx.store.cancelMessage({ child_id: ctx.principal.child_id, message_id: input.message_id, reason: input.reason, nowMs: clock(ctx) });
  return outcome.found ? done(outcome.output) : fail('relay_forbidden');
}

const HANDLERS: Record<RelayToolName, RelayOperation['handler']> = {
  relay_capabilities: relayCapabilities,
  relay_send: relaySend,
  relay_poll: relayPoll,
  relay_history: relayHistory,
  relay_result: relayResult,
  relay_cancel: relayCancel,
};

/** The relay's whole tool table. Not derived from, registered in, or reachable through the brain's operations. */
export const RELAY_OPERATIONS: Readonly<Record<RelayToolName, RelayOperation>> = Object.freeze(
  Object.fromEntries(
    RELAY_FROZEN_TOOL_DEFINITIONS.map((definition) => [definition.name, Object.freeze({ name: definition.name, description: definition.description, handler: HANDLERS[definition.name] })]),
  ) as Record<RelayToolName, RelayOperation>,
);

export function isRelayToolName(name: unknown): name is RelayToolName {
  return typeof name === 'string' && (RELAY_ALLOWED_TOOLS as readonly string[]).includes(name);
}

/**
 * Run one relay tool for an authenticated principal: validate the arguments,
 * run the handler, then validate and secret-scan the result. A thrown error
 * or a result that fails either check becomes a constant tool error.
 */
export async function executeRelayTool(tool: RelayToolName, args: unknown, ctx: RelayToolContext): Promise<RelayToolResult> {
  try {
    if (!isRelayToolName(tool)) return fail('invalid_params');
    const input = args === undefined ? {} : args;
    const valid = validateRelayToolInput(tool, input);
    if (!valid.ok) return fail('invalid_params', valid.message);
    const result = await RELAY_OPERATIONS[tool].handler(input as Record<string, unknown>, ctx);
    if (!result.ok) return result;
    if (!validateRelayToolOutput(tool, result.output).ok || !relaySanitize(result.output, 'outbound', sanitizeOpts(ctx)).ok) return fail('output_blocked');
    return result;
  } catch {
    return fail('internal_error');
  }
}
