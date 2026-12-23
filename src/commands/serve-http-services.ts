/**
 * The owner's page for GBrain Connect: /admin/api/v1/services. The same rules
 * and logins as `gbrain services`, behind the owner's admin session, CSRF
 * check, rate limit and problem format of /admin/api/v1/connections. An MCP
 * token never opens these routes, whatever its scope.
 *
 * A login starts here and finishes here: the page takes the service's answer
 * at its own address and brings the code. Until the new login is complete,
 * the one before it stays as it was.
 */
import { randomUUID } from 'node:crypto';
import type { Express, Request, RequestHandler, Response } from 'express';
import type { BrainEngine } from '../core/engine.ts';
import { CODES } from '../core/error-registry.ts';
import { buildProblemDetails, normalizeConnectionError, type ProblemDetails } from '../core/creds/problem-details.ts';
import { OAUTH_MANAGED_PROVIDERS } from '../core/creds/redact.ts';
import { FileVaultBackend } from '../core/creds/vault.ts';
import { assertSecureEndpoint } from '../core/harness/credentials.ts';
import { OperationError } from '../core/ops/contract.ts';
import { assertAccount, brainFor, editRules, InputError, isName, readRules, slotOf, UNENCRYPTED_WARNING, type ServiceRules } from '../service-connect/grants.ts';
import { keepLastUsed, readLastUsed } from '../service-connect/last-used.ts';
import { logout, saveKey, startLogin } from '../service-connect/login.ts';
import { withoutSecret, withService } from '../service-connect/runtime.ts';
import { clearWrite, lostWrites } from '../service-connect/writes.ts';
import { CONNECTIONS_API_VERSION, hashSessionId } from './serve-http-connections-service.ts';

type Body = Record<string, unknown>;
type Problem = Omit<ProblemDetails, 'code'> & { code: string };
interface Deps {
  requireAdmin: RequestHandler;
  connectionsLimit: RequestHandler;
  guardMutation: RequestHandler;
  engine?: BrainEngine;
  now?: () => number;
  log: (line: string) => void;
  readBody(req: Request, correlationId: string, opts: { allowEmpty?: boolean }): Promise<{ ok: true; body: Body } | { ok: false; problem: ProblemDetails }>;
  send(res: Response, status: number, payload: unknown, correlationId: string, secrets: readonly string[]): string;
  sendProblem(res: Response, problem: Problem): void;
  csrfForSession(session: string): string;
  sessionOf(req: Request): string;
}

const LOGIN_MS = 10 * 60_000;
const MAX_OPEN_LOGINS = 32;
const KEY = /^[\x21-\x7e]{1,8192}$/;

/** What the owner asked for isn't there. */
class NotFound extends Error {}

const urlOf = (rules: ServiceRules, name: string): string => {
  const service = rules.services.find(s => s.name === name);
  if (!service) throw new NotFound(`There is no service named ${name}.`);
  return service.url;
};

function text(body: Body, field: string, required: true): string;
function text(body: Body, field: string, required?: boolean): string | undefined;
function text(body: Body, field: string, required = false): string | undefined {
  const value = body[field];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || value === '' || value.length > 8192) throw new InputError(`${field} must be a non-empty text`);
  return value;
}

/** Where the service sends the code. Only the owner's page may name it, and only an address nobody can listen in on. */
function returnAddress(body: Body): string {
  const address = text(body, 'redirect_uri', true);
  try { assertSecureEndpoint(address); } catch (e) { throw new InputError(`redirect_uri can't be used: ${(e as Error).message}`); }
  return address;
}

function toProblem(e: unknown, correlationId: string, secrets: string[]): Problem {
  if (e instanceof InputError) return buildProblemDetails({ code: 'INVALID_REQUEST', detail: `${e.message}.`, correlationId, secrets, sideEffects: 'none' });
  if (e instanceof NotFound) return buildProblemDetails({ code: 'CONNECTION_NOT_FOUND', detail: e.message, correlationId, secrets, sideEffects: 'none', fix: null });
  if (!(e instanceof OperationError)) return normalizeConnectionError(e, { correlationId, secrets, upstream: 'vault', sideEffects: 'none' });
  const known = CODES[e.code as keyof typeof CODES] as { class: string; summary: string } | undefined;
  const retryable = known?.class === 'retryable';
  return {
    ...buildProblemDetails({ code: 'INVALID_REQUEST', title: known?.summary, detail: e.message, status: retryable ? 503 : known?.class === 'server' ? 502 : 409, correlationId, secrets, retryable, retryAfter: retryable ? 30 : null, sideEffects: 'none', reconcileHint: null, fix: e.suggestion ?? null }),
    type: `https://gbrain.dev/problems/${e.code.replace(/_/g, '-')}`, code: e.code,
  };
}

export function mountAdminServices(app: Express, deps: Deps): void {
  const { requireAdmin, connectionsLimit, guardMutation, send, sessionOf } = deps;
  const now = deps.now ?? Date.now;
  const vault = () => new FileVaultBackend();
  const open = new Map<string, { session: string; name: string; account: string; url: string; expiresAt: number; finish: Awaited<ReturnType<typeof startLogin>>['finish'] }>();

  const answer = (run: (req: Request, body: Body, secrets: string[]) => Promise<object>, takesBody: boolean): RequestHandler => async (req, res) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const secrets: string[] = [];
    try {
      const read = takesBody ? await deps.readBody(req, correlationId, { allowEmpty: false }) : { ok: true as const, body: {} };
      if (!read.ok) { deps.sendProblem(res, read.problem); return; }
      send(res, 200, { api_version: CONNECTIONS_API_VERSION, ...await run(req, read.body, secrets) }, correlationId, secrets);
    } catch (e) {
      const problem = toProblem(e, correlationId, secrets);
      deps.log(`[services] ${problem.code} ${correlationId}`);
      deps.sendProblem(res, problem);
    }
  };
  const param = (req: Request, name: 'name' | 'account' | 'client') => String(req.params[name] ?? '');
  /** The approved service and account a route names. */
  const at = (req: Request) => {
    const account = param(req, 'account');
    assertAccount(account);
    const name = param(req, 'name');
    return { name, account, url: urlOf(readRules(), name) };
  };
  const toolsOf = (service: ReturnType<typeof at>) => withService(vault(), service, async (_client, found, secret) => withoutSecret(found.map(t => ({ name: t.name, read_only: t.annotations?.readOnlyHint === true })), secret));

  /** Agents the owner may want to allow: those with a rule, and the ones registered with this GBrain. */
  async function knownAgents(rules: ServiceRules): Promise<string[]> {
    const names = rules.grants.map(g => g.client);
    try {
      const rows = await deps.engine?.executeRaw<{ client_name: string }>('SELECT DISTINCT client_name FROM oauth_clients WHERE deleted_at IS NULL ORDER BY client_name LIMIT 200') ?? [];
      names.push(...rows.map(r => r.client_name));
    } catch {
      deps.log('[services] the registered agents could not be read');
    }
    return [...new Set(names.filter(isName))].sort();
  }

  app.get('/admin/api/v1/services', requireAdmin, connectionsLimit, answer(async req => {
    const rules = readRules();
    const [saved, agents] = await Promise.all([vault().list(), knownAgents(rules)]);
    await keepLastUsed().catch(() => deps.log('[services] the times of use can\'t be kept'));
    const used = readLastUsed();
    const allowedAt = rules.unencrypted_logins_allowed_at ?? null;
    return {
      csrf_token: deps.csrfForSession(sessionOf(req)),
      unencrypted_logins: { needed: allowedAt === null, allowed_at: allowedAt, sentence: UNENCRYPTED_WARNING },
      services: rules.services.map(s => ({
        ...s,
        accounts: saved.filter(c => c.provider === s.name).map(c => ({ account: c.account, kind: c.kind === 'oauth2' ? 'login' : 'key', connected_at: c.connected_at ?? null, scopes: c.scopes ?? null, renews: c.refreshable === true })),
        agents: rules.grants.filter(g => g.service === s.name).map(g => ({ client: g.client, user: g.user, brain: g.brain, account: g.account, tools: g.tools, writes: g.writes ?? [], last_used_at: used.get(slotOf(g)) ?? null })),
      })),
      unconfirmed_writes: lostWrites().map(({ id, note }) => ({ id, ...(note ?? {}) })),
      known_agents: agents,
    };
  }, false));

  app.put('/admin/api/v1/service-logins/unencrypted', requireAdmin, connectionsLimit, guardMutation, answer(async (_req, body) => {
    if (typeof body.allowed !== 'boolean') throw new InputError('allowed must be true or false');
    if (!body.allowed) {
      await editRules(r => { delete r.unencrypted_logins_allowed_at; });
      return { allowed_at: null };
    }
    if (body.sentence !== UNENCRYPTED_WARNING) throw new InputError('sentence must be the one GET /admin/api/v1/services sent, as the owner saw it');
    const { unencrypted_logins_allowed_at } = await editRules(r => { r.unencrypted_logins_allowed_at ??= new Date().toISOString(); });
    return { allowed_at: unencrypted_logins_allowed_at };
  }, true));

  app.post('/admin/api/v1/services/:name', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body) => {
    const name = param(req, 'name');
    const url = text(body, 'url', true);
    if (Object.hasOwn(OAUTH_MANAGED_PROVIDERS, name)) throw new InputError(`${name} has its own connection in GBrain, so a service needs another name`);
    await editRules(r => {
      const before = r.services.find(s => s.name === name);
      if (before && before.url !== url) throw new InputError(`${name} already has the address ${before.url}; remove it first`);
      if (!before) r.services.push({ name, url });
    });
    return { service: { name, url } };
  }, true));

  app.delete('/admin/api/v1/services/:name', requireAdmin, connectionsLimit, guardMutation, answer(async req => {
    const name = param(req, 'name');
    await editRules(r => {
      urlOf(r, name);
      r.services = r.services.filter(s => s.name !== name);
      r.grants = r.grants.filter(g => g.service !== name);
    });
    return { removed: true, saved_logins: (await vault().list({ provider: name })).map(c => c.account) };
  }, false));

  app.post('/admin/api/v1/services/:name/accounts/:account/login/start', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body) => {
    const service = at(req);
    const redirect = returnAddress(body);
    const started = await startLogin(vault(), service, redirect, { scope: text(body, 'scope'), clientId: text(body, 'client_id') });
    for (const [state, login] of open) if (login.expiresAt <= now() || open.size >= MAX_OPEN_LOGINS) open.delete(state);
    const expiresAt = now() + LOGIN_MS;
    open.set(started.state, { ...service, session: hashSessionId(sessionOf(req)), expiresAt, finish: started.finish });
    return { authorization_url: started.url.href, code_goes_to: started.codeGoesTo, state: started.state, redirect_uri: redirect, expires_at: new Date(expiresAt).toISOString() };
  }, true));

  app.post('/admin/api/v1/services/:name/accounts/:account/login/finish', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body, secrets) => {
    const state = text(body, 'state', true);
    const code = text(body, 'code', true);
    secrets.push(code);
    const iss = body.iss === null ? null : text(body, 'iss') ?? null;
    const login = open.get(state);
    const service = at(req);
    if (!login || login.expiresAt <= now() || login.session !== hashSessionId(sessionOf(req)) || login.name !== service.name || login.account !== service.account || login.url !== service.url) {
      throw new InputError('this sign-in is not open any more, or was started elsewhere; start it again');
    }
    open.delete(state);
    const entry = await login.finish(code, iss);
    secrets.push(...[entry.secret.access_token, entry.secret.refresh_token].filter(t => t !== undefined));
    return { account: service.account, scopes: entry.meta.scopes ?? null, renews: entry.secret.refresh_token !== undefined };
  }, true));

  app.post('/admin/api/v1/services/:name/accounts/:account/key', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body, secrets) => {
    const key = typeof body.key === 'string' ? body.key : '';
    secrets.push(key);
    if (!KEY.test(key)) throw new InputError('the key is empty, too long, or has a space, a line break or an unusual character in it');
    const service = at(req);
    await saveKey(vault(), service, key);
    return { account: service.account };
  }, true));

  app.get('/admin/api/v1/services/:name/accounts/:account/tools', requireAdmin, connectionsLimit, answer(async req => ({ tools: await toolsOf(at(req)) }), false));

  app.put('/admin/api/v1/services/:name/accounts/:account/agents/:client', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body) => {
    const service = at(req);
    if (body.access !== undefined && body.tools !== undefined) throw new InputError('send either access or tools');
    if (body.access !== undefined && body.access !== 'read') throw new InputError('access must be "read"; name the tools that may change data in writes');
    const writes = body.writes ?? [];
    if (!Array.isArray(writes)) throw new InputError('writes must be a list of tool names');
    const tools = body.access === 'read' ? (await toolsOf(service)).filter(t => t.read_only && !writes.includes(t.name)).map(t => t.name) : body.tools ?? [];
    if (!Array.isArray(tools) || tools.length + writes.length === 0) throw new InputError(body.access === 'read' ? `${service.name} marks no tool as reading` : 'send access, or name at least one tool in tools or writes');
    const once = (names: string[]) => [...new Set(names)];
    const grant = { user: text(body, 'user') ?? 'owner', brain: brainFor(text(body, 'brain')), client: param(req, 'client'), service: service.name, account: service.account, tools: once(tools), ...(writes.length ? { writes: once(writes) } : {}) };
    await editRules(r => { r.grants = [...r.grants.filter(g => slotOf(g) !== slotOf(grant)), grant]; });
    return { agent: grant };
  }, true));

  app.delete('/admin/api/v1/services/:name/accounts/:account/agents/:client', requireAdmin, connectionsLimit, guardMutation, answer(async req => {
    const service = at(req);
    let removed = 0;
    await editRules(r => {
      const kept = r.grants.filter(g => g.service !== service.name || g.account !== service.account || g.client !== param(req, 'client'));
      removed = r.grants.length - kept.length;
      r.grants = kept;
    });
    return { removed: removed > 0 };
  }, false));

  app.post('/admin/api/v1/service-writes/:id/clear', requireAdmin, connectionsLimit, guardMutation, answer(async req => {
    const write = lostWrites().find(w => w.id === req.params.id);
    if (!write) throw new NotFound('There is no change with an unknown result under this id.');
    clearWrite(write);
    return { cleared: { id: write.id, ...(write.note ?? {}) } };
  }, false));

  app.post('/admin/api/v1/services/:name/accounts/:account/logout', requireAdmin, connectionsLimit, guardMutation, answer(async req => {
    const account = param(req, 'account');
    assertAccount(account);
    const { removed, ended } = await logout(vault(), param(req, 'name'), account);
    return { removed, ended_at_service: ended };
  }, false));
}
