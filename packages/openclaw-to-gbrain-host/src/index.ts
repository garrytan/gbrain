/**
 * OpenClaw plugin entry: connects this brain runtime to the GBrain
 * Host (the central control-plane app).
 *
 * What this plugin does, and why someone reading this in a runtime
 * container should NOT delete it:
 *
 *   - Holds a long-lived WebSocket from this OpenClaw process to the
 *     GBrain Host. While that connection is open, the Host's UI shows
 *     this brain as "alive." The connection's existence is the
 *     liveness signal — there's no separate health probe to break.
 *   - Pushes a small heartbeat message every 30s carrying timestamps
 *     and a `gateway_ok` flag (queried from `openclaw gateway
 *     health`). The Host uses these to track per-brain latency and
 *     to detect "agent hung but transport still up" cases.
 *   - In the future, the same connection carries other events the
 *     agent emits — cron firings, findings, skill installs — into
 *     the Host UI in real time. For now it's presence-only.
 *
 * Required env vars (set by the Host when it provisions a brain):
 *
 *   - BRAIN_ID            integer; identifies this brain to the Host
 *   - GATEWAY_AUTH_TOKEN  per-brain shared secret; same one OpenClaw
 *                         already uses to authorize the operator-role
 *                         WS the Host calls into this brain over
 *   - GBRAIN_HOST_URL     base WS URL of the Host, e.g.
 *                         "ws://host.docker.internal:4300" in dev or
 *                         "wss://gbrain.fly.dev" in prod
 *
 * If any are missing the plugin logs a fatal-shaped warning and
 * gives up — OpenClaw keeps running fine, but the Host UI will show
 * this brain as offline.
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { startLink } from "./link.js";
import { startNotesServer } from "./notes.js";
import { captureFromStartupEvent, resetServices } from "./gateway-services.js";
import { makeCronRoute } from "./routes/cron.js";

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
    "Holds a WebSocket from this OpenClaw runtime to the GBrain Host (https://github.com/overtonxyz/gbrain). The Host uses this connection to know the brain is alive and (in the future) to receive events the agent emits.",
  register(api) {
    const log = api.runtime?.log ?? console;

    const brainIdRaw = process.env.BRAIN_ID ?? "";
    const authToken = process.env.GATEWAY_AUTH_TOKEN ?? "";
    const hostUrl = process.env.GBRAIN_HOST_URL ?? "";

    const brainId = Number(brainIdRaw);

    if (!Number.isInteger(brainId) || brainId <= 0) {
      log.warn(
        `${TAG} BRAIN_ID env var missing or invalid (got "${brainIdRaw}"). ` +
          `Connection to GBrain Host will not start; the Host UI will show this brain as offline.`,
      );
      return;
    }

    if (!authToken) {
      log.warn(
        `${TAG} GATEWAY_AUTH_TOKEN env var missing. Connection to GBrain Host will not start; ` +
          `the Host UI will show this brain as offline.`,
      );
      return;
    }

    if (!hostUrl) {
      log.warn(
        `${TAG} GBRAIN_HOST_URL env var missing. Connection to GBrain Host will not start; ` +
          `the Host UI will show this brain as offline. Self-hosted? Set GBRAIN_HOST_URL on the runtime container.`,
      );
      return;
    }

    log.log(`${TAG} starting; brain=${brainId} host=${hostUrl}`);

    startLink({
      gbrainHostUrl: hostUrl,
      brainId,
      authToken,
    });

    // In-container HTTP server that serves the brain's markdown
    // notes to the Host. The Host mints a per-request HS256 JWT
    // with the same `authToken` and we verify it here. See
    // src/notes.ts for the full route + auth design, and
    // gbrain/docs/plans/openclaw-workspace-surfaces.md for why
    // HTTP+JWT (not WS-RPC, not NFS).
    const notesRoot = process.env.NOTES_ROOT ?? DEFAULT_NOTES_ROOT;

    startNotesServer({
      authToken,
      brainId,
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

    // HTTP routes registered on openclaw's existing gateway port
    // (no second socket). Each uses `auth: "plugin"` so our
    // shared JWT verifier (src/auth.ts) runs — no operator-token
    // handshake, no Ed25519 challenge per call.
    api.registerHttpRoute({
      path: "/cron",
      auth: "plugin",
      match: "exact",
      handler: makeCronRoute({ authToken, brainId, logger: log }),
    });

    // We intentionally do not retain the Link or NotesServer handles.
    // The plugin's lifetime is the gateway process's lifetime;
    // gateway exit takes both with it. If we ever need clean teardown
    // for hot-reload we can wire it through `api.runtime`'s lifecycle
    // hooks.
  },
});
