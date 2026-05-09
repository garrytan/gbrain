/**
 * In-container HTTP server that serves the brain's markdown notes
 * to the GBrain Host.
 *
 * The Host's `GBrain.OpenClaw.Notes` is the only client. It mints
 * a per-request JWT signed with the same shared secret OpenClaw
 * already uses for the operator-role WS, attaches it as
 * `Authorization: Bearer <jwt>`, and we verify it here.
 *
 * Design rationale (full doc: `docs/plans/openclaw-workspace-surfaces.md`
 * in the gbrain repo): notes are file content; HTTP is the canonical
 * transport for "fetch bytes by URL." Range, ETag, content-type,
 * streaming for large files all become free. We bind on port
 * `NOTES_PORT` (default 18790) on every interface — Fly's 6PN
 * isolates traffic between brains via Firecracker microVM
 * boundaries, and the JWT is the per-request auth.
 *
 * Two routes:
 *   GET /gbrain/notes        → JSON {notes: [{path, bytes, mtime}, …]}
 *   GET /gbrain/notes/<path> → file bytes with Content-Type
 *   GET /gbrain/cron         → JSON {jobs: [...]}
 *
 * Everything we own under `/gbrain/*`; openclaw's framework-served
 * `/healthz` stays where openclaw puts it.
 *
 * Path traversal guard: paths must end in `.md`, must not contain
 * `..`, must not start with `/`, and must match the kebab-only
 * character class. Symlinks escaping the notes root are rejected
 * via realpath comparison.
 *
 * STOP if you're about to add PUT, DELETE, MOVE, COPY, or any kind
 * of custom-metadata route. Read the "Tripwire" section in
 * `docs/plans/openclaw-workspace-surfaces.md` first. The rule there
 * is: when this surface needs to grow past read-only fetch, pick an
 * existing protocol that already models the semantic (WebDAV, S3-
 * shaped object API, CRDT-over-WS, JSON-RPC, etc.) rather than
 * inventing a worse subset of one of them here.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { promises as fs, type Stats } from "node:fs";
import path from "node:path";

import { verifyAuthHeader } from "./auth.js";
import { getServices } from "./gateway-services.js";

const TAG = "[openclaw-to-gbrain-host:notes]";

export interface NotesServerConfig {
  /** Port to bind on. Defaults to 18790. */
  port?: number;
  /** Bind address. Defaults to all interfaces. */
  host?: string;
  /** The shared HMAC secret (same as `GATEWAY_AUTH_TOKEN`). */
  authToken: string;
  /** Harness id this runtime serves. Used for JWT audience check. */
  harnessId: number;
  /** Filesystem root where the agent writes markdown notes. */
  notesRoot: string;
  /** Logger override (test hook). */
  logger?: Pick<Console, "log" | "warn" | "error">;
  /** Max files to return from the index. Defaults to 500. */
  listLimit?: number;
}

export interface NotesServer {
  /** Stop the HTTP server. Idempotent. */
  stop(): Promise<void>;
  /** Underlying server (test hook for asserting `.address()`). */
  server: Server;
}

const DEFAULT_PORT = 18_790;
const DEFAULT_LIST_LIMIT = 500;
const SAFE_PATH = /^[A-Za-z0-9_./\-]+$/;

export function startNotesServer(cfg: NotesServerConfig): NotesServer {
  const log = cfg.logger ?? console;
  const port = cfg.port ?? DEFAULT_PORT;
  const host = cfg.host ?? "::";
  const listLimit = cfg.listLimit ?? DEFAULT_LIST_LIMIT;

  const server = createServer(async (req, res) => {
    try {
      await handleRequest(req, res, {
        authToken: cfg.authToken,
        harnessId: cfg.harnessId,
        notesRoot: cfg.notesRoot,
        listLimit,
        log,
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
  // Schedule, reads it, clicks Notes 30s later). Without this bump the
  // server FINs the socket between page loads and every "next click"
  // pays a fresh TCP+TLS setup (~50-150ms over flycast). With 60s,
  // anyone returning within a minute lands at ~10-15ms.
  //
  // Node requires `headersTimeout > keepAliveTimeout`; set headers
  // slightly higher so the runtime doesn't warn.
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;

  server.listen(port, host, () => {
    const addr = server.address();
    log.log(`${TAG} listening on`, addr);
  });

  server.on("error", (err) => {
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
  notesRoot: string;
  listLimit: number;
  log: Pick<Console, "log" | "warn" | "error">;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: HandlerCtx,
): Promise<void> {
  if (req.method !== "GET") {
    return respondJson(res, 405, { error: "method_not_allowed" });
  }

  const url = req.url ?? "/";
  // Strip query string for path matching + JWT req-binding. The JWT's
  // `req` claim is "GET /gbrain/notes" or "GET /gbrain/notes/<path>"
  // — the query string is not part of the bound request.
  const [pathOnly, queryString] = url.split("?", 2);
  const safePath = pathOnly ?? "/";

  // Verify auth before doing anything else. Single source of truth
  // is `auth.ts`; any other in-container HTTP server should call the
  // same verifier so the auth surface stays uniform.
  const authResult = verifyAuthHeader(req.headers.authorization, {
    secret: ctx.authToken,
    harnessId: ctx.harnessId,
    method: "GET",
    pathOnly: safePath,
  });
  if (!authResult.ok) {
    return respondJson(res, authResult.status, { error: authResult.reason });
  }

  if (safePath === "/gbrain/notes" || safePath === "/gbrain/notes/") {
    const params = new URLSearchParams(queryString ?? "");
    const limitParam = params.get("limit");
    const limit = clampLimit(limitParam, ctx.listLimit);
    return await respondList(res, ctx, limit);
  }

  if (safePath.startsWith("/gbrain/notes/")) {
    const relative = safePath.slice("/gbrain/notes/".length);
    return await respondShow(res, ctx, relative);
  }

  if (safePath === "/gbrain/cron" || safePath === "/gbrain/cron/") {
    return await respondCron(res, ctx);
  }

  respondJson(res, 404, { error: "not_found" });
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
    const jobs = await cron.list({ includeDisabled: true });
    return respondJson(res, 200, {
      jobs,
      total: Array.isArray(jobs) ? jobs.length : 0,
      hasMore: false,
    });
  } catch (err) {
    ctx.log.error(`${TAG} cron.list threw`, err);
    return respondJson(res, 500, { error: "cron_list_failed" });
  }
}

async function respondList(
  res: ServerResponse,
  ctx: HandlerCtx,
  limit: number,
): Promise<void> {
  const root = ctx.notesRoot;

  // If the notes root doesn't exist (brain hasn't written anything yet),
  // return an empty list rather than 500. Distinguishes "no notes" from
  // "actual error reading the filesystem."
  let rootStat: Stats;
  try {
    rootStat = await fs.stat(root);
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") {
      return respondJson(res, 200, { notes: [] });
    }
    throw err;
  }

  if (!rootStat.isDirectory()) {
    return respondJson(res, 200, { notes: [] });
  }

  const files = await collectMarkdownFiles(root, root, []);
  files.sort((a, b) => b.mtime - a.mtime);
  respondJson(res, 200, { notes: files.slice(0, limit) });
}

interface NoteEntry {
  path: string;
  bytes: number;
  mtime: number;
}

async function collectMarkdownFiles(
  root: string,
  dir: string,
  acc: NoteEntry[],
): Promise<NoteEntry[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectMarkdownFiles(root, abs, acc);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      try {
        const stat = await fs.stat(abs);
        const relative = path.relative(root, abs);
        acc.push({
          path: relative,
          bytes: stat.size,
          mtime: stat.mtimeMs,
        });
      } catch {
        // file disappeared mid-walk; skip.
      }
    }
  }
  return acc;
}

async function respondShow(
  res: ServerResponse,
  ctx: HandlerCtx,
  relative: string,
): Promise<void> {
  if (!isSafePath(relative)) {
    return respondJson(res, 403, { error: "unsafe_path" });
  }

  const root = ctx.notesRoot;
  const target = path.join(root, relative);

  // Realpath check defends against symlinks pointing outside the
  // notes root. If realpath fails (file doesn't exist), 404.
  let realTarget: string;
  let realRoot: string;
  try {
    realTarget = await fs.realpath(target);
    realRoot = await fs.realpath(root);
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") {
      return respondJson(res, 404, { error: "not_found" });
    }
    throw err;
  }

  // Ensure the resolved file actually lives under the resolved root.
  // Guards against a symlink in the tree pointing to /etc/passwd or wherever.
  const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (!realTarget.startsWith(rootWithSep)) {
    return respondJson(res, 403, { error: "outside_root" });
  }

  let buf: Buffer;
  try {
    buf = await fs.readFile(realTarget);
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") {
      return respondJson(res, 404, { error: "not_found" });
    }
    throw err;
  }

  res.statusCode = 200;
  res.setHeader("content-type", "text/markdown; charset=utf-8");
  res.setHeader("content-length", String(buf.byteLength));
  res.end(buf);
}

function isSafePath(p: string): boolean {
  if (!p.endsWith(".md")) return false;
  if (p.startsWith("/")) return false;
  if (p.includes("..")) return false;
  if (!SAFE_PATH.test(p)) return false;
  return true;
}

function clampLimit(raw: string | null, defaultLimit: number): number {
  if (!raw) return defaultLimit;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return defaultLimit;
  return Math.min(n, defaultLimit);
}

function respondJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(Buffer.byteLength(payload)));
  res.end(payload);
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === "object" && err !== null && "code" in err;
}
