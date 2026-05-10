# `@gbrain/openclaw-to-gbrain-host`

OpenClaw plugin that exposes a small HTTP surface inside a brain's
runtime container so the **GBrain Host** — the central control-plane
app at <https://github.com/overtonxyz/gbrain> — can read the brain's
notes and cron schedule.

## Why this plugin exists

The Host is a Phoenix LiveView app. Its workspace UI shows each brain's
markdown notes (what the agent has been writing) and cron schedule (what
the agent has been told to do on a timer). It needs to read those out
of the brain's container.

There are two ways to read files + state out of a remote container:

1. **Over the agent's WS-RPC channel.** Works, but every call pays an
   Ed25519 device-identity handshake and scope auth — ~200-400ms warm
   over flycast even for a paired brain. A page load lists 50 notes;
   the latency adds up fast.
2. **Over plain HTTP, gated by a per-request JWT.** A pooled HTTP
   client (the Host uses Req with hackney's connection pool) lands at
   ~10-15ms warm. The JWT is HS256, signed with the same per-brain
   secret OpenClaw already uses for WS auth.

This plugin is option 2. It runs **inside the OpenClaw gateway
process** and serves a small HTTP server on port 18790 with a
namespaced `/gbrain/*` route table.

## Routes

All routes require an `Authorization: Bearer <jwt>` header. JWTs are
HS256, signed with `GATEWAY_AUTH_TOKEN`, bound to a single
`(METHOD, PATH)` via the `req` claim, and short-lived (60s default).

| Method + path                 | Returns                                              |
| ----------------------------- | ---------------------------------------------------- |
| `GET /gbrain/notes`           | `{notes: [{path, bytes, mtime}, …]}`                 |
| `GET /gbrain/notes/<path>`    | File bytes with `Content-Type: text/markdown`        |
| `GET /gbrain/cron`            | `{jobs: [...]}` from openclaw's in-process cron     |

Path-traversal guard: `<path>` must end in `.md`, must not contain
`..`, must not start with `/`, and is rooted under `NOTES_ROOT`
(default `/data/brain`). Symlinks escaping the notes root are rejected
via realpath comparison.

## What this plugin does NOT do

- **Liveness.** The Host probes the openclaw gateway's `/healthz`
  endpoint directly (per [`gbrain/docs/healthcheck.md`](../../docs/healthcheck.md)).
  The plugin holds no outbound connection, sends no heartbeat. If
  this plugin fails to load, the brain still reports healthy as long
  as openclaw itself is running — but `/gbrain/notes` and
  `/gbrain/cron` will return connection-refused.
- **Tools.** The plugin doesn't expose anything the agent can
  invoke. It only serves the Host's HTTP routes.
- **Writes.** Read-only by design. STOP if you're about to add PUT,
  DELETE, MOVE, COPY, or any kind of custom-metadata route. Read the
  "Tripwire" section in
  [`docs/plans/openclaw-workspace-surfaces.md`](../../docs/plans/openclaw-workspace-surfaces.md)
  first. The rule there: when this surface needs to grow past
  read-only fetch, pick an existing protocol that already models the
  semantic (WebDAV, S3-shaped object API, CRDT-over-WS, JSON-RPC,
  etc.) rather than inventing a worse subset of one of them here.

## Required environment

The Host sets these when it provisions a brain. In a self-hosted
setup, your runtime image's entrypoint must pass them through.

| Var                  | Purpose                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------- |
| `HARNESS_ID`         | Positive integer. Identifies this brain to the Host.                                                        |
| `GATEWAY_AUTH_TOKEN` | Per-brain shared secret. Same value OpenClaw already uses to authorize inbound operator-role WS calls.      |
| `NOTES_ROOT`         | Optional. Defaults to `/data/brain`. Where the agent writes markdown.                                       |

Missing `HARNESS_ID` or `GATEWAY_AUTH_TOKEN` = the plugin logs a
warning and skips starting the HTTP server. OpenClaw itself keeps
running; the Host's calls to `/gbrain/notes` and `/gbrain/cron` will
get connection-refused until the env is fixed and the gateway is
restarted.

## Why namespace under `/gbrain/*`

These routes are part of the GBrain Host's contract with the brain
runtime — they're not openclaw routes. The `/gbrain/*` prefix keeps
the Host's surface from squatting on top-level paths and signals
clearly where the boundary is between "openclaw exposes this" and
"the GBrain Host serves this from its own sidecar plugin."

The flip side: **don't conflict with a framework's endpoint.**
`/healthz` is openclaw's own liveness route; the Host probes it
directly rather than adding `/gbrain/healthcheck`. New `/gbrain/*`
routes go here only when the upstream doesn't already serve the
need — otherwise we just call the framework's path.

## Running the tests

```bash
cd packages/openclaw-to-gbrain-host
bun install
bun test
```

CI runs the same suite as a hard-gate job. A red package suite blocks
the merge regardless of which file changed.

## I'm reading source in a deployed brain — what is this and can I delete it?

You're looking at this plugin probably because something in
`docker exec gbrain-bN /bin/bash` led you here, or `openclaw plugins
list` showed it, or supervisord shows the plugin loaded.

**Don't delete it.** It is the brain's HTTP-side surface to the
GBrain Host. If you remove or disable it, the Host's workspace UI
will get connection-refused on every notes/cron read — users see
empty sidebars and "couldn't load schedule" banners.

If you actually want to disconnect this brain from the Host (e.g.
you're moving from managed hosting to fully self-hosted with a
different control plane), unsetting `HARNESS_ID` or
`GATEWAY_AUTH_TOKEN` makes the plugin skip startup cleanly with no
error. OpenClaw itself keeps running.
