/**
 * Upstream control plane for the relay, on a Unix domain socket only.
 *
 * The parent-side harness (`gbrain relay listen`) pulls kid messages and
 * returns answers through these routes. They are never mounted on the
 * network listener: the socket lives in a mode-0700 directory at mode 0600,
 * and every request must carry a 32-byte secret (read from a mode-0600 file)
 * that is compared in constant time. An answer is validated against the
 * intent's typed response and secret-scanned before it is committed; one that
 * fails is dropped and the message is marked failed.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { dirname, join } from 'node:path';
import { safeHexEqual } from '../core/timing-safe.ts';
import { checkStoredCatalog } from './operations.ts';
import { relaySanitize, sanitizePlainText, type RelaySanitizeOpts } from './sanitize.ts';
import { isRfc3339DateTime, validateIntentPayload } from './schema.ts';
import { RelayStoreSecurityError, assertPrivateFile, createPrivateFile, ensurePrivateDir, resolveDefaultRelayDir } from './store-sqlite-open.ts';
import {
  RELAY_DEFAULT_RESULT_CHUNK_BYTES,
  RELAY_INTENTS,
  type ChoreCheckinResponse,
  type RelayAwaitingParentCursor,
  type RelayCanaryReceipt,
  type RelayEndpointRecord,
  type RelayReconcilerRecord,
  type RelayRespondChoreCheckinInput,
  type RelayRespondRewardRedeemInput,
  type RelayStarBalance,
  type RelayStore,
  type RelayStoredCatalog,
  type RelayUpstreamRespondInput,
  type RelayUpstreamStatus,
  type RelayUpstreamWorkItem,
} from './types.ts';

export const RELAY_UPSTREAM_PREFIX = '/relay/upstream/v1';
export const RELAY_UPSTREAM_SECRET_HEADER = 'x-gbrain-relay-upstream-secret';
export const RELAY_UPSTREAM_REJECTED_CODE = 'upstream_response_rejected';
const SECRET_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_IPC_BODY_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_CHUNKS = 64;
const IPC_IDLE_TIMEOUT_SECONDS = 60;
const CHANNEL_REQUEST_INTENT = 'bobochang.youtube.channel_request.v1';

export interface UpstreamIpcPaths {
  socketPath: string;
  secretPath: string;
}

export function resolveUpstreamIpcPaths(opts: { dir?: string; socketPath?: string; secretPath?: string; env?: Record<string, string | undefined> } = {}): UpstreamIpcPaths {
  const dir = opts.dir ?? resolveDefaultRelayDir(opts.env);
  return { socketPath: opts.socketPath ?? join(dir, 'upstream.sock'), secretPath: opts.secretPath ?? join(dir, 'upstream.secret') };
}

/** Read the shared secret, refusing a file that is a symlink, another user's, or readable by group/other. */
export function readUpstreamSecret(secretPath: string): string {
  assertPrivateFile(secretPath, 'relay upstream secret');
  const secret = readFileSync(secretPath, 'utf8').trim();
  if (!SECRET_RE.test(secret)) throw new RelayStoreSecurityError(`Relay upstream secret file is malformed: ${secretPath}`);
  return secret;
}

/** Create the secret file exclusively at mode 0600 (in a mode-0700 directory) on first use, then read it back through the same checks. */
export function loadOrCreateUpstreamSecret(secretPath: string): string {
  ensurePrivateDir(dirname(secretPath));
  createPrivateFile(secretPath, `${randomBytes(32).toString('hex')}\n`);
  return readUpstreamSecret(secretPath);
}

type Body = Record<string, unknown>;
type Reply = { status: number; body: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });
const bad = (error = 'invalid_request'): Reply => ({ status: 400, body: { error } });

const isObject = (v: unknown): v is Body => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v);
const isCount = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;
const isReconcilerGen = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= -1 && v <= Number.MAX_SAFE_INTEGER;
const isShort = (v: unknown, max = 128): v is string => typeof v === 'string' && v.length <= max;
const isTime = (v: unknown): v is string => typeof v === 'string' && isRfc3339DateTime(v);
const isCalendarDate = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const ms = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === v;
};
const optional = <T>(v: unknown, test: (x: unknown) => x is T): boolean => v === undefined || v === null || test(v);

function isCanaryReceipt(v: unknown): v is RelayCanaryReceipt {
  if (!isObject(v) || !Array.isArray(v.checks) || v.checks.length > 64) return false;
  const named = [v.release_sha, v.adapter_sha, v.config_hash, v.version, v.harness_id].every((field) => isShort(field) && field.length > 0);
  const checks = v.checks.every((c) => isObject(c) && isShort(c.name) && typeof c.passed === 'boolean' && (c.detail === undefined || isShort(c.detail, 512)));
  return named && checks && typeof v.passed === 'boolean' && isTime(v.passed_at) && isTime(v.expires_at) && isCount(v.owner_brain_reads) && isCount(v.sentinel_bytes_leaked);
}

function isReconcilerRecord(v: unknown): v is RelayReconcilerRecord {
  if (!isObject(v) || typeof v.op_id !== 'string' || !/^[0-9a-f]{32}$/.test(v.op_id) || v.queue_id !== `bobochang:${v.op_id}`) return false;
  const states = ['awaiting_parent', 'observed', 'undone', 'finalized', 'expired_mismatch'];
  const validUndoneOps =
    v.undone_ghome_op_ids === undefined ||
    (Array.isArray(v.undone_ghome_op_ids) && v.undone_ghome_op_ids.length <= 64 && v.undone_ghome_op_ids.every(isId));
  const validSource =
    v.observation_source === undefined || v.observation_source === 'file' || v.observation_source === 'push';
  const validChoreStars =
    v.chore_stars === undefined || v.chore_stars === null || (typeof v.chore_stars === 'number' && Number.isInteger(v.chore_stars) && v.chore_stars >= 1 && v.chore_stars <= 50);
  return (
    isId(v.message_id) && isId(v.child_id) && (RELAY_INTENTS as readonly unknown[]).includes(v.intent) && optional(v.ghome_op_id, isId) &&
    (v.decision === null || ['yes', 'no', 'delegated'].includes(v.decision as string)) && optional(v.resolved_at, isTime) && optional(v.undoable_until, isTime) &&
    optional(v.superseded_resolved_at, isTime) && validUndoneOps && validSource && validChoreStars && optional(v.parent_note, (x): x is string => isShort(x, 300)) &&
    isCount(v.generation) && states.includes(v.state as string) && optional(v.delivered_at, isTime) && isTime(v.updated_at)
  );
}

/**
 * Shared upstream response validator used by BOTH the Unix-socket IPC control
 * plane and --direct store-backed transports. Returns a short violation code
 * when the answer must be rejected, or null when acceptable.
 */
export function validateUpstreamResponse(
  input: RelayUpstreamRespondInput,
  work: RelayUpstreamWorkItem,
  sanitizeOpts: RelaySanitizeOpts = {},
): string | null {
  const response = input.response ?? undefined;
  const chunks = input.result_chunks ?? undefined;
  if (response !== undefined && !isObject(response)) return 'response_type';
  if (chunks !== undefined) {
    if (!Array.isArray(chunks) || chunks.length === 0 || chunks.length > MAX_RESULT_CHUNKS || input.status !== 'answered') return 'result_chunks';
    if (chunks.some((chunk) => typeof chunk !== 'string' || Buffer.byteLength(chunk, 'utf8') > RELAY_DEFAULT_RESULT_CHUNK_BYTES)) return 'result_chunks';
  }
  if (input.status === 'failed') {
    if (response !== undefined) return 'failed_with_response';
    if (!optional(input.error_code, (v): v is string => typeof v === 'string' && /^[a-z0-9_.:-]{1,64}$/.test(v))) return 'error_code';
  } else if (work.intent === null) {
    const text = response?.text;
    const textOnly = response !== undefined && Object.keys(response).length === 1 && typeof text === 'string' && text.length > 0 && text.length <= 4000;
    if (response !== undefined && !textOnly) return 'chat_response';
  } else if (input.status === 'answered' || response !== undefined) {
    if (!validateIntentPayload(work.intent, 'response', response).ok) return 'intent_response';
    if (work.intent === CHANNEL_REQUEST_INTENT && response !== undefined) {
      const title = response.channel_title;
      if (response.channel_id !== work.payload?.channel_id) return 'channel_mismatch';
      if (title !== undefined && (typeof title !== 'string' || sanitizePlainText(title, 80) !== title)) return 'channel_title';
      if (input.status === 'answered' && response.decision === 'awaiting_parent') return 'decision_status';
    }
  }
  const reconstructed = chunks !== undefined ? chunks.join('') : null;
  return relaySanitize([response ?? null, chunks ?? null, reconstructed], 'outbound', sanitizeOpts).ok ? null : 'secret_or_path_blocked';
}

class UpstreamIpcRoutes {
  private readonly store: RelayStore;
  private readonly sanitizeOpts: RelaySanitizeOpts;
  private readonly now: () => number;
  private readonly stopping: AbortSignal;

  constructor(store: RelayStore, sanitizeOpts: RelaySanitizeOpts, now: () => number, stopping: AbortSignal) {
    this.store = store;
    this.sanitizeOpts = sanitizeOpts;
    this.now = now;
    this.stopping = stopping;
  }

  /** Resolves on the next commit that queued work (when the store can say so), after `ms`, or on shutdown. */
  private workWaiter(ms: number): { promise: Promise<void>; cancel: () => void } {
    let cancel = (): void => {};
    if (ms <= 0) return { promise: Promise.resolve(), cancel };
    const promise = new Promise<void>((resolve) => {
      const subscribe = (this.store as { subscribeWork?: (listener: () => void) => () => void }).subscribeWork;
      const canSubscribe = typeof subscribe === 'function';
      const unsubscribe = canSubscribe ? subscribe.call(this.store, () => cancel()) : (): void => {};
      const timer = setTimeout(() => cancel(), canSubscribe ? ms : Math.min(ms, 500));
      cancel = (): void => {
        clearTimeout(timer);
        unsubscribe();
        this.stopping.removeEventListener('abort', cancel);
        resolve();
      };
      this.stopping.addEventListener('abort', cancel, { once: true });
    });
    return { promise, cancel };
  }

  private async pull(body: Body): Promise<Reply> {
    if (!isId(body.endpoint_id) || !optional(body.limit, (v): v is number => isCount(v, 100)) || !optional(body.lease_ms, (v): v is number => isCount(v, 600000))) return bad();
    if (!optional(body.wait_ms, (v): v is number => isCount(v, 25000))) return bad();
    const endpoint_id = body.endpoint_id;
    const read = (): RelayUpstreamWorkItem[] => {
      this.store.touchEndpointSeen(endpoint_id, this.now());
      this.store.expireStaleMessages(this.now());
      return this.store.pullUpstreamWork({ endpoint_id, limit: (body.limit as number | undefined) ?? 10, lease_ms: (body.lease_ms as number | undefined) ?? 30000, nowMs: this.now() });
    };
    const waiter = this.workWaiter((body.wait_ms as number | undefined) ?? 0);
    try {
      let items = read();
      if (items.length === 0 && ((body.wait_ms as number | undefined) ?? 0) > 0) {
        await waiter.promise;
        items = read();
      }
      return ok({ items });
    } finally {
      waiter.cancel();
    }
  }

  private parseFinalizedRecord(raw: unknown): { ok: true; record?: RelayReconcilerRecord } | { ok: false; reply: Reply } {
    if (raw === undefined || raw === null) return { ok: true, record: undefined };
    if (!isReconcilerRecord(raw)) return { ok: false, reply: bad() };
    if (raw.parent_note !== undefined && raw.parent_note !== null) {
      if (!relaySanitize(raw.parent_note, 'outbound', this.sanitizeOpts).ok) {
        return { ok: false, reply: { status: 422, body: { error: 'reconciler_record_rejected' } } };
      }
    }
    return { ok: true, record: raw };
  }

  private respond(body: Body): Reply {
    if (
      typeof body.op_id !== 'string' ||
      !isId(body.message_id) ||
      !isCount(body.lease_epoch) ||
      !['awaiting_parent', 'answered', 'failed'].includes(body.status as string) ||
      !optional(body.expected_reconciler_generation, isReconcilerGen)
    ) {
      return bad();
    }
    const fin = this.parseFinalizedRecord(body.finalized_reconciler_record);
    if (!fin.ok) return fin.reply;
    const input = body as unknown as RelayUpstreamRespondInput;
    const expectedGen = typeof body.expected_reconciler_generation === 'number' ? body.expected_reconciler_generation : undefined;
    const work = this.store.getWorkByOpId(input.op_id);
    if (!work || work.message_id !== input.message_id) return ok({ applied: false, reason: 'not_found' });
    if (validateUpstreamResponse(input, work, this.sanitizeOpts) !== null) {
      const marked = this.store.respondUpstreamWork(
        {
          op_id: input.op_id,
          message_id: input.message_id,
          lease_epoch: input.lease_epoch,
          status: 'failed',
          response: null,
          result_chunks: null,
          error_code: RELAY_UPSTREAM_REJECTED_CODE,
          expected_reconciler_generation: expectedGen,
        },
        this.now(),
      );
      return { status: 422, body: { applied: false, reason: 'response_rejected', marked_failed: marked.applied } };
    }
    const outcome = this.store.respondUpstreamWork(
      {
        op_id: input.op_id,
        message_id: input.message_id,
        lease_epoch: input.lease_epoch,
        status: input.status,
        response: input.response ?? null,
        result_chunks: input.result_chunks ?? null,
        error_code: input.error_code ?? null,
        expected_reconciler_generation: expectedGen,
        finalized_reconciler_record: fin.record,
      },
      this.now(),
    );
    return ok(outcome);
  }

  private respondChore(body: Body): Reply {
    if (
      typeof body.op_id !== 'string' ||
      !/^[0-9a-f]{32}$/.test(body.op_id) ||
      !isId(body.message_id) ||
      !isCount(body.lease_epoch) ||
      typeof body.accepted !== 'boolean' ||
      !isCount(body.stars_delta, 500) ||
      !optional(body.local_date, isCalendarDate) ||
      !optional(body.expected_reconciler_generation, isReconcilerGen)
    ) {
      return bad();
    }
    const fin = this.parseFinalizedRecord(body.finalized_reconciler_record);
    if (!fin.ok) return fin.reply;
    const outcome = this.store.respondChoreCheckin(
      {
        op_id: body.op_id,
        message_id: body.message_id,
        lease_epoch: body.lease_epoch,
        accepted: body.accepted,
        stars_delta: body.stars_delta,
        local_date: (body.local_date as string | null | undefined) ?? null,
        expected_reconciler_generation:
          typeof body.expected_reconciler_generation === 'number' ? body.expected_reconciler_generation : undefined,
        finalized_reconciler_record: fin.record,
      },
      this.now(),
    );
    return ok(outcome);
  }

  private respondRewardRedeem(body: Body): Reply {
    if (
      typeof body.op_id !== 'string' ||
      !/^[0-9a-f]{32}$/.test(body.op_id) ||
      !isId(body.message_id) ||
      !isCount(body.lease_epoch) ||
      typeof body.approved !== 'boolean' ||
      !optional(body.expected_reconciler_generation, isReconcilerGen)
    ) {
      return bad();
    }
    const fin = this.parseFinalizedRecord(body.finalized_reconciler_record);
    if (!fin.ok) return fin.reply;
    const outcome = this.store.respondRewardRedeem(
      {
        op_id: body.op_id,
        message_id: body.message_id,
        lease_epoch: body.lease_epoch,
        approved: body.approved,
        expected_reconciler_generation:
          typeof body.expected_reconciler_generation === 'number' ? body.expected_reconciler_generation : undefined,
        finalized_reconciler_record: fin.record,
      },
      this.now(),
    );
    return ok(outcome);
  }

  private catalog(body: Body): Reply {
    const catalog = body.catalog as RelayStoredCatalog | undefined;
    if (!isObject(catalog) || !isId(catalog.child_id) || !isShort(catalog.age_band, 32) || !isShort(catalog.catalog_version) || catalog.catalog_version === '') return bad();
    if (!isTime(catalog.generated_at) || !isTime(catalog.expires_at) || !isObject(catalog.summary)) return bad();
    if (!checkStoredCatalog(catalog, catalog.child_id, this.sanitizeOpts)) return { status: 422, body: { error: 'catalog_rejected' } };
    const stored = this.store.putCatalog(catalog);
    if (!stored) return { status: 409, body: { error: 'stale_catalog' } };
    return ok({ ok: true });
  }

  async route(method: string, path: string, body: Body, query: URLSearchParams): Promise<Reply> {
    const { store } = this;
    switch (`${method} ${path}`) {
      case 'POST /register':
        if (!isId(body.endpoint_id) || !isId(body.harness_id) || !optional(body.capabilities, isObject)) return bad();
        return ok({ endpoint: store.registerEndpoint({ endpoint_id: body.endpoint_id, harness_id: body.harness_id, capabilities: (body.capabilities as Body | undefined) ?? {}, nowMs: this.now() }) });
      case 'POST /heartbeat':
        if (!isId(body.endpoint_id) || !optional(body.status, (v): v is RelayUpstreamStatus => ['online', 'asleep', 'offline'].includes(v as string))) return bad();
        store.touchEndpoint(body.endpoint_id, (body.status as RelayUpstreamStatus | undefined) ?? 'online', this.now());
        return ok({ ok: true, upstream: store.getUpstreamStatus(this.now()) });
      case 'POST /pull':
        return this.pull(body);
      case 'POST /progress':
        if (typeof body.op_id !== 'string' || !isCount(body.lease_epoch) || !['dispatched', 'awaiting_parent'].includes(body.status as string)) return bad();
        if (!optional(body.lease_extend_ms, (v): v is number => isCount(v, 600000))) return bad();
        return ok({
          applied: store.markUpstreamProgress({
            op_id: body.op_id, lease_epoch: body.lease_epoch, status: body.status as 'dispatched' | 'awaiting_parent',
            lease_extend_ms: body.lease_extend_ms as number | undefined, nowMs: this.now(),
          }),
        });
      case 'POST /respond':
        return this.respond(body);
      case 'POST /respond-chore':
        return this.respondChore(body);
      case 'POST /respond-reward-redeem':
        return this.respondRewardRedeem(body);
      case 'GET /awaiting-parent': {
        const limit = Number(query.get('limit') ?? '100');
        const afterCreated = query.get('after_created_at');
        const afterOp = query.get('after_op_id');
        let after: RelayAwaitingParentCursor | undefined;
        if (afterCreated !== null || afterOp !== null) {
          if (!afterCreated || !afterOp || !isTime(afterCreated) || !/^[0-9a-f]{32}$/.test(afterOp)) return bad();
          after = { created_at: afterCreated, op_id: afterOp };
        }
        return ok({ items: store.listAwaitingParentWork(Number.isInteger(limit) && limit > 0 ? limit : 100, after) });
      }
      case 'PUT /reconciler': {
        if (!isReconcilerRecord(body.record)) return bad();
        if (body.record.parent_note !== undefined && body.record.parent_note !== null) {
          if (!relaySanitize(body.record.parent_note, 'outbound', this.sanitizeOpts).ok) {
            return { status: 422, body: { error: 'reconciler_record_rejected' } };
          }
        }
        store.upsertReconcilerState(body.record);
        return ok({ ok: true });
      }
      case 'GET /reconciler-pending':
        return ok({ records: store.listPendingReconcilerStates() });
      case 'POST /catalog':
        return this.catalog(body);
      case 'POST /canary':
        if (!isCanaryReceipt(body.receipt)) return bad();
        store.recordCanaryReceipt(body.receipt);
        return ok({ ok: true });
      case 'POST /star-award': {
        if (
          !isId(body.child_id) ||
          typeof body.op_id !== 'string' ||
          !/^[0-9a-f]{32}$/.test(body.op_id) ||
          !isCount(body.stars_delta, 500) ||
          !optional(body.local_date, isCalendarDate)
        ) {
          return bad();
        }
        return ok(store.applyChoreStarAward({
          child_id: body.child_id,
          op_id: body.op_id,
          stars_delta: body.stars_delta,
          local_date: (body.local_date as string | null | undefined) ?? null,
          nowMs: this.now(),
        }));
      }
      default:
        if (method === 'GET' && path.startsWith('/work/')) {
          const opId = decodeURIComponent(path.slice('/work/'.length));
          return /^[0-9a-f]{32}$/.test(opId) ? ok({ item: store.getWorkByOpId(opId) }) : bad();
        }
        if (method === 'GET' && path.startsWith('/star-balance/')) {
          const childId = decodeURIComponent(path.slice('/star-balance/'.length));
          return isId(childId) ? ok({ balance: store.getStarBalance(childId) }) : bad();
        }
        if (method === 'GET' && path.startsWith('/reconciler/')) {
          const queueId = decodeURIComponent(path.slice('/reconciler/'.length));
          return /^bobochang:[0-9a-f]{32}$/.test(queueId) ? ok({ record: store.getReconcilerState(queueId) }) : bad();
        }
        return { status: 404, body: { error: 'not_found' } };
    }
  }
}

export interface UpstreamIpcServerOptions {
  store: RelayStore;
  /** Directory for the socket and secret; defaults to the relay directory (`~/.gbrain/relay`). */
  dir?: string;
  socketPath?: string;
  secretPath?: string;
  env?: Record<string, string | undefined>;
  extraNeedles?: string[];
  now?: () => number;
}

export interface UpstreamIpcServerHandle extends UpstreamIpcPaths {
  stop(): Promise<void>;
}

const jsonReply = (reply: Reply): Response => new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function probeSocketLiveness(socketPath: string, timeoutMs = 1500): Promise<'live' | 'stale' | 'indeterminate'> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: 'live' | 'stale' | 'indeterminate'): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(result);
    };
    const sock = netConnect({ path: socketPath });
    const timer = setTimeout(() => finish('indeterminate'), timeoutMs);
    sock.once('connect', () => finish('live'));
    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') finish('stale');
      else finish('indeterminate');
    });
  });
}

async function clearStaleSocket(socketPath: string): Promise<void> {
  let st;
  try {
    st = lstatSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const uid = process.getuid?.();
  if (!st.isSocket() || (uid !== undefined && st.uid !== uid)) throw new RelayStoreSecurityError(`Refusing relay upstream socket path that is not this user's socket: ${socketPath}`);
  const probe = await probeSocketLiveness(socketPath);
  if (probe === 'live') throw new RelayStoreSecurityError(`Another relay upstream server is already listening on ${socketPath}`);
  if (probe !== 'stale') throw new RelayStoreSecurityError(`Refusing to unlink relay upstream socket whose liveness could not be ruled out: ${socketPath}`);
  const after = lstatSync(socketPath);
  if (after.isSocket() && after.ino === st.ino && after.dev === st.dev) {
    unlinkSync(socketPath);
  }
}

/** Start the Unix-socket control server. The socket is chmod 0600 inside a 0700 directory before any request is served. */
export async function startUpstreamIpcServer(opts: UpstreamIpcServerOptions): Promise<UpstreamIpcServerHandle> {
  const paths = resolveUpstreamIpcPaths(opts);
  ensurePrivateDir(dirname(paths.socketPath), 'relay upstream socket directory');
  const secret = loadOrCreateUpstreamSecret(paths.secretPath);
  await clearStaleSocket(paths.socketPath);
  const stopping = new AbortController();
  const routes = new UpstreamIpcRoutes(opts.store, { env: opts.env, extraNeedles: [...(opts.extraNeedles ?? []), secret] }, opts.now ?? Date.now, stopping.signal);
  const server = Bun.serve({
    unix: paths.socketPath,
    maxRequestBodySize: MAX_IPC_BODY_BYTES,
    fetch: async (req, srv) => {
      try {
        srv.timeout(req, IPC_IDLE_TIMEOUT_SECONDS);
        const url = new URL(req.url);
        const presented = req.headers.get(RELAY_UPSTREAM_SECRET_HEADER) ?? '';
        if (!SECRET_RE.test(presented) || !safeHexEqual(presented, secret)) return jsonReply({ status: 401, body: { error: 'unauthorized' } });
        if (!url.pathname.startsWith(`${RELAY_UPSTREAM_PREFIX}/`)) return jsonReply({ status: 404, body: { error: 'not_found' } });
        let body: unknown = {};
        if (req.method === 'POST' || req.method === 'PUT') {
          try {
            body = await req.json();
          } catch {
            return jsonReply(bad('invalid_json'));
          }
        }
        if (!isObject(body)) return jsonReply(bad());
        return jsonReply(await routes.route(req.method, url.pathname.slice(RELAY_UPSTREAM_PREFIX.length), body, url.searchParams));
      } catch {
        return jsonReply({ status: 500, body: { error: 'internal_error' } });
      }
    },
    error: () => jsonReply({ status: 500, body: { error: 'internal_error' } }),
  });
  chmodSync(paths.socketPath, 0o600);
  const boundStat = lstatSync(paths.socketPath);
  return {
    ...paths,
    stop: async () => {
      stopping.abort();
      await server.stop(true);
      try {
        const cur = lstatSync(paths.socketPath);
        if (cur.isSocket() && cur.ino === boundStat.ino && cur.dev === boundStat.dev) {
          unlinkSync(paths.socketPath);
        }
      } catch {
        // silent-read-ok: socket already removed when listener closed
      }
    },
  };
}

export class RelayUpstreamIpcError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(`relay upstream IPC request failed (${status} ${code})`);
    this.name = 'RelayUpstreamIpcError';
    this.status = status;
    this.code = code;
  }
}

export interface UpstreamIpcClient {
  register(input: { endpoint_id: string; harness_id: string; capabilities?: Record<string, unknown> }): Promise<RelayEndpointRecord>;
  heartbeat(input: { endpoint_id: string; status?: RelayUpstreamStatus }): Promise<{ status: RelayUpstreamStatus; last_seen_at: string | null }>;
  pull(input: { endpoint_id: string; limit?: number; lease_ms?: number; wait_ms?: number }): Promise<RelayUpstreamWorkItem[]>;
  progress(input: { op_id: string; lease_epoch: number; status: 'dispatched' | 'awaiting_parent'; lease_extend_ms?: number }): Promise<boolean>;
  respond(input: RelayUpstreamRespondInput): Promise<{ applied: boolean; reason?: 'not_found' | 'stale_epoch' | 'terminal_status' | 'response_rejected' }>;
  respondChoreCheckin(input: RelayRespondChoreCheckinInput): Promise<{ applied: boolean; reason?: 'not_found' | 'stale_epoch' | 'terminal_status' | 'intent_mismatch'; response?: ChoreCheckinResponse }>;
  respondRewardRedeem(input: RelayRespondRewardRedeemInput): Promise<{ applied: boolean; reason?: 'not_found' | 'stale_epoch' | 'terminal_status' | 'intent_mismatch'; insufficient_stars?: boolean; balance?: RelayStarBalance }>;
  awaitingParent(limit?: number, after?: RelayAwaitingParentCursor): Promise<RelayUpstreamWorkItem[]>;
  getWorkByOpId(opId: string): Promise<RelayUpstreamWorkItem | null>;
  getStarBalance(childId: string): Promise<RelayStarBalance>;
  applyChoreStarAward(input: {
    child_id: string;
    op_id: string;
    stars_delta: number;
    local_date?: string | null;
  }): Promise<{ stars_awarded: number; balance_version: number; total_stars: number; streak_days: number }>;
  getReconciler(queueId: string): Promise<RelayReconcilerRecord | null>;
  putReconciler(record: RelayReconcilerRecord): Promise<void>;
  reconcilerPending(): Promise<RelayReconcilerRecord[]>;
  putCatalog(catalog: RelayStoredCatalog): Promise<void>;
  recordCanary(receipt: RelayCanaryReceipt): Promise<void>;
}

/** Client for the control socket. Reads the secret file (through the same ownership and mode checks) unless `secret` is given. */
export function createUpstreamIpcClient(opts: { dir?: string; socketPath?: string; secretPath?: string; secret?: string; env?: Record<string, string | undefined> } = {}): UpstreamIpcClient {
  const paths = resolveUpstreamIpcPaths(opts);
  const secret = opts.secret ?? readUpstreamSecret(paths.secretPath);
  const call = async <T>(method: string, path: string, body?: unknown, tolerate: number[] = []): Promise<T> => {
    const res = await fetch(`http://localhost${RELAY_UPSTREAM_PREFIX}${path}`, {
      unix: paths.socketPath,
      method,
      headers: { [RELAY_UPSTREAM_SECRET_HEADER]: secret, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok && !tolerate.includes(res.status)) throw new RelayUpstreamIpcError(res.status, typeof parsed.error === 'string' ? parsed.error : 'error');
    return parsed as T;
  };
  return {
    register: async (input) => (await call<{ endpoint: RelayEndpointRecord }>('POST', '/register', input)).endpoint,
    heartbeat: async (input) => (await call<{ upstream: { status: RelayUpstreamStatus; last_seen_at: string | null } }>('POST', '/heartbeat', input)).upstream,
    pull: async (input) => (await call<{ items: RelayUpstreamWorkItem[] }>('POST', '/pull', input)).items,
    progress: async (input) => (await call<{ applied: boolean }>('POST', '/progress', input)).applied,
    respond: async (input) => {
      const { applied, reason } = await call<{ applied: boolean; reason?: 'not_found' | 'stale_epoch' | 'terminal_status' | 'response_rejected' }>('POST', '/respond', input, [422]);
      return reason === undefined ? { applied } : { applied, reason };
    },
    respondChoreCheckin: async (input) =>
      call<{ applied: boolean; reason?: 'not_found' | 'stale_epoch' | 'terminal_status' | 'intent_mismatch'; response?: ChoreCheckinResponse }>('POST', '/respond-chore', input),
    respondRewardRedeem: async (input) =>
      call<{ applied: boolean; reason?: 'not_found' | 'stale_epoch' | 'terminal_status' | 'intent_mismatch'; insufficient_stars?: boolean; balance?: RelayStarBalance }>('POST', '/respond-reward-redeem', input),
    awaitingParent: async (limit, after) => {
      const qs = new URLSearchParams();
      if (limit !== undefined) qs.set('limit', String(limit));
      if (after) {
        qs.set('after_created_at', after.created_at);
        qs.set('after_op_id', after.op_id);
      }
      const q = qs.toString();
      return (await call<{ items: RelayUpstreamWorkItem[] }>('GET', `/awaiting-parent${q ? `?${q}` : ''}`)).items;
    },
    getWorkByOpId: async (opId) => (await call<{ item: RelayUpstreamWorkItem | null }>('GET', `/work/${encodeURIComponent(opId)}`)).item,
    getStarBalance: async (childId) => (await call<{ balance: RelayStarBalance }>('GET', `/star-balance/${encodeURIComponent(childId)}`)).balance,
    applyChoreStarAward: async (input) =>
      call<{ stars_awarded: number; balance_version: number; total_stars: number; streak_days: number }>('POST', '/star-award', input),
    getReconciler: async (queueId) => (await call<{ record: RelayReconcilerRecord | null }>('GET', `/reconciler/${encodeURIComponent(queueId)}`)).record,
    putReconciler: async (record) => {
      await call('PUT', '/reconciler', { record });
    },
    reconcilerPending: async () => (await call<{ records: RelayReconcilerRecord[] }>('GET', '/reconciler-pending')).records,
    putCatalog: async (catalog) => {
      await call('POST', '/catalog', { catalog });
    },
    recordCanary: async (receipt) => {
      await call('POST', '/canary', { receipt });
    },
  };
}
