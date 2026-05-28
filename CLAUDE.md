# GBrain — Managed Hosting for GBrain

> ## ⛔ NEVER MERGE INTO `main` UNLESS THE USER TELLS YOU TO IN THIS CONVERSATION.
>
> Merging into `main` **automatically deploys to gbrain.io** via the `workflow_run` trigger on `.github/workflows/deploy-production.yml`. Production has paying tenants. An unauthorized merge **is** an unauthorized production deploy.
>
> **Rules — apply to every PR, even tiny ones, even green CI, even ones I wrote:**
> 1. Never run `gh pr merge`, `gh pr merge --auto`, `git push <branch>:main`, `gh workflow run deploy-production`, or `./gb production fly deploy` without an explicit per-PR go-ahead from the user in the current conversation. Standing memories ("merge on green CI", "keep going", etc.) DO NOT authorize merges to `main` — those rules describe the user's behavior, not mine.
> 2. When the user tells me to merge, **warn them in the same response that the merge auto-deploys to gbrain.io.** Make it explicit. Do not assume they remember. Then wait for them to confirm before running `gh pr merge`.
> 3. The default workflow on a PR I authored is: push the branch, open the PR, link it, **STOP**. The user merges.
> 4. Exception class: zero. Not for reverts, not for trivial doc-only PRs, not for "obviously safe" changes. If it's worth pushing to `main`, it's worth a 30-second confirm.

A Phoenix LiveView app that lets workgroups run [gbrain](https://github.com/garrytan/gbrain) as a managed service — OpenClaw-powered Harnesses an org can spin up to reason through shared problems. Sign in, create an org, invite teammates, spin up Harnesses. No terminal required.

**Core thesis:** gbrain (and tools like it — OpenClaw, etc.) are powerful but require a terminal and deep knowledge of what's even possible. We remove the terminal AND teach orgs what they can do with one of these. DIY gbrain is free — the business is packaging powerful agent tech so an organization can use it together without each member setting it up.

**First use cases we're designing around:** editorial research on SF government meetings (for Garry's List), and planning/zoning alerts for Silicon Valley real estate developers. Both are "agent crawls public sources on a schedule, writes markdown notes, surfaces what matters to the team." Personal-harness use cases (Gmail/Calendar ingestion, people-notes) are parked but not removed.

## The signup flow (read before touching onboarding)

```
Landing
  ↓
Sign in — Google OAuth (just for auth, not for ingestion)
  ↓
Create an org — name, slug. The signing-in user becomes admin + payor.
  ↓
Org dashboard — list of harnesses (empty at first), members link, "+ New harness" button.
  ↓
(Admin) Pick a plan — plans live in priv/plans/*; frontmatter carries price + machine size
  ↓
Stripe Checkout — the payor user (org.payor_user_id) is billed
  ↓  (success page; webhook in Phase 2 polish)
Create the Harness row + Harnesses.Entitlement, enqueue ProvisionHarness Oban job
  ↓
Provision the machine + volume via MachineAdapter (Docker in dev, Fly in staging/prod)
  ↓
"Your harness is provisioning" — refresh shows it running
```

**Rules that follow from this order:**

- **An org owns harnesses, not users.** Harnesses belong to an `org`; users are members of orgs via `org_memberships` (role: `:admin` or `:member`). Billing attaches to the org's payor (`orgs.payor_user_id` → `users.id`). Membership changes don't destroy harnesses.
- **No harness exists before payment.** Pre-payment harness attrs (name, slug, plan_id) live in the user's session as `pending_harness`. The `harnesses` row is only inserted on Stripe success.
- **Sign-in is OAuth-only.** Google OAuth handles both sign-in and account creation. No password forms.
- **Free-for-all harness access in V1.** Any org member (admin or member) can use any harness in the org. Per-harness ACLs are out of scope until a customer asks for them.
- **The Stripe customer is the user, not the org.** Each user gets at most one `customers` row (created on first payment) holding their `stripe_customer_id`. An org's `payor_user_id` points at the user whose customer is billed for its subscriptions.

## Product principles (read these before building anything user-facing)

### 1. Non-CLI first
The target user never opens a terminal. Every feature the CLI exposes must have a web equivalent. Tenants run `openclaw gateway run` (warm chat + autopilot loops) as a daemon; the Phoenix UI drives everything else by `exec`ing into the container via `MachineAdapter.exec/2`. `gbrain serve` (stdio MCP) is a power-user feature, not the critical path.

### 2. Teach what's possible — don't just configure
Most teams have no idea what a shared harness can actually do for them. We tell them. Every ability is paired with **concrete, tangible outcomes** they can try immediately. Example: after picking "Watch SF government meetings," surface "your harness is now tracking agendas for City Hall, Planning Commission, and Board of Supervisors — here's what it noticed this week." The reveal — showing them something they didn't know was possible — is the "wow" moment that makes the product stick.

### 3. Abilities, not settings
The centerpiece of the UI is **abilities** (pre-built, one-click unlocks with clear outcomes), not a channel-connection grid. "Watch a set of government meetings," "Monitor these town planning pages," "Summarize this week's activity for the team" — each is a packaged experience with a clear before/after. Abilities configure the gbrain skills/reflexes and any cron triggers automatically.

Both **abilities** and **plans** (the tier a harness runs on) live on disk as folders, not database rows. Folder name = id = URL slug. Structured data in YAML frontmatter; prose in markdown body. Adding either is a PR that drops a folder under `priv/abilities/<id>/` or `priv/plans/<id>/`; runtime images live under `docker/runtimes/<agent-name>/`. Image identity is pinned per plan in `docker.image:` — bumping a runtime is a plan PR. `GBrain.Abilities` and `GBrain.Plans` compile the catalog via `@external_resource`.

### 4. Agent-driven setup where possible, point-and-click elsewhere
If an agent can walk a team member through configuring a watched source (pick which town's agendas to track, which keywords matter), it should. The only manual steps should be the ones an agent literally can't do for the user (OAuth consent, paste-this-API-key). Minimize clicks — every extra step is a dropoff.

### 5. Polish is the product
Anything that looks like a developer built it is a failure mode. The competition is free DIY gbrain. The gap — and the entire reason to pay — is measured in UX quality. Generic SaaS aesthetics, technical language leaking into the UI (`status: provisioning`, `machine_id`, `slug`), or janky flows fail the premise.

### 6. Great design is accessible design
WCAG 2.1 AA is the floor, not a stretch goal. Keyboard navigation works everywhere; visible focus rings stay; semantic HTML over div soup; ARIA attributes when (and only when) HTML semantics aren't enough. Color isn't the only signal. Tap targets ≥44×44px. Forms have real `<label>`s. Buttons that toggle state expose `aria-expanded`/`aria-controls`/`aria-pressed` and reflect state changes. Modals and overlays are dismissable with Escape and return focus to the trigger.

Two corollaries that follow from this:

- **Don't reach for icon-only "hamburger" patterns.** A labeled `[ Menu ]` text button that flips to `[ Close ]` is more accessible (screen readers + low-vision users see the label), more testable (assertions match the literal string), and clearer for anyone unfamiliar with web idioms. Use icons only where the meaning is universal *and* the control still has a programmatic name.

- **Don't do crazy shit to the browser/medium/HTTP.** Respect how the web works. No scroll-jacking, no preventing back-button, no rewriting the URL on every interaction, no client-side routers that break refresh, no polyfills for things that already work, no JS dependency for content reveal that `<details>` could do, no fixed-position headers that swallow tap targets on mobile keyboards. The median user is on a mid-range phone over flaky LTE — every byte and every blocked render is a feature regression. When you must alter browser behavior (modal scroll-lock, full-screen takeover), do the minimum and undo it on close.

- **No `data-confirm` / JS modals for destructive actions.** Use the page-based confirmation pattern: a real URL at `/<resource_path>/confirmation` with the consequences listed in plain prose. Modals depend on JS, fight focus management, and skip the URL bar; pages get back/forward/refresh/share for free and degrade without JavaScript. Pattern + recipe in [`docs/confirmation.md`](docs/confirmation.md). A grep for `data-confirm` should return zero hits.

## Docs

**If you're picking up brain / harness / managed-harness work cold, read in this order:**

1. **This file (CLAUDE.md)** — project mental model + operating rules
2. **[docs/architecture/managed-harness.md](docs/architecture/managed-harness.md)** — what a brain IS, structurally (three-user model, /data layout, file inventory, decision matrix, multi-runtime cut)
3. **[docs/runbooks/brain-ops.md](docs/runbooks/brain-ops.md)** — what to do when a brain is broken (diagnostic tree + recipes + pre-flight checklists + escape hatches)
4. **Issue-specific guidance from the relevant epic** ([#249 lockdown](https://github.com/overtonxyz/gbrain/issues/249) or [#256 fleet-mode](https://github.com/overtonxyz/gbrain/issues/256))

**Per-PR doc-update rule.** Every PR that affects runtime behavior updates the relevant doc(s) in the same commit. The architecture doc + brain-ops runbook stay current with `main`. See the table in [`docs/architecture/managed-harness.md#per-pr-doc-update-discipline`](docs/architecture/managed-harness.md#per-pr-doc-update-discipline) for which doc changes go with which kind of code change.

### Index

- **[PLAN.md](PLAN.md)** — Full build plan, architecture decisions, phase order
- **[docs/architecture/managed-harness.md](docs/architecture/managed-harness.md)** — **Definitive structural reference for a brain.** Three-user model, /data layout, mothership ↔ harness boundary, file inventory, openclaw config split, tool-policy model, multi-runtime architecture, decision matrix. **Read before any non-trivial change to a brain's substrate (Dockerfile, entrypoint, supervisord, /data layout, mothership ↔ harness exec/protocol).**
- **[docs/runbooks/brain-ops.md](docs/runbooks/brain-ops.md)** — **The "tenant says my brain is broken" master runbook.** Diagnostic tree, recipes for the common shapes, pre-flight checklists, escape hatches. **Read when triaging any brain-level incident.**
- **[docs/architecture.md](docs/architecture.md)** — System design, data model, harness lifecycle, adapter pattern, layer rules, key modules table. Compute facade + boundary enforcement live here. Read this before non-trivial changes to the data plane or web sections.
- **[docs/terminology.md](docs/terminology.md)** — gbrain vs GBrain vs Harness vs agent. Schema/concept dictionary (Org, Customer, Plan, Ability, Machine, Target). Target → public hostname mapping (gbrain.lol = staging, gbrain.io = production).
- **[docs/identity-model.md](docs/identity-model.md)** — How users, identities, sessions, and memberships fit together. Device → sessions list → user → identities + memberships → orgs. Includes security review (cookie encryption, session forgery, revocation, switch attacks). Read before touching anything in accounts, identities, memberships, sessions, OAuth callback, or the workspace switcher.
- **[docs/slang.md](docs/slang.md)** — Internal shorthand we use in chat/PRs/code (mothership, harness, BYOK, claw, gateway, …) and the customer-facing equivalent for each. **None of this slang ever appears in user-facing copy.** Read when writing any string a paying customer will see.
- **[docs/operating-targets.md](docs/operating-targets.md)** — The four rules for reaching deployed targets: prod ships on green CI (manual dispatch is the break-glass), per-target credentials, `./gb` vs mix tasks, compute layer ≠ agent-protocol layer.
- **[docs/guardrails.md](docs/guardrails.md)** — CI guardrails: hard gates (compile/test/secret-scan/migrations.check), autofix tier, report tier, nightly flake detection.
- **[docs/web.md](docs/web.md)** — The web sections (marketing / auth+billing / workspace / ministry — plus narrower scopes for promo redemption, inference proxy, and the internal /branding workshop), shared UI components, Tailwind + Phoenix function component conventions, routing pattern.
- **[docs/testing.md](docs/testing.md)** — Test strategy, contracts, when to write tests
- **[docs/git.md](docs/git.md)** — Commit hygiene, atomic commits, amend/revert policy
- **[docs/http.md](docs/http.md)** — URL slugs, resource naming, folder-name = id = slug pattern
- **[docs/fly.md](docs/fly.md)** — Fly.io deploy flow, regions, secrets, sizing rule
- **[docs/packages.md](docs/packages.md)** — `packages/` convention for locally-authored npm-style packages (e.g. OpenClaw plugins)
- **[docs/ui.md](docs/ui.md)** — Workspace UI primitives + accessibility patterns. **Read before adding any user-facing surface to the workspace section.**
- **[docs/confirmation.md](docs/confirmation.md)** — Page-based confirmation pattern for destructive actions. `data-confirm` is banned.
- **[docs/copy.md](docs/copy.md)** — Marketing voice + punctuation rules. **No em dashes in user-facing copy.**
- **[docs/brand.md](docs/brand.md)** — Brand-asset layout. **Start here when adding logos, marks, favicons.** Favicons + PWA app icons live under `priv/static/icons/`; regenerate with `mix gbrain.brand.icons`.
- **[docs/harness-failure-modes.md](docs/harness-failure-modes.md)** — Living catalog of failure shapes across mothership ↔ machine ↔ claw ↔ image. **Add an entry whenever you hit a new failure shape, before closing the work.**
- **[docs/openclaw-protocol.md](docs/openclaw-protocol.md)** — OpenClaw protocol version + every JSONRPC method we call. **Read before bumping the OpenClaw runtime image.**
- **[docs/healthcheck.md](docs/healthcheck.md)** — Two-layer probes + derivation logic. **Read before touching `GBrain.HealthMonitor` or `HealthDerivation`, or when the UI pill disagrees with `mix gbrain.harness.info`.**
- **[docs/secrets.md](docs/secrets.md)** — Five-layer defense keeping real provider/platform keys out of tenant containers. **Read before editing `@tenant_env_allowlist`, `Secrets.@patterns`, `@boot_carriers`, or `build_env/2`. Read when triaging `CODE RED:` Sentry events.**
- **[docs/harness-control.md](docs/harness-control.md)** — Harness ↔ mothership API surface. Capability modules under `GBrain.HarnessControl.*`; transports (Phoenix Channel, Presence, future MCP) compose on top. **Read before adding any new event type, capability, or operation that crosses the harness boundary.** Includes the recipe for adding new event types and the CI invariants that enforce it.
- **[docs/authorization-policies.md](docs/authorization-policies.md)** — Registry of plan attributes that imply an authorization or billing decision, where each is enforced, and the test that pins it. **Read when adding a new plan attribute that affects who pays for inference or whether a brain is allowed to run.**
- **Customer-facing brain docs** — Live under `priv/content/docs/brain/*.md`, served at `/docs/brain/*` by `GBrainWeb.Marketing.DocsController`. Uses `Sitepress.Site` under the hood.
- **[packages/sitepress/](packages/sitepress/README.md)** — Folder-of-files → navigable site. Hex-publishable-shape package living in-tree. Read the README before adding a new docs site.
- **[docs/runbooks/target-setup.md](docs/runbooks/target-setup.md)** — Stand up a new deploy target end-to-end. **Start here when you've forgotten which `mix targets.*` task to run when.**
- **[docs/runbooks/runtime-image.md](docs/runbooks/runtime-image.md)** — Build/publish/verify the per-agent Docker images tenants boot from. **Start here when a harness is stuck in `:provisioning`.**
- **[docs/runbooks/runtime-upgrade.md](docs/runbooks/runtime-upgrade.md)** — Rolling back a runtime upgrade when an image regression ships. **Start here when `mix gbrain.fleet.upgrade` halted or a wave's smoke failed.**
- **[docs/runbooks/harness-runtime-invariants.md](docs/runbooks/harness-runtime-invariants.md)** — Hard-won rules the harness runtime container must satisfy. **Read before changing anything under `docker/runtimes/<id>/` or the mothership's container-exec code path.**
- **[docs/runbooks/tenant-volume-snapshots.md](docs/runbooks/tenant-volume-snapshots.md)** — In-platform backup story: what gets snapshotted, retention defaults, GC, restore (Phase 2). **Read before changing `Adapters.Fly.create_volume/2`, `Fleet.Snapshots`, or proposing a fine-grain backup design.**
- **[docs/workflow.md](docs/workflow.md)** — How GitHub issues, ADRs, and the org-level project board fit together. **Read before filing new work.** TL;DR: actionable work is issues on the [gbrain board](https://github.com/orgs/overtonxyz/projects/2); long-form design lives in `docs/decisions/<NNNN>-<slug>.md` only when an issue body isn't enough.
- **[docs/decisions/](docs/decisions/)** — ADR-style decision records for load-bearing why-this-and-not-that calls. Most work doesn't need one.

## Quick start

```bash
mix setup            # deps + DB + assets + builds gbrain-runtime:dev image
mix gbrain.server    # http://localhost:4300, IEx attached, sname: gbrain-dev
mix gbrain.console   # remsh into gbrain-dev from another terminal
```

`mix setup` includes `mix gbrain.runtime.build`, which Docker-builds the brain runtime as `gbrain-runtime:dev` — the tag the Docker adapter looks for. Re-run after editing anything under `docker/runtimes/openclaw/`.

**End-to-end local provisioning:** Click an ability → Stripe Checkout (test card `4242 4242 4242 4242`) → on success the worker provisions a real Docker container locally. `docker ps` shows `gbrain-b<N>` running. The harness detail page streams `docker logs -f` into the Details expander.

**Credentials** live in `config/credentials/dev.yml.enc` (Rails-style encrypted YAML). Edit with `mix credentials.edit ENV=dev`. The decryption key is at `config/credentials/dev.key` (gitignored) — `mix setup` fetches it from the 1Password `gbrain` vault via `mix gbrain.bootstrap dev` (needs `op` + vault access; the task prints a manual fallback if `op` is missing). Deploy targets use a parallel layout — `targets/<target>/credentials.yml.enc` (fetch with `mix gbrain.bootstrap <target>`); see [docs/architecture.md → Targets](docs/architecture.md).

**`.envrc`** at the repo root is loaded by `config/runtime.exs` for non-secret overrides (and by `./gb` for per-target Fly tokens). Direnv-format bash. Don't put product secrets in `.envrc` — those go in the encrypted file.

We deliberately don't short-circuit Stripe in dev: keeping the payment UX in our face every time we provision a harness forces us to keep iterating on it.

## Code rules

These rules exist because they prevent real bugs. Each one is non-negotiable.

### Every feature needs tests — no exceptions

Write a failing test first, then implement. For bug fixes, write a test that reproduces the bug, watch it fail, then fix the code, then watch it pass. See [docs/testing.md](docs/testing.md).

### Test the real path, not a mock of it

If the production path goes through a GenServer or Oban, the test should too. A unit test that passes on an isolated layer while the integration is broken is worse than no test.

- **Inject dependencies at the boundary** (HTTP client, system clock) so tests can substitute fakes for external services. Don't mock our own context modules.
- **Don't bury behavior in LiveView `defp`s.** If it's worth getting right, extract it to a module with its own tests; LiveView handles events and renders.
- **Don't test rendering alone** — render tests prove HTML structure but not behavior.

### All state mutations go through GenServers

Never write directly to ETS or shared state from outside the owning GenServer. Route through the GenServer.

### Operations must be idempotent

Check if running before starting. Never destroy-then-create unconditionally.

### Git hygiene — atomic commits, sane messages

Every commit is one logical change, cleanly revertable. Subject line a human can understand on its own; body when the *why* isn't obvious from the diff. Conventional Commits prefixes are optional. See [docs/git.md](docs/git.md).

### URL slugs use kebab-case

Everything that lands in a URL uses `-`, not `_`. Folder name = id = URL slug: one string ties filesystem, primary key, and URL together. Elixir internals stay snake_case as usual. See [docs/http.md](docs/http.md).

### Every runtime image declares a HEALTHCHECK

Every Dockerfile under `docker/runtimes/<id>/` must include a `HEALTHCHECK` directive that probes the workload's liveness endpoint — `/healthz` for openclaw. The Fly side gets the same treatment via the `services.checks` block in `Adapters.Fly.create_machine/2`. CI greps `docker/runtimes/*/Dockerfile` for `HEALTHCHECK` and fails if a runtime is missing one. See [docs/healthcheck.md](docs/healthcheck.md).

### Migrations must be reversible — or explicitly marked irreversible

Every migration's `down/0` must either undo the `up/0` cleanly, or raise `Ecto.MigrationError` with a message starting `"irreversible: …"` explaining why. CI runs `mix migrations.check`.

Adding/editing a migration also requires regenerating `priv/repo/structure.sql` — the snapshot of what running every migration produces. The CI `schema-drift` gate runs migrations on a fresh DB, re-dumps, and fails the PR if the committed snapshot differs from the regenerated one. To refresh locally:

```bash
mix structure.refresh
git add priv/repo/structure.sql
```

Default to reversible. The moment you reach for the irreversible escape hatch — typically dropping columns that hold data that can't be rebuilt — say so out loud:

```elixir
def down do
  raise Ecto.MigrationError,
    message: "irreversible: dropped hermes_api_key and hermes_tenant_id, original tokens unrecoverable"
end
```

Rollback is the escape hatch when a deploy goes wrong. A migration that *silently* can't be reversed hides that failure mode until you're at 3am trying to undo a bad deploy.

### Real provider/platform keys never reach a tenant container

Tenants run untrusted code (the agent, plugins, fetched docs, prompt-injected payloads). A real `sk-ant-…`, `sk-proj-…`, `FlyV1 fm2_…`, `sk_live_…`, or `GOCSPX-…` inside a tenant container is a Sev1 incident. The five-layer defense: (1) tenant env allow-list, (2) boot self-check, (3) OS-env cleanup, (4) proxy egress sanitization, (5) code-red `LoggerAlarm`. Full breakdown in [docs/secrets.md](docs/secrets.md).

Concrete rules that follow:

- **Never `System.put_env` a real provider/platform key.** If a child process needs a secret, pass it via the `env:` opt to `System.cmd`.
- **Never read a real key directly in tenant-facing code paths.** Application contexts stamp a per-tenant minted `gbi_*` token via `GBrain.Inference.ensure_token/1`. Only the inference proxy (and `runtime.exs` at boot) reads the real provider key.
- **Adding a new env var the mothership stamps on a tenant is a security review event.** Edit `@tenant_env_allowlist` in `lib/gbrain/machines.ex` *and* `build_env/2` in the same PR. Contract tests enforce that the allow-list never contains a high-stakes mothership-only secret.
- **Adding a new credential vendor means adding its shape pattern to `GBrain.Secrets.@patterns`.** Without it, neither the boot check nor the fire alarm will recognize the new key shape.

## Operating remote targets

> **We are operating a fleet as of May 2026 — production has paying tenants.** That's a design constraint, not just an ops note. Every change that affects a tenant container — runtime-image roll, schema change inside the volume, config rewrite, anything mutating — has to be designed as a fleet-wide migration. Default assumptions shift:
>
> - **Destroy-and-recreate is off the menu** unless the design proves volume preservation (or has an explicit backup/restore step).
> - **Lockstep rollouts are forbidden** — assume bad images happen, and prefer canary → wave → rest with a halt condition.
> - **Tenants are mid-something** — chat, crawl, autopilot — when you touch their container. The design has to say what happens to the in-flight work, even if the answer is "we yank it and they retry."
> - **Rollback is part of the design**, not a thing we figure out at 3am. If you can't say how to undo it, the change isn't ready. See [`docs/runbooks/runtime-upgrade.md`](docs/runbooks/runtime-upgrade.md) for the rollback playbook.
> - **Schema migrations now live in two places** — the mothership's Postgres (already-disciplined via `mix ecto.migrate` and reversible migrations) and the per-tenant data on each volume (#257 captures the design, deferred until a real state-mutation case lands).
>
> We don't have answers to all of this yet. Tracking the gaps under #256; use the primitives we already lean on (`Harnesses.recreate_machine/1`, `Fleet.Upgrades`, `Fleet.BlastRadius`, `Machines.recreate/2`) as the start — but don't invent parallel paths that bypass the fleet-aware machinery.

Four rules apply when reaching across the network to a deployed target — staging, production, future canaries. Full text in [docs/operating-targets.md](docs/operating-targets.md). The headlines:

1. **Production deploys ride CI.** Merge to `main` + green CI = automatic deploy to gbrain.io. The `deploy-production` workflow has a `workflow_run` trigger that fires the moment CI completes successfully on a main-branch commit. All the hard gates (compile, test, schema-drift, schema-audit, migrations, secret scan, …) are inside CI; if any fails, CI's conclusion isn't `success` and the deploy never starts. Failing CI on main = stuck on the previous prod build until the next green commit lands. So "is this safe to ship?" reduces to "is this safe to merge?" — and the bar for the latter stays high.
2. **`workflow_dispatch` is the break-glass.** Same `deploy-production` workflow exposes a manual button (`gh workflow run deploy-production -f reason="<why>"`) for cases the auto path doesn't cover: you're on the road and need to push a button, you want to redeploy the current `main` SHA after fixing a transient Fly outage, you want to ship out-of-band of a CI run. The deploy mechanics are identical — `fly deploy --remote-only` against `targets/production/fly.toml`. The manual path doesn't bypass safety; it just bypasses the *trigger*.
3. **Deploys go through CI, not your laptop.** Both the auto path and the break-glass path run on GitHub Actions with the production Fly token in CI secrets. A non-zero exit fails the workflow loudly (red X on the commit, email to the committer). Fly's `release_command` runs migrations against the new image before any machines flip — if it fails, the old machines keep serving. Combined with health checks on the rolling update, deploys are fail-safe by design. The only time you should run `./gb production fly deploy` from your laptop is for an active incident where waiting for CI would extend the outage.
4. **Per-target credentials live in two places** — `.envrc` for the per-developer Fly token (`<UPPER_TARGET>_FLY_ACCESS_TOKEN`), `targets/<target>/public.env` for shared non-secret config (`FLY_ORG`). `./gb <target> <cmd>` loads both and auto-injects `--config`.
5. **Use `./gb` for fly, mix tasks for Elixir work.** Don't wrap flyctl as a mix task to load env — that's `./gb`'s job. `mix gbrain.harness.ssh / .tail` etc. are for genuine Elixir work that touches a target.
6. **Compute layer ≠ agent-protocol layer.** Tools that touch a Harness go through `Harnesses.*` context functions (which route through `Machines.*` for compute, `OpenClaw.*` for protocol). Don't `docker exec` or `flyctl ssh -C 'openclaw …'` directly.

## Architecture boundaries

Module dependencies are enforced at compile time by [`:boundary`](https://hex.pm/packages/boundary). `mix compile --warnings-as-errors` fails the build on any forbidden reference. The layering:

```
GBrainWeb  ──→  GBrain (Harnesses, …)  ──→  GBrain.Machines  ──→  GBrain.Infra
 (web)         (application contexts)     (compute facade)      (Fly | Docker)
```

- **Web never touches Infra.** Controllers/LiveViews import from `GBrain.*` contexts.
- **Application contexts never touch Infra.** They go through `GBrain.Machines` for compute. Never import `MachineAdapter`, never construct tenant URLs, never import `Req` for tenant calls.
- **Infra never calls back into contexts.** Leaf-level. Talks to Fly/Docker/Google, returns plain data.
- **Gateway-protocol layers (OpenClaw, Hermes) never touch Infra either.** They speak JSONRPC/WS to the agent inside a harness's container, hidden behind `GBrain.Machines`.
- **Only `exports:` in a boundary declaration are reachable from outside.** Adding a public context module = add it to `exports:` in `lib/gbrain.ex`.

**When you see a boundary warning** like `forbidden reference to GBrain.Infra.Foo` from a web module: don't widen the boundary — add a passthrough on the appropriate context. Example: `Harnesses.provision/1`, `Harnesses.destroy_machine/1` wrap `MachineAdapter`/Oban calls so LiveViews don't have to know those modules exist. Don't "fix" the warning by adding the Infra module to `exports:`.

**Need a new layer rule?** Reach for `:boundary` first. Don't write a CI grep, a custom Mix task, or an architecture-doc-only rule. `:boundary` runs at `mix compile` time and fails the build with the offending file/line. Full recipe for adding a sub-boundary in [docs/architecture.md](docs/architecture.md).

## Compute layer: Machines as a facade

`GBrain.Machines` is the **only thing application code touches** for compute. Applications never import `GBrain.Infra.MachineAdapter`, never construct URLs, never see headers or transport opts. A request to a tenant runtime looks like:

```elixir
Machines.http_get(machine, 18789, "/health")
```

The facade resolves the address via `adapter.endpoint(machine, port)` and returns a `Req.Response`. Same call on Docker dev (`http://127.0.0.1:<host-port>`) and Fly (`http://gbrain-app-<id>.flycast:<port>`).

**One Fly app per tenant.** On Fly, each tenant gets `gbrain-app-<machines.id>` with exactly one machine `gbrain-machine-<machines.id>` inside. App-wide flycast resolves to that machine; no per-instance header gymnastics. In dev, Docker has no "app" concept — each tenant is just a container with its own volume + a unique host port. The Machines facade hides the asymmetry.

**Adapter behaviour (small surface):** `create_machine`, `destroy_machine`, `start/stop/restart_machine`, `endpoint(machine, port)`, `exec(machine, cmd)`, `machine_health(machine)`, `get_status(machine)`. That's the entire callback set. If you want `per_call_opts/0`, `instance_headers/2`, `endpoint_for/2 + notes_endpoint_for/2`, or `ensure_app/0` — the abstraction is leaking; push it into `Machines` instead.

## Guardrails

CI runs hard gates (blocking) + autofix (`mix format`) + report tier (Credo, Sobelow, Dialyzer, mix_audit, coverage). Hard gates: `mix compile --warnings-as-errors`, `mix deps.get --check-locked`, `mix xref` cycle ratchet (≤6), `mix test`, `bun test`, secret-scan, `mix migrations.check`, schema-drift (`priv/repo/structure.sql` matches a fresh dump). Nightly runs `mix test × 10` with random seeds and opens an issue on any flake. Full breakdown in [docs/guardrails.md](docs/guardrails.md).

## Stack

Elixir / OTP, Phoenix 1.7 / LiveView, Postgres (control plane), Oban (background jobs), Fly Machines API (harness runtime in staging/prod) + Docker (dev), Stripe Checkout (billing), Tailwind CSS.

## Terminology (quick reference)

The word "brain" is overloaded — read [docs/terminology.md](docs/terminology.md) for the full dictionary. Quick map:

- **`gbrain`** (lowercase) = the OSS knowledge layer ([garrytan/gbrain](https://github.com/garrytan/gbrain)). Runs inside the harness.
- **`GBrain`** (CamelCase) = our Elixir namespace + the Phoenix mothership.
- **`GBrain.Harness`** = the hosted unit (machine + volume + agent runtime + gbrain inside).
- **`harness.agent`** = which agent runtime is inside (`:openclaw` today, `:hermes` future).
- **"agent" (the customer's MCP client)** = Claude Code, Cursor, etc. We don't host this.

The framing: **a Harness wraps an Agent + gbrain + integrations** — one product, one runtime image, one workspace URL space (`/workspace/harnesses/:id/*`).

**Target → public hostname** (load-bearing; don't confuse them): staging = `gbrain.lol` (Fly org `gbrain`), production = `gbrain.io` (Fly org `gbrain-production`). These are permanent — `.lol` stays on staging, do not "cut it over." **Each target is its own Fly org for a networking reason:** a Fly org is a private-network boundary, so staging and production live on completely disjoint 6PN networks and can't reach each other internally (tokens and image registries are org-scoped too). Full rationale in [docs/fly.md → Organization & access](docs/fly.md); reaching a deployed env is just `flyctl auth login` once you're in the org, then `./gb <target> …` (incl. `./gb <target> ssh <machine-id>`).
