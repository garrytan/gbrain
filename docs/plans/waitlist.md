# Plan: waitlist + composable per-target gates

**Status:** scoping, 2026-05-03. Discussed with Brad; the
gate-framework + waitlist-as-first-gate shape below is what we
agreed to.

## What we're building

Two things, in one plan, because one is the foundation for the other:

1. **A composable per-target "gates" framework.** Each deploy target
   (`dev`, `staging`, `production`) declares a list of active gates
   in a `manifest.exs` file. Gates are Plugs that run in a uniform
   pipeline; the list can be empty (no-op) or contain one or more
   gates that filter / shape / deny incoming requests. Same plumbing
   on every target — only the manifest differs.

2. **The waitlist gate** — the first concrete gate, used to keep the
   site closed while we ramp. Signed-in-but-unapproved users land on
   a `/waitlist/status` page; everyone else gets bounced to the
   waitlist landing at `/`. Ministry approves entries when we're ready.

The waitlist also outlives the launch event: when we hit provisioning
capacity post-launch, we'll wire a capacity-throttle flavor into the
same `waitlist_entries` table. That's not built in this plan, but the
schema accommodates it.

## Why a framework, not a one-off flag

We need this exact ability ("flip a thing on for staging only, test
it, then flip it off, then turn it on for production") for at least
the waitlist today, and almost certainly for other gates later
(maintenance mode, read-only mode, WireGuard-only-on-staging,
beta-only-mode). A boolean `:waitlist_enabled` on each target dies
the moment the second gate ships. The cost of generalizing now is
~30 lines of plumbing; the cost of not generalizing is rewriting
those callsites for every gate.

The launch sequence becomes a series of one-line manifest diffs
that read like a changelog:

```
PR: feat(gates): waitlist gate + framework  (manifests still empty)
PR: chore(target): turn waitlist on for staging
PR: chore(target): turn waitlist off for staging
PR: chore(target): launch posture — waitlist on production
PR: chore(target): open the door — waitlist off production
```

`git log -- targets/production/manifest.exs` becomes the launch
narrative.

## What's designed upfront

These are the parts where we already know the shape and refactoring
later is expensive. We get them right now.

### Per-target manifest

Each deploy target gets a `manifest.exs` alongside its existing
encrypted credentials:

```
targets/
├── staging/
│   ├── credentials.yml.enc
│   ├── credentials.key       # gitignored
│   └── manifest.exs          # NEW — non-secret, committed
└── production/
    ├── credentials.yml.enc
    ├── credentials.key
    └── manifest.exs          # NEW
```

Format is plain Elixir, not YAML — atoms stay atoms, syntax errors
fail the build, no parser dep:

```elixir
# targets/production/manifest.exs
%{
  gates: [:waitlist]
}
```

```elixir
# targets/staging/manifest.exs (after we've finished testing)
%{
  gates: []
}
```

**Dev has no manifest file.** Defaults to `gates: []`. To test a
gate locally, override at boot:

```bash
GBRAIN_GATES=waitlist mix gbrain.server
```

The manifest is **not secret**. It's the public posture of the
site, and it should be diffable in a PR. Anything secret already
lives in the encrypted credentials file.

### `GBrain.Target.Manifest` — load + validate

Loaded in `config/runtime.exs`:

```elixir
target = System.get_env("GBRAIN_TARGET", "dev") |> String.to_atom()
config :gbrain, :target, target
config :gbrain, :gates, GBrain.Target.Manifest.load!(target)
```

`Manifest.load!/1`:

- Reads `targets/<target>/manifest.exs` if it exists; otherwise `[]`.
- Honors `GBRAIN_GATES` env var (comma-separated atoms) for local
  override, regardless of target.
- **Validates the gate list against the registry.** A typo
  (`gates: [:waitlst]`) raises at boot, not silently in production.
  This is the entire reason we don't load YAML.

Validation surface area is small and worth paying for: the failure
mode it prevents is "production deployed with the gate disabled
because of a typo nobody caught."

### The Gates framework

One Plug, always mounted, runs the active gates in order. When the
list is empty, it iterates zero items and returns the conn
untouched — same code path on every target.

```elixir
defmodule GBrainWeb.Plugs.Gates do
  @moduledoc """
  Runs the active gates for the current target. Always mounted in
  the :browser pipeline. Behaviour is data-driven by
  Application.get_env(:gbrain, :gates).
  """

  def init(opts), do: Keyword.fetch!(opts, :phase)

  def call(conn, phase) do
    GBrain.Target.gates()
    |> Enum.filter(&(gate_module(&1).phase() == phase))
    |> Enum.reduce_while(conn, fn gate, conn ->
      conn = gate_module(gate).call(conn, [])
      if conn.halted, do: {:halt, conn}, else: {:cont, conn}
    end)
  end

  defp gate_module(:waitlist), do: GBrainWeb.Gates.Waitlist
  # add gates here as they ship
end
```

**Each gate is just a Plug.** No custom behaviour beyond the Plug
contract. A gate may also expose helpers consumed by contexts
(e.g., `GBrainWeb.Gates.Waitlist.allow_provision?/1` consumed by
`Harnesses.create/2` for defense in depth) — that's gate-specific,
not framework-mandated.

A gate declares its **phase** so the runner knows where in the
pipeline to invoke it:

- `:network` — runs **before** `:fetch_session`. For gates that
  decide based on connection-level facts (IP, headers, TLS).
  No session, no `current_user`. Hostile responses (drop/404).
- `:identity` — runs **after** `:fetch_session` and
  `:fetch_current_user`. For gates that decide based on who's
  signed in. Helpful responses (redirect to a status page).

The waitlist gate is `:identity`. The future WireGuard-only gate
would be `:network`. Pipeline placement:

```elixir
pipeline :browser do
  plug :accepts, ["html"]
  plug GBrainWeb.Plugs.Gates, phase: :network    # always mounted
  plug :fetch_session
  plug :fetch_current_user
  plug GBrainWeb.Plugs.Gates, phase: :identity   # always mounted
  # ... rest of pipeline
end
```

Both calls are unconditional. No `if gates_active? do …` anywhere.
Adding a gate to a manifest is purely additive.

### LiveView socket-level enforcement

The `:browser` pipeline only runs on the dead-render HTTP request.
LiveView's WebSocket is a separate connection. A gate that only
ran on the HTTP plug would be bypassed by an attacker who connected
the LV socket directly with a stolen session token.

So the gate runner also runs in the LiveView socket's `connect/3`:

```elixir
defmodule GBrainWeb.UserSocket do
  def connect(params, socket, connect_info) do
    socket = assign_session_user(socket, params)

    case GBrainWeb.Gates.evaluate_for_socket(socket, connect_info) do
      :allow -> {:ok, socket}
      :deny  -> :error
    end
  end
end
```

Each `:identity` gate exposes a `socket_evaluate/2` callback that
returns `:allow | :deny`. No redirect (sockets can't redirect);
the connection just refuses. The dead-render gate already redirected
the user appropriately, so the only way to hit this path is a
direct socket attack.

`:network` gates also evaluate at socket connect, since the
underlying Phoenix Socket transport carries `peer_data` in
`connect_info`.

### `waitlist_entries` table

One row per signed-in user, period. Anonymous email capture is **not**
in scope — pre-launch signup requires Google OAuth (verified email
day one, no double-opt-in, no marketing-list-to-account merge logic
later, and the product needs Google OAuth to use anyway).

```elixir
create table(:waitlist_entries) do
  add :user_id,        references(:users), null: false
  add :status,         :string, null: false, default: "pending"
  add :source,         :string, null: false  # "post_signin" | "provision_throttle"
  add :approved_at,    :utc_datetime
  add :approved_by_id, references(:users)
  add :notified_at,    :utc_datetime         # when we emailed "you're in"
  add :notes,          :text                 # admin scratch
  timestamps()
end

create unique_index(:waitlist_entries, [:user_id])
create index(:waitlist_entries, [:status])
```

Statuses: `:pending`, `:approved`, `:declined`. Phase 1 only writes
`:pending` (on sign-in) and `:approved` (admin action). `:declined`
exists for shape but isn't wired into any UI yet — admins who want
to drop someone for now can leave a note.

Sources: phase 1 only writes `:post_signin`. `:provision_throttle`
is reserved for the post-launch capacity case so the schema doesn't
need a migration when we wire it.

**No `email` column.** `users.email` is the source of truth; joining
is cheap and avoids the "two sources of truth diverged" failure mode.

### The Waitlist gate

`GBrainWeb.Gates.Waitlist` is a Plug + a few helpers.

**Allowlist** — paths that survive when the gate is active. Anything
not on this list returns the gated response. Adding a public route
requires editing this list, which is the whole point.

```elixir
@public_exact ~w(
  /
  /waitlist/status
  /healthz
  /privacy
  /terms
  /robots.txt
)

@public_prefixes ~w(
  /auth/         # Google OAuth flow
  /session/      # sign out
  /assets/       # static
  /images/
  /favicon
  /webhooks/     # Stripe webhooks are signature-verified
)
```

Marketing pages (`/abilities/<id>`) are **gated**. Less attack
surface; the waitlist landing teasers the hero abilities inline.
Lift if marketing tells us they need the full browser open.

Ministry routes (`/ministry/*`) are **not** in the gate's allowlist —
they're handled by the existing ministry plug, which independently
enforces the email allowlist. The two plugs run in sequence; both
must pass.

**Logic:**

```elixir
def call(conn, _) do
  cond do
    allowlisted?(conn) -> conn
    admin?(conn)       -> conn   # admin allowlist bypasses
    approved?(conn)    -> conn
    authenticated?(conn) -> redirect(conn, to: "/waitlist/status")
    true               -> redirect(conn, to: "/")
  end
  |> halt_if_redirected()
end
```

**Same response for "not authorized" regardless of resource.** A
signed-in-but-pending user hitting `/workspace/orgs/123` and
`/workspace/orgs/999` get the **same** redirect. No resource-existence
signal. No probing.

**Defense in depth at the data layer.** `Harnesses.create/2`,
`Harnesses.enqueue_provision/1`, and any other "bring a brain into
existence" function refuses if `:waitlist` is active and the acting
user isn't approved:

```elixir
def create(org, attrs, acting_user) do
  if GBrain.Target.gate?(:waitlist) and not Waitlist.approved?(acting_user) do
    {:error, :waitlist_pending}
  else
    # ... actual create
  end
end
```

Even if the HTTP gate is bypassed by some bug we haven't thought
of, no brain gets created. The gate is the front door; the data
layer is the safe.

### Hard gate — the threat model

Adversarial actors will try to bypass the gate. Two classes of
defense:

**Make the bypass surface small.**

- Allowlist not denylist (every public path is explicit and reviewed).
- Same response for every gated resource (no probing for what exists).
- LiveView socket runs the gate at `connect/3` (no socket-only bypass).
- No source maps in production. No `phoenix_live_dashboard` exposed.
- `robots.txt` lists nothing useful. No `sitemap.xml` while gated.

**Make probes expensive and visible.**

- Every gate denial emits `[:gbrain, :gate, :denied]` telemetry with
  `{path, ip, user_id_or_nil, gate}`. Phase 1 logs only; alerting
  comes when we see a real pattern.
- Public surface (`/`, `/auth/google/*`, `/waitlist/status`) is
  rate-limited per IP via a token bucket. Killed brute scraping
  and form DoS.
- Failed Google OAuth attempts are logged with IP for after-the-fact
  analysis.

**The allowlist is itself the threat model** — every entry is a
route an attacker can hit unauthenticated. Each entry should be
defensible:

- `/` — waitlist landing. Static-ish render, no API behind it
  beyond "sign in with Google."
- `/waitlist/status` — only renders for the signed-in user; shows
  their status and nothing else.
- `/auth/google/*` — Google's hardened OAuth, not ours.
- `/healthz` — returns `200 ok`, nothing else.
- `/webhooks/*` — Stripe-signed (and similar). Irrelevant pre-launch
  since no one's paying, but harmless to leave open.
- `/privacy`, `/terms`, `/robots.txt` — static.
- `/assets/*`, `/images/*`, `/favicon*` — static.

Nothing in the allowlist exposes our data plane.

**Ministry bypass is the highest-value target during pre-launch.**
Anyone who compromises a Google account on `:admin_emails` is in.
Mitigation: add to the launch checklist a confirmation that **2FA
is enabled on every Google account in `:admin_emails`** before
production goes live with `gates: [:waitlist]`. Not enforced in
code (we can't query Google for 2FA state) but documented and
checked.

### Router-introspection CI test

A test enumerates every route in `GBrainWeb.Router` and, with
`:waitlist` gate active, asserts each route either:
- Matches the allowlist, OR
- Returns a redirect to `/waitlist/status` or `/` when hit by an
  unapproved user.

```elixir
test "every router path is gated or explicitly allowed" do
  Application.put_env(:gbrain, :gates, [:waitlist])

  for {method, path, _opts} <- enumerable_routes() do
    conn = build_conn(method, path) |> put_session_user(unapproved_user())
    response = call(conn)

    assert allowlisted?(path) or redirected_to_gate?(response),
      """
      #{method} #{path} is reachable without waitlist approval.
      Either add it to the gate's allowlist (with justification),
      or confirm it's behind authentication.
      """
  end
end
```

This catches "someone added `/workspace/new-cool-thing` and forgot
to think about whether it's gated" at PR review time, not in
production. The error message names the route and tells the
developer what to do.

Ratcheted in CI as a hard gate (failing build), same tier as
`mix compile --warnings-as-errors`.

### Approval flow

Admin opens `/ministry/waitlist`, sees a paginated list of entries
(default sort: oldest pending first). For each entry: email, name,
sign-in date, status, action button.

Approving sets `status = :approved`, `approved_at = now()`,
`approved_by_id = admin_user.id`, and enqueues an Oban job
(`Workers.NotifyWaitlistApproved`) that emails the user:

> Subject: You're in — gbrain is ready for you
>
> Hi $name,
>
> You're approved. Sign in at https://gbrain.io/ and you'll be
> able to set up your first brain.
>
> — The gbrain team

The email is a `.eex` template under `priv/email_templates/`,
same convention as the civic-sources brief delivery, so non-engineers
can iterate the copy without a deploy.

Approved users on next sign-in see the regular workspace. No
magic link, no token redemption — Google OAuth is the auth, the
approval just removes the gate.

`notified_at` records when the email actually went out (post-Oban
success), so retries are safe and the ministry UI can show "approved
2026-05-12, notified 2026-05-12 14:33."

## What we write concretely first, lift later

These are the parts where the right shape isn't obvious yet. Resist
abstraction until two real cases inform it.

- **Pre-launch landing page copy + visuals.** Bespoke design.
  Don't try to make it reusable with the post-launch landing — the
  audience (anonymous visitors who haven't decided yet) and the goal
  (one CTA: sign in with Google) are completely different from
  marketing-mode landing.
- **Position-in-line counter.** Cute but optional. If we show one,
  it's a literal `Repo.aggregate(...)` count, not a cached gauge.
  Skip if it adds friction to the design.
- **`/waitlist/status` page itself.** Bespoke. Shows "you're on
  the list, we'll be in touch" and nothing else useful. No
  configuration, no preview of the workspace.
- **Ministry approve UI.** Plain Phoenix LiveView at `/ministry/waitlist`,
  bulk-approve via checkbox + button. No filters beyond a simple
  search-by-email. We'll add filters when the list grows past
  what fits in one screen.
- **Email template iteration.** One `.eex` file. Iterate copy in
  PRs. No A/B testing scaffolding.
- **Decline workflow.** Schema accepts `:declined`; no UI for it
  in v1. Admins who want to refuse someone leave a note and ignore
  the row. Wire UI when we actually need to decline at scale.
- **Manifest validator.** Smallest version: assert `gates` key is
  a list of atoms drawn from the registered gates. No JSON Schema,
  no DSL. Lift if we ever have a manifest with shape beyond
  `%{gates: [...]}`.

## What we explicitly don't build

- **A second gate.** WireGuard-only-on-staging is the canonical
  example we used to validate the framework's composability. We're
  confident the design supports it. We're not building it. When we
  actually need it (probably "expose staging-only features without
  exposing them to the public internet"), it becomes a `:network`-phase
  Plug with its own tiny allowlist, a one-line manifest edit on
  staging, and that's it.
- **Capacity-throttle waitlist mode.** The post-launch case where
  hitting "+ New brain" while at cap puts you on the waitlist. The
  schema accommodates it (`source: :provision_throttle`). The gate
  doesn't. We'll wire it when we have real launch numbers and
  capacity caps to enforce — both unknown today.
- **Anonymous email capture form.** Pre-launch signup is Google OAuth
  only. See "What's designed upfront → waitlist_entries table" for
  the rationale.
- **Magic-link approval.** Approval just removes the gate. Users
  re-enter via Google OAuth.
- **Self-service "where am I in line" beyond a simple counter.**
  No queue progress predictions, no estimated time, no notifications
  before approval beyond the "you're in" email.
- **Per-target feature flags beyond gates.** Gates are coarse —
  whole-site or whole-pipeline behavior. Per-feature flags are a
  different concept (LaunchDarkly, GrowthBook, our own) and not in
  scope for this plan.

## Open questions

The few things still genuinely unknown that we'll resolve as we go,
not before writing code:

- **Reapply if declined.** v1 has no decline UI, so no reapply
  flow. If we add decline, do declined users see a different status
  page ("we can't bring you on right now") and is there an appeal
  path? Defer until decline matters.
- **Approval batching.** Admin probably wants to approve in batches
  ("everyone who signed up before Friday"). v1 has bulk-checkbox-approve.
  If admin wants to approve by date range or signup batch, lift then.
- **Visibility of team approvals.** When admin A approves someone,
  does admin B see who did it? `approved_by_id` is recorded; the
  admin UI just needs to surface it. v1 surfaces it inline; if it
  gets noisy we hide behind a hover.
- **Waitlist for orgs vs users.** When we move to capacity-throttle
  post-launch, an org-level entitlement might make more sense than
  per-user (one "this org can provision" approval, members
  inherit). Punt — wire when capacity-throttle ships.
- **Gate denial telemetry → alerting.** Phase 1 logs only. When do
  we promote to alerts? Probably after we see one real probe attempt
  and decide what threshold matters. Don't pre-build alerting.

## Milestones

Each milestone is independently shippable and ends at a state
someone can poke at.

### M1 — Manifest + gates framework, no-op everywhere

End state: every target has a `manifest.exs` (or no file = empty
list), the `Gates` plug is mounted in both `:network` and `:identity`
phases, dev / staging / production all behave identically because
the gate list is empty everywhere.

- `targets/staging/manifest.exs` and `targets/production/manifest.exs`
  with `%{gates: []}`.
- `GBrain.Target` module: `current/0`, `gates/0`, `gate?/1`.
- `GBrain.Target.Manifest.load!/1` with validation against an empty
  registry (validates the `gates:` key shape; no gates registered
  yet).
- `GBrainWeb.Plugs.Gates` mounted in `:browser` pipeline at both
  phases.
- Gate-runner tests: empty list = no-op (conn passes through unchanged).
- `mix gbrain.target.gates` mix task that prints the active gates
  for the current target — first piece of the visibility tooling.

This ships even though it does nothing visible. The plumbing is in
place; the next milestone just adds the first gate to it. Crucially,
the no-op runner is exercised on every dev/staging/prod request from
M1 forward, so we trust it by the time M2 puts the waitlist on it.

### M2 — Waitlist gate (data layer + enforcement)

End state: with `GBRAIN_GATES=waitlist` set locally, signed-in users
land on `/waitlist/status` and can't reach the workspace. Anonymous
users hitting `/workspace/...` bounce to `/`.

- `waitlist_entries` table + migration.
- `GBrainWeb.Gates.Waitlist` Plug with allowlist + `:identity` phase.
- `GBrainWeb.UserSocket` runs the gate at `connect/3`.
- `Waitlist` context: `approved?/1`, `entry_for/1`, `create_entry/2`.
- OAuth callback creates a `:pending` `:post_signin` entry on first
  sign-in.
- `WaitlistController` + LiveView for `/waitlist/status`.
- Defense in depth: `Harnesses.create/2` and `Harnesses.enqueue_provision/1`
  refuse when gate is active and user isn't approved.
- Tests for each layer (plug, socket, data layer) independently.
- Telemetry events for gate denials (logged, not alerted).

### M3 — Pre-launch landing at `/`

End state: when `:waitlist` is active, `/` renders the bespoke
waitlist landing (one CTA: sign in with Google). When inactive, `/`
renders today's marketing landing. Same route, different render
based on `Target.gate?(:waitlist)`.

- New LiveView / controller for the waitlist landing.
- Visual polish — this page is the only thing 90% of pre-launch
  visitors see. It's the product face for weeks. Spend time on it.
- 2-3 hero ability teasers inline (so visitors get a sense of what
  they're waiting for without opening the full marketing browser).
- Mobile-first, accessible (real labels, focus rings, no JS-only
  interactions per the workspace UI rules).

### M4 — Ministry approve UI at `/ministry/waitlist`

End state: brad@overton.xyz signs into staging, sees the list of
pending entries, can approve one or many.

- LiveView at `/ministry/waitlist` with paginated list.
- Default sort: oldest pending first.
- Search by email (simple `ILIKE`).
- Per-row "Approve" button + bulk-checkbox + "Approve selected".
- Approving updates the row and enqueues `Workers.NotifyWaitlistApproved`.
- Shows `approved_at` and `approved_by` for already-approved rows.

### M5 — Approval notification email

End state: when admin approves an entry on staging, the user gets
an email within ~30s saying "you're in, sign in to get started."

- `Workers.NotifyWaitlistApproved` Oban worker.
- `priv/email_templates/waitlist_approved.eex` template.
- Email delivery via existing pipeline (Swoosh + whatever's wired).
- `notified_at` updated on send success; retries safe via Oban
  uniqueness.
- One end-to-end test: approve a fixture user, assert the email
  was queued, render the template, assert content includes their
  name + sign-in URL.

### M6 — Router-introspection CI test as a hard gate

End state: a CI test enumerates every route in `GBrainWeb.Router`
and fails the build if any route reachable by an unapproved user
isn't either explicitly allowlisted or behind authentication.

- Test in `test/gbrain_web/gates/waitlist_coverage_test.exs`.
- Walks routes via `Phoenix.Router.routes/1`.
- For each route, calls it with an unapproved user session and
  asserts a redirect or a non-200 response.
- Failure message names the offending route + tells the developer
  what action to take.
- Wired into CI as a hard gate (same tier as `mix test`).

This is the safety net for the rest of the project's life. Routes
get added; the test catches anything new that escapes the gate.

### M7 — Staging dry run

End state: staging deployed with `gates: [:waitlist]`, the team
walks through the full flow (sign in → status page → admin approval →
notification email → re-sign-in → workspace) and files anything
broken or rough.

- `targets/staging/manifest.exs` set to `%{gates: [:waitlist]}`.
- Deploy to staging.
- Manual walkthrough by Brad + Jamison + Jamie if available.
- File issues; fix in M7.5; re-walk.
- Staging deploys back to `gates: []` once we're confident — staging
  is for dev work, not for sitting in waitlist mode.

### M8 — Production launch posture

End state: production deployed with `gates: [:waitlist]`, the `/`
page is the waitlist landing, the team is comfortable with the
ministry dashboard, the notification email lands.

- Confirm `:admin_emails` Google accounts have 2FA enabled
  (launch-checklist item).
- `targets/production/manifest.exs` set to `%{gates: [:waitlist]}`.
- Deploy to production.
- Smoke-test: sign in with a non-admin account, confirm it's
  blocked. Approve via admin, confirm email arrives, confirm
  approved user can reach workspace.
- Announce.

### After launch — opening the door

When we're ready, drop `:waitlist` from the production manifest
(`%{gates: []}`) and deploy. Every existing `waitlist_entries` row
stays in `:approved` state; the table doesn't get torn down. If we
later wire capacity-throttle, we re-enable a different mode of the
same gate (different `source` enum, different decision logic), and
the data is already there.

The gate framework stays. The next gate it hosts is whatever needs
hosting next.
