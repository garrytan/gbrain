import rateLimit from 'express-rate-limit';
import { PROBLEM_CONTENT_TYPE, buildProblemDetails } from '../core/creds/problem-details.ts';

/** Independent stores: successful owner traffic does not spend the failure
 * allowance. Authentication success is authority verification, not HTTP status
 * (e.g. a valid owner may request an expired consent continuation). */
export function createAdminLimiters() {
  const common = { windowMs: 60_000, standardHeaders: true, legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Administration rate limit reached. Wait for Retry-After before trying again.' } };
  return {
    total: rateLimit({ ...common, max: 60 }),
    failures: rateLimit({ ...common, max: 10, skipSuccessfulRequests: true,
      requestWasSuccessful: (_req, res) => res.locals.ownerAuthenticated === true }),
    consent: rateLimit({ ...common, max: 60, keyGenerator: req => String(req.cookies.gbrain_admin) }),
    connections: rateLimit({
      windowMs: 60_000,
      max: 60,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: req => String((req.cookies as Record<string, string> | undefined)?.gbrain_admin ?? req.ip ?? 'anonymous'),
      handler: (_req, res) => {
        const problem = buildProblemDetails({
          code: 'RATE_LIMITED',
          detail: 'Admin connections rate limit reached. Wait for Retry-After before trying again.',
          retryAfter: 60,
        });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Retry-After', '60');
        res.setHeader('X-Correlation-Id', problem.correlation_id);
        res.status(429).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(problem));
      },
    }),
    continuity: rateLimit({
      windowMs: 60_000,
      max: 600,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: req => String((req.cookies as Record<string, string> | undefined)?.gbrain_admin ?? req.ip ?? 'anonymous'),
      handler: (_req, res) => {
        const problem = buildProblemDetails({
          code: 'RATE_LIMITED',
          detail: 'Continuity control-plane rate limit reached. Wait for Retry-After before trying again.',
          retryAfter: 60,
        });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Retry-After', '60');
        res.setHeader('X-Correlation-Id', problem.correlation_id);
        res.status(429).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(problem));
      },
    }),
    messageConnections: rateLimit({
      windowMs: 60_000,
      max: 120,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: req => String((req.cookies as Record<string, string> | undefined)?.gbrain_admin ?? req.ip ?? 'anonymous'),
      handler: (_req, res) => {
        const problem = buildProblemDetails({
          code: 'RATE_LIMITED',
          detail: 'Message connections rate limit reached. Wait for Retry-After before trying again.',
          retryAfter: 60,
        });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Retry-After', '60');
        res.setHeader('X-Correlation-Id', problem.correlation_id);
        res.status(429).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(problem));
      },
    }),
    oauthCallback: rateLimit({
      windowMs: 60_000,
      max: 30,
      standardHeaders: true,
      legacyHeaders: false,
      handler: (_req, res) => {
        const problem = buildProblemDetails({
          code: 'RATE_LIMITED',
          detail: 'OAuth callback rate limit reached. Wait for Retry-After before trying again.',
          retryAfter: 60,
        });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Retry-After', '60');
        res.setHeader('X-Correlation-Id', problem.correlation_id);
        res.status(429).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(problem));
      },
    }),
  };
}
