# GBrain — Managed Hosting for GBrain

A Phoenix LiveView app that lets workgroups run [gbrain](https://github.com/garrytan/gbrain) as a managed service — OpenClaw-powered Harnesses an org can spin up to reason through shared problems. Sign in, create an org, invite teammates, spin up Harnesses. No terminal required.

**Core thesis:** gbrain (and tools like it — OpenClaw, etc.) are powerful but require a terminal and deep knowledge of what's even possible. We remove the terminal AND teach orgs what they can do with one of these. DIY gbrain is free — the business is packaging powerful agent tech so an organization can use it together without each member setting it up.

**First use cases we're designing around:** editorial research on SF government meetings (for Garry's List), and planning/zoning alerts for Silicon Valley real estate developers. Both are "agent crawls public sources on a schedule, writes markdown notes, surfaces what matters to the team." See [docs/plans/group-think-pivot.md](docs/plans/group-think-pivot.md) for the pivot notes; personal-harness use cases (Gmail/Calendar ingestion, people-notes) are parked but not removed.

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
- **No harness exists before payment.** Pre-payment harness attrs (name, slug, plan_id) live in the user's session as `pending_harness`. The `brains` row is only inserted on Stripe success.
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

Both **abilities** and **plans** (the tier a harness runs on) live on disk as folders, not database rows — see [Catalog layout](#catalog-layout) below. A folder is a unit of inventory: structured specs in frontmatter, prose in markdown, and any other artifacts (Dockerfiles, example configs, icons) as siblings. Git-first: one PR adds an ability or a new plan tier, and the product shows it.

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

## Catalog layout

Abilities and plans are folder-based content, loaded at compile time. Same pattern for both: a single `.md` with YAML frontmatter for structured fields plus markdown prose, and sibling files for anything that isn't data.

```
priv/
├── abilities/
│   └── <ability-id>/
│       └── ability.md         # frontmatter (title, channels, ornament) + SEO body
└── plans/
    └── <plan-id>/
        └── plan.md            # frontmatter (stripe + docker + fly blocks) + marketing body

docker/
└── runtimes/
    └── openclaw/              # the agent runtime image — Dockerfile + entrypoint + sidecars
        ├── Dockerfile
        ├── entrypoint.sh
        ├── supervisord.conf
        └── ...
```

- The folder name is the id is the URL slug. One string ties filesystem, URL, and data together.
- Structured data always goes in frontmatter. Prose, explanations, and anything a human writes for humans goes in the markdown body.
- Adding an ability or a new plan tier is a PR that drops a folder in. No migrations, no admin UI, no database writes.
- Plan frontmatter uses adapter-namespaced blocks (`stripe:` / `docker:` / `fly:`) so each subsystem reads only its own keys — `plan.docker.image`, `plan.fly.size`, `plan.stripe.lookup_key`. No semantic mangling between platforms.
- Image identity is **pinned per plan** in `docker.image:`, not in env vars or runtime config. Bumping a runtime image is a plan PR, version-controlled and revertable.
- Runtime images live under `docker/runtimes/<agent-name>/` (one per agent — `openclaw`, future `hermes`, …). The image tag matches: `registry.fly.io/gbrain-runtime-openclaw:<sha>`. Capability variants of an existing agent are suffix folders when they happen (`openclaw-research/`).
- `GBrain.Abilities` and `GBrain.Plans` compile the catalog into the binary via `@external_resource` — edits recompile the module automatically.

## Docs

- **[PLAN.md](PLAN.md)** — Full build plan, architecture decisions, phase order
- **[docs/testing.md](docs/testing.md)** — Test strategy, contracts, when to write tests
- **[docs/git.md](docs/git.md)** — Commit hygiene, Conventional Commits format, amend/revert policy
- **[docs/architecture.md](docs/architecture.md)** — System design, modules, data flow
- **[docs/http.md](docs/http.md)** — URL slugs, resource naming, folder-name = id = slug pattern
- **[docs/fly.md](docs/fly.md)** — Fly.io deploy flow, regions, secrets, sizing rule
- **[docs/packages.md](docs/packages.md)** — `packages/` convention: locally-authored npm-style packages (e.g. OpenClaw plugins). Naming, descriptions, layout, and the no-internal-jargon rule that makes a package readable by humans + LLMs in production logs.
- **[docs/ui.md](docs/ui.md)** — Workspace UI primitives (`GBrainWeb.Workspace.UI`) + the accessibility patterns baked into them: skip link, page-based confirmations, focus-visible, real labels, no icon-only nav. **Read before adding any user-facing surface to the workspace section.**
- **[docs/confirmation.md](docs/confirmation.md)** — The page-based confirmation pattern for destructive actions. `data-confirm` is banned; this is the replacement.
- **[docs/copy.md](docs/copy.md)** — Marketing voice + punctuation rules. **No em dashes in user-facing copy** is enforceable: `grep -rn "—" lib/gbrain_web/controllers/marketing/*_html/ priv/content/` should return zero hits.
- **[docs/brand.md](docs/brand.md)** — Brand-asset layout: `priv/static/branding/` (committed artifacts, served at `/branding/*`) vs `priv/brand/` (generators). Inventory of marks, naming convention, how to add a new one. **Start here when adding logos, marks, favicons, or anything else under `/branding/*`.**
- **[docs/brain-debug.md](docs/brain-debug.md)** — Mix tasks for jacking into a running brain by id (`gbrain.brain.info` / `.ask` / `.exec` / `.tail`). **Start here when a chat hangs, sidebar lies, or you need to see what the gateway thinks.** `mix gbrain.brain.tail BRAIN=<id>` is the agent/CLI face of the same activity feed the `/admin/brains/:id/activity` page shows.
- **[docs/harness-failure-modes.md](docs/harness-failure-modes.md)** — Living catalog of every failure shape across mothership ↔ machine ↔ claw ↔ pairing ↔ image. Each entry has symptom, layer, evidence, cause, fix, and a legibility mark (✅/⚠️/❌). **Add an entry whenever you hit a new failure shape, before closing the work.** ❌ entries are the design backlog — places where the abstraction is eating the diagnostic instead of surfacing it.
- **Customer-facing brain docs** — Live under `priv/content/docs/brain/*.md`, served at `/docs/brain/*` by `GBrainWeb.Marketing.DocsController` (rendered HTML) and `/docs/brain/<slug>.md` (raw markdown for LLM fetchers). Edit the markdown, recompile catches it via `@external_resource`. Use `Sitepress.Site` under the hood — see below.
- **[docs/brain-failure-modes.md](docs/brain-failure-modes.md)** — Brain twin of `harness-failure-modes.md`. Living catalog of failure shapes on the Memory side: proxy, pairing, MCP wire, runtime, web. Same entry template, same legibility marks. **Add an entry every time something bites you on the brain path.**
- **[packages/sitepress/](packages/sitepress/README.md)** — Folder-of-files → navigable site, for Elixir / Phoenix / Plug. Hex-publishable-shape package living in-tree; first consumer is `GBrain.Docs.Brain` at `/docs/brain/*`. `use Sitepress.Site, root: "priv/content/<dir>"` compiles a directory of markdown + binary assets into a struct-backed inventory (`pages/0`, `get/1`, `children/1`, `siblings/1`, `parent/1`). Markdown gets frontmatter parsed + Earmark-rendered at compile time; assets pass through with `MIME.from_path/1`. Read the README before adding a new docs site — the roadmap (EXIF for images, metadata extractors per file kind, traversal helpers, sitemap/feed generation, Phoenix-native plug, relative-link auto-resolution) is the contract for where the package is heading.
- **[docs/openclaw-protocol.md](docs/openclaw-protocol.md)** — Which OpenClaw protocol version we speak, every JSONRPC method we call (with the wrapper that owns it), and the upgrade procedure. **Read before bumping the OpenClaw runtime image.**
- **[docs/healthcheck.md](docs/healthcheck.md)** — How we know whether a Harness or Brain is working. Two-layer probes (platform-owned L1 via Docker `HEALTHCHECK` / Fly `services.checks` + mothership-owned L2 via plain HTTP on the framework's anonymous liveness route), pure derivation logic, hysteresis rules, status-atom vocabulary across the four distinct status fields, where state lives, operator surface. **Read before touching anything in `GBrain.HealthMonitor` or `HealthDerivation`. Read also when the status pill in the UI doesn't match what `mix gbrain.brain.info` says.**
- **[docs/secrets.md](docs/secrets.md)** — Five-layer defense keeping real Anthropic / OpenAI / Fly / Stripe / Google OAuth keys out of tenant containers, forwarded HTTP responses, and Sentry logs. Allow-list on tenant env (`GBrain.Machines`), boot self-check + OS-env cleanup (`GBrain.Secrets`), proxy egress sanitization, code-red `LoggerAlarm`. Threat model + how-tos for adding a new secret, a new tenant env var, a new credential-shape pattern. **Read before editing `GBrain.Machines.@tenant_env_allowlist`, `GBrain.Secrets.@patterns`, `GBrain.Secrets.@boot_carriers`, or any `build_env/2` (Harnesses or Memories). Read also when triaging a `CODE RED: <kind> key leaked into log stream` Sentry event.**
- **[docs/architecture.md](docs/architecture.md)** — System design, data model, harness lifecycle, adapter pattern, layer rules. Read this before non-trivial changes to the data plane or web sections.
- **[docs/runbooks/target-setup.md](docs/runbooks/target-setup.md)** — Stand up a new deploy target (staging/production) end-to-end: `mix targets.generate` → fly app → secrets → deploy. **Start here when you've forgotten which `mix targets.*` task to run when.**
- **[docs/runbooks/runtime-image.md](docs/runbooks/runtime-image.md)** — Build/publish/verify the per-agent Docker images tenants boot from. **Start here when a harness is stuck in `:provisioning` or you need to roll a runtime.**
- **[docs/runbooks/brain-harness-smoke.md](docs/runbooks/brain-harness-smoke.md)** — End-to-end smoke walkthrough: provision a brain + a harness in the workspace UI, attach the brain to the harness with one click, send a chat message that round-trips data through MCP. **Start here to verify the openclaw harness ↔ hosted brain wire is moving data — clickable from the UI, no terminal beyond `mix gbrain.server`.**
- **[docs/runbooks/harness-runtime-invariants.md](docs/runbooks/harness-runtime-invariants.md)** — Hard-won rules the brain runtime container must satisfy: uid parity for in-container exec, supervisord-as-root + per-program user=gbrain, runuser HOME, volume chown timing, buildx for cross-platform. **Read before changing anything under `docker/runtimes/<id>/` or the mothership's container-exec code path.** Includes a symptom→cause table for the common failure shapes.
- **[docs/plans/](docs/plans/)** — Per-project scoping docs. One file per initiative, each describing what we're building, prerequisites, milestone breakdown with tests, open questions. Start here before building anything non-trivial — add a plan, get alignment, then execute.

## Quick start

```bash
mix setup            # deps + DB + assets + builds gbrain-runtime:dev image
mix gbrain.server    # http://localhost:4300, IEx attached, sname: gbrain-dev
```

`mix gbrain.server` runs `iex -S mix phx.server` under the hood with a
named node (`gbrain-dev`) so a second terminal can attach without
re-launching anything.

To debug the running server from another terminal:

```bash
mix gbrain.console   # remsh into gbrain-dev — same BEAM as the web app
```

From the console:

```elixir
brain = GBrain.Brains.get(2) |> GBrain.Brains.with_runtime()
GBrain.Brains.last_provision_job(brain)   # last Oban worker run + errors
```

`Procfile.dev` runs `mix gbrain.server` for `foreman` / `overmind`.

`mix setup` includes `mix gbrain.runtime.build`, which Docker-builds
the brain runtime image as `gbrain-runtime:dev` — that's the tag the
Docker adapter looks for when provisioning. Re-run `mix gbrain.runtime.build`
after editing anything under `docker/runtimes/openclaw/`.

### End-to-end local provisioning

Click an ability → Stripe Checkout (use a [test card](https://docs.stripe.com/testing#cards)
like `4242 4242 4242 4242`) → on success the worker provisions a real
Docker container locally. To verify:

```bash
docker ps                                # see gbrain-b<N> running
docker exec -it gbrain-b<N> /bin/bash    # tap into it
```

The harness detail page (`/workspace/harnesses/:id`) streams the container's
`docker logs -f` output into the Details expander so you don't need a
separate terminal to watch it boot.

Credentials live in **`config/credentials/dev.yml.enc`** — same
encrypted-YAML pattern that the deploy targets use, just with a
different on-disk layout (`targets/<target>/credentials.yml.enc` for
`staging` / `production`; see [docs/architecture.md → Targets](docs/architecture.md)).
Edit with `mix credentials.edit ENV=dev`. The decryption key lives
at `config/credentials/dev.key` (gitignored).

`.envrc` at the repo root is loaded by `config/runtime.exs` for
non-secret runtime overrides only (and by `./gb` for per-target
Fly tokens). Direnv-format bash; the same file works with or
without direnv installed. Typical contents:

```
export PORT=4300                          # local dev port
export STAGING_FLY_ACCESS_TOKEN=…         # `./gb setup staging` writes this
PATH_add .                                # direnv: `gb …` works without ./
```

Don't put product secrets (Stripe keys, OAuth client secrets,
Anthropic key, etc.) in `.envrc` — those go in the encrypted file.
Putting them in both places is the bug, not the feature.

We deliberately don't short-circuit Stripe in dev: keeping the
payment UX in our face every time we provision a harness forces us to
keep iterating on it.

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

Everything that lands in a URL — folder names that become slugs, route segments, resource ids — uses `-`, not `_`. Folder name = id = URL slug: one string ties filesystem, primary key, and URL together. Elixir internals stay snake_case as usual. See [docs/http.md](docs/http.md).

### Every runtime image declares a HEALTHCHECK

Every Dockerfile under `docker/runtimes/<id>/` must include a
`HEALTHCHECK` directive that probes the workload's liveness endpoint
— `/healthz` for openclaw, `/health` for the gbrain (Memory)
runtime, whatever the upstream framework exposes. Without it,
`Adapters.Docker.machine_health/2` returns `:unknown` and the
monitor logs warnings on every probe.

The Fly side gets the same treatment via the `services.checks` block
in `Adapters.Fly.create_machine/2` — every machine config must include
an HTTP check on the same endpoint, with the same `grace_period` (30s
default). Same logical contract, different syntax.

Test added in CI to grep `docker/runtimes/*/Dockerfile` for `HEALTHCHECK`
and fail if a runtime is missing one. See [docs/healthcheck.md](docs/healthcheck.md)
for the full contract.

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

### Real provider/platform keys never reach a tenant container

Tenants run untrusted code (the agent, plugins, fetched docs, prompt-injected payloads). A real `sk-ant-…`, `sk-proj-…`, `FlyV1 fm2_…`, `sk_live_…`, or `GOCSPX-…` inside a tenant container is a Sev1 incident. The five-layer defense that prevents it:

1. **Tenant env allow-list** — `GBrain.Machines.@tenant_env_allowlist` is the only set of env-var names the mothership stamps on a tenant machine. `validate_tenant_env!/1` raises on anything else.
2. **Boot self-check** — `GBrain.Secrets.check_boot_env!/0` refuses to start if a credential shape appears in OS env outside the legitimate boot-carrier slots.
3. **OS-env cleanup** — `drop_boot_secrets/0` clears those carriers after `runtime.exs` reads them into Application config. `/proc/<pid>/environ` doesn't show them; `System.cmd` children don't inherit.
4. **Proxy egress sanitization** — credential-bearing response headers stripped, response bodies + Logger error reasons run through `GBrain.Secrets.redact/1`.
5. **Code-red Logger alarm** — fatal Sentry capture if a credential shape ever reaches a log line.

Concrete rules that follow:

- **Never `System.put_env` a real provider/platform key.** `Credentials.export_env/1` used to do this for Anthropic; it's deleted. Don't bring it back. If a child process needs a secret, pass it via the `env:` opt to `System.cmd`.
- **Never read a real key directly in tenant-facing code paths.** Application contexts (`Harnesses`, `Memories`) stamp a per-tenant minted `gbi_*` token via `GBrain.Inference.ensure_token/1`. Only the inference proxy (and `runtime.exs` at boot) reads the real provider key.
- **Adding a new env var the mothership stamps on a tenant is a security review event.** Edit `@tenant_env_allowlist` in `lib/gbrain/machines.ex` *and* `build_env/2` in the same PR. Contract tests in `test/gbrain/machines_test.exs` enforce that the allow-list never contains a high-stakes mothership-only secret.
- **Adding a new credential vendor means adding its shape pattern to `GBrain.Secrets.@patterns`.** Without it, neither the boot check nor the fire alarm will recognize the new key shape.

Full procedure + threat model + rotation paths in [docs/secrets.md](docs/secrets.md).

## Operating remote targets (Fly/Docker)

When an agent (or a human) reaches across the network to a deployed
target — staging, production, future canaries — three rules apply.

### 0. Per-target credentials live in two places.

- **`.envrc` at the repo root** (gitignored, direnv-format bash)
  holds the per-developer Fly tokens, namespaced as
  `<UPPER_TARGET>_FLY_ACCESS_TOKEN`: `STAGING_FLY_ACCESS_TOKEN`,
  `PRODUCTION_FLY_ACCESS_TOKEN`. Each developer mints their own.
  See `.envrc.example` for the template; copy it to `.envrc` and
  `direnv allow .` (or use `./gb` which loads `.envrc` itself).

- **`targets/<target>/public.env`** (committed) holds **shared,
  non-secret** per-target config — currently just `FLY_ORG`
  (`gbrain` for staging, `gbrain-production` for production).

The `./gb <target> ...` dispatcher (script at the repo root) loads
both files, exports `FLY_ACCESS_TOKEN` from the namespaced var, and
execs whatever you pass:

```sh
./gb staging                            # subshell with env loaded (yellow prompt)
./gb production fly deploy              # one-shot, --config auto-injected
./gb production mix gbrain.brain.ssh BRAIN=42
./gb setup staging                      # one-time per dev: mints a Fly token,
                                        # writes to .envrc
```

The `--config targets/<target>/fly.toml` injection is automatic for
**app-scoped** flyctl subcommands (`deploy`, `status`, `logs`, `ssh`,
`secrets`, `scale`, `machine`, …). **Org-scoped** subcommands (`apps
create`, `mpg`, `tokens`, `orgs`, `wireguard`, …) reject `--config`
and the dispatcher correctly skips it for them. Add new org-scoped
subcommands to the carve-out in `gb` if flyctl introduces them.

`./gb setup` runs `flyctl tokens create deploy --org <org>` — a
**deploy-scoped** token bound to the target's Fly app. Sufficient for
`fly deploy`, app status, machine ops, secrets management on that
app. **Not** sufficient for org-wide operations like pushing to the
runtime image registry (`registry.fly.io/gbrain-runtime-*`) — those
need an org-level token. Mint one ad-hoc via
`flyctl tokens create org --org <org> --name <name>` and stash as
`<UPPER_TARGET>_FLY_ACCESS_TOKEN` if you need the broader scope, or
push to main and let CI handle the runtime image publish (the org
token lives as a GitHub repo secret on the CI side).

`mix targets.*` and `mix gbrain.*` tasks invoked **directly** (without
`./gb`) also work — `GBrain.Targets.CLI.ensure_fly_token!/0` reads
the namespaced var from `.envrc` based on the target arg the task
already takes. The target-specific token always wins over an
inherited bare `FLY_ACCESS_TOKEN` from the parent shell, so a
`./gb staging` session left open won't cross-contaminate a
subsequent `./gb production` invocation.

With direnv installed (`brew install direnv` + `direnv allow .` once),
the `./` prefix vanishes — `gb staging deploy` works from anywhere in
the repo. Without direnv, `./gb` always works.

### 1. Use `./gb` for fly, mix tasks for Elixir work.

Don't reach for raw `flyctl` from a script or a tool without env
loaded. Two officially-supported paths:

- **`./gb <target> <cmd>`** for anything that's just running flyctl
  (deploys, status, logs, secrets list). `./gb` loads the per-target
  env, auto-injects `--config` for `fly`/`flyctl`, and execs your
  command. Subshell mode (`./gb <target>` with no further args) drops
  you into a colored prompt for repeated invocations.

- **mix tasks** for genuine Elixir work that happens to touch a
  target — `mix gbrain.brain.ssh` (looks up the brain's tenant app
  by id, then SSHes), `mix gbrain.brain.tail` (tails the activity
  bus), `mix gbrain.runtime.publish` (builds + pushes runtime
  images), `mix targets.fly_secrets` (reads the encrypted secrets
  file, then pipes to `fly secrets import`). These wrap flyctl
  through `GBrain.Targets.CLI.flyctl!/2`, which loads the
  per-target token via `ensure_fly_token!/0` and enables the
  WireGuard WS fallback so SSH works on networks that block raw UDP.

Don't wrap flyctl as a mix task just to load env — that's `./gb`'s
job. Reaching for naked `flyctl` from the shell trips on missing
`--config` and on "tunnel unavailable" errors. Either route above
has paid those costs already.

When you add a new target-touching mix task, route through `flyctl!/2`
with `tunnel: true` if it speaks to 6PN.

### 2. Compute layer ≠ agent-protocol layer. Use the contexts.

A Harness is two orthogonal axes (also enforced by `:boundary`, see
"Architecture boundaries" below):

- **Compute** — Docker locally, Fly Machine on staging/prod. Hidden
  behind `GBrain.Brains` + `GBrain.Infra.MachineAdapter`.
- **Agent protocol** — OpenClaw today, Hermes tomorrow. Hidden
  behind `GBrain.OpenClaw` / future `GBrain.Hermes`, dispatched
  through `GBrain.AgentControl.client_for/1`.

Tools that touch a Harness go through `Harnesses.*` context functions
(`Harnesses.exec/2`, `Harnesses.list_skills/1`, `Harnesses.chat/2`). Don't
shell out to `docker exec` or `flyctl ssh -C 'openclaw …'` from a
new mix task — the existing `Harnesses` API already routes the call
to the right adapter, threads tenant safety opts, and logs to the
activity bus. If the function you need doesn't exist on `Harnesses`,
add it; don't bypass.

The `:boundary` rule that backs this: `GBrain.OpenClaw` lists
`deps: [GBrain]` but **not** `GBrain.Infra`, so any direct call
from the protocol layer into a compute adapter fails
`mix compile --warnings-as-errors`. Same rule will apply to
`GBrain.Hermes` when it lands.

## Web layer: three sections

The web side of the app is split into three named sections, reflected in routes, file paths, and module names. Adding a new feature? Decide which section it belongs in first.

| Section | URLs | Files | Modules | Audience |
|---|---|---|---|---|
| **Marketing** | `/`, `/abilities/:id`, `/privacy` | `lib/gbrain_web/controllers/marketing/` | `GBrainWeb.Marketing.*` | Public, anonymous-friendly |
| **Auth + billing** | `/auth/google/*`, `/session`, `/checkout/*` | `lib/gbrain_web/controllers/{auth,billing}/` | `GBrainWeb.Auth.*`, `GBrainWeb.Billing.*` | Cross-cutting flows that move users between sections |
| **Workspace** | `/workspace`, `/workspace/account`, `/workspace/orgs/:id` | `lib/gbrain_web/live/workspace/` | `GBrainWeb.Workspace.*` | Signed-in users — what you actually pay for |
| **Admin** | `/admin/*` | `lib/gbrain_web/live/admin/` | `GBrainWeb.Admin.*` | gbrain operators on the email allow-list (`:admin_emails` config; default `brad@overton.xyz`, `jamison@overton.xyz`). Anyone else gets 404. |

**Shared UI** lives in `lib/gbrain_web/components/`:
- `core_components.ex` — Phoenix-generated primitives (flash, generic input, modal). Avoid extending; reach for `Workspace.UI` first for anything user-facing in `/workspace/*`.
- `workspace_layout.ex` (`GBrainWeb.Workspace.Layout`) — the `/workspace` header used by every Workspace.* LiveView.
- `workspace_ui.ex` (`GBrainWeb.Workspace.UI`) — workspace-flavored primitives: `<.page_header>`, `<.primary_button>`, `<.tertiary_link>`, `<.copy_url>`, `<.divided_list>`, `<.mode_radio>`, `<.danger_zone>`. Bake in the accessibility rules (44px tap targets, real labels, no JS-modal destructive actions). See [docs/ui.md](docs/ui.md).
- `confirmation.ex` (`GBrainWeb.ConfirmationComponent`) — the page-based confirmation pattern for destructive actions. `data-confirm` is banned; see [docs/confirmation.md](docs/confirmation.md).
- (Add a `marketing_layout.ex` when marketing has shared chrome to factor out — currently each marketing template has its own minimal header.)

### Style with Tailwind, structure with Phoenix function components

- **Default to Tailwind utility classes.** Add CSS in `assets/css/app.css` only for things utilities can't do well (rendered-markdown scopes like `.prose` / `.chat-prose`, custom theme tokens, complex pseudo-element work). Don't reinvent button/input styling — use the existing tokens from the `paper` theme + DaisyUI primitives.
- **Lift repeated or structurally-meaningful markup into a `Phoenix.Component`** with `attr` / `slot` declarations. Anything iterated by `:for`, anything that's a self-contained visual unit (a message, a composer, a sidebar), or anything reused across two LiveViews should be a component — not raw HEEx duplicated inline.
- **Where they live**: page-private components stay inside the LiveView module (a `def message(assigns)` next to `def render`). When a component graduates to use across multiple pages, move it to `lib/gbrain_web/components/<name>.ex`.
- **What they buy you**: render functions stay short and scannable; props are explicit (no implicit reliance on `@assigns`); slots make composition obvious; you can preview and test them in isolation.

**Routing pattern** in `lib/gbrain_web/router.ex`: each section gets its own `scope` block with the section module as the second argument so all controllers/LiveViews resolve relative to the namespace. The `live_session :workspace` block sits inside the `/workspace` scope so all workspace LiveViews share auth setup.

## Compute layer: Machines as a facade

**Read this before changing anything that talks to a tenant runtime.**

Compute provisioning is its own thing: *"give me a server I can run shit on."* Brain and harness are applications you install on that server. The two concerns stay separated by a single layering rule:

```
Memories (brain app) / Harnesses (harness app)
                  │  Machines.{provision, destroy, http_get, http_post, exec, …}
                  ▼
GBrain.Machines (pure compute facade)
                  │  adapter callbacks
                  ▼
MachineAdapter (Docker dev / Fly staging+prod / Stub test)
```

`GBrain.Machines` is the **only thing application code touches** for compute. Applications never import `GBrain.Infra.MachineAdapter`, never construct URLs, never see headers or transport opts. A request to a tenant runtime looks like:

```elixir
Machines.http_get(machine, 18789, "/health")
```

The facade resolves the address via `adapter.endpoint(machine, port)`, threads dual-stack `connect_options` for IPv6 networks, and returns a `Req.Response`. Same call on Docker dev (`http://127.0.0.1:<host-port>`) and Fly (`http://gbrain-app-<id>.flycast:<port>`); application code is identical.

### One Fly app per tenant

On Fly, each tenant gets its own Fly app — `gbrain-app-<machines.id>` — with exactly one machine inside, named `gbrain-machine-<machines.id>`. App-wide flycast (`<app>.flycast`) resolves to that one machine; no per-instance header gymnastics. Matches [Fly's per-tenant blueprint](https://fly.io/docs/blueprints/per-user-dev-environments/): independent network namespace per tenant, independent secrets, independent deploy lifecycle.

`fly apps list` shows the apps; `fly machine list --app gbrain-app-47` shows the machine. Names match Fly's terminology so readers know which Fly resource is which from the name alone.

In dev, Docker has no "app" concept — each tenant is just a container named `gbrain-machine-<id>` with its own volume and a unique host port. The Machines facade hides that asymmetry.

### Adapter behaviour (small surface)

The adapter exposes lifecycle + a single network primitive:

- `create_machine(spec)` — ensures whatever platform resources are needed (Fly: the app + flycast IP + volume + machine; Docker: the volume + container with port mapping). Returns `{:ok, %{id, endpoint: %{host, port}}}`.
- `destroy_machine(machine)` — tears it all down (Fly: deletes the app, cascades to volume + machine; Docker: stop + rm + volume rm).
- `start_machine / stop_machine / restart_machine` — lifecycle ops.
- `endpoint(machine, port)` — the only network primitive. Returns `{:ok, %{host, port}}` to reach the machine on the given internal port. Each adapter does its own mapping (Fly: app-wide flycast; Docker: hash-derived host port).
- `exec(machine, cmd)` — run a command inside the container.
- `machine_health(machine)` — read the platform's L1 healthcheck verdict.
- `get_status(machine)` — `:started | :stopped | :failed | :missing`.

That's the entire callback set. No `endpoint_for/2 + notes_endpoint_for/2`, no `per_call_opts/0`, no `instance_headers/2`, no `ensure_app/0`. If you find yourself wanting one of those, the abstraction is leaking — push it into `Machines` instead.

## Architecture boundaries

Module dependencies are enforced at compile time by the [`:boundary`](https://hex.pm/packages/boundary) library. `mix compile --warnings-as-errors` (a CI hard gate) fails the build if any module reaches across a boundary it isn't allowed to cross.

The layering:

```
GBrainWeb  ──→  GBrain (Memories, Harnesses, …)  ──→  GBrain.Machines  ──→  GBrain.Infra
 (web)         (application contexts)               (compute facade)      (Fly | Docker)
```

Rules:

- **Web never touches Infra.** Controllers and LiveViews import from `GBrain.*` contexts (`Tenants`, `Accounts`, `Billing`, …). They never call `GBrain.Infra.MachineAdapter`, `GBrain.Infra.GBrain`, etc. directly.
- **Application contexts never touch Infra.** `Memories`, `Harnesses`, and their friends go through `GBrain.Machines` for every compute operation. They never import `MachineAdapter`, never construct tenant URLs, never import `Req` for tenant calls. Enforced by `:boundary` plus a one-line CI grep gate (`Req.` in `lib/gbrain/memories/`, `lib/gbrain/harnesses/`, or `lib/gbrain_web/plugs/memory_proxy.ex` → red build).
- **Infra never calls back into contexts.** `Infra.*` is leaf-level — it talks to Fly, Docker, Google, and returns plain data. If `Infra` code needs something from a context, it's a smell: the call probably belongs in the context, wrapping an Infra primitive.
- **Gateway-protocol layers (OpenClaw, Hermes) never touch Infra either.** `GBrain.OpenClaw.*` and (when it lands) `GBrain.Hermes.*` speak a JSONRPC/WS protocol to the running agent inside a brain's container. They don't care whether that container is a Docker container, a Fly Machine, or a stub — the compute adapter is hidden behind `GBrain.Machines`. Anything that needs to `exec`, `get_status`, etc. inside a brain goes through `Machines.*`. Each gateway-protocol layer is its own `:boundary` sub-boundary with `deps: [GBrain]` (parent context) but **not** `[GBrain.Infra]`, so direct calls into the adapter fail `mix compile --warnings-as-errors`. When you add `GBrain.Hermes`, give it the same boundary declaration as `GBrain.OpenClaw`.
- **Only `exports:` in a boundary declaration are reachable from outside.** Internal helper modules under `GBrain.*` or `GBrain.Infra.*` stay private by default. Adding a new public context module = add it to the `exports:` list in `lib/gbrain.ex`.

### When you see a boundary warning

`forbidden reference to GBrain.Infra.Foo` from a web module means: **don't widen the boundary — add a passthrough**. The pattern:

1. The web layer needed to do something (start a machine, ask the harness, …).
2. That operation belongs in a context — usually `Harnesses`, because it acts on a Harness (or `Orgs`, `Customers`, etc. for their respective concerns).
3. Add a thin function on the context that takes the schema struct and calls the Infra adapter.
4. Update the caller to use `Harnesses.the_new_function(harness)`.

Example — `Harnesses.provision/1`, `Harnesses.destroy_machine/1`, `Harnesses.enqueue_provision/1` all exist for this reason: they wrap `MachineAdapter` / Oban calls so LiveViews don't have to know those modules exist.

**Don't** "fix" a boundary warning by adding the Infra module to `exports:`. The warning is the rule working. Write the passthrough.

### Need a new layer rule? Reach for `:boundary` first.

When you want "module A must not call into module B," the answer is **always** `:boundary`. **Don't write a CI grep, don't write a custom Mix task, don't write an architecture-doc-only rule that nothing enforces.** `:boundary` runs at `mix compile` time, fails the build via `--warnings-as-errors`, and shows the offending file/line in the message. A grep approximates that; `:boundary` does it for real.

Recipe — adding a sub-boundary inside an existing one (e.g., the `GBrain.OpenClaw` rule that protocol layers don't touch `GBrain.Infra`):

1. **Pick the namespace.** A sub-boundary owns everything under `GBrain.<Subname>.*`. It's declared on the parent module (`lib/gbrain/<subname>.ex`).
2. **Add the declaration.** In that file, alongside `defmodule GBrain.<Subname>`:

   ```elixir
   use Boundary,
     deps: [GBrain],          # parent context (Brains, Repo, …); NOT GBrain.Infra
     exports: [Foo, Bar]      # what callers outside the sub-boundary can reach
   ```

   `deps:` is what the sub-boundary is allowed to *call*. `exports:` is what others are allowed to *call into*. Omitting `GBrain.Infra` from `deps:` is what enforces the rule.
3. **Run `mix compile`.** Boundary will surface every existing violation as a `forbidden reference …` warning. The first compile after adding a sub-boundary usually surfaces a few of these — that's the point.
4. **Resolve violations one of two ways:**
   - If the call really should go through a context (the common case): refactor the caller to use `Harnesses.exec/2`, `Harnesses.foo/1`, etc. Add the function to the context if it doesn't exist.
   - If the call is referencing a module that *should* be public but isn't yet exported: add it to the parent boundary's `exports:` list in `lib/gbrain.ex`.
5. **Smoke-test the boundary.** Add a temporary file with a deliberately-forbidden reference, run `mix compile`, confirm the warning appears, then delete the file. Catches the "did I actually wire this up right" class of mistake.

That's the entire procedure. If you ever find yourself reaching for a shell script, a Mix grep task, or "I'll just leave a comment," stop — `:boundary` does this better.

### The point

Agents (and humans) editing the web layer can't accidentally bypass harness lifecycle invariants, audit logging, or rate limiting by calling an adapter directly. Every operation on harness-owned infrastructure routes through a context function that can enforce those invariants in one place.

## Guardrails

This project is set up with a deliberate stack of guardrails — compile-time checks and CI jobs that catch real bugs before they ship. The philosophy: **hard gates only for things that would break prod or leak secrets; everything else is a non-blocking report**. Full config in [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

### Hard gates (blocking — failure = red build)

| Gate | What it catches | Where |
|------|-----------------|-------|
| `mix compile --warnings-as-errors` | Unused vars, undefined references, `:boundary` violations, deprecation warnings | [ci.yml](.github/workflows/ci.yml) `compile` job |
| `mix deps.get --check-locked` + `mix deps.unlock --check-unused` | `mix.lock` out of sync, orphaned entries in lockfile | `compile` job |
| `mix xref graph --format cycles --fail-above 6` | New module-level dependency cycles | `compile` job — ratcheted at 6 (structural Phoenix/Ecto patterns: web router ↔ LVs ↔ components, plus schema `belongs_to`/`has_one` clusters). See the comment on that step in `ci.yml` for the full list. |
| `mix test` (full suite, real Postgres) | Failing tests, coverage reports | `test` job |
| `bun test` per package under `packages/` | JS/TS test failures in any locally-authored npm-style package — see [docs/packages.md](docs/packages.md) | `packages` job |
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

Elixir / OTP, Phoenix 1.7 / LiveView, Postgres (control plane), Oban (background jobs), Fly Machines API (harness runtime in staging/prod) + Docker (dev), Stripe Checkout (billing), Tailwind CSS.

## Key modules

| Module | Purpose |
|--------|---------|
| `Accounts` | Users, OAuth identities, sessions |
| `Customers` | User → Stripe Customer link (created on first payment) |
| `Orgs` | Orgs, memberships (admin/member), payor pointer |
| `Plans` | Plan-tier catalog loaded from `priv/plans/<id>/plan.md` |
| `Harnesses` | Runtime instances — create, list, provision, destroy, entitlement linkage |
| `Harnesses.Harness` / `.Entitlement` | Schemas (Harness points at a `Machines.Machine` via `machine_id`) |
| `Machines` | Compute facade — the single API application code calls for compute. Lifecycle (`provision/destroy/start/stop/restart`), HTTP (`http_get/http_post/http_request/http_stream`), ops (`exec/get_status/machine_health`). Owns the unified `machines` table plus its companions (`machine_health`, `machine_health_transitions`, `machine_fly_details`, `machine_transitions`). Pointed at by both Harness and Memory via `machine_id`. |
| `Machines.Machine` / `.Health` / `.HealthTransition` / `.FlyDetail` / `.Transition` | Schemas |
| `Workers.ProvisionHarness` | Oban job that calls `Harnesses.provision/1` post-checkout |
| `Infra.MachineAdapter` | Behaviour: lifecycle (`create_machine`, `destroy_machine`, `start/stop/restart_machine`), single network primitive (`endpoint(machine, port)`), ops (`exec`, `get_status`, `machine_health`). Called only by `Machines`. |
| `Infra.Adapters.Docker` | Dev adapter — shells out to `docker`. Each tenant is a single container named `gbrain-machine-<machines.id>` with its own volume; per-tenant host-port mapping for network. |
| `Infra.Adapters.Fly` | Staging/prod adapter — Fly Machines API over Req. **One Fly app per tenant**, named `gbrain-app-<machines.id>`, with exactly one machine inside, named `gbrain-machine-<machines.id>`. App-wide flycast (`<app>.flycast`) resolves to that machine. Per [Fly's per-tenant blueprint](https://fly.io/docs/blueprints/per-user-dev-environments/). |
| `Billing.Stripe` | Checkout session creation, Price find-or-create from plan catalog |
| `Memories` | Hosted gbrain instances — create, list, provision, MCP routing. Customer label "Brain." |
| `Memories.Memory` / `.Entitlement` / `.ExternalClient` / `.Pairing` | Schemas + the OAuth pairing dance (Memory points at a `Machines.Machine` via `machine_id`; OAuth client credentials live on the Memory row itself) |
| `Workers.ProvisionMemory` | Oban job that calls `Memories.provision/1` post-checkout |
| `HealthMonitor` | GenServer that ticks every 30s, probes every running machine (L1 + L2), persists transitions, broadcasts on PubSub. Single source of truth for derived health status. |
| `HealthDerivation` | Pure: combine L1 (machine probe) + L2 (app probe) + history → derived `:healthy / :degraded / :starting / :unreachable / :unknown`. The only place hysteresis rules live. |

## Terminology

The word "brain" is overloaded across this project's neighborhood. Read this before reading anything else.

| What you'll see | What it means |
|---|---|
| `gbrain` (lowercase) | The OSS knowledge layer at [garrytan/gbrain](https://github.com/garrytan/gbrain) — Postgres + pgvector + markdown brain repo + 34 skills + MCP server. The thing we host. |
| `GBrain` (CamelCase) | Our Elixir namespace + OTP app. The Phoenix mothership that hosts gbrain instances. |
| `GBrain.Harness` | Our schema for the *hosted unit* — machine + volume + an agent runtime + the gbrain instance running inside. What an org buys. **Was `Brain` before the Phase 1 rename.** |
| `GBrain.Memory` | A hosted gbrain instance — its own machine + volume, running upstream `gbrain serve --http`. Customer label is **"Brain"**. Used internally by our Harnesses *and* exposed externally so third-party agents (Claude Desktop, ChatGPT, someone's own claw) can plug in over MCP at `https://<host>/brains/<id>/mcp`. Independent product unit — many-to-many with Harnesses at runtime. |
| `GBrain.Skillify` | Reserved for the upstream Skillify subsystem if/when we expose it. **Doesn't exist yet**; parked. |
| "your harness" / "harness" (UI copy) | Customer-facing word for the agent runtime hosted unit. |
| "your brain" / "brain" (UI copy) | Customer-facing word for a `GBrain.Memory` — the markdown + search + MCP product. |
| `harness.agent` (the runtime field) | Which agent runtime is *inside* a Harness — `:openclaw` today, future `:hermes`. Reads naturally as "this harness's agent." |
| "agent" (the customer's MCP client) | What the customer brings — Claude Code, Cursor, ChatGPT — and points at a Harness or a Brain over MCP. We don't host this. |

The framing: **a Harness wraps an Agent + integrations and a Brain holds the durable knowledge** (notes, people, companies, timeline). Either can be sold standalone; together they form the full hosted experience.

### Schema/concept dictionary

- **Org** = the billing + membership unit. Owns harnesses. Has a `name` and `slug`. One human is the `payor` (the user whose Stripe customer is billed for the org's harness subscriptions).
- **Org member** = a user who belongs to an org via `org_memberships`. Two roles: `:admin` (CRUD harnesses, manage members) or `:member` (use any harness — V1 is free-for-all).
- **Customer** = a row linking a user to their `stripe_customer_id`. Created the first time the user pays. One customer per user; many subscriptions per customer.
- **Harness** = the runtime instance — what the org creates, names, and uses. Owned by an org. Has at most one `Harnesses.Entitlement` (Stripe subscription pointer) and points at at most one `Machine` via `harnesses.machine_id`. Provisioning happens after Stripe confirms payment.
- **Plan** = a folder under `priv/plans/<id>/plan.md` — the sellable tier. Frontmatter is split into adapter-namespaced blocks: `stripe:` (lookup_key + price_cents), `docker:` (image), `fly:` (size + memory_mb + volume_gb). `Billing.Stripe` find-or-creates against `stripe.lookup_key`; `Harnesses.provision/1` reads `docker.image` + `fly.*` for the machine config. Adding a tier or rolling an image is a PR.
- **Ability** = a folder under `priv/abilities/<id>/` — an outcome-driven, packaged unlock (frontmatter + markdown body). Team-research abilities are the current hero set; personal ones are parked.
- **Machine** = the actual compute (Docker container in dev, Fly Machine in staging/prod). One global `machines` table — pure infra (CPU/memory/volume/network/external_id/status). No FK to any application; the application points at the machine via its own `machine_id` (Harness, Memory, future kinds). Status: `pending → provisioning → running → degraded → stopped → destroyed`. Companions: `machine_fly_details`, `machine_health`, `machine_health_transitions`, `machine_transitions`.
- **Brain (UI) / Memory (code)** = a hosted gbrain instance. Owned by an org. Has at most one `Memories.Entitlement` (Stripe subscription pointer) and points at at most one `Machine` via `memories.machine_id`. Pairing on first boot mints OAuth `client_credentials` against the upstream gbrain's admin surface; the credentials live on the Memory row itself (`memories.internal_client_id` / `internal_client_secret_enc`) and survive container recreates as long as the volume sticks. The secret is encrypted at rest via `GBrain.Encrypted.Binary`. External traffic comes in at `/brains/:id/mcp` via `GBrainWeb.Plugs.MemoryProxy` — token gated by `memory_external_clients` (one per third-party agent).
- **Health status (observation) ≠ Machine status (intent).** `machine.status` is what the lifecycle wants the machine to be doing (`:pending → :provisioning → :running → :degraded → :upgrading → :stopped → :destroying → :destroyed`). `health.status` is what the monitor *currently observes* (`:healthy / :degraded / :starting / :unreachable / :unknown`). They overlap on `:degraded` — same word, different field, different meaning. Read both, not just one. Full breakdown in [`docs/healthcheck.md`](docs/healthcheck.md).
- **Adapter** = an `Infra.MachineAdapter` implementation. The Harness's `machine.adapter` field records which one was used. Per-adapter detail tables (`machine_fly_details`) hold provider-specific metadata.
- **Target** = a deploy destination for the mothership — `staging` or `production`. Both build with `MIX_ENV=:prod`; they differ in which credentials they unlock and which Fly resources they touch. Selected at runtime via `GBRAIN_TARGET`; assets live under `targets/<name>/`. Distinct from `MIX_ENV` — that's the build env, "target" is where it deploys.
- **Work log** = the UI surface that shows the org what its harnesses have been doing — cron fires, crawls, findings, notifications. Read off openclaw's session state; no separate persistence.
- **Control plane** = our Phoenix app (manages users, orgs, harnesses, billing, auth). Sometimes called the *mothership* in the planning docs.
- **Mothership** = synonym for control plane in `docs/plans/`.
