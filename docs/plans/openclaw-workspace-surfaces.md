# Plan: Workspace surfaces — Schedule + Notes via OpenClaw

**Status:** mostly shipped, 2026-05-06.

- **M1** (Skills → ministry) — **shipped** (commit `99ea670`).
- **M2** (Schedule) — **shipped end-to-end** (commits `4a8e196`,
  `5c42d34`). Verified live against the running dev brain — the
  full chain LiveView → `Harnesses.list_schedules/1` → JSONRPC
  `cron.list` → openclaw built-in handler returns the expected
  payload. **No plugin handler was needed** — `cron.list` is an
  openclaw built-in (M2.2 was a phantom milestone).
- **M3** (Notes) — **deferred**. Notes are already implemented via
  `exec` (see `Harnesses.list_notes/1` and `BrainNotesLive`). The plan
  was written assuming greenfield; in reality M3 would be a refactor
  of working code. Decision pending.

Extends the existing mothership ↔ Claw integration pattern
(see [openclaw-protocol.md](../openclaw-protocol.md)).

## Discoveries during execution

1. **Notes ship as `exec`, not HTTP+JWT.** `Harnesses.list_notes/1`
   shells into the container with `find` + `cat` against
   `/data/brain/`; `safe_note_path?/1` enforces traversal/extension
   guards. `BrainNotesLive` already renders them. The HTTP+JWT
   transport in this plan is a *V2*, not V1 — it's the right answer
   if we hit exec's limits (latency, file size, binary content) but
   the current implementation works. Don't migrate without an
   explicit decision.

2. **`cron.list` is an openclaw built-in — no plugin work needed.**
   Earlier draft of this plan assumed we'd need a JS plugin handler
   to expose schedules. Reading the openclaw bundle inside the
   running dev brain (`/usr/lib/node_modules/openclaw/dist/method-scopes-*.js`)
   surfaced a complete `cron.*` RPC family already exposed by the
   gateway: `cron.add`, `cron.list`, `cron.remove`, `cron.run`,
   `cron.runs`, `cron.status`, `cron.update`. The mothership wrapper
   just calls `cron.list` directly via the existing JSONRPC client,
   same pattern as `skills.status`. Verified end-to-end against the
   live dev brain.

   Generalisable lesson: before assuming a plugin handler is needed
   for a new mothership ↔ brain feature, grep the openclaw `dist/`
   bundle for `method:\s*"<name>"` to see what's already exposed.
   The bundle is at `/usr/lib/node_modules/openclaw/dist/` inside
   any running brain container.

## What we're building

Three per-harness surfaces under `/workspace/harnesses/:id/`:

| Surface | Path | Audience | Source of truth |
|---|---|---|---|
| **Schedule** | `/workspace/harnesses/:id/schedule` | end users | Claw's cron registry |
| **Notes** | `/workspace/harnesses/:id/notes/*path` | end users | Claw's on-disk markdown |
| ~~Skills~~ | move to `/ministry/harnesses/:id/skills` | operators | Claw's skill registry |

The skills page exists today as a probe of the round-trip pattern. It's
operator-shaped (lists technical state of installed skills), not
user-shaped — relocate to `/ministry/harnesses/:brain_id/skills` next to
`/ministry/harnesses/:brain_id/activity` rather than delete; it's useful for
"is this harness configured the way I expect?" debugging.

## Architecture: two transports, picked per workload

Two transports already exist or are trivially added; pick whichever fits
the data:

- **JSONRPC over the existing WebSocket** for RPC-shaped calls — "ask
  the brain for a structured value." Used today for `skills.status`,
  `agent`, `schedules.list` (M2 below), etc.
- **Plain HTTP over 6PN with bearer-token auth** for file fetching —
  the canonical, battle-tested transport for "fetch bytes by URL." Used
  for Notes (M3 below). New `http.createServer`-based listener inside
  the Claw container, mothership proxies via `Req`.

Both transports use the same secret — the existing
`openclaw_credentials.auth_token` from the brains DB (encrypted at
rest via Cloak). For JSONRPC it's the WS connect token; for HTTP it's
the `Authorization: Bearer …` header. No new credential, no new key
distribution problem.

```
                                    ┌─────────────────────────┐
                                    │  Claw container         │
Browser → Phoenix (web)             │                         │
       ↘                            │  ┌───────────────────┐  │
        GBrain.Harnesses.<fn>       │  │ openclaw-to-      │  │
       ↘                            │  │ gbrain-host       │  │
        GBrain.OpenClaw.<fn>        │  │ (JS plugin)       │  │
        ↳ JSONRPC over WS ──────────┼─►│ • cron handler    │  │
        ↳ HTTP via Req  ────────────┼─►│ • notes HTTP srv  │  │
                                    │  └───────────────────┘  │
                                    └─────────────────────────┘
```

Each new surface adds:
1. **A handler** in the JS plugin (JSONRPC method or HTTP route).
2. **A `GBrain.OpenClaw.*` wrapper** that issues the call.
3. **A `GBrain.Harnesses.*` passthrough** so web code stays out of the
   protocol layer (per the `:boundary` rule).
4. **A web surface** (LiveView for Schedule/Skills; Controller for
   Notes — see Notes section).

## Surface 1: Skills → ministry

Lift, don't rewrite.

- Move `lib/gbrain_web/live/workspace/brain_skills_live.ex` → `lib/gbrain_web/live/ministry/brain_skills_live.ex`. Module rename: `GBrainWeb.Workspace.BrainSkillsLive` → `GBrainWeb.Ministry.BrainSkillsLive`.
- Move the test alongside it.
- Router: drop the `/workspace/harnesses/:id/skills` route; add `live "/brains/:brain_id/skills", BrainSkillsLive, :show` inside the existing `:ministry` `live_session` block.
- Strip the workspace layout, adopt ministry's terse mono-styled chrome (match `BrainActivityLive`'s look).
- No protocol changes — `Harnesses.list_skills/1` and `skills.status` JSONRPC stay as-is.

## Surface 2: Schedule

What "schedule" means: the set of cron triggers Claw has registered
against this harness. Each entry has a cron expression, a target
(skill/reflex name), a last-fired timestamp, and a next-fire
timestamp. Render it in plain English ("Every weekday at 9:00 AM",
not `0 9 * * 1-5`).

### Protocol additions

- **JSONRPC method:** `schedules.list`. No params. Response shape (subject to Claw's actual cron model — confirm during implementation):
  ```json
  {
    "schedules": [
      {
        "id": "weekly-roundup",
        "cron": "0 9 * * MON",
        "target": "reflex:weekly-roundup",
        "last_fired_at": "2026-05-04T09:00:00Z",
        "next_fire_at": "2026-05-11T09:00:00Z",
        "description": "Weekly catchup roundup"
      }
    ]
  }
  ```
- **Handler:** add to `packages/openclaw-to-gbrain-host/src/` (likely a new `schedules.ts`). Handler reads from Claw's gateway API the same way the in-container CLI does.
- **Mothership wrapper:** `GBrain.OpenClaw.list_schedules(brain)` and `GBrain.Harnesses.list_schedules(brain)` (passthrough).

### UI

- New LiveView `GBrainWeb.Workspace.BrainScheduleLive` at `/workspace/harnesses/:id/schedule`.
- Render a table: **Trigger** (human-readable, e.g. "Every weekday at 9:00 AM" derived from the cron via a small formatter — see Open Questions), **What runs**, **Last fired**, **Next**.
- Empty state: "No schedule yet. Your brain runs only on demand." (or similar — tone consistent with rest of /workspace).
- No mutation in V1 — read-only. Adding/removing schedules is a follow-up; for now the brain registers them itself or Brad does it via console.

## Surface 3: Notes

What "notes" means: arbitrary markdown files Claw writes during its
work, addressable as `/gbrain/notes/some/path.md`. Files are scoped to the
brain — there's no shared note pool.

### Transport: plain HTTP over 6PN, bearer-token auth

The Claw container runs a small HTTP listener (Node `http.createServer`,
~30 LOC including the auth check) that serves files out of the harness's
notes directory. The mothership proxies via `Req`, attaching the harness's
`auth_token` as `Authorization: Bearer <token>`.

Why this and not JSONRPC-over-WS:

- HTTP is the canonical transport for "fetch bytes by URL." Range
  requests, ETag, Cache-Control, content-type negotiation, streaming
  for large files — all native, all zero-effort. Reimplementing those
  over JSONRPC means inventing a bespoke API.
- `Req` on the mothership side is already a project dependency and is
  test-mockable via `Req.Test.stub`.
- The "second port + second auth surface" cost (my prior pushback) is
  ~15 LOC total. Bearer-token check is trivial; it's the same secret
  as the WS already uses.
- NFS / SFTP / WebDAV considered and rejected — see "Why not NFS"
  below for the analysis.

Why this is safe over Fly's 6PN without TLS: the threat model is "a
malicious tenant sniffs another brain's traffic." On Fly each harness
runs in its own Firecracker microVM with its own virtual NIC; the
hypervisor doesn't deliver other microVMs' packets to your NIC, and
across hosts the 6PN transport is WireGuard-encrypted. A packet
sniffer in brain B's container only ever sees brain B's traffic.
TLS-internally would defend against Fly platform compromise, which
is rare and at that level our process memory (Anthropic key, etc.)
is gone too — TLS doesn't save us. Design is factored so HTTPS +
fingerprint pinning can be added later as a config flip if the
threat model shifts.

### Why not NFS / SFTP / WebDAV

| Option | Issue for this workload |
|---|---|
| NFS | Auth is machine-level (AUTH_SYS / Kerberos), not per-request bearer — can't scope to brain. Client hangs lock up the BEAM process. Per-harness export = N exports to manage. Doesn't compose with Fly auto-stop. |
| SFTP | Per-harness SSH keypair management is real ops surface. Per-request session setup is heavy. |
| WebDAV | Authoring features (locking, versioning) we don't need. The handful of clients still using it are mostly Apple/iCloud. |
| Plain HTTP + bearer | Battle-tested. Per-request auth. No state. Kid-simple to mock and test. |

### Tripwire: don't reinvent — adopt the existing protocol

The above is the right call **for the surface area we have today**: list +
read, no writes, no locks, no custom metadata — that's literally what
plain HTTP does, and we're using it.

The risk in the future is that we slowly grow this surface (write-back
from the UI, then locks for collab editing, then tags, then move/copy)
and end up with a homebrew protocol that does what some standard protocol
already does, badly. The fix is **not** "always pick WebDAV." The fix is:

> Before adding a new method/route here, look for an existing protocol
> that already models this semantically. If one fits, adopt it whole
> rather than inventing a worse subset of it.

Concrete shape this takes when each scope change lands:

- **Mothership writes notes** (in-app editor, drag-and-drop import). PUT
  + DELETE on a file tree is *exactly* WebDAV's job; CMIS or S3-style
  object APIs also model this. Don't ship `POST /gbrain/notes/<path>` — that's
  the slide.
- **Concurrent edits / locks.** WebDAV LOCK/UNLOCK exist, and so does
  CRDT-based collaboration (Yjs, Automerge) over WebSocket. Pick one
  whole — don't bolt half of either onto our HTTP shape.
- **Custom per-file metadata** (tags, pinning, archived flag). WebDAV
  PROPPATCH/PROPFIND model this; a structured RPC layer (JSON-RPC over
  the existing operator WS, gRPC) does too. Sidecar `.json` files are
  fine for one or two; once it's a pattern, pick a standard.
- **Move / copy / rename.** WebDAV MOVE/COPY model this. Same logic:
  one homegrown verb is fine; three is the start of a protocol.

Read-only reads, range requests, ETag/If-None-Match, conditional GET,
client-side filtering of the index — those are all plain HTTP and stay
fine forever. The line is **mutation + custom metadata**, and the rule
at that line is: pick an existing protocol, don't grow this one.

### Protocol additions

Inside the JS plugin, add a Node HTTP server listening on
`0.0.0.0:<port>` (port chosen at boot, registered with mothership
via the existing presence-update channel — or pinned to a known
port in the runtime image). Routes:

- **`GET /gbrain/notes`** → JSON array of `{path, size, mtime}` for
  every markdown file under the notes root.
- **`GET /gbrain/notes/<path>`** → file bytes with appropriate Content-Type
  (`text/markdown` for `.md`).

Both routes:
- Require `Authorization: Bearer <jwt>`; reject with 401 otherwise.
  See "Auth model" below — the bearer is a per-request JWT, not a
  static token.
- Validate `<path>` against the notes root — reject `..`, absolute
  paths, and symlinks escaping the root with 403.
- Return 404 for missing files.

### Routing on the mothership side

Use a **controller**, not a LiveView, so the HTTP semantics
(Cache-Control, ETag, content-type, Range) are first-class:

```
GET /workspace/harnesses/:id/notes              → NotesController.index
GET /workspace/harnesses/:id/notes/*path        → NotesController.show
```

Auth chain on every browser request:
1. Standard Phoenix session — must be signed in.
2. `BrainAccess.authorize` — must be a member of the harness's org.
3. Mothership mints a per-request JWT (see "Auth model").
4. `Req.get(brain_notes_url <> path, headers: [{"authorization", "Bearer #{jwt}"}])`.
5. Forward Claw's response to the browser. For `.md`, parse with
   `Earmark` and embed in the workspace chrome; for raw fetches
   (e.g. an image embedded in a note), pass-through.

`brain_notes_url` derivation lives behind a single function on
`GBrain.Harnesses` — that's where a future flip from `http://` to
`https://` (with cert-fingerprint pinning) lands without touching
the controller.

### What about images and other assets in markdown?

V1: serve any file the Claw HTTP server hands back, with whatever
Content-Type the server sets. Markdown gets rendered; everything
else passes through. Path-traversal guards apply uniformly. No
extra protocol method needed for images — same `GET /gbrain/notes/<path>`
route.

## Auth model (universal)

Three layers, in order:

1. **HTTP-level**: standard Phoenix session — must be signed in.
2. **Authorization**: must be a member of the harness's org
   (`BrainAccess`, already enforced in workspace LiveViews).
3. **Brain → Claw**: per-request **JWT** (HS256), signed with the
   existing `openclaw_credentials.auth_token` as the shared secret.
   - **WS transport** (Schedule, Skills, Chat): JWT in the connect
     params, verified once at handshake; WS frames thereafter ride
     the established session. (Existing pattern — the current
     plain-token connect-param becomes a JWT.)
   - **HTTP transport** (Notes): JWT in `Authorization: Bearer
     <jwt>` on every request. Verified per-request, so a captured
     token expires within the TTL window.

### JWT shape

```
header  { "alg": "HS256", "typ": "JWT" }                 // alg pinned
payload {
  "iss": "gbrain-mothership",
  "aud": "brain:5",                                       // harness id
  "sub": "user:42",                                       // signed-in user
  "iat": 1746518400,
  "exp": 1746518460,                                      // ~60s window
  "req": "GET /gbrain/notes/research/2026-05-06.md"              // method + path
}
signature  HS256(secret, header.payload)
```

Claw's HTTP handler verifies (via `jsonwebtoken.verify`):
- Signature against the shared secret
- `exp` not past
- `aud` matches its own harness id
- `req` matches the actual incoming `<method> <path>` (defends
  against a token captured for one path being replayed against
  another)
- Algorithm pinned to HS256 (defends against the `alg: none` and
  RSA-as-HMAC footguns; pass `algorithms: ['HS256']` to verify)

### Library choices

- Mothership: **Joken** (`{:joken, "~> 2.6"}` — add to deps). Mature,
  the Phoenix-ecosystem default. ~20 LOC to wire up a token module.
- Claw plugin: **jsonwebtoken** (`npm i jsonwebtoken`). Most-installed
  JWT library on npm; battle-tested. ~10 LOC to verify.

Both libraries handle the known JWT footguns when used with their
default APIs and an explicitly-pinned algorithm. Don't reach for
low-level "decode without verifying" methods.

### Why this beats raw bearer

A raw shared bearer is forever-valid until rotated. If it lands in a
log, a stack trace, or a Sentry event, it's a permanent credential
for whoever reads that log. The 60s TTL turns that into a 60-second
window, and the `req` claim binds the token to one specific request
shape — even if leaked within that window, an attacker can't
substitute a different path.

Always auth. Never reach into a brain without minting a fresh JWT
per call.

### Wire confidentiality

Plain HTTP / plain WS on the wire today — relies on Fly's network
isolation to keep traffic confidential between brains. Defensible
because:

- Each brain is a Firecracker microVM with its own virtual NIC; the
  hypervisor doesn't deliver other microVMs' packets to your NIC
  even when colocated on the same physical host.
- Cross-host traffic on the 6PN is WireGuard-encrypted at the host
  layer (Fly's overlay).
- 6PN routing prevents tenants from other orgs from reaching your
  IPv6 subnet at all.

A malicious co-tenant running tcpdump in their own brain container
sees only their own NIC's traffic. The remaining threat — Fly
platform compromise — would expose process memory too, where TLS
doesn't help.

If the threat model shifts (e.g. we move off Fly to a flat L2
network without microVM isolation, or want extra paranoia), HTTPS
+ certificate-fingerprint pinning is the upgrade path:
- Generate a self-signed cert in the Claw container at boot.
- Store the cert SHA-256 fingerprint in the `harnesses` row at the same
  time the auth_token is registered.
- Mothership verifies the fingerprint on every request via
  `Req.new(transport_opts: [verify_fun: ...])`.
- Total change: the URL scheme + ~15 LOC of pinning. No API change.

## Rolling out the new runtime image

M2 and M3 both add code to the JS plugin
(`packages/openclaw-to-gbrain-host`) — a JSONRPC handler in M2, an
HTTP server in M3. That plugin is bundled into the openclaw runtime
image. **New brains** pick up the new image automatically (provision
reads from `priv/plans/<id>/plan.md` → `docker.image:`). **Existing
brains** keep running on whatever image they were provisioned with
until we explicitly recreate them.

This is the first non-trivial runtime-image bump since launch — a
good chance to exercise the upgrade path with low stakes. Existing
tooling we'll be using:

- [`docs/runbooks/runtime-image.md`](../runbooks/runtime-image.md) — build/publish flow.
- [`docs/runbooks/harness-runtime-invariants.md`](../runbooks/harness-runtime-invariants.md) — failure-mode lookup table (cross-platform builds, image pinning gotchas, etc.).
- `mix gbrain.runtime.publish openclaw --tag <sha> --tag latest` — builds + pushes the multi-platform image to `registry.fly.io/gbrain-runtime-openclaw`.
- `mix gbrain.runtime.upgrade HARNESS=<id>` — recreates one brain's container on the current image. Volume survives.
- `Harnesses.recreate_machine/1` — the underlying context call. Volume preserved; only the container is replaced.

### Steps for each milestone that bumps the image

1. **Build + publish**: `mix gbrain.runtime.publish openclaw --tag <sha> --tag latest`. CI normally does this on merge; manual run is fine for practice.
2. **Bump the plan**: PR to `priv/plans/<id>/plan.md` setting `docker.image: registry.fly.io/gbrain-runtime-openclaw:<sha>`. Pin to the SHA, not `:latest`, so rollbacks are exact.
3. **Deploy the mothership** so the new plan is what new provisions read.
4. **Roll existing brains**: `mix gbrain.runtime.upgrade HARNESS=<id>` per brain. Watch the activity tail to confirm the new code is live.
5. **Verify the surface works**: hit `/workspace/harnesses/<id>/schedule` (M2) or `/workspace/harnesses/<id>/notes` (M3) on the upgraded brain.

### What we'll learn from doing this twice

- Does the activity tail surface enough to confirm "new code is running" without SSHing in?
- Does the upgrade flow scale to N brains as a one-by-one loop, or do we want a bulk variant?
- Does anything break across the upgrade boundary (e.g., the new plugin expects a config the old runtime didn't ship)?

### Path from manual to automatic (future work)

The current `mix gbrain.runtime.upgrade HARNESS=<id>` is the floor.
Upgrade automation progresses in stages — don't skip levels:

| Stage | What | When to build it |
|---|---|---|
| **(A) Manual one-by-one** ← we're here | `mix gbrain.runtime.upgrade HARNESS=<id>` per brain. | Already exists. Fine for 1-10 brains. |
| **(B) Manual bulk** | New `mix gbrain.harnesses.upgrade --all` (or `--plan <id>`) walks the table, calls `recreate_machine/1` on each, prints summary. | When (A) loop hurts — likely right after the first M2/M3 rollout. ~50 LOC. |
| **(C) Oban-backed bulk** | Same trigger as (B), but enqueues `BrainUpgradeWorker` jobs. Free retries, concurrency control (don't hammer Fly's API), dashboard visibility. | When sync upgrades feel slow, or when we want to throttle. |
| **(D) Drift detection, observation-only** | Periodic worker compares each harness's running image to its plan's `docker.image:`; logs / alerts on mismatch. **Doesn't act.** Natural extension of the existing `TenantAppDrift` worker. Operator triggers (B)/(C) to apply. | When we want passive monitoring of fleet health. |
| **(E) Full auto-reconciliation** | Drift worker also fixes the mismatches it finds. | **Likely never.** Failure mode: ship a broken image, merge plan PR, worker auto-rolls every harness to the broken image before anyone notices. Massive blast radius. Stay at (D) and accept manual apply unless our canary/rollback signal is bulletproof. |

**For this plan**: stay at (A) through M2 and the first few M3 brains —
we want eyes on each upgrade the first few times. Build (B) as a
small follow-up immediately after. (C)/(D) are separate plans when
they become real. Skip (E).

## Milestones

Each milestone is independently shippable.

### M1 — Skills → ministry

- Move LiveView + test, drop /workspace route, add /ministry route.
- Rendered ministry layout matches BrainActivityLive's look.
- Test: existing skills test passes against the new module.

### M2 — Schedule (read-only)

- Plugin: `schedules.ts` handler returning the cron registry.
- Mothership: `GBrain.OpenClaw.list_schedules/1`, `GBrain.Harnesses.list_schedules/1`.
- LiveView: `BrainScheduleLive`, route, sidebar nav entry.
- Cron-to-English formatter (small helper module — see Open Questions).
- **Runtime image**: publish + bump plan + roll existing brains (see "Rolling out the new runtime image" above).
- Tests:
  - Unit test the cron formatter (table-driven).
  - Mothership test stubs `schedules.list` response and asserts rendered table content.
  - Plugin test exercises the handler shape.

### M3 — Notes (read-only)

- **JWT module**: `GBrain.OpenClaw.JWT` — small wrapper around Joken. `mint(brain, method, path)` returns a 60s JWT with the claims spec'd in "Auth model." One module, one function pair, ~30 LOC including tests.
- **Plugin**: Node HTTP server in `packages/openclaw-to-gbrain-host/src/notes.ts`. Two routes (`GET /gbrain/notes`, `GET /gbrain/notes/<path>`). JWT verify via `jsonwebtoken` (algorithm pinned to HS256, audience and request-claim checks) + path-traversal guard.
- Harness runtime: expose the listening port (well-known port baked into the runtime image, or per-harness port registered via the existing presence channel — pick during implementation).
- **Mothership**: `GBrain.OpenClaw.notes_url(brain)` (transport-encapsulating helper), `GBrain.Harnesses.list_notes/1`, `read_note/2`. Both call `JWT.mint/3` then `Req.get` with the JWT.
- **Controller**: `NotesController` (index + show). Markdown render via Earmark; non-markdown responses pass-through.
- **Deps**: `{:joken, "~> 2.6"}` added to `mix.exs`; `jsonwebtoken` added to the openclaw plugin's `package.json`.
- **Runtime image**: publish + bump plan + roll existing brains (see "Rolling out the new runtime image" above). Skipping this step means new brains get notes; existing brains 404 on `/gbrain/notes/*` because their old plugin doesn't have the HTTP server.
- **Tests**:
  - JWT module (Elixir): mint produces verifiable token; expired token rejected; wrong-secret token rejected; algorithm cannot be downgraded.
  - Plugin (bun test): valid JWT passes; expired/wrong-aud/wrong-req JWT all return 401; `alg: none` token rejected; traversal attempts (`..`, absolute path, symlink escape) all return 403; missing files 404.
  - Mothership: stubs the brain HTTP endpoint via `Req.Test`, asserts markdown renders as HTML and pass-through works for non-markdown.
  - Mothership: a non-org-member gets 404 (matches BrainAccess pattern).

## Open questions

1. **Cron-to-English library**. Is there an Elixir lib that does this well, or do we roll a small one? Candidates: `crontab` (parses; doesn't humanize). `Crontab.Parser` + a small case statement covers 80% of common patterns ("every weekday at X", "daily at X", "every N hours") — good enough for V1; punt on weird expressions by falling back to the raw cron string in a `<code>` tag. Worth ~30 LOC.

2. **Where does Claw write notes on disk?** The Explore agent didn't surface a definitive path. Confirm with the OpenClaw team before implementing M3 — likely `~/.openclaw/agents/main/notes/` or similar but verify. The plugin handler's "notes root" must be that exact path; reject anything outside it.

3. **How does the mothership discover the harness's HTTP port?** Two options:
   - Pin a well-known port in the runtime image (simple; collides if the image grows other listeners).
   - Have the JS plugin announce the port via the existing presence-update channel after the HTTP server binds (slightly more wiring; future-proof for per-harness port assignment).

   Lean toward the well-known port for V1; revisit if a runtime image ever wants two HTTP listeners.

4. **Schedule mutations (add/remove crons via UI)**. Out of scope for V1. Whole separate plan when we get there — needs UX design (cron picker is a UX problem) and a write-side protocol method.

5. **Notes index page UX**. Tree vs flat list? I'd lean flat with breadcrumbs since most users won't have deeply nested note structures, but worth a screenshot pass before building.

## Out of scope

- Schedule editing (read-only V1).
- Non-markdown file fetching from notes (text only V1).
- Realtime push of "new note created" or "schedule fired" events to the LV — possible later via the existing PubSub but not needed for V1.
- Multi-brain views ("show me all schedules across my org") — single-brain only.
