# GStack — Managed Hosting for GBrain

A Phoenix LiveView app that lets non-technical users run [gbrain](https://github.com/garrytan/gbrain) as a managed service. Pick an ability, connect the services it reads (Gmail, Slack, WhatsApp, Claude Desktop), then pay to spin up a brain — no terminal required.

**Core thesis:** gbrain (and tools like it — OpenClaw, etc.) are powerful but require a terminal and deep knowledge of what's even possible. We remove the terminal AND teach the user what they can do. DIY gbrain is free — the business is packaging powerful agent tech for people who don't know they can do any of this yet.

## The signup flow (read before touching onboarding)

```
Landing (ability gallery)
  ↓
Pick an ability — "Keep notes on everyone you talk to"
  ↓
Connect the channels it reads (Gmail OAuth, Slack OAuth, …)
  ↓  ← first OAuth also creates the user account (no email/password form, no "sign up" step)
"Here's the brain we'll build for you" — plan + price
  ↓
Stripe Checkout ($169/mo default for the biz-pro tier; configurable)
  ↓
Provision the Fly Machine + Volume, install the ability, connect the channels
  ↓
"You're live" — brain is running, ability is already pitched/ready
```

**Rules that follow from this order:**

- **Connections come before accounts.** OAuth into Google / Slack / etc. is *also* the account-creation step — we pull email + name from the first OAuth provider and move on. Do not gate channel connection behind a signup form. Every form field is a drop-off.
- **No brain exists before payment.** We do not provision a Fly Machine until the Stripe webhook confirms the subscription. Pre-payment state lives in a `setup_session` (OAuth identities + pitched ability + connected channels). The `tenant` record is born at `checkout.session.completed`.
- **Investment happens before price.** By the time we show "$169/mo," the user has already picked an ability, clicked through OAuth, and seen which of their real accounts will flow in. That's sunk cost and it's doing work for us — don't throw it away by asking for payment up front.
- **Channel connections survive provisioning.** The OAuth tokens collected during the setup session are migrated onto the new tenant at provision time and written to the Fly Machine as secrets. The user does not re-connect anything post-payment.

## Product principles (read these before building anything user-facing)

### 1. Non-CLI first
The target user never opens a terminal. Every feature the CLI exposes must have a web equivalent. Tenants run `openclaw gateway run` (warm chat + autopilot loops) as a daemon; the Phoenix UI drives everything else by `exec`ing into the container via `MachineAdapter.exec/2`. `gbrain serve` (stdio MCP) is a power-user feature, not the critical path.

### 2. Teach what's possible — don't just configure
Most users have no idea what a "brain" can actually do for them. We tell them. Every connection is paired with **concrete, tangible outcomes** they can try immediately. Example: after connecting Gmail + Calendar, surface "your brain can now keep notes on every person you email — try it" with a one-click setup. The reveal — showing them something they didn't know was possible — is the "wow" moment that makes the product stick.

### 3. Abilities, not settings
The centerpiece of the UI is **abilities** (pre-built, one-click unlocks with clear outcomes), not a channel-connection grid. "Weekly digest of what I learned," "Track conversations with someone," "Summarize long emails" — each is a packaged experience with a clear before/after. Abilities install the required channels and configure the gbrain skills/reflexes automatically.

Both **abilities** and **brains** (the thing a user pays for) live on disk as folders, not database rows — see [Catalog layout](#catalog-layout) below. A folder is a unit of inventory: structured specs in frontmatter, prose in markdown, and any other artifacts (Dockerfiles, example configs, icons) as siblings. Git-first: one PR adds an ability or a new brain tier, and the product shows it.

### 4. Agent-driven setup where possible, point-and-click elsewhere
If an agent can walk the user through getting a Gmail key (or bypass the key entirely via OAuth), it should. The only manual steps should be the ones where an agent literally can't act on the user's behalf (OAuth consent, paste-this-API-key). Minimize clicks — every extra step is a dropoff. OAuth into Google/Slack also creates the account; never ask for email+password at the signup moment if an OAuth flow is about to pull those same fields anyway.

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
- **[docs/TESTING.md](docs/TESTING.md)** — Test strategy, contracts, when to write tests
- **[docs/GIT.md](docs/GIT.md)** — Commit hygiene, Conventional Commits format, amend/revert policy
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — System design, modules, data flow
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

Write a failing test first, then implement. Not optional. See [docs/TESTING.md](docs/TESTING.md).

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

Every commit must be cleanly revertable: one feature, one fix, one refactor — never a mix. Use [Conventional Commits](https://www.conventionalcommits.org/) format (`type(scope): subject`). See [docs/GIT.md](docs/GIT.md).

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
- **Git hygiene** → not automated; reviewed at PR time per [docs/GIT.md](docs/GIT.md)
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
| `Tenants` | Tenant lifecycle, channel connections, config |
| `Billing` | Stripe Checkout sessions, webhooks, plans |

## Terminology

- **Tenant** = one customer's gbrain instance (Fly Machine + Volume + config). Created *only* after Stripe confirms payment.
- **Setup session** = pre-tenant state: OAuth identities + pitched ability + connected channel tokens, held server-side before the user pays. Converts into a tenant at checkout.
- **Channel** = an integration (Gmail, Slack, WhatsApp, Claude Desktop, etc.)
- **Ability** = a folder under `priv/abilities/<id>/` — an outcome-driven, packaged unlock (frontmatter + markdown body).
- **Brain** = a folder under `priv/brains/<id>/` — a sellable tier (frontmatter carries price, machine size, image spec; siblings include the Dockerfile and any per-tier artifacts). A tenant always runs one brain.
- **Control plane** = our Phoenix app (manages tenants, billing, auth)
- **Tenant machine** = the Fly Machine running `gbrain serve` for a customer
