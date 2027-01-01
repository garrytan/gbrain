/**
 * Showing a saved key to the signed-in owner, and the log of who did what with saved keys.
 *
 * POST /admin/api/v1/connections/:id/show answers with the key itself. It is the only route that does, so it keeps to
 * these rules: it needs the web admin session (an MCP login gets 401, admin or not); the log row is written first, and
 * without it the key stays hidden; the answer is never cached, replayed or passed to a logger; and only keys typed in by
 * a person are shown, never Google or chat sign-ins, which GBrain renews itself.
 */
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { Express, Request, RequestHandler, Response } from 'express';
import { ONEPASSWORD_PROVIDER } from '../core/creds/onepassword.ts';
import { buildProblemDetails, ConnectionProblemError } from '../core/creds/problem-details.ts';
import type { CredentialVault } from '../core/creds/vault.ts';
import type { BrainEngine } from '../core/engine.ts';
import { SAVED_KEY_LOG_OPERATION } from '../core/mcp-usage.ts';
import { executeRawJsonb } from '../core/sql-query.ts';
import { CONNECTIONS_API_VERSION, hashSessionId, parseConnectionId } from './serve-http-connections-model.ts';

export const SHOW_KEYS_PUBLICLY_ENV = 'GBRAIN_ADMIN_SHOW_KEYS_PUBLICLY';
export type SavedKeyAction = 'show' | 'save' | 'replace' | 'edit' | 'switch_on' | 'switch_off' | 'remove' | 'set_up_encryption' | 'connect_1password' | 'sync_1password' | 'disconnect_1password' | 'restore' | 'send_to_1password' | 'stop_sending_to_1password' | 'keep_gbrain_key' | 'keep_1password_key';

/** A name or an IP address that only this computer, its local network or its tailnet can open. Anything unclear is not. */
function isPrivateAddress(value: string): boolean {
  const host = value.trim().toLowerCase().replace(/^\[([^\]]*)\]$/, '$1').replace(/\.$/, '');
  if (host === 'localhost' || /^(?:[a-z0-9-]+\.)+(?:localhost|local|ts\.net)$/.test(host)) return true;
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(host);
  const v4 = mapped?.[2] ? [parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255] : (mapped?.[1] ?? host).split('.').map(Number);
  if (isIP(host) === 6 && !mapped) return host === '::1' || /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host);
  if (!mapped && isIP(host) !== 4) return false;
  const [a, b] = v4 as [number, number];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

const withoutPort = (host: string): string => host.trim().replace(/^(\[[^\]]*\]|[^:]*):\d+$/, '$1');

/**
 * Whether this request may see a key. The server's own address, the one the browser asked for, the computer the request
 * comes from and everything a proxy says about those all have to be private, so a tunnel or a proxy in front of a server
 * that thinks it's local still shows. Tailscale marks what comes in from the internet through Funnel. The owner can
 * allow every address with the variable.
 */
export function mayShowKeys(req: Pick<Request, 'headers'> & { socket?: { remoteAddress?: string } }, issuerUrl: URL, env: Record<string, string | undefined>): boolean {
  if (env[SHOW_KEYS_PUBLICLY_ENV]?.trim() === '1') return true;
  if (req.headers['tailscale-funnel-request'] !== undefined || req.headers.forwarded !== undefined) return false;
  const named = ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'cf-connecting-ip'].flatMap(name => req.headers[name] ?? []).flatMap(value => value.split(','));
  return [issuerUrl.hostname, req.headers.host ?? '', req.socket?.remoteAddress ?? '', ...named].every(address => isPrivateAddress(withoutPort(address)));
}

/** One row in the request log: which key, what was done, which web sign-in and when. Never the key. */
export async function logSavedKeyAction(engine: BrainEngine, action: SavedKeyAction, credentialId: string, sessionId: string): Promise<void> {
  await executeRawJsonb(engine, `INSERT INTO mcp_request_log (token_name, agent_name, operation, latency_ms, status, params) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    ['web-admin', 'web admin', SAVED_KEY_LOG_OPERATION, 0, 'success'], [{ action, saved_key: credentialId, sign_in: hashSessionId(sessionId).slice(0, 12) }]);
}

export function mountShowSavedKey(app: Express, deps: {
  requireAdmin: RequestHandler;
  connectionsLimit: RequestHandler;
  guardMutation: RequestHandler;
  vault: CredentialVault;
  engine?: BrainEngine;
  issuerUrl: URL;
  env: Record<string, string | undefined>;
  sessionOf: (req: Request) => string;
  fail: (res: Response, error: unknown, correlationId: string) => void;
  setSecurityHeaders: (res: Response, correlationId: string) => void;
}): void {
  const { requireAdmin, connectionsLimit, guardMutation } = deps;
  app.post('/admin/api/v1/connections/:id/show', requireAdmin, connectionsLimit, guardMutation, async (req, res) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const refuse = (code: Parameters<typeof buildProblemDetails>[0]['code'], detail: string): never => {
      throw new ConnectionProblemError(buildProblemDetails({ code, detail, correlationId }));
    };
    try {
      if (!mayShowKeys(req, deps.issuerUrl, deps.env)) {
        refuse('KEY_VIEW_PRIVATE_ONLY', 'Saved keys are shown only over your private network, and this address is public.');
      }
      const { credentialId, store } = parseConnectionId(String(req.params.id ?? ''), correlationId);
      const entry = store === 'vault' ? await deps.vault.get(credentialId) : null;
      const key = entry && entry.provider !== ONEPASSWORD_PROVIDER && (entry.kind === 'api_key' || entry.kind === 'bearer') ? entry.secret.token : undefined;
      if (!entry || !key) return refuse('CONNECTION_NOT_FOUND', `There is no saved key named ${credentialId}. Google and chat sign-ins are not shown.`);
      try {
        if (!deps.engine) throw new Error('no database');
        await logSavedKeyAction(deps.engine, 'show', credentialId, deps.sessionOf(req));
      } catch { // silent-read-ok: refused by name; the database error can hold connection details
        refuse('KEY_VIEW_NOT_LOGGED', 'The key was not shown, because GBrain could not write down that you looked at it.');
      }
      const now = await deps.vault.get(credentialId);
      if (now?.secret.token !== key) refuse('GENERATION_CONFLICT', 'This key was replaced or removed just now, so it was not shown.');
      deps.setSecurityHeaders(res, correlationId);
      res.status(200).type('application/json; charset=utf-8').send(JSON.stringify({ api_version: CONNECTIONS_API_VERSION, credential_id: credentialId, grant_generation: entry.meta.grant_generation ?? 0, secret: key }));
    } catch (error) {
      deps.fail(res, error, correlationId);
    }
  });
}
