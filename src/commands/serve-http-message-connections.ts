/**
 * /admin/api/v1/message-connections: whether GBrain collects WhatsApp, how that is going, and linking or ending it.
 * Owner only. The link's code is a key to the owner's messages: it is only ever in the answer to `GET …/pairing`.
 */
import { randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { opensHostBrain } from '../core/brain-storage.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { GBrainConfig } from '../core/config.ts';
import { openVault } from '../core/creds/vault.ts';
import { isCollected, MessageCollectors, PairingRefused, type Pairing } from '../core/messages/collectors.ts';
import { messageAppName, messageReports, messagesBrain, messageWriter } from '../core/messages/source.ts';
import { isMessageApp } from '../core/messages/types.ts';
import { buildProblemDetails, ConnectionProblemError, isConnectionProblemError, normalizeConnectionError, type ConnectionErrorCode } from '../core/creds/problem-details.ts';
import { createAdminLimiters } from './serve-http-admin-limits.ts';
import { createAdminMutations, sendProblem, setSecurityHeaders } from './serve-http-connections.ts';
import type { ServeHttpContext } from './serve-http.ts';

const stamp = () => ({ api_version: 'v1' as const, now: new Date().toISOString() });
const refuse = (code: ConnectionErrorCode, detail: string): never => { throw new ConnectionProblemError(buildProblemDetails({ code, detail })); };

function collectedApp(id: string) {
  if (isMessageApp(id) && isCollected(id)) return id;
  return refuse('CONNECTION_NOT_FOUND', isMessageApp(id) ? `This version of GBrain can't collect ${messageAppName(id)} yet.` : 'There is no such app.');
}

function pairingRequest(app: ReturnType<typeof collectedApp>, body: Record<string, unknown>) {
  if (body.method === 'qr') return { method: 'qr' as const };
  if (app === 'signal') return refuse('INVALID_REQUEST', 'method must be "qr": Signal has no codes to type.');
  if (body.method !== 'phone_code') return refuse('INVALID_REQUEST', 'method must be "qr" or "phone_code".');
  if (typeof body.phone !== 'string' || !/^[1-9][0-9]{7,14}$/.test(body.phone)) return refuse('INVALID_REQUEST', 'phone must be the full number, digits only, starting with the country code.');
  return { method: 'phone_code' as const, phone: body.phone };
}

/** The server's collectors, saving into this brain; `start` starts them. */
export const messageCollectors = (engine: BrainEngine, config: GBrainConfig): MessageCollectors =>
  new MessageCollectors({ vault: openVault(), brain: { id: () => messagesBrain(engine), host: opensHostBrain() }, writer: app => messageWriter(engine, config, app), reports: messageReports(engine), log: line => console.error(line) });

export function mountMessageConnections(app: Express, ctx: Pick<ServeHttpContext, 'issuerUrl' | 'requireAdmin'> & { adminLimits?: Partial<ServeHttpContext['adminLimits']> }, collectors: MessageCollectors): void {
  const { requireAdmin } = ctx;
  const messageConnectionsLimit = ctx.adminLimits?.messageConnections ?? createAdminLimiters().messageConnections;
  const { guardMutation: guardMessageMutation, runIdempotentMutation, log } = createAdminMutations(app, ctx.issuerUrl, 'message-connections');

  const read = (name: string, answer: (id: string) => object | Promise<object>) => async (req: Request, res: Response) => {
    const correlationId = randomUUID();
    try {
      const body = await answer(String(req.params.id ?? ''));
      setSecurityHeaders(res, correlationId);
      res.status(200).json(body);
    } catch (error) {
      if (!isConnectionProblemError(error)) log(`[messages] ${name} failed (${correlationId}): ${error instanceof Error ? error.name : 'error'}`);
      sendProblem(res, normalizeConnectionError(error, { correlationId }));
    }
  };
  const change = (action: string, path: string, run: (id: string, body: Record<string, unknown>) => Promise<object>) => (req: Request, res: Response) =>
    runIdempotentMutation(req, res, { action, pathSuffix: path, allowEmpty: true, requireIdempotencyKey: true }, async ({ id, body }) => {
      try { return await run(id, body); } catch (error) {
        if (error instanceof PairingRefused) refuse('LINK_REFUSED', error.message);
        throw error;
      }
    });

  app.get('/admin/api/v1/message-connections', requireAdmin, messageConnectionsLimit, read('list', async () => ({ ...stamp(), apps: await collectors.list() })));

  app.get('/admin/api/v1/message-connections/:id/pairing', requireAdmin, messageConnectionsLimit, read('pairing', id =>
    shown(collectors.pairing(collectedApp(id)) ?? refuse('NO_OPEN_LINK', 'No link is being made.'))));

  app.post('/admin/api/v1/message-connections/:id/on', requireAdmin, messageConnectionsLimit, guardMessageMutation, change('message_on', 'on', async id =>
    refuse('INVALID_REQUEST', `${messageAppName(collectedApp(id))} is turned on by linking it.`)));

  app.post('/admin/api/v1/message-connections/:id/off', requireAdmin, messageConnectionsLimit, guardMessageMutation, change('message_off', 'off', async id => {
    const name = collectedApp(id);
    const unlinked = await collectors.off(name);
    return { ...stamp(), app: await collectors.connection(name), unlinked };
  }));

  // The answer can be replayed for the same Idempotency-Key, so it never holds the code; the GET does.
  app.post('/admin/api/v1/message-connections/:id/pairing', requireAdmin, messageConnectionsLimit, guardMessageMutation, change('message_pairing', 'pairing', async (id, body) => {
    const name = collectedApp(id);
    return { ...shown(await collectors.startPairing(name, pairingRequest(name, body))), status: 'preparing', code: null, code_expires_at: null };
  }));

  app.post('/admin/api/v1/message-connections/:id/pairing/cancel', requireAdmin, messageConnectionsLimit, guardMessageMutation, change('message_pairing_cancel', 'pairing/cancel', async (id, body) => {
    if (typeof body.id !== 'string') return refuse('INVALID_REQUEST', 'id must be the ID of the link to end.');
    await collectors.cancelPairing(collectedApp(id), body.id);
    return stamp();
  }));
}

const shown = (pairing: Pairing) => ({ ...stamp(), ...pairing });
