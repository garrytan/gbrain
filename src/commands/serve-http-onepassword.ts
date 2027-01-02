/**
 * The 1Password connection over HTTP, for the owner's dashboard and apps: /admin/api/v1/onepassword. Every route needs the
 * web admin session, and every change its CSRF token. No answer, log line or error has the token or a key in it.
 *
 * What talks to 1Password runs as a process of its own (`gbrain creds 1password … --json`), because its library takes about
 * 100 MB of memory. The token goes to it on stdin, never as an argument.
 */
import { randomUUID } from 'node:crypto';
import type { Express, Request, RequestHandler, Response } from 'express';
import { CredentialError, isCredentialError } from '../core/creds/errors.ts';
import { CONNECTION_ID, disconnect, restore, status } from '../core/creds/onepassword.ts';
import { ownCommand } from '../core/creds/onepassword-schedule.ts';
import type { ProblemDetails } from '../core/creds/problem-details.ts';
import { FileVaultBackend, type CredentialVault } from '../core/creds/vault.ts';
import type { BrainEngine } from '../core/engine.ts';
import { spawn } from '../core/spawn.ts';
import { CONNECTIONS_API_VERSION } from './serve-http-connections-model.ts';
import { logSavedKeyAction, type SavedKeyAction } from './serve-http-key-view.ts';

type Body = Record<string, unknown>;
/** Runs `gbrain creds 1password <args> --json` and gives what it printed. */
export type OnePasswordRun = (args: string[], input: string | null) => Promise<Body>;
export interface OnePasswordRoutesDeps {
  requireAdmin: RequestHandler;
  connectionsLimit: RequestHandler;
  guardMutation: RequestHandler;
  vault: CredentialVault;
  engine: BrainEngine;
  env: Record<string, string | undefined>;
  run?: OnePasswordRun;
  csrf: (req: Request) => string;
  sessionOf: (req: Request) => string;
  readBody: (req: Request, correlationId: string, maxBytes: number) => Promise<{ ok: true; body: Body } | { ok: false; problem: ProblemDetails }>;
  sendProblem: (res: Response, problem: ProblemDetails) => void;
  setSecurityHeaders: (res: Response, correlationId: string) => void;
  log: (line: string) => void;
}

const MOST_MS = 3 * 60_000;
const runOwn: OnePasswordRun = async (args, input) => {
  const own = await ownCommand();
  if (!own) throw new CredentialError('creds_internal', ' (GBrain couldn\'t find its own program)');
  const child = spawn(own.cmd, [...own.args, 'creds', '1password', ...args, '--json'], { stdio: ['pipe', 'pipe', 'ignore'], env: process.env });
  let out = '';
  child.stdout!.on('data', (part: Buffer) => { out += part.toString(); });
  child.stdin!.on('error', () => {}); // it can end before it has read everything
  child.stdin!.end(input ?? '');
  const tooLong = setTimeout(() => child.kill('SIGTERM'), MOST_MS);
  await new Promise<void>(done => { child.on('error', () => done()); child.on('close', () => done()); });
  clearTimeout(tooLong);
  try { return JSON.parse(out) as Body; } catch { throw new CredentialError('creds_internal', ' (the command for 1Password gave no answer)'); } // silent-read-ok: named in the error
};

const STATUS: Readonly<Record<string, number>> = {
  creds_input_invalid: 400, creds_secret_empty: 400, creds_secret_multiline: 400, onepassword_token_invalid: 400, onepassword_cannot_restore: 404, onepassword_rate_limited: 429, onepassword_unreachable: 503,
  onepassword_not_connected: 409, onepassword_token_file: 409, onepassword_vault_choice: 409, onepassword_vault_other: 409, onepassword_vault_missing: 409, onepassword_vault_empty: 409, onepassword_busy: 409, vault_generation_changed: 409, vault_locked: 409,
};
/** What helps, for somebody who looks at a screen instead of a terminal. */
const ON_SCREEN: Readonly<Record<string, string>> = {
  onepassword_not_connected: 'Make a service account in 1Password that may read one vault, and paste its token here. With a 1Password Connect server of your own, enter its address and one of its access tokens.',
  onepassword_token_file: 'Put the file with the token back on the computer GBrain runs on, or paste the token here.',
  onepassword_vault_choice: 'Choose the vault that GBrain should read.',
  onepassword_vault_empty: 'If you did empty the vault, confirm it. GBrain then stops using those keys and keeps them for 30 days.',
  onepassword_rate_limited: 'Nothing to do: GBrain tries again by itself, later each time.',
  onepassword_busy: 'Try again in a minute.',
  onepassword_cannot_restore: 'If another key has the name now, remove that one first.',
  creds_input_invalid: 'Check what was entered. A token has to be pasted whole, without anything around it.',
};
/** Never begins with a dash, so that it can't be read as a flag. */
const SAVED_KEY = /^[a-z][a-z0-9_-]{0,47}:[a-zA-Z0-9._@+-]{1,128}$/;
const helps = (code: string, otherwise: unknown): unknown => ON_SCREEN[code] ?? otherwise;

export function mountOnePassword(app: Express, deps: OnePasswordRoutesDeps): void {
  const { requireAdmin, connectionsLimit, guardMutation, vault } = deps, run = deps.run ?? runOwn;
  if (!(vault instanceof FileVaultBackend)) return; // the sync keeps its keys in the file of this computer
  const local = { vault, env: deps.env };

  const send = (res: Response, correlationId: string, code: number, payload: Body): void => { deps.setSecurityHeaders(res, correlationId); res.status(code).type('application/json; charset=utf-8').send(JSON.stringify(payload)); };
  const failed = (res: Response, correlationId: string, { code, problem, fix, doc_url }: Body, more: Body = {}): void => {
    deps.log(`[1password] ${correlationId} ${String(code)}`);
    send(res, correlationId, STATUS[String(code)] ?? 500, { code, message: problem, what_helps: helps(String(code), fix), doc_url, ...more, correlation_id: correlationId });
  };
  const answer = (act: (req: Request, body: Body) => Promise<Body>, reads = false): RequestHandler => async (req, res) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    try {
      const read = reads ? { ok: true as const, body: {} } : await deps.readBody(req, correlationId, 16 * 1024);
      if (!read.ok) return deps.sendProblem(res, read.problem);
      const { ok, error, ...said } = await act(req, read.body);
      if (ok === false) return failed(res, correlationId, (error ?? {}) as Body, said.vaults ? { vaults: said.vaults } : {});
      if (said.last_error) said.last_error = { ...said.last_error as Body, what_helps: helps(String((said.last_error as Body).code), (said.last_error as Body).what_helps) };
      send(res, correlationId, 200, { api_version: CONNECTIONS_API_VERSION, ...said });
    } catch (error) { failed(res, correlationId, { ...(isCredentialError(error) ? error : new CredentialError('creds_internal')).toJSON() }); }
  };
  const logged = async (req: Request, action: SavedKeyAction, name: string, said: Body): Promise<Body> => {
    if (said.ok !== false) try { await logSavedKeyAction(deps.engine, action, name, deps.sessionOf(req)); } catch { deps.log(`[1password] ${action} is done, but its log row could not be written`); }
    return said;
  };
  const invalid = (why: string): CredentialError => new CredentialError('creds_input_invalid', ` (${why})`);

  app.get('/admin/api/v1/onepassword', requireAdmin, connectionsLimit, answer(async req => ({ csrf_token: deps.csrf(req), ...await status(local) }), true));
  app.post('/admin/api/v1/onepassword/connect', requireAdmin, connectionsLimit, guardMutation, answer(async (req, { token, vault: wanted, move, server }) => {
    if (typeof token !== 'string' || token.trim() === '') throw invalid('the request has no token');
    if (wanted !== undefined && (typeof wanted !== 'string' || wanted.trim() === '' || wanted.startsWith('-'))) throw invalid('vault is the name or ID of one vault');
    if (server !== undefined && (typeof server !== 'string' || server.trim() === '' || server.startsWith('-'))) throw invalid('server is the address of a 1Password Connect server');
    if (move !== undefined && typeof move !== 'boolean') throw invalid('move is true or false');
    return logged(req, 'connect_1password', CONNECTION_ID, await run(['connect', '--stdin', ...(move ? ['--move'] : []), ...(server === undefined ? [] : ['--server', server as string]), ...(wanted === undefined ? [] : ['--vault', wanted as string])], token));
  }));
  app.post('/admin/api/v1/onepassword/test', requireAdmin, connectionsLimit, guardMutation, answer(() => run(['test'], null)));
  app.post('/admin/api/v1/onepassword/preview', requireAdmin, connectionsLimit, guardMutation, answer(() => run(['preview'], null)));
  app.post('/admin/api/v1/onepassword/sync', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body) => logged(req, 'sync_1password', CONNECTION_ID, await run(['sync', ...(body.vault_is_empty === true ? ['--vault-is-empty'] : [])], null))));
  app.post('/admin/api/v1/onepassword/restore', requireAdmin, connectionsLimit, guardMutation, answer(async (req, { id }) => {
    if (typeof id !== 'string' || id.trim() === '') throw invalid('the request has no id');
    const back = await restore(local, id);
    return logged(req, 'restore', back.id, { status: 'restored', ...back });
  }));
  // Without ids it lists what can go, by name. With ids it is the owner's yes for exactly those.
  app.post('/admin/api/v1/onepassword/send', requireAdmin, connectionsLimit, guardMutation, answer(async (req, { ids, stop }) => {
    if (ids === undefined && stop === undefined) return run(['send'], null);
    const names = ids ?? stop;
    if ((ids !== undefined && stop !== undefined) || !Array.isArray(names) || names.length === 0 || !names.every(name => typeof name === 'string' && SAVED_KEY.test(name))) throw invalid('ids, or stop, is a list with the names of saved keys');
    const said = await run(['send', ...(stop === undefined ? [] : ['--stop']), ...names as string[]], null);
    for (const name of names as string[]) await logged(req, stop === undefined ? 'send_to_1password' : 'stop_sending_to_1password', name, said);
    return said;
  }));
  app.post('/admin/api/v1/onepassword/keep', requireAdmin, connectionsLimit, guardMutation, answer(async (req, { id, from }) => {
    if (typeof id !== 'string' || !SAVED_KEY.test(id) || (from !== 'gbrain' && from !== '1password')) throw invalid('the request needs the id of a saved key, and from: gbrain or 1password');
    return logged(req, from === 'gbrain' ? 'keep_gbrain_key' : 'keep_1password_key', id, await run(['keep', id, '--from', from], null));
  }));
  app.post('/admin/api/v1/onepassword/disconnect', requireAdmin, connectionsLimit, guardMutation, answer(async req => logged(req, 'disconnect_1password', CONNECTION_ID, { status: 'disconnected', ...await disconnect(local) })));
}
