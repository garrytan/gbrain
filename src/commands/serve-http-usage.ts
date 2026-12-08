/**
 * Wave 1B (GST-5756): Loopback-only admin HTTP routes for the standalone
 * box-local usage ledger sidecar ($GBRAIN_HOME/.gbrain/usage.sqlite).
 *
 * Security invariants:
 *   1. Every /admin/api/usage/* route carries requireAdmin FIRST (pinned by
 *      test/serve-http-admin-route-guard.test.ts), reusing GBrain's existing
 *      admin cookie + GBRAIN_ADMIN_BOOTSTRAP_TOKEN auth unchanged.
 *   2. Enforces loopback-only binding AND loopback peer socket address
 *      (127.0.0.1 / ::1 / localhost), refusing non-loopback binds (0.0.0.0)
 *      with 403 degraded envelope.
 *   3. Returns the exact same --contract v1 JSON payloads as gbrain usage CLI
 *      and 503 degraded envelopes on ledger failure (never 200/$0.00).
 */
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import {
  USAGE_CONTRACT_VERSION,
  UsageLedgerError,
  queryCacheHealth,
  queryRuns,
  querySessionDetail,
  querySessionTimeSeries,
  querySessions,
  queryStatus,
  querySummary,
  type UsageDegradedErrorEnvelope,
} from '../core/usage-ledger/index.ts';

const LOOPBACK_BINDS = new Set(['127.0.0.1', '::1', 'localhost']);

function isLoopbackBind(bind: string): boolean {
  return LOOPBACK_BINDS.has(bind.trim().toLowerCase());
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const norm = addr.trim().toLowerCase();
  return norm === '127.0.0.1' || norm === '::1' || norm === '::ffff:127.0.0.1';
}

const PROXY_FORWARD_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'via',
] as const;

function hasProxyForwardingHeader(req: Request): boolean {
  for (const h of PROXY_FORWARD_HEADERS) {
    if (Object.prototype.hasOwnProperty.call(req.headers, h) && req.headers[h] !== undefined) {
      return true;
    }
  }
  return false;
}

function createLoopbackGuard(bind: string): RequestHandler {
  return function requireLoopback(req: Request, res: Response, next: NextFunction) {
    if (!isLoopbackBind(bind) || !isLoopbackAddress(req.socket?.remoteAddress) || hasProxyForwardingHeader(req)) {
      const env: UsageDegradedErrorEnvelope = {
        ok: false,
        contract_version: USAGE_CONTRACT_VERSION,
        degraded: true,
        code: 'usage_ledger_unavailable',
        error: 'Usage ledger HTTP routes are restricted to direct loopback (127.0.0.1) requests.',
        retryable: false,
      };
      res.status(403).json(env);
      return;
    }
    next();
  };
}

function queryParam(req: Request, key: string): string | undefined {
  const v = req.query[key];
  if (typeof v === 'string' && v.trim()) return v.trim();
  return undefined;
}

function queryIntParam(req: Request, key: string): number | undefined {
  const raw = queryParam(req, key);
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw)) {
    throw new UsageLedgerError('usage_contract_mismatch', `Query parameter "${key}" must be an integer.`, false);
  }
  return Number.parseInt(raw, 10);
}

function sendUsageError(res: Response, err: unknown): void {
  if (err instanceof UsageLedgerError) {
    const status = err.code === 'usage_contract_mismatch' ? 400 : 503;
    res.status(status).json(err.toEnvelope());
    return;
  }
  const env: UsageDegradedErrorEnvelope = {
    ok: false,
    contract_version: USAGE_CONTRACT_VERSION,
    degraded: true,
    code: 'usage_ledger_unavailable',
    error: 'Usage ledger is unavailable.',
    retryable: true,
  };
  res.status(503).json(env);
}

export function mountAdminUsage(
  app: Express,
  requireAdmin: RequestHandler,
  bind: string,
  usageGbrainHome?: string,
): void {
  const requireLoopback = createLoopbackGuard(bind);
  const pathOpts = usageGbrainHome ? { gbrainHome: usageGbrainHome } : {};

  app.get('/admin/api/usage/summary', requireAdmin, requireLoopback, (req: Request, res: Response) => {
    try {
      res.json(querySummary({
        ...pathOpts,
        days: queryIntParam(req, 'days'),
        timeZone: queryParam(req, 'tz'),
        harness: queryParam(req, 'harness'),
        client: queryParam(req, 'client'),
      }));
    } catch (err) {
      sendUsageError(res, err);
    }
  });

  app.get('/admin/api/usage/sessions', requireAdmin, requireLoopback, (req: Request, res: Response) => {
    try {
      res.json(querySessions({
        ...pathOpts,
        limit: queryIntParam(req, 'limit'),
        harness: queryParam(req, 'harness'),
        client: queryParam(req, 'client'),
      }));
    } catch (err) {
      sendUsageError(res, err);
    }
  });

  app.get('/admin/api/usage/sessions/:id/timeseries', requireAdmin, requireLoopback, (req: Request, res: Response) => {
    try {
      const id = String(req.params.id ?? '').trim();
      res.json(querySessionTimeSeries(id, {
        ...pathOpts,
        maxPoints: queryIntParam(req, 'maxPoints') ?? queryIntParam(req, 'max_points'),
        harness: queryParam(req, 'harness'),
      }));
    } catch (err) {
      sendUsageError(res, err);
    }
  });

  app.get('/admin/api/usage/sessions/:id', requireAdmin, requireLoopback, (req: Request, res: Response) => {
    try {
      const id = String(req.params.id ?? '').trim();
      res.json(querySessionDetail(id, {
        ...pathOpts,
        harness: queryParam(req, 'harness'),
      }));
    } catch (err) {
      sendUsageError(res, err);
    }
  });

  app.get('/admin/api/usage/cache-health', requireAdmin, requireLoopback, (req: Request, res: Response) => {
    try {
      res.json(queryCacheHealth({
        ...pathOpts,
        days: queryIntParam(req, 'days'),
        timeZone: queryParam(req, 'tz'),
        harness: queryParam(req, 'harness'),
      }));
    } catch (err) {
      sendUsageError(res, err);
    }
  });

  app.get('/admin/api/usage/runs', requireAdmin, requireLoopback, (req: Request, res: Response) => {
    try {
      res.json(queryRuns({
        ...pathOpts,
        limit: queryIntParam(req, 'limit'),
        harness: queryParam(req, 'harness'),
        status: queryParam(req, 'status'),
      }));
    } catch (err) {
      sendUsageError(res, err);
    }
  });

  app.get('/admin/api/usage/status', requireAdmin, requireLoopback, (_req: Request, res: Response) => {
    try {
      res.json(queryStatus(pathOpts));
    } catch (err) {
      sendUsageError(res, err);
    }
  });
}
