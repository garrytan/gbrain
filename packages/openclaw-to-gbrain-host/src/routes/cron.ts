/**
 * `GET /cron` — list this brain's scheduled jobs.
 *
 * Replaces the mothership's WS-RPC `cron.list` round-trip. Same
 * payload shape so the Elixir side's plain-English humanizer keeps
 * working unchanged.
 *
 * Auth: per-request JWT via the shared verifier in `../auth.ts`.
 *
 * Backing data: openclaw's in-process `cron` service captured on
 * gateway startup (see `../gateway-services.ts`). If the service
 * isn't yet available (plugin loaded before gateway startup
 * completed), respond 503 so the mothership can show a "starting
 * up" hint instead of treating the brain as broken.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import { verifyAuthHeader } from "../auth.js";
import { getServices } from "../gateway-services.js";

export interface CronRouteConfig {
  /** Shared HMAC secret — same `GATEWAY_AUTH_TOKEN` the WS uses. */
  authToken: string;
  /** Brain id this runtime serves; for the JWT audience claim. */
  brainId: number;
  /** Logger override (test hook). */
  logger?: Pick<Console, "log" | "warn" | "error">;
}

export function makeCronRoute(cfg: CronRouteConfig) {
  const log = cfg.logger ?? console;

  return async function handleCron(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET") {
      return respondJson(res, 405, { error: "method_not_allowed" });
    }

    const url = req.url ?? "/";
    const [pathOnly] = url.split("?", 2);

    const auth = verifyAuthHeader(req.headers.authorization, {
      secret: cfg.authToken,
      brainId: cfg.brainId,
      method: "GET",
      pathOnly: pathOnly ?? "/",
    });

    if (!auth.ok) {
      return respondJson(res, auth.status, { error: auth.reason });
    }

    const cron = getServices().cron;
    if (!cron) {
      // Plugin loaded but gateway startup hasn't finished registering
      // services yet, OR an openclaw upgrade renamed the surface.
      // Mothership can retry after a moment.
      log.warn("[openclaw-to-gbrain-host:cron] cron service not available");
      return respondJson(res, 503, { error: "cron_service_unavailable" });
    }

    try {
      const jobs = await cron.list({ includeDisabled: true });
      // Same envelope shape the WS-RPC `cron.list` returned, so the
      // Elixir side's pattern-matching on `%{"jobs" => jobs}` works
      // unchanged.
      return respondJson(res, 200, {
        jobs,
        total: Array.isArray(jobs) ? jobs.length : 0,
        hasMore: false,
      });
    } catch (err) {
      log.error("[openclaw-to-gbrain-host:cron] cron.list threw", err);
      return respondJson(res, 500, { error: "cron_list_failed" });
    }
  };
}

function respondJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(Buffer.byteLength(payload)));
  res.end(payload);
}
