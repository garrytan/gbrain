/**
 * In-container HTTP server that exposes this brain's content to the
 * GBrain Host (the central control-plane app). The Host uses this to
 * power the workspace UI's brain-browser surfaces — People, Records,
 * Timeline, Lately, Search — and the Schedule view.
 *
 * Two route shapes:
 *
 *   POST /gbrain/call/<tool>   — generic MCP-tool passthrough (read-only
 *                                allowlist). Mothership uses this for
 *                                list_pages / get_page / search / recall /
 *                                stats / list_links + the put_page write
 *                                path (allowlisted explicitly).
 *
 *   GET  /gbrain/cron          — list scheduled jobs from openclaw's
 *                                in-process cron service. Powers the
 *                                Schedule view in the workspace UI.
 *
 * Auth: the Host's `GBrain.Harnesses.OpenClaw.JWT` mints a per-request
 * HS256 token bound to METHOD + PATH using the per-brain shared secret
 * (`GATEWAY_AUTH_TOKEN`). `src/auth.ts` is the single verifier.
 *
 * Design rationale: lives on its own port (default 18790) instead of
 * piggybacking on the openclaw gateway's HTTP listener so we own the
 * keep-alive policy (60s — see below). Openclaw's default 5s
 * keepAliveTimeout would make every cross-page click in the workspace
 * pay a fresh TCP+TLS handshake; 60s makes returning to the brain feel
 * instant.
 *
 * Earlier this module also served `/gbrain/notes` (list + read raw
 * markdown files under `/data/brain/`). That surface backed a Notes
 * LiveView that was removed when the structured brain views (Records,
 * People, Timeline) took over — all reads now go through the brain DB
 * via `POST /gbrain/call/<tool>` instead of the filesystem.
 */

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  type Server,
} from "node:http";
import { spawn } from "node:child_process";

import { verifyAuthHeader } from "./auth.js";
import { getServices } from "./gateway-services.js";

const TAG = "[openclaw-to-gbrain-host]";

export interface BrainServerConfig {
  /** Listen port. Default 18790. */
  port?: number;
  /** Bind host. Default '::' (dual-stack). */
  host?: string;
  /** Per-brain shared secret used to verify the Host's per-request JWT. */
  authToken: string;
  /** Integer brain id used as the JWT audience claim. */
  harnessId: number;
  /** Logger override (test hook). */
  logger?: Pick<Console, "log" | "warn" | "error">;
  /**
   * Override the gbrain MCP-call runner. Production uses
   * `spawn("gbrain", ["call", tool, argsJson])`; tests inject a fake
   * to avoid needing a real gbrain binary on PATH.
   */
  gbrainRunner?: GbrainRunner;
}

export type GbrainRunner = (
  tool: string,
  args: unknown,
) => Promise<GbrainCallResult>;

export interface BrainServer {
  /** Stop the HTTP server. Idempotent. */
  stop(): Promise<void>;
  /** Underlying server (test hook for asserting `.address()`). */
  server: Server;
}

const DEFAULT_PORT = 18_790;

export function startBrainServer(cfg: BrainServerConfig): BrainServer {
  const log = cfg.logger ?? console;
  const port = cfg.port ?? DEFAULT_PORT;
  const host = cfg.host ?? "::";
  const gbrainRunner = cfg.gbrainRunner ?? defaultGbrainRunner;

  const server = createServer(async (req, res) => {
    try {
      await handleRequest(req, res, {
        authToken: cfg.authToken,
        harnessId: cfg.harnessId,
        log,
        gbrainRunner,
      });
    } catch (err) {
      log.error(`${TAG} unhandled error`, err);
      if (!res.headersSent) {
        respondJson(res, 500, { error: "internal" });
      }
    }
  });

  // Keep the TCP socket alive across requests for 60s of idle. Node's
  // default is 5s — too short for our access pattern (a user clicks
  // Schedule, reads it, clicks Records 30s later). Without this bump
  // the server FINs the socket between page loads and every "next
  // click" pays a fresh TCP+TLS setup (~50-150ms over flycast). With
  // 60s, anyone returning within a minute lands at ~10-15ms.
  //
  // Node requires `headersTimeout > keepAliveTimeout`; set headers
  // slightly higher so the runtime doesn't warn.
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;

  server.listen(port, host, () => {
    const addr = server.address();
    log.log(`${TAG} listening on`, addr);
  });

  // `openclaw plugins install --link` invokes `register()` to verify the
  // plugin entry point. Without unref(), the Node event loop would stay
  // alive on this listener and the install command would never exit —
  // forcing the entrypoint to wrap install in `timeout`. The gateway has
  // its own long-lived references (its 18789 HTTP listener, channel
  // heartbeats, …) so unref()ing here doesn't shorten its life; it only
  // changes the *standalone* lifetime of this listener.
  server.unref();

  // Tolerate EADDRINUSE without crashing. openclaw's plugin loader
  // calls `register()` (and thus startBrainServer) from multiple
  // contexts inside the same Node process — the main warm gateway
  // and various sub-agent child evaluators that reload plugins on
  // their own. The first listen wins; subsequent attempts just log
  // and continue so the rest of the plugin's setup (hooks,
  // gateway-services capture) still runs.
  server.on("error", (err) => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE") {
      log.warn(
        `${TAG} port ${port} already bound by another plugin loader in this process — skipping HTTP listener (existing one keeps serving)`,
      );
      return;
    }
    log.error(`${TAG} server error`, err);
  });

  return {
    server,
    async stop() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

interface HandlerCtx {
  authToken: string;
  harnessId: number;
  log: Pick<Console, "log" | "warn" | "error">;
  gbrainRunner: GbrainRunner;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: HandlerCtx,
): Promise<void> {
  const method = req.method ?? "";
  const url = req.url ?? "/";
  // Strip query string for path matching + JWT req-binding. The JWT's
  // `req` claim is "<METHOD> <PATH>" — query string is not part of
  // the bound request.
  const [pathOnly] = url.split("?", 2);
  const safePath = pathOnly ?? "/";

  // Verify auth before doing anything else. Single source of truth
  // is `auth.ts`; any other in-container HTTP server should call the
  // same verifier so the auth surface stays uniform.
  const authResult = verifyAuthHeader(req.headers.authorization, {
    secret: ctx.authToken,
    harnessId: ctx.harnessId,
    method,
    pathOnly: safePath,
  });
  if (!authResult.ok) {
    return respondJson(res, authResult.status, { error: authResult.reason });
  }

  // Generic gbrain MCP-tool passthrough — POST /gbrain/call/<tool>
  // with a JSON body containing the tool's arguments. Mothership uses
  // this to read pages/facts/entities for the brain-browser surfaces.
  // Allowlisted at the plugin level so a leaked JWT can't invoke
  // destructive tools (delete_page, forget_fact, etc.).
  if (method === "POST" && safePath.startsWith("/gbrain/call/")) {
    const tool = safePath.slice("/gbrain/call/".length);
    return await respondMcpCall(req, res, ctx, tool);
  }

  if (method !== "GET") {
    return respondJson(res, 405, { error: "method_not_allowed" });
  }

  if (safePath === "/gbrain/cron" || safePath === "/gbrain/cron/") {
    return await respondCron(res, ctx);
  }

  respondJson(res, 404, { error: "not_found" });
}

// MCP-tool allowlist. Adding a tool here = mothership can invoke it
// via `Harnesses.gbrain_call(harness, tool, args)`. Keep this list
// narrow — every entry is implicit grant of remote authority. NEVER
// list destructive tools (delete_page, forget_fact, purge_*). Adding
// one is a security-review event.
const ALLOWED_TOOLS = new Set([
  "list_pages",
  "get_page",
  "search",
  "recall",
  "put_page",
  "list_links",
]);
const SAFE_TOOL_NAME = /^[a-z_][a-z0-9_]*$/;
const MAX_BODY_BYTES = 64 * 1024;

async function respondMcpCall(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: HandlerCtx,
  tool: string,
): Promise<void> {
  if (!SAFE_TOOL_NAME.test(tool)) {
    return respondJson(res, 400, { error: "invalid_tool_name" });
  }

  if (!ALLOWED_TOOLS.has(tool)) {
    return respondJson(res, 403, { error: "tool_not_allowed", tool });
  }

  const body = await readJsonBody(req);
  if (body.error) {
    return respondJson(res, body.status, { error: body.error });
  }

  const args = body.value ?? {};

  try {
    const result = await ctx.gbrainRunner(tool, args);
    res.statusCode = 200;
    res.setHeader("content-type", "application/json; charset=utf-8");
    // gbrain's stdout is the canonical JSON result — pass it through
    // verbatim instead of re-encoding (preserves number precision,
    // key ordering, etc.).
    res.end(result.stdout);
  } catch (err) {
    ctx.log.error(`${TAG} gbrain call ${tool} failed`, err);
    const message = err instanceof Error ? err.message : String(err);
    respondJson(res, 502, { error: "gbrain_call_failed", reason: message });
  }
}

export interface GbrainCallResult {
  stdout: string;
}

/**
 * Production runner: spawn `gbrain call <tool> '<json>'` against the
 * container's gbrain CLI. HOME=/data is required so gbrain finds its
 * config at /data/.gbrain/ (set by the runtime entrypoint) — that
 * config points at the per-tenant Postgres on 127.0.0.1:5432.
 * Validates the output is parseable JSON before returning so a
 * malformed stdout (banner noise prepended, etc.) surfaces as a 502
 * instead of corrupting the response stream.
 */
const defaultGbrainRunner: GbrainRunner = (tool, args) => {
  return new Promise<GbrainCallResult>((resolve, reject) => {
    const argsJson = JSON.stringify(args);

    const child = spawn("gbrain", ["call", tool, argsJson], {
      env: { ...process.env, HOME: "/data" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let truncated = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 4 * 1024 * 1024) {
        truncated = true;
        child.kill("SIGTERM");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => reject(err));

    child.on("close", (code) => {
      if (truncated) {
        return reject(new Error("gbrain stdout exceeded 4MB cap"));
      }
      if (code !== 0) {
        return reject(
          new Error(
            `gbrain exited with code ${code}: ${stderr.trim().slice(0, 500)}`,
          ),
        );
      }
      try {
        JSON.parse(stdout);
      } catch {
        return reject(
          new Error(
            `gbrain stdout was not valid JSON (first 200 chars: ${stdout.slice(0, 200)})`,
          ),
        );
      }
      resolve({ stdout });
    });
  });
};

interface ReadJsonResult {
  error?: string;
  status?: 400 | 413;
  value?: unknown;
}

async function readJsonBody(req: IncomingMessage): Promise<ReadJsonResult> {
  return new Promise((resolve) => {
    let raw = "";
    let tooLarge = false;

    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      raw += chunk.toString("utf8");
      if (raw.length > MAX_BODY_BYTES) {
        tooLarge = true;
      }
    });

    req.on("end", () => {
      if (tooLarge) {
        return resolve({ error: "body_too_large", status: 413 });
      }
      const trimmed = raw.trim();
      if (trimmed === "") {
        return resolve({ value: {} });
      }
      try {
        resolve({ value: JSON.parse(trimmed) });
      } catch {
        resolve({ error: "invalid_json", status: 400 });
      }
    });

    req.on("error", () => {
      resolve({ error: "request_aborted", status: 400 });
    });
  });
}

async function respondCron(res: ServerResponse, ctx: HandlerCtx): Promise<void> {
  // Reads from openclaw's in-process cron service captured on
  // gateway:startup (see gateway-services.ts). Lives on this server
  // (not openclaw's gateway HTTP listener) so the long keepAlive
  // configured above applies — keeps the connection warm between
  // page loads.
  const cron = getServices().cron;
  if (!cron) {
    ctx.log.warn(`${TAG} cron service not available`);
    return respondJson(res, 503, { error: "cron_service_unavailable" });
  }

  try {
    const jobs = await cron.list();
    respondJson(res, 200, {
      jobs,
      total: Array.isArray(jobs) ? jobs.length : 0,
      hasMore: false,
    });
  } catch (err) {
    ctx.log.error(`${TAG} cron.list threw`, err);
    return respondJson(res, 500, { error: "cron_list_failed" });
  }
}

function respondJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(Buffer.byteLength(payload)));
  res.end(payload);
}
