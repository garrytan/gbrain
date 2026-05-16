# Harness failure modes

A running Harness is the integration point for: a Phoenix mothership, a
Fly Machine (or Docker container in dev), a volume of state on disk,
a JSONRPC/WS protocol to OpenClaw, a pairing handshake, a heartbeat
loop, an activity bus, a billing subscription, and an image published
from CI. Most of those can fail independently. Many of them already
have, in production. This doc is the inventory.

## What this doc is

Every distinct failure shape we've seen — the symptom, the layer that
produced it, the evidence that makes it legible, and the fix. Plus
the categories where we *expect* to find more failures we haven't
catalogued yet.

The goal isn't "list the bugs." Bugs get fixed and disappear. The
goal is to make the *failure shapes themselves* legible so that the
next time the same shape happens (different commit, different Harness,
six months later), an operator or AI agent reading this doc
recognizes it in 60 seconds instead of re-discovering it from
scratch.

## What this doc is not

- A changelog. Bug fixes go in commits + PRs.
- A bug tracker. Open issues go in GitHub.
- A runbook for one-off recovery — that's
  [`docs/runbooks/harness-runtime-invariants.md`](runbooks/harness-runtime-invariants.md)
  (image invariants) and [`docs/harness-debug.md`](harness-debug.md)
  (per-harness debug tooling). This doc is the catalog of *failure
  shapes* those runbooks recover from.

## How to read an entry

- **Symptom** — what an operator (or user) sees. The headline.
- **Layer** — which abstraction owns this failure: `compute`
  (Docker/Fly), `agent-protocol` (OpenClaw WS), `pairing`,
  `mothership` (Phoenix app), `web` (LiveView/UI), `image` (the
  runtime container), `network`, `billing`, `db`.
- **Evidence** — what to check to confirm: what
  `mix gbrain.harness.info HARNESS=<id>` shows, what
  `mix gbrain.harness.tail` shows, which logs to grep, which DB
  columns to inspect.
- **Cause** — the actual root cause, not the proximate one.
- **Fix** — recovery action. Often a mix task, sometimes "wait for
  the next reconcile tick," sometimes "operator escalate."
- **Legibility** — how well the current abstraction surfaces this:
  - ✅ — failure is named, evidence flows automatically to logs/UI,
    fix is obvious from the surfaced state.
  - ⚠️ — partially surfaced; needs operator hunting to confirm or
    fix.
  - ❌ — failure is obscured; the abstraction ate the diagnostic.

The legibility mark is the most important field. **❌ entries are
the design backlog** — each one is a specific place where the
abstraction is failing at its job.

## How to add an entry

When you hit a new failure shape — production incident, staging
weirdness, dev-env confusion that took >15 min to diagnose — **add
an entry before closing the work**. The hunt you just did *is* the
entry: what evidence finally pinned it, what the cause turned out
to be, what fixed it.

If the entry is ❌ legibility, add a follow-up note: what would
have made this surface faster? Usually a typed error, a state-axis
split, or a log line at the boundary that doesn't exist yet.

If the same symptom can be caused by two distinct failures at two
layers, write two entries and cross-link them. Don't merge them.

---

## Provisioning

(initial Harness bring-up: volume → machine → start → pair)

### Stripe success → no provision

- **Layer:** billing / mothership
- **Evidence:** Stripe dashboard shows successful charge; `Harnesses`
  table has no row; user sees their pending Harness stuck.
- **Cause:** the Phase 2 webhook polish hasn't shipped — provision
  is currently triggered from the success-page redirect, which
  fails if the user closes the tab.
- **Fix:** manual `Harnesses.create_from_pending/3` from console, then
  enqueue.
- **Legibility:** ❌ — user sees nothing useful; mothership has no
  record of the failure. Webhook + idempotency on
  `checkout_session_id` is the design fix.

---

## Pairing

(`GBrain.OpenClaw.Pairing` — the mothership ↔ Harness handshake)

### Gateway readiness timeout

- **Layer:** pairing / agent-protocol
- **Evidence:** `[pair] gateway readiness timeout` in `Harnesses.log`.
  Machine is running per Fly/Docker but the readiness probe (or the
  fresh-`machine_health` fast-path) never cleared.
- **Cause:** OpenClaw gateway warmup took longer than the readiness
  deadline. Common right after image bumps that grow the boot
  sequence.
- **Fix:** retry the pair (`Brains.recover_runtime/1` if the
  machine is itself stuck; otherwise rerun the pairing flow).
- **Legibility:** ✅ for the symptom; ⚠️ for the evidence trail —
  the timeout returns a bare atom rather than `{:error,
  %BrainFailure{stage: :readiness, evidence: %{elapsed_ms,
  last_status}}}`. Improvement axis when the typed-failure work
  lands.

### Pair-approve race ("NOT_PAIRED" loops past deadline)

- **Layer:** pairing
- **Evidence:** repeated `[pair] approving pairing request <id>`
  followed by another `NOT_PAIRED` with a *different* `requestId`,
  until `:pairing_timeout`.
- **Cause:** `@approve_settle_ms` is too short on a slow gateway —
  we reconnect before the approval is committed, get a fresh
  request, repeat.
- **Fix:** widen `@approve_settle_ms` for the slow target. Long
  term: ack-based pairing rather than settle-and-pray.
- **Legibility:** ⚠️ — symptom is in the activity log, but the
  request_id rotation pattern is what tells you what happened, and
  you have to recognize it.

### Health row stale → exec probe fallback

- **Layer:** pairing
- **Evidence:** `Pairing.default_readiness/2` falls through to
  `Harnesses.exec(brain, ["openclaw", "gateway", "health"])`.
- **Cause:** `machine_health` row is older than 60s (2× the
  HealthMonitor tick), or its `status` is `:degraded` /
  `:unreachable`. The fast-path in `Pairing.health_fresh?/1` only
  accepts `:healthy` within 60s — anything else falls back to the
  exec probe to ask the gateway directly.
- **Fix:** the probe itself is the recovery path — if exec health
  returns `ok`, the next HealthMonitor tick will refresh the row;
  if not, escalate.
- **Legibility:** ✅ — by design, the fallback *is* the visibility.

---

## Runtime (image / container)

The runtime image's invariants are catalogued separately —
[`docs/runbooks/harness-runtime-invariants.md`](runbooks/harness-runtime-invariants.md)
has the full symptom→cause table for image-side failures:

- Permission denied creating `/data/.openclaw/openclaw.json.tmp`
  (uid parity violation)
- Gateway crashes on `Missing config` (HOME not set in the runuser
  block)
- supervisord `EACCES` on log fds (parent must run as root, not
  gbrain)
- "image with reference … does not provide the specified platform"
  (buildx required for cross-platform multi-stage)
- "Heartbeat plugin can't reach the mothership" (Phoenix.Socket
  fell through to undici on Node 22; the `ws` package must be
  pinned)
- Brain stuck in `:provisioning` after image bump (Fly resolved
  `:latest` to a stale digest at provision time)
- Brains 1-N stuck `:degraded` after recovery, chat works
  (`recover_runtime` racing `ensure_paired`; now self-heals on next
  heartbeat)

→ See the linked runbook for fixes. **Don't duplicate those entries
here** — when adding a new image-side failure, add it to the
runbook's table and cross-link from this section if it has a
mothership-side aspect worth catching there.

---

## Steady-state drift

(brain has been running; reality and the DB have diverged)

### Status drift — DB says running, machine destroyed

- **Layer:** mothership / compute
- **Evidence:** `brain.machine.status = :running` but
  `flyctl status -a tenant-app` shows no machine, or `docker ps`
  doesn't list it. Heartbeats stop arriving on the activity bus
  but no transition fires.
- **Cause:** machine destroyed out of band — operator typo, Fly
  maintenance event, OOM-killed by the platform — and the
  mothership has no listener for "compute disappeared."
- **Fix:** `Brains.recover_runtime/1` if the row is still desired;
  otherwise reconcile-by-recreate.
- **Legibility:** ❌ — there is no axis on the brain that says
  "compute is gone." The single `status` enum can't represent it.
- **Forward:** split `status` into `compute_state` / `agent_state`
  / `pairing_state`; the reconciler tick observes each
  independently.

### Image rolled but machine still on old SHA

- **Layer:** image / compute
- **Evidence:** `mix gbrain.runtime.publish` ran; new SHA in
  `priv/plans/<id>/plan.md`'s `docker.image`; existing brains
  still report the old image hash via `mix gbrain.harness.info`.
- **Cause:** Fly pins the digest at machine-create time. Bumping
  the plan's image SHA only affects new provisions until you
  recreate.
- **Fix:** `Brains.recover_runtime/1` per brain, or batch.
- **Legibility:** ⚠️ — `mix gbrain.harness.info` shows the running
  image; comparing to plan SHA is manual. A reconciler could
  surface `image_currency: :stale` automatically.

---

## Partial transitions

The class of failure where the system has *started* a transition
but not finished it — and no axis on the harness row names the
in-between state. These are emergent today: a half-paired brain
looks like "machine running + no `machine_health` row +
pairing_started_at not nil," which the reconciler has no rule for.
Promoting each to a first-class state (`:awaiting_pairing`,
`:destroying`, `:upgrade_pending`, …) is what lets the reconciler
route them deterministically. Until then, the indeterminate ones
auto-quarantine — see [Quarantine policy](#quarantine-policy)
below.

### Provision wedged at step N of M

- **Layer:** mothership / compute
- **Evidence:** `brain.machine.status = :provisioning` more than ~3
  min after click; `Brains.last_provision_job(brain)` shows the
  error; `mix gbrain.harness.info` shows the machine row but no
  `external_id`, or one with the machine never reaching running.
- **Cause:** `Workers.ProvisionHarness` is a procedural recipe
  (volume → machine → start → wait healthy). A failure at step N
  leaves N-1 resources orphaned. Oban retries the whole job,
  occasionally double-creating.
- **Fix:** `Brains.recover_runtime/1` (recreate machine, preserve
  volume) — but only if the volume row stamped successfully. If
  volume creation itself failed, manual cleanup.
- **Legibility:** ⚠️ — the `provision_failed` LiveView pane exists
  (commit 8638311), but you reach `last_provision_job` manually to
  see *which* step. The procedure isn't a state machine.
- **Forward:** desired-state reconciler — `ensure_volume /
  ensure_machine / ensure_paired` each idempotent; partial state
  becomes a legal intermediate state, not an incident.

### Half-paired brain (mothership crashed mid-pair)

- **Layer:** pairing / mothership
- **Evidence:** machine row exists, `external_id` set, machine
  running per the adapter, but no `machine_health` row exists
  (HealthMonitor probes only fire after pairing logs the brain in)
  or the row's `status` stays `:unknown` past the start-up grace.
- **Cause:** mothership (or Oban worker) crashed between
  machine-start and pairing completion; nothing resumes.
- **Fix:** none today beyond a manual `Pairing.run`. No reconciler
  picks this up.
- **Legibility:** ❌ — emergent state, never named.
  `:awaiting_pairing` should be a real state on the harness row.

### Half-recovered brain

- **Layer:** pairing / mothership
- **Evidence:** lifecycle timeline shows `recover_runtime` ran,
  `machine.external_id` is the new id, but `harness_health.status`
  is `:degraded` / `:unreachable` and the next probes don't
  recover.
- **Cause:** the recreate succeeded; the re-pair against the new
  machine didn't (transient WS error, gateway warmup slower than
  expected, mothership timed out). The new machine row is correct
  but the gateway never accepted the operator-role WS for a
  successful pair, so subsequent L2 probes against the new gateway
  fail.
- **Fix:** rerun `Pairing.run` against the current machine. The
  next HealthMonitor tick will then refresh `machine_health` to
  `:healthy`.
- **Legibility:** ❌ — the unhealthy `machine_health` row alone
  doesn't tell you the recreate is the cause; you have to correlate
  it with the recovery timeline. Distinct from half-paired because
  there *was* a previous successful pair — but the new machine has
  no successful pair on its own.

### Half-upgraded / image-mid-roll

- **Layer:** image / compute
- **Evidence:** plan's `docker.image` SHA is the new one,
  `mix gbrain.harness.info` reports the running container also on
  the new SHA, but the volume layout still expects the old
  binary's directory structure. Container boots, supervisord
  starts, gateway can't find its config or session storage.
- **Cause:** an image roll changed the on-disk layout but no
  migration ran. The image bumped successfully; the brain *looks*
  healthy by external signals.
- **Fix:** ad-hoc — write a one-shot migration mix task (the
  `email_recipe` migrate task is the template).
- **Legibility:** ❌ — every external signal says healthy. Failure
  surfaces as user complaint, not state.
- **Forward:** image manifest declares an on-disk schema version;
  entrypoint refuses to start (or auto-migrates) when the
  volume's declared version is older than the image's required
  version.

### Mid-start / mid-stop transition stuck

- **Layer:** compute
- **Evidence:** `machine.status = :starting` or `:stopping` for
  more than the platform's normal window (>~30s); Fly API hangs
  on the next call, or Docker daemon was restarted mid-transition.
- **Cause:** the platform's transition got interrupted (Fly
  maintenance, Docker daemon reload) and we have no resumer. The
  lifecycle write happened locally; the platform ack never came
  back.
- **Fix:** describe the machine via `MachineAdapter.describe/1`,
  reconcile DB to whatever Fly/Docker says is true *now*, restart
  if needed.
- **Legibility:** ❌ — these states should be short-lived; a stuck
  one means we trusted a write we never confirmed. Should
  auto-quarantine after ~60s.

### Concurrent-action race

- **Layer:** mothership
- **Evidence:** two transitions writing the same machine row at
  ~the same timestamp; one silently wins; the loser's UI goes
  blank or shows a stale view.
- **Cause:** no per-harness serialization. Admin clicks "destroy"
  while a reconciler tick is running, or two operators in
  different tabs both click "recover" within a second.
- **Fix:** today, the loser refreshes and reissues. Per-harness
  GenServer is the design fix — every action through one mailbox,
  FIFO, second click queues behind the first.
- **Legibility:** ❌ — the race is invisible until you correlate
  timestamps across tables. Most reports come in as "I clicked X
  and nothing happened."

### Half-destroyed brain (`deleted_at` set, machine still running)

- **Layer:** mothership / compute
- **Evidence:** `brain.deleted_at` set, but Fly/Docker still
  reports the machine running and the volume is still incurring
  cost.
- **Cause:** destroy procedure failed mid-way; nothing resumes.
- **Fix:** manual `Brains.destroy_machine/1` from console.
- **Legibility:** ❌ — same shape as half-paired brain.
  `:destroying` should be a real state with retry, not an
  emergent property.

### Subscription drift partial (Stripe ↔ entitlement out of order)

- **Layer:** billing
- **Evidence:** `BrainEntitlement.status` and the Stripe dashboard
  disagree; webhook log shows events arrived out of expected
  order (`subscription.updated` after `subscription.deleted`), or
  one event's handler crashed and was retried while a later one
  succeeded.
- **Cause:** Stripe webhooks aren't ordered by default; we process
  them in receive-order. A retry of an old webhook resurrects
  stale state on top of newer state.
- **Fix:** today, manual reconcile from console
  (`Billing.Stripe.sync_subscription/1`).
- **Legibility:** ⚠️ — the disagreement is visible if you look,
  but no one is looking automatically.
- **Forward:** webhook handlers compare event timestamps against
  the entitlement's `last_synced_at` and skip stale events.
  Distinct from "Stripe success → no provision" (which is *missed*
  webhook); this is *out-of-order* webhook.

---

## Health monitoring (Phase 7+)

These are the failure shapes the `HealthMonitor` GenServer surfaces.
Read [`docs/healthcheck.md`](healthcheck.md) for the full system; this
section catalogues the *failures* the monitor catches and what the
evidence looks like.

### Image without a HEALTHCHECK directive

- **Symptom:** Machine boots, status pill stays "Status unknown" forever.
  `mix gbrain.brain.info` shows L1=`:unknown`, monitor logs warn line
  per probe.
- **Layer:** image
- **Evidence:** `docker inspect <container>` returns
  `.State.Health = null`. CI's `HEALTHCHECK` grep would have caught
  this if the runtime was added properly.
- **Cause:** The runtime image's Dockerfile is missing the
  `HEALTHCHECK` directive. Or it has one but uses a binary
  (`curl`/`wget`) that isn't in the image.
- **Fix:** Add `HEALTHCHECK CMD curl -fsS …` to the Dockerfile,
  rebuild via `mix gbrain.runtime.build <id>`, recreate via
  `mix gbrain.brain.recreate BRAIN=<id>`. Then add a CI check that
  greps `docker/runtimes/*/Dockerfile` for `HEALTHCHECK` and fails
  on missing.
- **Legibility:** ⚠️ — monitor reports `:unknown` clearly but doesn't
  auto-distinguish "missing directive" from "platform API down."

### App probe degraded for ≥3 ticks

- **Symptom:** Pill flips "Has problems"; `mix gbrain.brain.info` shows
  `health.status = :degraded, layer = :app`. L1 is still `:healthy`
  (machine is up).
- **Layer:** agent-protocol or runtime-internal (depends on workload)
- **Evidence:** Logs show 3+ consecutive
  `memory.health_probe status=:degraded` lines for the same machine.
  `mcp_call(tools/list)` returns non-200 or the response body's
  `result` field is missing.
- **Cause:** The workload is up at the network level but its data
  path is broken — Postgres connection lost, OAuth provider down,
  MCP tool registry got corrupted, supervisord-managed sub-process
  crashed.
- **Fix:** Operator runs `mix gbrain.brain.exec BRAIN=<id> -- gbrain
  doctor` (Memory) or `openclaw gateway health` (OpenClaw) to
  diagnose. If a sub-process is wedged: restart via
  `supervisorctl restart <program>`. If state is corrupted:
  `mix gbrain.brain.recreate` preserves the volume but replaces the
  container.
- **Legibility:** ✅ — `:layer = :app` distinguishes from machine-down.
  Logs make the recent probe history queryable.

### App reachable, machine reports unhealthy

- **Symptom:** Operator sees status flip to `:degraded` with
  `layer = :machine` even though the LiveView feels responsive.
- **Layer:** image / runtime config
- **Evidence:** `docker inspect` shows `.State.Health.Status =
  unhealthy`; check log shows `HEALTHCHECK CMD` failing repeatedly
  even though the workload is serving traffic.
- **Cause:** The HEALTHCHECK CMD is checking the wrong port or path,
  or the workload ignores connections not from a specific host. (Seen
  in dev when port-forward maps differ between the
  `HEALTHCHECK CMD curl localhost:18789/health` and what gbrain
  actually binds.)
- **Fix:** Verify the HEALTHCHECK CMD against `gbrain serve`'s actual
  bind. Update the Dockerfile to match; rebuild + recreate.
- **Legibility:** ⚠️ — the apparent contradiction (app works, machine
  red) is a strong signal something is configured wrong, but operators
  may discount the platform's verdict.

### HealthMonitor not ticking

- **Symptom:** All machines' `last_probed_at` stale by minutes/hours.
  No new transition rows; UI status pills frozen on a stale value.
- **Layer:** mothership
- **Evidence:** Application logs show no `[:gbrain, :health, :tick]`
  telemetry events for >90s. `HealthMonitor` process missing in
  `:observer` (or supervisor restart loop).
- **Cause:** Monitor crashed and supervisor failed to restart (rare —
  more often it's a deploy-in-progress transient). Or a probe's HTTP
  call is blocking the GenServer despite the timeout (would only
  happen if `Task.async_stream` was misconfigured). Note: a single
  crashed `handle_info(:tick, ...)` does *not* break the cadence —
  the next tick is scheduled at the start of the handler before any
  work runs, so a transient body crash still gets tick N+1 queued.
- **Fix:** Restart mothership; supervisor should bring monitor back.
  If restarts loop, attach to console and inspect — likely a code
  bug in the monitor itself (regression).
- **Legibility:** ⚠️ — only visible by reading telemetry / process
  list. A dedicated operator surface for "is the monitor alive" is
  open design space (was prototyped, removed as speculative; revisit
  if this ever bites in practice).

### Multiple HealthMonitors racing on the same DB

- **Symptom:** UI sidebar pill flips between Running and Degraded
  every ~30s, even though the brain's `/health` endpoint passes 100%
  of the time when probed manually. The "This brain is degraded"
  banner appears on every page navigation. Every tick records a
  `degraded → healthy` transition, and the next tick records the
  opposite — neither the lifecycle nor the runtime is actually flapping.
- **Layer:** mothership / db
- **Evidence:**
    - `mix gbrain.brain.info BRAIN=<id>` shows steady alternation in
      the "Recent transitions" section (degraded → healthy → degraded → …).
    - `mix gbrain.brain.probe BRAIN=<id> N=100` returns 100/100 `:ok`.
    - `pg_stat_activity` lists multiple distinct PID groups writing
      `machine_health` for the same `machine_id` at non-tick offsets
      (e.g., :12, :22, :25, :42 of every minute when there's only
      supposed to be a tick at :16/:46). Different writers send
      slightly different `UPDATE` shapes (some include `status`,
      others only `last_probed_at`) — that's the giveaway.
    - `ps aux | grep beam.smp` shows multiple BEAM processes besides
      the one running `mix gbrain.server`.
- **Cause:** `mix run --no-halt -e "<oneliner>"` boots the whole OTP
  application — Repo, Endpoint config, and `GBrain.HealthMonitor`
  included — and then never exits because of `--no-halt`. Each such
  zombie BEAM has its own monitor probing the same database. Several
  monitors writing to the same `machine_health` row race on the
  connection pool: some probes legitimately exhaust the pool and
  classify as `:degraded`/`:unreachable`, the others overwrite with
  `:healthy` on the next tick.
- **Fix:**
    - Immediate: `kill <zombie-pid>` for each unwanted BEAM. Verify
      via `ps aux | grep "mix run --no-halt"`.
    - Durable (now in code): `lib/gbrain/application.ex` only adds
      `GBrain.HealthMonitor` to the supervisor children when
      `Application.get_env(:gbrain, GBrainWeb.Endpoint)[:server]` is
      truthy — i.e., only `mix phx.server` (the launcher behind
      `mix gbrain.server`) starts a monitor. `mix run -e ...`,
      `mix gbrain.brain.info`, `mix gbrain.brain.probe`, etc. boot the
      app but don't start the monitor.
    - Don't use `mix run --no-halt -e "<oneliner>"` for live debugging.
      Use `mix gbrain.console` (remsh into the running BEAM) or one of
      the `mix gbrain.brain.*` tasks.
- **Legibility:** ✅ — `mix gbrain.brain.info` surfaces the transition
  pattern; `pg_stat_activity` makes the duplicate writers obvious;
  `mix gbrain.brain.probe` separates "is the runtime fine?" (yes) from
  "is the monitor seeing it?" (something else is wrong). The
  startup-time guard means the next time someone forgets to clean up
  a `mix run -e` invocation, the symptom won't recur.

### OAuth client invalid (data-plane, not liveness)

- **Symptom:** Notes UI fails to load pages for a Memory; chat plugin
  RPCs return 401. The L2 probe (plain `GET /health`) stays green —
  liveness doesn't depend on OAuth.
- **Layer:** agent-protocol (OAuth)
- **Evidence:** `mcp_call ... 401 unauthorized` for actual data
  operations (`list_pages`, `get_page`, etc.). Re-mint attempts
  also 401.
- **Cause:** Upstream gbrain's `oauth_clients` table got rotated /
  deleted. Cached `client_id`/secret are no longer valid. Or our
  encryption key for `internal_client_secret_enc` rotated and we
  can't decrypt. Or upstream's bootstrap-token lifecycle changed
  between versions and our pairing code is stale.
- **Fix:** `mix gbrain.brain.recreate` — re-runs `Memories.Pairing`
  which re-mints a fresh client. If many memories affected at once,
  it's a software-side bug, not data drift; investigate before
  recreating en masse.
- **Legibility:** ⚠️ — disconnect between "Running" pill and broken
  Notes UI is jarring. The split is intentional (liveness ≠ data
  plane), but operators should add a separate "data-plane health"
  surface if this becomes a recurring confusion.

---

## Quarantine policy

The strategy across this catalog: handle obvious-and-recoverable
failures automatically (transient network, fresh-pair, recoverable
restart); **quarantine the indeterminate ones and notify humans**.
The cost is one notification; the benefit is bounded blast radius.
Reconcilers that try to handle every edge case become tangled
messes where "fix attempt A failed partially, now the state is
even weirder than before."

### When does the system auto-quarantine?

A failure auto-quarantines when:

1. We can't reliably distinguish the recoverable shape from the
   broken-needs-human shape from the data we have.
   Half-upgraded / image-mid-roll is the canonical case — every
   external signal says healthy.
2. We've already retried the recoverable shape past a threshold
   without convergence (pairing failures > 3 in 1 hour;
   reconciler ticks producing the same drift > N times in a row).
3. The transition itself is observed stuck (mid-start / mid-stop
   past the deadline; Oban retry chain exhausted).

A failure does **not** auto-quarantine when the symptom is
self-limiting or self-healing — transient WS errors, occasional
heartbeat drops, single Fly 5xx responses. Those just retry with
backoff.

The auto-classification vocabulary is a soft taxonomy maintained
in the `reason` column — see [the schema below](#brain_quarantines-schema).
Adding a new auto-classifier means adding (a) the rule that fires
it and (b) a documented `reason` value.

### What does quarantine actually do?

A quarantined brain is **excluded from the reconciler tick** —
explicit short-circuit, not "no-op due to weird state."
Everything else continues:

- `mix gbrain.harness.info` works.
- The activity feed renders.
- Users can chat the brain (if the gateway is reachable).
- The workspace page shows "your brain is paused while we
  investigate" — read-mostly mode.

The reconciler stops; observability does not.

### Notifications

When a quarantine row is inserted (manual or automatic):

1. `Brains.Lifecycle.log_event(brain, :quarantined, …)` writes the
   transition to the timeline. Surfaces in the activity feed and
   the admin landing page.
2. The admin landing page shows a count of currently-quarantined
   brains, with drill-down listing each (reason + age).
3. Email to `:admin_emails` (`brad@overton.xyz`,
   `jamison@overton.xyz`). One email per quarantine event, no
   re-firing for the same row.

Slack / PagerDuty when there's enough volume to justify it.
Email + admin page is enough for V1.

### Manual quarantine

Same data shape as automatic — `source: :manual`,
`quarantined_by` is the operator's email. Triggered from the
admin brain page ("Quarantine this harness" action) with a required
reason field.

### Clearing a quarantine

The clear flow takes a required `cleared_resolution` text field —
"what did you do" — that gets written to the row. This is the
recovery breadcrumb: months later when the same shape happens
again, someone reading the table sees what fixed it last time.

**Clearing a quarantine does not auto-resume the reconciler.**
The reconciler picks the brain up on its next tick; the clear is
just "permission to act again." If the underlying state is still
bad (pairing threshold still being hit, image still mid-roll),
it'll re-quarantine within minutes. That's correct — the human's
job is to fix the root cause, not to bless one more attempt.

### `brain_quarantines` schema

```text
brain_quarantines
  id                  uuid
  brain_id            FK → harnesses.id
  source              enum :auto | :manual
  reason              string   # ":pairing_threshold" / ":image_unrecoverable"
                               # / ":operator_investigation" — soft taxonomy
  quarantined_by      string   # ":auto" or "brad@overton.xyz"
  quarantined_at      timestamptz
  cleared_at          timestamptz?
  cleared_by          string?
  cleared_resolution  text?    # required when cleared
  evidence            jsonb    # auto-classifier output or operator's notes
  inserted_at, updated_at
```

Indexes:

- `harness_id` — full history lookup.
- `UNIQUE (brain_id) WHERE cleared_at IS NULL` — partial unique
  index enforcing "at most one active quarantine per brain" at
  the DB level. The reconciler's "is this harness quarantined?"
  check is `Repo.exists?(BrainQuarantine, brain_id: id, cleared_at: nil)`.

Naming + design choices worth defending:

- **`source` and `quarantined_by` aren't redundant.** `source` is
  the policy axis (was a human or an automated rule responsible?);
  `quarantined_by` is the actor identifier. "Show me all manual
  quarantines" and "show me everything brad@ touched" are
  different queries.
- **`reason` is a string, not an enum.** The auto-classifier will
  learn new shapes over time; a free-form column with a soft
  taxonomy in this doc gives flexibility without a migration per
  rule.
- **No denormalized `quarantined?` flag on `harnesses`.** Partial
  index is enough; a denormalized flag is a sync bug waiting to
  happen.
- **Quarantine events also write to the timeline.** Both
  `:quarantined` and `:unquarantined` go through
  `Brains.Lifecycle.log_event`. The table is the structured
  store; the timeline is the narrative. Don't pick one.
- **`brain_quarantines` follows the per-harness table convention**
  (`harness_entitlements`, `machine_fly_details`). Not
  `quarantines` — that'd suggest a generic, not-yet-existing
  abstraction.

### Recurrence is signal

The point of the table (vs. columns on `harnesses`) is that
recurrence becomes queryable. If a brain has been quarantined
four times in six months for `:pairing_threshold`, that's an
underlying-issue signal — either the auto-classifier's threshold
is wrong for that customer's network, or there's a deeper problem
the per-incident view never surfaces. `GROUP BY reason HAVING
count(*) > N` makes the pattern visible.

---

## Web / UI surface

### LiveView crash on missing assign in error path

- **Layer:** web / mothership
- **Evidence:** crash during render of provision-failed, recovery,
  or destroy panes; error mentions an unset assign.
- **Cause:** the LiveView assumed the happy path stamped `@brain`
  before reaching the error pane. Recent commit 8638311 fixed one
  such case (provision_failed).
- **Fix:** thread the brain through every pane explicitly; never
  derive it conditionally.
- **Legibility:** ⚠️ — these failures are loud (crash) but
  pre-resolution discipline is convention, not type-enforced.

### Process-boundary read in LiveView (log_streamer)

- **Layer:** web / mothership
- **Evidence:** stream stops or returns garbage; only happens
  under load or on slow clients.
- **Cause:** the streaming code resolved `brain` / `machine` from
  inside the streamer process, where the caller's PID context was
  no longer present. Fixed in 599cf65 by pre-resolving in the
  caller's process.
- **Fix:** the commit. **Lesson:** any handle that crosses a
  process boundary needs to be resolved on the caller side and
  passed by value.
- **Legibility:** ✅ now (post-fix); the failure shape was
  ⚠️ before — visible only under load, easy to miss in tests.

### Sidebar lies (state cached past reality)

- **Layer:** web
- **Evidence:** sidebar shows brain `:running` after the user
  destroyed it; refresh shows the truth.
- **Cause:** LiveView assigns aren't subscribed to the lifecycle
  event the destroy fired.
- **Fix:** subscribe sidebar LiveViews to `Brains.AdminBus` for
  the harness ids being shown.
- **Legibility:** ⚠️ — `mix gbrain.harness.info` is the source of
  truth, but the UI doesn't always match it.

### Raw gbrain stderr leaks into a brain-browser page

- **Layer:** web / mothership (UI rendering)
- **Evidence:** a workspace page (`/people`, `/lately`, `/timeline`,
  `/records`, etc.) shows a verbatim error like `Could not load
  people: {:gbrain_failed, "gbrain exited with code 1: [ai.gateway]
  recipe \"google\" declares an embedding touchpoint without
  max_batch_tokens; …PGLite failed to initialize its WASM runtime
  …Aborted()"}`.
- **Cause:** the brain-browser LiveViews caught `{:error, reason}`
  from `Harnesses.list_*` and assigned `inspect(reason)` to
  `load_error`, then rendered it in a styled box. Worse, the path
  didn't `Logger.error` so Sentry never saw it.
- **Fix:** `GBrainWeb.Workspace.LoadError.report/3` — logs at
  `:error` (Sentry's logger handler picks it up), redacts
  credential-shaped substrings via `GBrain.Secrets.redact/1`, and
  returns a fixed generic string for the UI. Every `load_error`
  call site routes through it.
- **Legibility:** ✅ now — operators get a Sentry event with
  harness id + surface tag; users see a single calm
  "Couldn't reach this brain right now. Try again in a moment."

### OpenClaw gateway wedges 30-60s after pair completes

- **Layer:** runtime / openclaw
- **Evidence:** Fly L1 healthcheck on port 18789 goes "passing" then
  flips to "failed" within ~30-60s of `device pairing approved`. From
  inside the container, `curl -m 5 http://127.0.0.1:18789/healthz`
  connects TCP but never returns a response body (read-side hang).
  openclaw's own log file shows
  `Gateway call failed: Error: gateway timeout after 10000ms /
  Gateway target: ws://127.0.0.1:18789 / Source: local loopback /
  Bind: lan` — openclaw makes a self-call over loopback and that
  self-call deadlocks. Once wedged, the gateway never recovers (no
  supervisord restart triggered because the process is still alive,
  just unresponsive on its socket).
- **Cause (suspected):** openclaw `2026.4.15` running with
  `"gateway": {"bind": "lan", ...}` and our MCP setup
  (`gbrain serve` as a registered MCP server). The self-deadlock
  fingerprint suggests the gateway's single Node event loop is
  blocked waiting on a synchronous response to its own outgoing WS
  RPC. Reproduces on a fresh harness (45) AND on harnesses that
  earlier worked briefly (44) — not data-state-dependent.
- **Repros:** wipe harness, re-provision, wait ~60s, probe healthz
  from inside container — wedged.
- **Fix (resolved 2026-05-16):** pin `OPENCLAW_VERSION=2026.5.12` in
  `docker/runtimes/openclaw/Dockerfile`. Verified on staging harness
  45: sustained 200s on the loopback /healthz over 60s, mothership
  `ensure_paired/2` returns `:ok`, mothership `GBrainCall.call(h,
  "list_pages", %{})` returns `{:ok, []}`. The wedge is specific to
  2026.4.15. Iterate via Fly remote builder (`fly deploy
  --remote-only --build-only --push --config /tmp/runtime-build.toml
  --image-label latest --dockerfile docker/runtimes/openclaw/Dockerfile .`),
  then `fly machine update <id> --app gbrain-app-<id> --image
  registry.fly.io/gbrain-runtime-openclaw:latest --yes`.
- **Legibility:** ❌ — the user sees "Harness is stopped /
  Agent is reporting trouble" with no surface to the root cause.
  The mothership probe correctly identifies "L1=unhealthy /
  L2=unreachable" but can't distinguish "container crashed" from
  "gateway alive but socket-deaf." Adding a derived signal for the
  latter (TCP-connects-but-no-HTTP-response) would help.

---

### Chat round-trip returns `final_response_timeout` despite agent generating a reply

- **Layer:** runtime / openclaw protocol
- **Evidence:** mothership calls
  `GBrain.Harnesses.OpenClaw.chat(harness, "Reply ...", session_id:
  "smoke", timeout_seconds: 60)`. The inference proxy on the
  mothership logs `POST /inference/anthropic/v1/messages` returning
  `200 in ~1s`. The openclaw log file inside the container shows the
  agent's reply rendered (literal `hello` at the tail). The
  mothership-side WS `await_final_response/3` in
  `packages/openclaw_gateway/lib/openclaw_gateway.ex:439` times out:
  no `{"type":"res","id":<chat-id>,...}` frame ever arrives on the
  channel.
- **Cause (suspected):** the openclaw 2026.5.12 final-response frame
  shape changed, OR the plugin reports `session=missing` at gateway
  startup
  (`[openclaw-to-gbrain-host] captured services on gateway:startup —
  cron=ok session=missing`), suggesting our `openclaw-to-gbrain-host`
  plugin can no longer hook the session service it used to capture
  on 4.x. Either the protocol moved, or the session-bus the plugin
  hooks for chat-final relay isn't initialized when the plugin's
  startup hook fires.
- **Repros:** staging harness 45, openclaw 2026.5.12. Pair completes
  cleanly. Single-message chat times out after 60s. Agent log shows
  reply was generated.
- **Fix (candidate):** read
  `packages/openclaw-to-gbrain-host/src/session-capture.ts` (or
  wherever the `gateway:startup` hook lives) against the 5.12
  openclaw runtime — the session-service registration shape likely
  needs to follow the new gateway lifecycle. Until that's done, the
  warm-chat path through `OpenClaw.chat/3` is broken. Brain-content
  reads via `GBrainCall.call/4` (list_pages, get_page, search) still
  work, so the brain-browser surfaces are usable.
- **Legibility:** ⚠️ — `:final_response_timeout` correctly tells
  the operator the WS never closed the round-trip, but doesn't
  distinguish "agent never spoke" from "agent spoke but the relay
  didn't fire." A surface that tags `last_agent_log_at` vs
  `last_relay_at` would let the UI explain the difference.

---

### PGLite WASM init failure inside a harness's gbrain

- **Layer:** runtime / gbrain
- **Evidence:** every `gbrain <cmd>` that needs the DB returns
  `exit 1` with `PGLite failed to initialize its WASM runtime`;
  `gbrain doctor` still passes (filesystem checks only when DB
  unreachable); the on-disk `/data/.gbrain/brain.pglite/` directory
  looks healthy (Postgres data layout with `PG_VERSION`, `base/`,
  etc.).
- **Cause:** upstream gbrain (observed at version `0.35.0.0` on
  Debian 13 / Node 22) — the error message points at the macOS
  WASM bug but we're on Linux, so the trigger is different. May be
  collateral damage from the earlier `[ai.gateway] recipe "google"
  declares an embedding touchpoint without max_batch_tokens` config
  validation error that aborts startup before PGLite finishes
  initializing.
- **Fix (operator):** reprovision the harness from the workspace
  Settings page — the Postgres data dir gets re-created with a
  current gbrain CLI invocation. No mothership-side code change.
- **Fix (upstream):** track the missing `max_batch_tokens` field in
  the embedded `google` recipe + the WASM init path that fails
  ungracefully after a config validation abort. Mothership's job is
  to surface the failure (now done) — fixing PGLite is a gbrain
  upstream PR.
- **Legibility:** ⚠️ — the user-visible symptom is opaque ("Couldn't
  reach this brain") but Sentry captures the full stderr now. To
  reproduce locally: `HARNESS=N mix gbrain.harness.exec gbrain stats`.

---

## Tooling / external deps

### `flyctl` SSH "tunnel unavailable" on flaky networks

- **Layer:** network / tooling
- **Evidence:** `mix gbrain.harness.ssh HARNESS=N` hangs or returns
  "tunnel unavailable"; `flyctl ssh` from the same shell does the
  same.
- **Cause:** raw UDP WireGuard blocked on the network. Mix tasks
  enable the WS fallback via `flyctl!/2 tunnel: true`.
- **Fix:** prefer `mix gbrain.harness.*` over bare `flyctl` (the
  fallback is already wired).
- **Legibility:** ✅ — mix tasks abstract this; documented in
  CLAUDE.md.

### Per-target Fly token cross-contamination

- **Layer:** tooling
- **Evidence:** `./gb production fly status` returns staging-app
  data, or vice versa.
- **Cause:** an inherited bare `FLY_ACCESS_TOKEN` from a parent
  shell beat the namespaced one.
- **Fix:** `./gb` already prefers the namespaced var;
  `unset FLY_ACCESS_TOKEN` in the parent shell if it leaked one.
- **Legibility:** ✅ — `./gb` solves it; documented in CLAUDE.md.

---

## Categories we expect to fill in

These are categories with ❌ legibility today *because we haven't
hit and catalogued the failures yet*. When you hit one, write the
entry.

- **Volume failures** — corruption, full disk, snapshot/restore
  mismatches, volume-attached-to-wrong-machine after a recreate.
- **OOM in supervisord / openclaw gateway** — process killed by
  the kernel; how does the next probe see it?
- **Pairing token rotation** — what happens when the token in our
  DB no longer matches what the gateway expects.
- **Image-publish race** — two `mix gbrain.runtime.publish` runs
  against the same SHA at the same time.
- **Stripe subscription drift** — subscription canceled in the
  Stripe dashboard, brain still entitled (or vice versa).
- **Multi-tenant noisy neighbor** — one brain saturating shared
  mothership resources (DB pool, activity bus throughput).
- **Database migration surprises** — a column got renamed but a
  long-running streaming process is still using the old struct
  shape.

---

## Where this is heading

The pattern across ❌ entries is the same: the failure exists in
reality, but no abstraction *names* it on the mothership side. Two
changes would convert most ❌ entries to ✅:

1. **`%BrainSnapshot{}`** — one struct returned by
   `Brains.diagnose(brain)` that surfaces every axis:
   `desired_state`, `compute_state`, `agent_state`,
   `pairing_state`, `image_currency`, `last_n_transitions`,
   `last_n_adapter_calls`. `mix gbrain.harness.info`, the admin UI,
   and an AI-agent debug session all read from the same struct.

2. **`%BrainFailure{}`** — typed errors carrying evidence forward
   instead of `{:error, atom}`. `stage`, `kind`, and an `evidence`
   map (timestamps, urls, elapsed_ms, last-known-state). Errors
   are diagnostic documents, not opaque tuples.

The per-harness GenServer + reconciler is the *delivery mechanism*
for those types — the actor that produces snapshots and consumes
failures consistently. But the types are the abstraction. Get them
right first; the OTP scaffolding is a downstream concern.

### Phased rollout

The order below is "smallest useful chunk first." Each phase pays
back without the phases above it; each phase needs the phases
below it. **Nothing here is built yet** — this is the design plan,
not a status report.

**Phase 0 — Quarantine infrastructure, manual-only.**

The foundation. Useful on day one (operators can flip a brain
off-reconciler-once-it-exists, and it shows up consistently in the
UI even before that).

- `brain_quarantines` table + migration per the schema above.
- `BrainQuarantine` Ecto schema + changeset.
- Context functions: `Brains.quarantine/4`, `Brains.unquarantine/3`,
  `Brains.current_quarantine/1`, `Brains.quarantined?/1`.
- `Lifecycle.log_event` integration on insert + clear.
- Admin UI: badge on harness rows, quarantine/unquarantine actions
  (page-based confirmation per `docs/confirmation.md`), filter on
  the list page.
- Tests: schema constraint (partial unique index), context
  functions, admin LiveView happy paths.

Deliberately **not** in Phase 0: auto-classifier rules, reconciler
skip (no reconciler yet), email notifications.

**Phase 1 — Typed failures + diagnose.**

- `%BrainFailure{}` struct (`stage`, `kind`, `evidence` map).
- `MachineAdapter` and `OpenClaw` callers return `BrainFailure`
  instead of opaque tuples.
- `%BrainSnapshot{}` struct + `Brains.diagnose/1`.
- `mix gbrain.harness.info` reads from `Brains.diagnose/1`.
- Admin brain page reads from the same.

Pays back independent of Phase 2/3 — every error path becomes
self-documenting.

**Phase 2 — Per-harness GenServer.**

- One process per `harness_id`, registered via `Registry`.
- Owns the WS connection, activity bus pump, exec proxy.
- Serializes state mutations (kills the concurrent-action race
  class).
- Restart policy + supervision tree decisions belong in this
  phase's plan doc, not here.

**Phase 3 — Desired-state reconciler.**

- Tick that compares desired (DB + plan) to observed (adapter +
  claw, via `Brains.diagnose/1`).
- Idempotent step functions: `ensure_volume / ensure_machine /
  ensure_paired / ensure_runtime_image_current`.
- Skips brains with an active `brain_quarantines` row.

**Phase 4 — Auto-classifier rules + notifications.**

- One classifier at a time, each with: documented `reason` value,
  threshold, and a test that fires it under simulated conditions.
- Email to `:admin_emails` on quarantine event (one per row).
- New classifiers ship with a corresponding entry in this doc.

## Network

(mothership ↔ harness over 6PN in staging/prod, host loopback in dev.)

### Bogus `<machine-name>.<app>.flycast` DNS form

- **Layer:** adapter / network
- **Symptom:** Every mothership→harness HTTP call (L2 `/healthz` probe) gets `:nxdomain`. Harness UI shows `Unreachable` indefinitely. Pairing over WS may also fail depending on the path the WS client takes.
- **Evidence:** `:inet.gethostbyname(~c"gbrain-machine-N.gbrain-machines-staging.flycast", :inet6)` returns `{:error, :nxdomain}` from inside the mothership. `<app>.flycast` (without per-machine prefix) DOES resolve.
- **Cause:** Same as the brain side — adapter constructed per-machine flycast URLs as `<machine-name>.<app>.flycast`. Fly does not allocate that DNS form. See [docs/brain-failure-modes.md](brain-failure-modes.md) for the full write-up.
- **Fix (canonical):** Per the [Machines-as-facade refactor](architecture.md#per-tenant-fly-app), one Fly app per tenant — `<app>.flycast` resolves to the single machine in that app; no per-instance gymnastics needed at all.
- **Legibility:** ⚠️ — silent for days because the symptom (`:unreachable`) looked like a generic network failure. A deploy-time smoke that does a real DNS lookup against the first tenant's flycast hostname would have caught it on day one.

### Per-machine app routing for legacy tenants

- **Layer:** adapter
- **Symptom:** After a Fly adapter rewrite, a subset of harnesses go silently unreachable. UI shows `:unreachable`; the workload itself is fine.
- **Evidence:** `machine_fly_details.app_name` points at an older app-naming convention than the one the current adapter constructs URLs for. `fly apps list` confirms the legacy apps still exist with their machines running.
- **Cause:** Adapter naming/routing convention changed in code without (a) a migration to move existing tenants to the new convention or (b) dual-shape support in the adapter.
- **Fix:** Wiped legacy rows on staging (production never carried any) as part of the Machines-as-facade refactor; new convention is one Fly app per tenant (`gbrain-app-<machines.id>`) going forward.
- **Legibility:** ❌ — invisible until a user opened the workspace and noticed `Unreachable` pills. Worth a periodic reconciliation: every `harness_entitlements` row with a `subscription_id` should have a machine the mothership can reach. Alert if not.

## Related

- [`docs/runbooks/harness-runtime-invariants.md`](runbooks/harness-runtime-invariants.md)
  — image-side invariants + their symptom→cause table
- [`docs/harness-debug.md`](harness-debug.md) — per-harness debug
  tooling (info / ask / exec / tail)
- [`docs/architecture.md`](architecture.md) — adapter pattern,
  lifecycle states
- `lib/gbrain/harnesses/lifecycle.ex` — single-writer for
  `Machine.status` (the column most ❌ entries are bottlenecked on)
- `lib/gbrain/open_claw/pairing.ex` — the pairing state machine
