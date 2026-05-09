/**
 * OpenClaw plugin entry: serves this brain's notes + cron over HTTP
 * to the GBrain Host (the central control-plane app).
 *
 * Liveness is no longer a plugin concern: the Host probes the
 * openclaw gateway's /health endpoint directly (see
 * docs/healthcheck.md). This plugin's only job now is to host the
 * /notes and /cron HTTP routes the Host calls during normal
 * operation.
 *
 * Required env vars (set by the Host when it provisions a brain):
 *
 *   - HARNESS_ID            integer; identifies this brain to the Host
 *   - GATEWAY_AUTH_TOKEN  per-brain shared secret; the Host mints a
 *                         per-request HS256 JWT with it and we verify
 *                         it on every /notes and /cron request
 *
 * If either is missing we still register the gateway-services hook
 * (cheap, no network) but skip the HTTP server — the Host's calls
 * will get connection-refused, which is the right failure mode.
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { startNotesServer } from "./notes.js";
import { captureFromStartupEvent, resetServices } from "./gateway-services.js";

const TAG = "[openclaw-to-gbrain-host]";

// Recursive 1-level-deep shape describer for diagnostic logging.
// Reports each top-level key + (for nested objects) the keys one
// level below — enough to see whether `cron`, `session`, etc. are
// directly on the event or buried under `context.deps`, without
// dumping potentially-huge service objects.
function describeShape(value: unknown, depth = 2): string {
  if (value === null) return "null";
  if (typeof value !== "object") return typeof value;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  if (depth === 0 || keys.length === 0) return `{${keys.join(",")}}`;
  return `{${keys.map((k) => `${k}:${describeShape(obj[k], depth - 1)}`).join(", ")}}`;
}

// Where Claw writes markdown notes. Override via env (NOTES_ROOT)
// for unusual on-disk layouts; the runtime image's brain-ops
// contract writes to /data/brain/ by default.
const DEFAULT_NOTES_ROOT = "/data/brain";

export default definePluginEntry({
  id: "openclaw-to-gbrain-host",
  name: "Connection to GBrain Host",
  description:
    "Serves this brain's notes + cron over HTTP to the GBrain Host (https://github.com/overtonxyz/gbrain). The Host probes the openclaw gateway's /health endpoint directly for liveness; this plugin's only job is the HTTP routes the Host calls during normal operation.",
  register(api) {
    const log = api.runtime?.log ?? console;

    const harnessIdRaw = process.env.HARNESS_ID ?? "";
    const authToken = process.env.GATEWAY_AUTH_TOKEN ?? "";

    const harnessId = Number(harnessIdRaw);

    if (!Number.isInteger(harnessId) || harnessId <= 0) {
      log.warn(
        `${TAG} HARNESS_ID env var missing or invalid (got "${harnessIdRaw}"). ` +
          `Notes + cron HTTP server will not start; Host calls will fail with connection-refused.`,
      );
      return;
    }

    if (!authToken) {
      log.warn(
        `${TAG} GATEWAY_AUTH_TOKEN env var missing. Notes + cron HTTP server will not start; ` +
          `Host calls will fail with connection-refused.`,
      );
      return;
    }

    log.log(`${TAG} starting; brain=${harnessId}`);

    // In-container HTTP server that serves the brain's markdown
    // notes to the Host. The Host mints a per-request HS256 JWT
    // with the same `authToken` and we verify it here. See
    // src/notes.ts for the full route + auth design, and
    // gbrain/docs/plans/openclaw-workspace-surfaces.md for why
    // HTTP+JWT (not WS-RPC, not NFS).
    const notesRoot = process.env.NOTES_ROOT ?? DEFAULT_NOTES_ROOT;

    startNotesServer({
      authToken,
      harnessId,
      notesRoot,
      logger: log,
    });

    // Capture in-process refs to openclaw's runtime services
    // (cron, sessions, …) on gateway startup so the new HTTP
    // routes below can read them with no per-request handshake.
    // See src/gateway-services.ts for the rationale.
    api.registerHook(
      "gateway:startup",
      (event) => {
        const captured = captureFromStartupEvent(event);
        log.log(
          `${TAG} captured services on gateway:startup — ` +
            `cron=${captured.cron ? "ok" : "missing"} ` +
            `session=${captured.session ? "ok" : "missing"}`,
        );

        // If openclaw renames/reshapes a service we depend on, the
        // captured.* will silently flip to "missing" and the route
        // will start serving 503s. Dump the event shape so the next
        // person debugging knows where to look in this openclaw
        // version (cheap one-line — only fires on gateway restart).
        if (!captured.cron) {
          log.warn(
            `${TAG} cron service NOT captured on startup — event shape: ${describeShape(event)}`,
          );
        }
      },
      { name: "capture-gateway-services" },
    );

    api.registerHook(
      "gateway:shutdown",
      () => {
        resetServices();
      },
      { name: "reset-gateway-services" },
    );

    // /notes and /cron live on the same notes-server port (18790)
    // above. We don't use openclaw's gateway HTTP listener — its
    // 5s keep-alive default would make every cross-page click pay
    // a fresh TCP+TLS handshake. Owning the listener lets us bump
    // keepAliveTimeout to 60s for warm-call latency.

    // We intentionally do not retain the Link or NotesServer handles.
    // The plugin's lifetime is the gateway process's lifetime;
    // gateway exit takes both with it. If we ever need clean teardown
    // for hot-reload we can wire it through `api.runtime`'s lifecycle
    // hooks.
  },
});
