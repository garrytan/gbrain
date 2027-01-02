/**
 * Importing ChatGPT and Claude history from the web admin: what a service's saved sign-in, last run, unsure conversations
 * and daily sync look like, and the buttons for them. The runs themselves are core/connectors/recorded-run.ts.
 *
 * Owner's admin session and CSRF token only. No answer carries a cookie, a key or a conversation's text.
 */
import { randomUUID } from 'node:crypto';
import type { Express, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { authErrorAtKey, autoSyncKey, isTruthy, readConnectorState } from '../core/connectors/config-keys.ts';
import { savedOnlyEncrypted, signInStatus } from '../core/connectors/credentials.ts';
import { readFailedLedger, undecided } from '../core/connectors/failed-ledger.ts';
import { connectorSyncLockId, importSource, readRun, SERVICE_NAME, startRun, stopRun, type RunRecord } from '../core/connectors/recorded-run.ts';
import { connectorProviderNames, getConnectorProvider, isConnectorProviderName } from '../core/connectors/registry.ts';
import { keepChoices, type ConnectorSyncDeps } from '../core/connectors/sync.ts';
import type { ConnectorProviderName } from '../core/connectors/types.ts';
import { buildProblemDetails, ConnectionProblemError, normalizeConnectionError, type ConnectionErrorCode, type ProblemDetails } from '../core/creds/problem-details.ts';
import { tryAcquireDbLock } from '../core/db-lock.ts';
import type { BrainEngine } from '../core/engine.ts';

type Body = Record<string, unknown>;
export interface ConversationsDeps {
  engine: BrainEngine;
  requireAdmin: RequestHandler;
  connectionsLimit: RequestHandler;
  guardMutation: RequestHandler;
  /** Whether this service's sign-in is kept encrypted. */
  encrypted: (provider: ConnectorProviderName) => Promise<boolean>;
  csrf: (req: Request) => string;
  readBody: (req: Request, correlationId: string, maxBytes: number) => Promise<{ ok: true; body: Body } | { ok: false; problem: ProblemDetails }>;
  send: (res: Response, status: number, payload: unknown, correlationId: string, secrets: readonly string[]) => unknown;
  sendProblem: (res: Response, problem: ProblemDetails) => void;
  log: (line: string) => void;
  /** Replaces the service's website in tests. */
  sync?: ConnectorSyncDeps;
}

const UNDECIDED_SHOWN = 200;
const MAX_IDS = 1_000;
const DECIDE_LOCK_MIN = 1;

const refuse = (code: ConnectionErrorCode, detail: string, fix?: string): ConnectionProblemError => new ConnectionProblemError(buildProblemDetails({ code, detail, fix }));
const shown = ({ beat_at: _beat, sign_in_problem: _problem, ...run }: RunRecord) => run;

function ids(body: Body, field: string): string[] {
  const value = body[field] ?? [];
  if (!Array.isArray(value) || value.length > MAX_IDS || !value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 200)) throw refuse('INVALID_REQUEST', `"${field}" has to be a list of at most ${MAX_IDS} conversation IDs.`);
  return value as string[];
}

export function mountConversations(app: Express, deps: ConversationsDeps): void {
  const { engine, requireAdmin, guardMutation, connectionsLimit } = deps;
  // The page asks every two seconds while a run goes on.
  const readLimit = rateLimit({ windowMs: 60_000, max: 240, standardHeaders: true, legacyHeaders: false });

  const service = async (provider: ConnectorProviderName) => {
    const sourceId = await importSource(engine), run = await readRun(engine, provider, sourceId), { resolved, problem: locked } = signInStatus(provider), cred = resolved?.cred;
    const ledger = await readFailedLedger(engine, provider, sourceId), waiting = undecided(ledger), waits = new Set(waiting);
    const refusedAt = await engine.getConfig(authErrorAtKey(provider));
    const problem = run?.sign_in_problem && run.finished_at && cred && run.finished_at > cred.savedAt ? run.sign_in_problem : null;
    return {
      provider, name: SERVICE_NAME[provider],
      sign_in: locked ? 'locked' : !cred ? 'none' : problem ?? (refusedAt && refusedAt > cred.savedAt ? 'expired' : 'saved'),
      saved_key_encrypted: await deps.encrypted(provider), needs_encryption: savedOnlyEncrypted(provider), notice: getConnectorProvider(provider)!.notice ?? null,
      daily: { on: isTruthy(await engine.getConfig(autoSyncKey(provider))), last_sync_at: await readConnectorState(engine, provider, sourceId, 'last_sync_at') },
      undecided: waiting.slice(0, UNDECIDED_SHOWN).map(id => ({ id, title: ledger[id]!.title ?? null, old_page: ledger[id]!.page?.slug ?? null, old_source: ledger[id]!.page?.source_id ?? null, reason: ledger[id]!.code })),
      undecided_count: waiting.length,
      not_saved_count: Object.entries(ledger).filter(([id, entry]) => !waits.has(id) && !entry.asNew).length,
      run: run && shown(run),
    };
  };
  const providerOf = (req: Request): ConnectorProviderName => {
    const name = String(req.params.provider ?? '');
    if (!isConnectorProviderName(name)) throw refuse('CONNECTION_NOT_FOUND', 'GBrain can\'t import conversations from this service.');
    return name;
  };
  const elsewhere = (provider: ConnectorProviderName) => refuse('CONVERSATIONS_BUSY', `An import from ${SERVICE_NAME[provider]} is running that wasn't started here. Wait until that is done, or stop it where it was started.`, 'Wait until that import is done, or stop it where it was started. Then try again.');
  const busy = async (provider: ConnectorProviderName) => (await readRun(engine, provider, await importSource(engine)))?.state === 'running'
    ? refuse('CONVERSATIONS_BUSY', `GBrain is reading ${SERVICE_NAME[provider]} right now. Wait until that is done, or stop it.`)
    : elsewhere(provider);

  const answer = (run: (req: Request, body: Body) => Promise<unknown>, reads = false): RequestHandler => async (req, res) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    try {
      const read = reads ? { ok: true as const, body: {} } : await deps.readBody(req, correlationId, 256 * 1024);
      if (!read.ok) return deps.sendProblem(res, read.problem);
      deps.send(res, 200, await run(req, read.body), correlationId, []);
    } catch (error) {
      if (!(error instanceof ConnectionProblemError)) deps.log(`[conversations] ${correlationId} ${error instanceof Error ? error.name : 'error'}`);
      deps.sendProblem(res, normalizeConnectionError(error, { correlationId }));
    }
  };

  app.get('/admin/api/v1/conversations', requireAdmin, readLimit, answer(async req => ({ csrf_token: deps.csrf(req), services: await Promise.all(connectorProviderNames().map(service)) }), true));

  app.post('/admin/api/v1/conversations/:provider/run', requireAdmin, connectionsLimit, guardMutation, answer(async (req, { kind }) => {
    const provider = providerOf(req);
    if (kind !== 'preview' && kind !== 'sample' && kind !== 'all') throw refuse('INVALID_REQUEST', '"kind" has to be "preview", "sample" or "all".');
    const { resolved, problem } = signInStatus(provider);
    if (problem) throw refuse('VAULT_KEY_UNAVAILABLE', `GBrain can't open the saved sign-ins right now, so it didn't ask ${SERVICE_NAME[provider]}.`);
    if (!resolved) throw refuse('CONNECTION_NOT_FOUND', `${SERVICE_NAME[provider]} isn't connected yet. Connect it first.`);
    const started = await startRun(engine, { provider, sourceId: await importSource(engine), kind, deps: deps.sync, log: deps.log });
    if (!started) throw await busy(provider);
    return { run: shown(started.run) };
  }));

  app.post('/admin/api/v1/conversations/:provider/stop', requireAdmin, connectionsLimit, guardMutation, answer(async req => {
    const provider = providerOf(req);
    if (!await stopRun(engine, provider, await importSource(engine))) throw elsewhere(provider);
    return service(provider);
  }));

  app.post('/admin/api/v1/conversations/:provider/decide', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body) => {
    const provider = providerOf(req), same = ids(body, 'same'), asNew = ids(body, 'as_new');
    if (same.some(id => asNew.includes(id))) throw refuse('INVALID_REQUEST', 'A conversation can\'t be in both lists.');
    const lock = await tryAcquireDbLock(engine, connectorSyncLockId(provider), DECIDE_LOCK_MIN);
    if (!lock) throw await busy(provider);
    try { await keepChoices(engine, provider, await importSource(engine), same, asNew); } finally { await lock.release(); }
    return service(provider);
  }));

  app.post('/admin/api/v1/conversations/:provider/daily', requireAdmin, connectionsLimit, guardMutation, answer(async (req, { on }) => {
    const provider = providerOf(req);
    if (typeof on !== 'boolean') throw refuse('INVALID_REQUEST', '"on" has to be true or false.');
    await engine.setConfig(autoSyncKey(provider), String(on));
    return service(provider);
  }));
}
