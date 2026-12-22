/**
 * Owner-only /admin/api/v1/continuity/* HTTP API (HARNESS-287038 Phase A).
 *
 * Every route carries requireAdmin FIRST (pinned by
 * test/serve-http-admin-route-guard.test.ts), followed by session-keyed rate
 * limiting and CSRF verification (for mutations) sharing the session CSRF token
 * emitted by GET /admin/api/v1/capabilities. All errors use RFC 9457
 * application/problem+json matching m1-connections-api-contract-v1.md.
 */
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import {
  CONTINUITY_API_VERSION,
  PROBLEM_CONTENT_TYPE,
  WORKER_FORBIDDEN_PROPOSE_KEYS,
  advanceTaskLease,
  approveAction,
  buildContinuityProblemDetails,
  claimActionExecute,
  completeTask,
  confirmAction,
  correctTask,
  createTask,
  formatUnauthorizedSilentWireResponse,
  getTaskContext,
  projectWorkerIntent,
  proposeAction,
  ContinuityError,
  isContinuityError,
  type ContinuityCallerContext,
  type ContinuityProblemDetails,
  type StoreClockOpts,
  type TaskConstraints,
  type Turn1SnapshotSyncFn,
} from '../core/continuity/index.ts';
import { ownerMemberId } from '../core/access/owner.ts';
import type { BrainEngine } from '../core/engine.ts';
import { redactRetrievalOutput } from '../core/search/output-redaction.ts';
import { buildProblemDetails, type ProblemDetails } from '../core/creds/problem-details.ts';
import { createAdminLimiters } from './serve-http-admin-limits.ts';
import { onePersonTurn1Syncer, recheckSavedTurn1Task, servesHomeBrain } from './continuity-turn1-snapshot.ts';
import {
  getOrCreateAdminCsrfForSession,
  readAdminBoundedJsonBody,
  setAdminSecurityHeaders,
  verifyAdminMutationCsrf,
} from './serve-http-admin-csrf.ts';
import type { ServeHttpContext } from './serve-http.ts';

function optInt(body: Record<string, unknown>, field: string, opts: { min?: number } = {}): number | undefined {
  const val = body[field];
  if (val === undefined) return undefined;
  const min = opts.min ?? 0;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min) {
    throw new ContinuityError('INVALID_REQUEST', `${field} must be an integer >= ${min}.`);
  }
  return val;
}

function optBool(body: Record<string, unknown>, field: string): boolean | undefined {
  const val = body[field];
  if (val === undefined) return undefined;
  if (typeof val !== 'boolean') {
    throw new ContinuityError('INVALID_REQUEST', `${field} must be a boolean.`);
  }
  return val;
}

function optIsoString(body: Record<string, unknown>, field: string): string | undefined {
  const val = body[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'string' || !val.trim()) {
    throw new ContinuityError('INVALID_REQUEST', `${field} must be an ISO-8601 string.`);
  }
  return val;
}

function sendAdminProblem(res: Response, problem: ProblemDetails | ContinuityProblemDetails): void {
  setAdminSecurityHeaders(res, problem.correlation_id);
  if (problem.retry_after !== null) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(problem.retry_after))));
  }
  res.status(problem.status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(problem));
}

function sendContinuityJson(res: Response, status: number, payload: unknown, correlationId: string): void {
  setAdminSecurityHeaders(res, correlationId);
  res.status(status).type('application/json; charset=utf-8').send(JSON.stringify(payload));
}

function handleContinuityError(res: Response, err: unknown, correlationId: string): void {
  if (isContinuityError(err)) {
    sendAdminProblem(
      res,
      buildContinuityProblemDetails({
        code: err.code,
        detail: err.message,
        correlationId,
        taskId: err.taskId,
        intentId: err.intentId,
        effectSlot: err.effectSlot,
      }),
    );
    return;
  }
  sendAdminProblem(
    res,
    buildContinuityProblemDetails({
      code: 'INTERNAL_ERROR',
      detail: err instanceof Error ? err.message : 'Unexpected continuity ledger error.',
      correlationId,
    }),
  );
}

function resolveContinuityConfigDir(usageGbrainHome?: string): string | undefined {
  if (!usageGbrainHome || !usageGbrainHome.trim()) return undefined;
  const trimmed = usageGbrainHome.trim();
  return basename(trimmed) === '.gbrain' ? trimmed : join(trimmed, '.gbrain');
}

/** `serve --http` start, before it listens: the saved task in the home this server writes to is decided again. */
export function recheckSavedTaskAtStart(engine: BrainEngine, usageGbrainHome?: string): Promise<void> {
  return recheckSavedTurn1Task(engine, resolveContinuityConfigDir(usageGbrainHome));
}

function optPlainObject(body: Record<string, unknown>, field: string): Record<string, unknown> | null {
  const val = body[field];
  if (val === undefined || val === null) return null;
  if (typeof val !== 'object' || Array.isArray(val)) {
    throw new ContinuityError('INVALID_REQUEST', `${field} must be a JSON object.`);
  }
  return val as Record<string, unknown>;
}

async function resolveDefaultOwnerId(engine: Pick<BrainEngine, 'getConfig'>, explicit: unknown): Promise<string> {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  return (await ownerMemberId(engine)) ?? 'owner';
}

async function ownerCtx(
  engine: Pick<BrainEngine, 'getConfig'>,
  body: Record<string, unknown>,
  onTurn1Envelope?: Turn1SnapshotSyncFn,
): Promise<ContinuityCallerContext> {
  const ownerId = await resolveDefaultOwnerId(engine, body.owner_id);
  const sourceId = typeof body.source_id === 'string' && body.source_id.trim() ? body.source_id.trim() : 'default';
  return { remote: false, ownerId, sourceId, onTurn1Envelope };
}

function paramTaskId(req: Request): string {
  const raw = req.params.task_id;
  return Array.isArray(raw) ? raw[0] ?? '' : String(raw ?? '');
}

function readSingleQueryString(raw: unknown, field: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new ContinuityError('INVALID_REQUEST', `Query parameter "${field}" must be a single string.`);
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

async function handleWorkerContext(
  engine: BrainEngine,
  req: Request,
  res: Response,
): Promise<void> {
  const correlationId = randomUUID();
  try {
    const ownerQuery = readSingleQueryString(req.query.owner_id, 'owner_id');
    const ownerId = await resolveDefaultOwnerId(engine, ownerQuery);
    const taskId = readSingleQueryString(req.query.task_id, 'task_id');
    const sourceId = readSingleQueryString(req.query.source_id, 'source_id');
    const includeIntentsStr = readSingleQueryString(req.query.include_intents, 'include_intents');
    const includeIntents = includeIntentsStr?.toLowerCase() === 'false' ? false : true;
    const maxBytesStr = readSingleQueryString(req.query.max_bytes, 'max_bytes');
    let maxBytes: number | undefined;
    if (maxBytesStr !== undefined) {
      const parsedMax = Number(maxBytesStr);
      if (!Number.isInteger(parsedMax) || parsedMax <= 0) {
        throw new ContinuityError('INVALID_REQUEST', 'max_bytes must be a positive integer.');
      }
      maxBytes = parsedMax;
    }
    const out = await getTaskContext(
      engine,
      {
        remote: true,
        ownerId,
        sourceId,
        ...(sourceId ? { allowedSources: [sourceId] } : {}),
      },
      {
        task_id: taskId,
        source_id: sourceId,
        include_intents: includeIntents,
        max_bytes: maxBytes,
      },
    );
    if (!out.authorized) {
      sendContinuityJson(res, 200, out.silent, correlationId);
      return;
    }
    const rawBody = {
      api_version: CONTINUITY_API_VERSION,
      task_id: out.task.task_id,
      status: out.task.status,
      correction_seq: out.task.correction_seq,
      lease_epoch: out.task.lease_epoch,
      rule_revision_digest: out.task.rule_revision_digest,
      summary: out.task.summary,
      constraints: out.task.constraints,
      task: out.task,
      corrections: out.corrections,
      intents: out.intents.map(projectWorkerIntent),
      turn1_envelope: out.turn1_envelope,
    };
    const redactedBody = redactRetrievalOutput([rawBody], {}, { uncapped: true, verbatim: [] }).results[0];
    sendContinuityJson(res, 200, redactedBody, correlationId);
  } catch (err) {
    if (isContinuityError(err) && (err.code === 'TASK_NOT_FOUND' || err.code === 'INVALID_REQUEST')) {
      sendContinuityJson(res, 200, formatUnauthorizedSilentWireResponse(), correlationId);
      return;
    }
    handleContinuityError(res, err, correlationId);
  }
}

async function handleActionPropose(
  engine: BrainEngine,
  onTurn1Envelope: Turn1SnapshotSyncFn | undefined,
  opts: StoreClockOpts,
  req: Request,
  res: Response,
): Promise<void> {
  const correlationId = String(res.locals.correlationId ?? randomUUID());
  const parsed = await readAdminBoundedJsonBody(req, correlationId);
  if (!parsed.ok) { sendAdminProblem(res, parsed.problem); return; }
  try {
    const b = parsed.body;
    const forbiddenCarry: Record<string, unknown> = {};
    for (const key of WORKER_FORBIDDEN_PROPOSE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(b, key) && b[key] !== undefined) {
        forbiddenCarry[key] = b[key];
      }
    }
    if (!Array.isArray(b.audience) || b.audience.some((x) => typeof x !== 'string')) {
      throw new ContinuityError('INVALID_REQUEST', 'audience must be an array of strings.');
    }
    const audience = b.audience as string[];
    const payload = optPlainObject(b, 'payload');
    if (!payload) {
      throw new ContinuityError('INVALID_REQUEST', 'payload must be a JSON object.');
    }
    if (b.owner_id !== undefined && b.owner_id !== null && typeof b.owner_id !== 'string') {
      throw new ContinuityError('INVALID_REQUEST', 'owner_id must be a string.');
    }
    if (b.source_id !== undefined && b.source_id !== null && typeof b.source_id !== 'string') {
      throw new ContinuityError('INVALID_REQUEST', 'source_id must be a string.');
    }
    const ownerId = await resolveDefaultOwnerId(engine, b.owner_id);
    const explicitSource = typeof b.source_id === 'string' && b.source_id.trim() ? b.source_id.trim() : undefined;
    const workerBridgeCtx: ContinuityCallerContext = {
      remote: true,
      ownerId,
      sourceId: explicitSource ?? 'default',
      ...(explicitSource ? { allowedSources: [explicitSource] } : {}),
      onTurn1Envelope,
    };
    const out = await proposeAction(
      engine,
      workerBridgeCtx,
      {
        ...forbiddenCarry,
        task_id: typeof b.task_id === 'string' ? b.task_id : '',
        op_id: typeof b.op_id === 'string' ? b.op_id : '',
        channel: typeof b.channel === 'string' ? b.channel : '',
        intent_kind: typeof b.intent_kind === 'string' ? b.intent_kind : '',
        audience,
        payload,
        harness_id: typeof b.harness_id === 'string' ? b.harness_id : null,
        expected_correction_seq: optInt(b, 'expected_correction_seq'),
      },
      opts,
    );
    sendContinuityJson(
      res,
      200,
      {
        api_version: CONTINUITY_API_VERSION,
        intent_id: out.intent.intent_id,
        task_id: out.intent.task_id,
        op_id: out.intent.op_id,
        state: out.intent.state,
        effect_slot: out.intent.effect_slot,
        audience_sha256: out.intent.audience_sha256,
        payload_sha256: out.intent.payload_sha256,
        proposed_correction_seq: out.intent.proposed_correction_seq,
        proposed_rule_revision_digest: out.intent.proposed_rule_revision_digest,
        idempotent_replay: out.idempotent_replay,
        intent: out.intent,
      },
      correlationId,
    );
  } catch (err) {
    handleContinuityError(res, err, correlationId);
  }
}

export function mountAdminContinuity(
  app: Express,
  ctx: Pick<ServeHttpContext, 'engine' | 'issuerUrl' | 'requireAdmin' | 'usageGbrainHome'> & {
    adminLimits?: Partial<ServeHttpContext['adminLimits']>;
  },
  opts: StoreClockOpts = {},
): void {
  const { requireAdmin, adminLimits, issuerUrl, engine, usageGbrainHome } = ctx;
  const onTurn1Envelope = servesHomeBrain() ? onePersonTurn1Syncer(engine, resolveContinuityConfigDir(usageGbrainHome)) : undefined;
  const csrfForSession = getOrCreateAdminCsrfForSession(app);
  const continuityLimit: RequestHandler = adminLimits?.continuity ?? createAdminLimiters().continuity;

  const guardContinuityMutation = (req: Request, res: Response, next: NextFunction): void => {
    const correlationId = randomUUID();
    res.locals.correlationId = correlationId;
    const csrf = verifyAdminMutationCsrf(req, issuerUrl, csrfForSession);
    if (!csrf.ok) {
      sendAdminProblem(res, buildProblemDetails({ code: 'CSRF_REJECTED', detail: csrf.detail, correlationId }));
      return;
    }
    next();
  };

  app.post('/admin/api/v1/continuity/tasks', requireAdmin, continuityLimit, guardContinuityMutation, async (req: Request, res: Response) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const parsed = await readAdminBoundedJsonBody(req, correlationId);
    if (!parsed.ok) { sendAdminProblem(res, parsed.problem); return; }
    try {
      const b = parsed.body;
      const out = await createTask(
        engine,
        await ownerCtx(engine, b, onTurn1Envelope),
        {
          task_id: typeof b.task_id === 'string' ? b.task_id : undefined,
          source_id: typeof b.source_id === 'string' ? b.source_id : undefined,
          title: typeof b.title === 'string' ? b.title : '',
          summary: typeof b.summary === 'string' ? b.summary : undefined,
          constraints: b.constraints as TaskConstraints | undefined,
          requires_confirmed_send: optBool(b, 'requires_confirmed_send'),
          active_harness: typeof b.active_harness === 'string' ? b.active_harness : undefined,
        },
        opts,
      );
      sendContinuityJson(res, 201, { api_version: CONTINUITY_API_VERSION, ...out }, correlationId);
    } catch (err) {
      handleContinuityError(res, err, correlationId);
    }
  });

  app.get('/admin/api/v1/continuity/tasks/:task_id', requireAdmin, continuityLimit, async (req: Request, res: Response) => {
    const correlationId = randomUUID();
    try {
      const ownerQuery = readSingleQueryString(req.query.owner_id, 'owner_id');
      const ownerId = await resolveDefaultOwnerId(engine, ownerQuery);
      const sourceId = readSingleQueryString(req.query.source_id, 'source_id');
      const out = await getTaskContext(
        engine,
        { remote: false, ownerId, sourceId, onTurn1Envelope },
        { task_id: paramTaskId(req), source_id: sourceId },
      );
      if (!out.authorized) {
        sendContinuityJson(res, 200, { api_version: CONTINUITY_API_VERSION, ...out.silent }, correlationId);
        return;
      }
      sendContinuityJson(res, 200, { api_version: CONTINUITY_API_VERSION, ...out }, correlationId);
    } catch (err) {
      handleContinuityError(res, err, correlationId);
    }
  });

  app.post('/admin/api/v1/continuity/tasks/:task_id/lease', requireAdmin, continuityLimit, guardContinuityMutation, async (req: Request, res: Response) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const parsed = await readAdminBoundedJsonBody(req, correlationId);
    if (!parsed.ok) { sendAdminProblem(res, parsed.problem); return; }
    try {
      const b = parsed.body;
      if (typeof b.expected_lease_epoch !== 'number' || !Number.isInteger(b.expected_lease_epoch) || b.expected_lease_epoch < 0) {
        handleContinuityError(
          res,
          new ContinuityError('INVALID_REQUEST', 'expected_lease_epoch must be a non-negative integer.'),
          correlationId,
        );
        return;
      }
      const out = await advanceTaskLease(
        engine,
        await ownerCtx(engine, b, onTurn1Envelope),
        {
          task_id: paramTaskId(req),
          expected_lease_epoch: b.expected_lease_epoch,
          active_harness: typeof b.active_harness === 'string' ? b.active_harness : undefined,
        },
        opts,
      );
      sendContinuityJson(res, 200, { api_version: CONTINUITY_API_VERSION, ...out }, correlationId);
    } catch (err) {
      handleContinuityError(res, err, correlationId);
    }
  });

  app.post('/admin/api/v1/continuity/task_correct', requireAdmin, continuityLimit, guardContinuityMutation, async (req: Request, res: Response) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const parsed = await readAdminBoundedJsonBody(req, correlationId);
    if (!parsed.ok) { sendAdminProblem(res, parsed.problem); return; }
    try {
      const b = parsed.body;
      const out = await correctTask(
        engine,
        await ownerCtx(engine, b, onTurn1Envelope),
        {
          task_id: typeof b.task_id === 'string' ? b.task_id : '',
          actor_id: typeof b.actor_id === 'string' ? b.actor_id : undefined,
          actor_device_id: typeof b.actor_device_id === 'string' ? b.actor_device_id : null,
          summary: typeof b.summary === 'string' ? b.summary : '',
          patch: (b.patch === undefined ? {} : b.patch) as TaskConstraints,
          expected_correction_seq: optInt(b, 'expected_correction_seq'),
        },
        opts,
      );
      sendContinuityJson(res, 200, { api_version: CONTINUITY_API_VERSION, ...out }, correlationId);
    } catch (err) {
      handleContinuityError(res, err, correlationId);
    }
  });

  app.get('/admin/api/v1/continuity/worker_context', requireAdmin, continuityLimit, async (req: Request, res: Response) => {
    await handleWorkerContext(engine, req, res);
  });

  app.post('/admin/api/v1/continuity/action_propose', requireAdmin, continuityLimit, guardContinuityMutation, async (req: Request, res: Response) => {
    await handleActionPropose(engine, onTurn1Envelope, opts, req, res);
  });

  app.post('/admin/api/v1/continuity/action_approve', requireAdmin, continuityLimit, guardContinuityMutation, async (req: Request, res: Response) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const parsed = await readAdminBoundedJsonBody(req, correlationId);
    if (!parsed.ok) { sendAdminProblem(res, parsed.problem); return; }
    try {
      const b = parsed.body;
      const out = await approveAction(
        engine,
        await ownerCtx(engine, b, onTurn1Envelope),
        {
          task_id: typeof b.task_id === 'string' ? b.task_id : '',
          intent_id: typeof b.intent_id === 'string' ? b.intent_id : undefined,
          op_id: typeof b.op_id === 'string' ? b.op_id : undefined,
          approved_by: typeof b.approved_by === 'string' ? b.approved_by : '',
          approval_signature_ref: typeof b.approval_signature_ref === 'string' ? b.approval_signature_ref : null,
          ttl_ms: optInt(b, 'ttl_ms', { min: 1 }),
          approval_expires_at: optIsoString(b, 'approval_expires_at'),
          signed_mail_v1: optBool(b, 'signed_mail_v1'),
          expected_correction_seq: optInt(b, 'expected_correction_seq'),
          expected_lease_epoch: optInt(b, 'expected_lease_epoch'),
        },
        opts,
      );
      sendContinuityJson(res, 200, { api_version: CONTINUITY_API_VERSION, ...out }, correlationId);
    } catch (err) {
      handleContinuityError(res, err, correlationId);
    }
  });

  app.post('/admin/api/v1/continuity/action_claim_execute', requireAdmin, continuityLimit, guardContinuityMutation, async (req: Request, res: Response) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const parsed = await readAdminBoundedJsonBody(req, correlationId);
    if (!parsed.ok) { sendAdminProblem(res, parsed.problem); return; }
    try {
      const b = parsed.body;
      const out = await claimActionExecute(
        engine,
        await ownerCtx(engine, b, onTurn1Envelope),
        {
          task_id: typeof b.task_id === 'string' ? b.task_id : '',
          intent_id: typeof b.intent_id === 'string' ? b.intent_id : undefined,
          op_id: typeof b.op_id === 'string' ? b.op_id : undefined,
          harness_id: typeof b.harness_id === 'string' ? b.harness_id : '',
          expected_lease_epoch: optInt(b, 'expected_lease_epoch'),
          provider_idempotency_key: typeof b.provider_idempotency_key === 'string' ? b.provider_idempotency_key : null,
          claim_ttl_ms: optInt(b, 'claim_ttl_ms', { min: 1 }),
        },
        opts,
      );
      sendContinuityJson(res, 200, { api_version: CONTINUITY_API_VERSION, ...out }, correlationId);
    } catch (err) {
      handleContinuityError(res, err, correlationId);
    }
  });

  app.post('/admin/api/v1/continuity/action_confirm', requireAdmin, continuityLimit, guardContinuityMutation, async (req: Request, res: Response) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const parsed = await readAdminBoundedJsonBody(req, correlationId);
    if (!parsed.ok) { sendAdminProblem(res, parsed.problem); return; }
    try {
      const b = parsed.body;
      const out = await confirmAction(
        engine,
        await ownerCtx(engine, b, onTurn1Envelope),
        {
          task_id: typeof b.task_id === 'string' ? b.task_id : '',
          intent_id: typeof b.intent_id === 'string' ? b.intent_id : undefined,
          op_id: typeof b.op_id === 'string' ? b.op_id : undefined,
          outcome: b.outcome as 'confirmed' | 'failed' | 'uncertain_reconciling',
          claim_token: typeof b.claim_token === 'string' ? b.claim_token : null,
          expected_claim_attempt: optInt(b, 'expected_claim_attempt', { min: 1 }),
          expected_lease_epoch: optInt(b, 'expected_lease_epoch'),
          provider_receipt: optPlainObject(b, 'provider_receipt'),
          provider_idempotency_key: typeof b.provider_idempotency_key === 'string' ? b.provider_idempotency_key : null,
          failure_code: typeof b.failure_code === 'string' ? b.failure_code : null,
          failure_detail: typeof b.failure_detail === 'string' ? b.failure_detail : null,
          reconciliation_probe: optPlainObject(b, 'reconciliation_probe'),
        },
        opts,
      );
      sendContinuityJson(res, 200, { api_version: CONTINUITY_API_VERSION, ...out }, correlationId);
    } catch (err) {
      handleContinuityError(res, err, correlationId);
    }
  });

  app.post('/admin/api/v1/continuity/task_complete', requireAdmin, continuityLimit, guardContinuityMutation, async (req: Request, res: Response) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const parsed = await readAdminBoundedJsonBody(req, correlationId);
    if (!parsed.ok) { sendAdminProblem(res, parsed.problem); return; }
    try {
      const b = parsed.body;
      const out = await completeTask(
        engine,
        await ownerCtx(engine, b, onTurn1Envelope),
        {
          task_id: typeof b.task_id === 'string' ? b.task_id : '',
          expected_correction_seq: optInt(b, 'expected_correction_seq'),
        },
        opts,
      );
      sendContinuityJson(res, 200, { api_version: CONTINUITY_API_VERSION, ...out }, correlationId);
    } catch (err) {
      handleContinuityError(res, err, correlationId);
    }
  });
}
