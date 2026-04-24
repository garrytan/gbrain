# GStack — Managed Hosting for GBrain

A Phoenix LiveView app that lets workgroups run [gbrain](https://github.com/garrytan/gbrain) as a managed service — one shared OpenClaw-powered brain per team for reasoning through shared problems. Sign up, create a team, pick a plan, invite members. No terminal required.

**Core thesis:** gbrain (and tools like it — OpenClaw, etc.) are powerful but require a terminal and deep knowledge of what's even possible. We remove the terminal AND teach teams what they can do with one of these. DIY gbrain is free — the business is packaging powerful agent tech so an organization can use it together without each member setting it up.

**First use cases we're designing around:** editorial research on SF government meetings (for Garry's List), and planning/zoning alerts for Silicon Valley real estate developers. Both are "agent crawls public sources on a schedule, writes markdown notes, surfaces what matters to the team." See [docs/plans/group-think-pivot.md](docs/plans/group-think-pivot.md) for the pivot notes; personal-brain use cases (Gmail/Calendar ingestion, people-notes) are parked but not removed.

## The signup flow (read before touching onboarding)

```
Landing
  ↓
Sign up — email/password or Google OAuth (just for auth, not for ingestion)
  ↓
Create a team — name, slug
  ↓
Pick a plan — (plans live in priv/brains/*; frontmatter carries price + machine size)
  ↓
Stripe Checkout — team is the customer
  ↓  (webhook: checkout.session.completed)
Provision the Fly Machine + Volume for the team's brain
  ↓
Invite members + configure what the agent should watch (triggers, sources)
  ↓
"You're live" — brain is running, work log starts accumulating
```

**Rules that follow from this order:**

- **A team owns a brain, not a user.** Every tenant belongs to a `team`; users are members of teams. Billing attaches to the team. Membership changes don't destroy the brain.
- **No brain exists before payment.** We do not provision a Fly Machine until the Stripe webhook confirms the subscription. Pre-payment state lives on the team row (created, but unprovisioned). The brain (tenant) comes online at `checkout.session.completed`.
- **Sign up is light.** Email/password or plain Google OAuth for auth. No channel OAuth at signup — that was the personal-brain pattern and we've parked it. Members can connect integrations after provisioning if a specific ability needs them.
- **Member invites survive provisioning.** Adding/removing a team member updates the team's member list, not the tenant. The brain itself doesn't care how many people are on the team.

## Product principles (read these before building anything user-facing)

### 1. Non-CLI first
The target user never opens a terminal. Every feature the CLI exposes must have a web equivalent. Tenants run `openclaw gateway run` (warm chat + autopilot loops) as a daemon; the Phoenix UI drives everything else by `exec`ing into the container via `MachineAdapter.exec/2`. `gbrain serve` (stdio MCP) is a power-user feature, not the critical path.

### 2. Teach what's possible — don't just configure
Most teams have no idea what a shared brain can actually do for them. We tell them. Every ability is paired with **concrete, tangible outcomes** they can try immediately. Example: after picking "Watch SF government meetings," surface "your brain is now tracking agendas for City Hall, Planning Commission, and Board of Supervisors — here's what it noticed this week." The reveal — showing them something they didn't know was possible — is the "wow" moment that makes the product stick.

### 3. Abilities, not settings
The centerpiece of the UI is **abilities** (pre-built, one-click unlocks with clear outcomes), not a channel-connection grid. "Watch a set of government meetings," "Monitor these town planning pages," "Summarize this week's activity for the team" — each is a packaged experience with a clear before/after. Abilities configure the gbrain skills/reflexes and any cron triggers automatically.

Both **abilities** and **brains** (the thing a user pays for) live on disk as folders, not database rows — see [Catalog layout](#catalog-layout) below. A folder is a unit of inventory: structured specs in frontmatter, prose in markdown, and any other artifacts (Dockerfiles, example configs, icons) as siblings. Git-first: one PR adds an ability or a new brain tier, and the product shows it.

### 4. Agent-driven setup where possible, point-and-click elsewhere
If an agent can walk a team member through configuring a watched source (pick which town's agendas to track, which keywords matter), it should. The only manual steps should be the ones an agent literally can't do for the user (OAuth consent, paste-this-API-key). Minimize clicks — every extra step is a dropoff.

### 5. Polish is the product
Anything that looks like a developer built it is a failure mode. The competition is free DIY gbrain. The gap — and the entire reason to pay — is measured in UX quality. Generic SaaS aesthetics, technical language leaking into the UI (`status: ready_for_onboarding`, `machine_id`, `slug`), or janky flows fail the premise.

## Catalog layout

Abilities and brains are folder-based content, loaded at compile time. Same pattern for both: a single `.md` with YAML frontmatter for structured fields plus markdown prose, and sibling files for anything that isn't data.

```
priv/
├── abilities/
│   └── <ability-id>/
│       └── ability.md         # frontmatter (title, channels, ornament) + SEO body
└── brains/
    └── <brain-id>/
        ├── brain.md           # frontmatter (price, machine size, description) + marketing body
        ├── Dockerfile         # the gbrain+openclaw+supervisord image for this tier
        └── supervisord.conf   # other per-tier artifacts as needed
```

- The folder name is the id is the URL slug. One string ties filesystem, URL, and data together.
- Structured data always goes in frontmatter. Prose, explanations, and anything a human writes for humans goes in the markdown body.
- Adding an ability or a new brain tier is a PR that drops a folder in. No migrations, no admin UI, no database writes.
- `GStack.Abilities` (and the upcoming `GStack.Brains`) compile the catalog into the binary via `@external_resource` — edits recompile the module automatically.

## Docs

- **[PLAN.md](PLAN.md)** — Full build plan, architecture decisions, phase order
- **[docs/testing.md](docs/testing.md)** — Test strategy, contracts, when to write tests
- **[docs/git.md](docs/git.md)** — Commit hygiene, Conventional Commits format, amend/revert policy
- **[docs/architecture.md](docs/architecture.md)** — System design, modules, data flow
- **[docs/http.md](docs/http.md)** — URL slugs, resource naming, folder-name = id = slug pattern
- **[docs/fly.md](docs/fly.md)** — Fly.io deploy flow, regions, secrets, sizing rule
- **[docs/tenants/](docs/tenants/)** — Everything about tenants: data model + state machine ([README](docs/tenants/README.md)), upgrade machinery + volume safety ([upgrades.md](docs/tenants/upgrades.md)), multi-region target shape ([topology.md](docs/tenants/topology.md)), pages + git substrate + sharing ([pages.md](docs/tenants/pages.md)). Read the one you need for the task at hand.
- **[docs/plans/](docs/plans/)** — Per-project scoping docs. One file per initiative, each describing what we're building, prerequisites, milestone breakdown with tests, open questions. Start here before building anything non-trivial — add a plan, get alignment, then execute.

## Quick start

```bash
mix setup
mix phx.server
```

## Code rules

These rules exist because they prevent real bugs. Each one is non-negotiable.

### Every feature needs tests — no exceptions

Write a failing test first, then implement. Not optional. See [docs/testing.md](docs/testing.md).

If you're fixing a bug, write a test that reproduces it BEFORE writing the fix. Run the test, watch it fail, then fix the code, then watch it pass.

### Isolate logic into testable modules

Don't bury behavior in LiveView private functions. If it has logic worth getting right, it belongs in its own module with its own tests. LiveViews should be thin — they handle events, delegate to modules, and render.

**The pattern:** if you find yourself writing complex logic inside `defp` in a LiveView, stop. Extract it. Test it. Wire the LiveView to call it.

### Keep tests fast

Unit tests should run in under 2 seconds total. If a test needs external services or takes >1 second, tag it with `@tag :external` or `@tag :slow` and exclude from default runs. Run full suite in CI.

### Test the real path, not a mock of it

If the production path goes through a GenServer, the test should too. A unit test that passes on an isolated layer while the integration is broken is worse than no test.

Concretely:
- **Inject dependencies** so tests can substitute local processes for external services
- **Prove the bug exists before fixing it.** Write a failing test, THEN fix, THEN confirm pass
- **Don't test rendering alone** — render tests prove HTML structure but not behavior

### All state mutations go through GenServers

Never write directly to ETS or shared state from outside the owning GenServer. Route through the GenServer.

### Operations must be idempotent

Check if running before starting. Never destroy-then-create unconditionally.

### Keep it simple

Don't add infrastructure users have to install, configure, or manage. If a feature requires `sudo`, system packages, or manual setup steps, it's too complex. The app should work with `mix phx.server` and standard Fly deployment.

Don't add toggles for things that should just be on. Don't add config files for things that have sensible defaults.

### Git hygiene — one commit, one logical change

Every commit must be cleanly revertable: one feature, one fix, one refactor — never a mix. Use [Conventional Commits](https://www.conventionalcommits.org/) format (`type(scope): subject`). See [docs/git.md](docs/git.md).

### URL slugs use kebab-case

Everything that lands in a URL — folder names that become slugs, route segments, resource ids — uses `-`, not `_`. Folder name = id = URL slug: one string ties filesystem, primary key, and URL together. Elixir internals stay snake_case as usual. See [docs/http.md](docs/http.md).

### Migrations must be reversible — or explicitly marked irreversible

Every migration's `down/0` must either undo the `up/0` cleanly, or raise `Ecto.MigrationError` with a message starting `"irreversible: …"` explaining why. CI runs `mix migrations.check` — applies every migration, rolls them all back, and fails if a rollback crashes with anything other than a deliberate `Ecto.MigrationError`.

Default to reversible. The moment you reach for the irreversible escape hatch — typically dropping columns that hold data that can't be rebuilt — say so out loud in the `down/0`:

```elixir
def down do
  raise Ecto.MigrationError,
    message: "irreversible: dropped hermes_api_key and hermes_tenant_id, original tokens unrecoverable"
end
```

This matters because rollback is the escape hatch when a deploy goes wrong. A migration that *silently* can't be reversed (broken `down/0`, forgotten `down/0`) hides that failure mode until you're at 3am trying to undo a bad deploy. Better to fail the build and surface it before merge.

## Architecture boundaries

Module dependencies are enforced at compile time by the [`:boundary`](https://hex.pm/packages/boundary) library. `mix compile --warnings-as-errors` (a CI hard gate) fails the build if any module reaches across a boundary it isn't allowed to cross.

The layering:

```
GStackWeb  ──→  GStack  ──→  GStack.Infra
 (web)         (contexts)    (external systems)
```

Rules:

- **Web never touches Infra.** Controllers and LiveViews import from `GStack.*` contexts (`Tenants`, `Accounts`, `Billing`, …). They never call `GStack.Infra.MachineAdapter`, `GStack.Infra.GBrain`, etc. directly.
- **Infra never calls back into contexts.** `Infra.*` is leaf-level — it talks to Fly, Docker, Google, and returns plain data. If `Infra` code needs something from a context, it's a smell: the call probably belongs in the context, wrapping an Infra primitive.
- **Only `exports:` in a boundary declaration are reachable from outside.** Internal helper modules under `GStack.*` or `GStack.Infra.*` stay private by default. Adding a new public context module = add it to the `exports:` list in `lib/gstack.ex`.

### When you see a boundary warning

`forbidden reference to GStack.Infra.Foo` from a web module means: **don't widen the boundary — add a passthrough**. The pattern:

1. The web layer needed to do something (start a machine, ask the brain, …).
2. That operation belongs in a context — usually `Tenants`, because it acts on a tenant.
3. Add a thin function on `Tenants` that takes a `%Tenant{}` and calls the Infra adapter.
4. Update the caller to use `Tenants.the_new_function(tenant)`.

Example — `Tenants.start_machine/1`, `Tenants.stop_machine/1`, `Tenants.ask_brain/2` all exist for this reason: they wrap `MachineAdapter` / `GBrain` calls so LiveViews don't have to know those modules exist.

**Don't** "fix" a boundary warning by adding the Infra module to `exports:`. The warning is the rule working. Write the passthrough.

### The point

Agents (and humans) editing the web layer can't accidentally bypass tenant lifecycle invariants, audit logging, or rate limiting by calling an adapter directly. Every operation on tenant-owned infrastructure routes through a context function that can enforce those invariants in one place.

## Guardrails

This project is set up with a deliberate stack of guardrails — compile-time checks and CI jobs that catch real bugs before they ship. The philosophy: **hard gates only for things that would break prod or leak secrets; everything else is a non-blocking report**. Full config in [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

### Hard gates (blocking — failure = red build)

| Gate | What it catches | Where |
|------|-----------------|-------|
| `mix compile --warnings-as-errors` | Unused vars, undefined references, `:boundary` violations, deprecation warnings | [ci.yml](.github/workflows/ci.yml) `compile` job |
| `mix deps.get --check-locked` + `mix deps.unlock --check-unused` | `mix.lock` out of sync, orphaned entries in lockfile | `compile` job |
| `mix xref graph --format cycles --fail-above 3` | New module-level dependency cycles | `compile` job — ratcheted at 3 (structural Phoenix/Oban/Ecto patterns) |
| `mix test` (full suite, real Postgres) | Failing tests, coverage reports | `test` job |
| `.github/scripts/secret-scan.sh` | AWS/GitHub/Google/Slack/Stripe/OpenAI/Anthropic keys, private keys, JWTs — scans diff on PRs, full tree on push to `main` | `secret-scan` job |
| `mix migrations.check` | Migrations with broken `down/0` — see ["Migrations must be reversible"](#migrations-must-be-reversible--or-explicitly-marked-irreversible) above | `migrations` job |

### Autofix tier (never blocks)

| Check | Behavior |
|-------|----------|
| `mix format` | Bot pushes `chore(autofix): mix format` commit back to the PR branch if formatting drifts. Only runs on in-repo PRs (not forks — token can't push). |

### Report tier (never blocks — findings appear as PR comments, inline review annotations, or GitHub Code Scanning)

| Report | Where the findings land |
|--------|------------------------|
| Credo (style/consistency lint) | Inline PR review comments via reviewdog |
| Sobelow (Phoenix security scanner) | GitHub Code Scanning alerts (SARIF) |
| Dialyzer (type check) | PR comment with collapsible report |
| mix_audit (dep CVE check) | PR comment listing known vulnerabilities |
| Coverage + slowest tests | PR comment (via ExCoveralls) |

### Nightly

| Job | Purpose |
|-----|---------|
| `mix test` × 10 with random seeds | Detects flaky tests. Opens a `flake`/`ci`-tagged GitHub issue on any failure. See [.github/workflows/nightly.yml](.github/workflows/nightly.yml). |

### How the guardrails map to the code rules above

- **Tests required** → enforced by the `test` job (all PRs run the full suite)
- **Architecture boundaries** → enforced by `:boundary` during `mix compile`
- **Migration reversibility** → enforced by `mix migrations.check`
- **Git hygiene** → not automated; reviewed at PR time per [docs/git.md](docs/git.md)
- **Code style** → non-blocking (credo + format autofix) so style nits don't stall real work

### When a guardrail fires

- **Compile error / boundary warning**: the message names the file, line, and specific rule. Don't widen `exports:` to silence it — see ["When you see a boundary warning"](#when-you-see-a-boundary-warning).
- **Migration rollback fails in CI**: either fix the `down/0`, or if the migration is genuinely one-way, `raise Ecto.MigrationError` with `"irreversible: …"`.
- **Secret-scan hit**: remove the secret, rotate it, and if it's a false positive add the pattern to the scanner's allowlist (`.github/scripts/secret-scan.sh`).
- **Credo / Sobelow / Dialyzer / audit**: non-blocking. Address in a follow-up commit if the finding is real; ignore if false positive.

## Stack

Elixir / OTP, Phoenix 1.7 / LiveView, Postgres (control plane), Oban (background jobs), Fly Machines API (tenant compute), Stripe Checkout (billing), Tailwind CSS.

## Key modules

| Module | Purpose |
|--------|---------|
| `Infra.FlyMachines` | Thin wrapper around Fly Machines REST API |
| `Infra.GBrain` | Higher-level gbrain ops (provision, teardown, health check) |
| `Accounts` | Users, auth, OAuth identities |
| `Teams` | Teams, memberships, invites *(planned — lands with the Group Think pivot)* |
| `Tenants` | Tenant lifecycle, channel connections, config |
| `Billing` | Stripe Checkout sessions, webhooks, plans (team is the customer) |

## Terminology

- **Team** = the billing + membership unit. The entity that owns a brain. One team → one tenant. Billing attaches here.
- **Team member** = a user who belongs to a team. Roles (owner, member) control who can change plan / invite / configure triggers.
- **Tenant** = one team's gbrain instance (Fly Machine + Volume + config). Created *only* after Stripe confirms the team's subscription.
- **Channel** = an integration (email-out for notifications, web sources the agent watches, eventually Slack/Gmail when personal use cases re-activate).
- **Ability** = a folder under `priv/abilities/<id>/` — an outcome-driven, packaged unlock (frontmatter + markdown body). Team-research abilities are the current hero set; personal ones are parked.
- **Brain** = a folder under `priv/brains/<id>/` — a sellable plan (frontmatter carries price, machine size, image spec; siblings include the Dockerfile and any per-tier artifacts). A tenant always runs one brain.
- **Work log** = the UI surface that shows a team what the agent has been doing — cron fires, crawls, findings, notifications. Read off openclaw's session state; no separate persistence.
- **Control plane** = our Phoenix app (manages teams, tenants, billing, auth).
- **Tenant machine** = the Fly Machine running the team's brain.
