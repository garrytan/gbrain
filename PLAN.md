# Hosted GBrain — MVP Plan

Managed hosting for [gbrain](https://github.com/garrytan/gbrain) targeting workgroups. A shared research brain with a stable URL, crawling and summarizing the sources a team cares about, running under 15 minutes from signup — no terminal involved.

**Pricing is configurable, not hardcoded.** Plans live in config (Stripe Price IDs + display metadata); add/change/remove without code edits. Don't optimize the build around any specific price point.

We collect money from a team, spin up a dedicated Fly Machine per team, and make onboarding plus ongoing configuration a button-click. Then we run the fleet (health, backups, upgrades, support).

**Core thesis:** gbrain is powerful but requires a terminal and deep knowledge. We remove both. A team that wants a shared research agent signs up, invites members, picks what to watch, and the brain runs. If that flow is effortless, gbrain is awesome and we're the reason the team gets to use it together. If it's not, there's no reason to pay us.

**First use cases (see [docs/plans/group-think-pivot.md](docs/plans/group-think-pivot.md)):** editorial research on SF government meetings (Garry's List) and planning/zoning alerts for Silicon Valley real estate developers. Features are designed off these, not the other way around. Personal-brain use cases (Gmail ingestion, people-notes, weekly digests) are parked — same infra will run them later when we reactivate.

---

## Stack

- **Phoenix 1.7 + LiveView** (Elixir) — web app, setup chat, admin
- **Postgres** — control plane (users, tenants, billing, health, backups index)
- **Oban** — provisioning, health checks, backups, Stripe reconciliation
- **Stripe Checkout** (hosted) — subscription billing; webhook is source of truth
- **Fly Machines + Fly Volumes** — one machine + one volume per tenant; runs the OpenClaw gateway (warm agent backend for chat) with gbrain reachable as an MCP tool, all under supervisord
- **[OpenClaw](https://openclaw.ai)** (bundled inside tenant image) — Node.js, agent runtime that powers the LiveView chat. Runs as a warm WebSocket gateway under supervisord so chat requests avoid the ~8s per-turn cold start. Exposes gbrain to Claude via an MCP bridge configured at container boot. `gbrain autopilot` runs alongside it for scheduled ingest + enrichment loops.
- **Fly Volume Snapshots** — automatic daily backups, 60-day retention
- **Anthropic API** — drives the setup chat (server-side, our key, prompt-cached)
- **Ueberauth** — email/password + Google + Apple

Why Phoenix over Rails: Fly-native, OTP fits provisioning supervision, LiveView removes the need for separate WebSocket plumbing for the setup chat and live status pages.

---

## Architecture

```
Landing → Sign up (email/password or Google OAuth — just auth, not ingestion)
                                                    ↓
                                            Create team (name, slug)
                                                    ↓
                                            Pick a plan
                                            (plans are folders under priv/brains/*;
                                             price + machine size come from frontmatter)
                                                    ↓
                                            Stripe Checkout — team is the customer
                                                    ↓  (webhook: checkout.session.completed)
                                            Provision Fly Machine + Volume from the
                                            selected plan's Dockerfile; write team
                                            context + secrets into the machine.
                                                    ↓
                                            Invite members + pick abilities to unlock
                                            (e.g. "Watch SF government meetings")
                                                    ↓
                                            "You're live!" — work log starts
                                                    ↓
                                            Dashboard (ongoing use: work log, outputs, triggers)
```

**A tenant belongs to a team, not a user.** The team row is created at signup; the tenant (brain) is created after Stripe confirms. Billing attaches to the team. Membership changes (invite / remove / role change) don't touch the tenant. If signup stalls pre-checkout, nothing is spun up; nothing to clean up.

Per tenant:
- Subdomain: `{slug}.brain.<ourdomain>`
- Fly Machine: shared-cpu-2x / **8GB** (gbrain + Bun + PGLite + OpenClaw + embedding work)
- Fly Volume: 25GB at `/data` (holds PGLite DB + markdown brain repo + openclaw state)
- **Two processes on the machine:**
  - `openclaw gateway` — warm agent runtime for LiveView chat; spawns `gbrain serve` as an MCP subprocess on demand. External clients (Claude Desktop, Cursor, Windsurf) connect via the same gateway.
  - `gbrain autopilot` — scheduled ingest + enrichment loops (email backfill, nightly enrichment, etc.)
- Supervised by `supervisord` so both restart cleanly
- Bearer token for MCP, generated via `gbrain` CLI on the machine
- **Auto-stop when idle** (see Sleep strategy below) — biggest single cost lever

**Why OpenClaw:** gbrain's value prop includes autonomous operation — "wake up and the brain is smarter than when you went to bed." Without an agent running continuously, signal-detector doesn't fire, nightly briefings don't generate, enrichment doesn't happen. Claude Desktop / Cursor are reactive clients. OpenClaw is the autonomous driver: warm, always-on WebSocket gateway so chat has no cold start, `gbrain serve` spawned on demand as an MCP subprocess, and `gbrain autopilot` running alongside for scheduled ingest + enrichment.

---

## Build order

Build order: value-creation first, monetization later. Get the product right before adding billing.

**Tests are mandatory.** Write ExUnit tests alongside every module, every feature, every phase. Not after. Not later. Along the way.

### Phase 1 — Phoenix + Docker adapter + end-to-end local provisioning

The whole interesting problem is Phoenix orchestrating gbrain + OpenClaw. Fly is a known quantity; it's just HTTP calls swapped in for `docker` CLI calls. Build and validate everything locally with the Docker adapter. Fly comes later.

**1a — Build the `gbrain-runtime` image (half day)**

```dockerfile
FROM oven/bun:1

RUN apt-get update && apt-get install -y \
    python3 python3-pip python3-venv git supervisor curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN curl -LsSf https://astral.sh/uv/install.sh | sh
ENV PATH="/root/.local/bin:${PATH}"

RUN git clone https://github.com/garrytan/gbrain.git /opt/gbrain \
    && cd /opt/gbrain && git checkout <pinned-gbrain-ref> \
    && bun install && bun link

RUN git clone https://github.com/overtonxyz/openclaw.git /opt/openclaw \
    && cd /opt/openclaw && git checkout <pinned-openclaw-ref> \
    && bun install

COPY supervisord.conf /etc/supervisor/conf.d/services.conf

ENV GBRAIN_HOME=/data
EXPOSE 8787

ENTRYPOINT ["/usr/bin/supervisord", "-n", "-c", "/etc/supervisor/conf.d/services.conf"]
```

`supervisord.conf` autostarts `openclaw gateway run` (warm, loopback-bound). OpenClaw spawns `gbrain serve` as an MCP subprocess on demand. `gbrain autopilot` runs alongside for scheduled ingest + enrichment. All processes log to stdout.

Quick hand-validation: `docker run` the image with a named volume, confirm gbrain responds on :8787 and the OpenClaw gateway is alive. That's it — don't overthink this step.

**1b — Phoenix scaffold (half day)**

- `mix phx.new gbrain --live`
- Deps: `req`, `oban`, `cloak_ecto`
- Fly Postgres locally via Docker Compose (or just local Postgres)
- `tenants` table with infra columns only

**1c — `MachineAdapter` behaviour + Docker implementation (1–2 days)**

Behaviour callbacks: `create_volume`, `destroy_volume`, `create_snapshot`, `create_machine`, `start_machine`, `stop_machine`, `restart_machine`, `destroy_machine`, `exec`, `get_status`.

`MachineAdapter.Docker` shells out to `docker`:
- `create_volume` → `docker volume create code-{slug}`
- `create_machine` → `docker run -d --name mach-{slug} -p <dynamic-port>:8787 -v code-{slug}:/data gbrain-runtime:<ref>`
- `exec` → `docker exec mach-{slug} <cmd>`
- `get_status` → `docker inspect --format '{{.State.Status}}'`
- Subdomain locally: `localhost:<dynamic-port>` stored on the tenant row

Keep it tiny. No clever abstractions. Same tagged-tuple return shape as the eventual Fly adapter.

**1d — `Infra.GBrain` higher-level ops (1 day)**

Adapter-agnostic orchestration:
- `provision(slug)` → adapter.create_volume, adapter.create_machine, poll `/health`, adapter.exec(`gbrain init`), adapter.exec(`auth.ts create`), return token
- `teardown(machine_id, volume_id)` → snapshot + destroy
- `health_check(machine_id)`
- Container entrypoint handles agent config at boot: seeds `openclaw` auth profile from `$ANTHROPIC_API_KEY`, sets the default model, and registers `gbrain serve` as an MCP server. No separate Elixir-side `configure_*` call needed.

**1e — Oban jobs + admin LiveView (1 day)**

- `ProvisionJob`, `TeardownJob`
- Admin LiveView at `/admin/tenants`: list all, create (slug form), start, stop, restart, destroy, tail logs
- PubSub updates for live status

**End of Phase 1 — what you see:**

- Open `localhost:4000/admin/tenants` in your browser
- Click "Create tenant" → type `test1` → hit go
- Watch progress stream in live: "Creating volume... Starting machine... Waiting for gbrain... Running init... Configuring agent... Ready!"
- See `test1` appear in the list with a "Running" badge and a `localhost:41287` link
- Copy the generated MCP config JSON, paste into Claude Desktop → query the brain, it works
- Hit "Stop" on `test1`, status flips. Hit "Start", it resumes. State persists.
- Spin up 4 more tenants in parallel, tear them all down with one button each
- **All of this happens on your laptop with no Fly account, no network, no cost**

**What's NOT there yet:** auth, billing, channel connections dashboard, Fly adapter, wildcard subdomains, health monitoring. Those are separate phases layered on top of this working fleet manager.

**Kill criteria:** if end-to-end provisioning (click → running tenant with MCP reachable) doesn't work in under ~60 seconds locally, something is wrong with either the image design or the adapter — rethink before layering more on top.

### Phase 2 — Teams layer + signup templates

The surface the pivot introduces. Signup is not Gmail-OAuth-as-account-creation anymore; it's plain auth plus a team layer.

**Data model additions** (migration + context):

- `teams(id, slug, name, stripe_customer_id, stripe_subscription_id, inserted_at)` — the billing + ownership unit.
- `team_members(id, team_id, user_id, role)` — role is `:owner | :member` to start. Owner can invite, change plan, delete team. Member can use the brain + read the work log.
- `team_invites(id, team_id, email, token, invited_by_id, accepted_at, expires_at)` — invite-by-email flow.
- `tenants.team_id` replaces `tenants.user_id` as the ownership FK. Coordinate with [data-model-cleanup.md](docs/plans/data-model-cleanup.md) so this and the Machine split land in one coherent pass.

**Signup LiveView chain:**

1. Landing → Sign up form (email/password or Google OAuth — plain auth, no channel consents).
2. First-time users land on "Create your team" — name + slug (auto-suggest from name).
3. Team created → "Pick a plan" (the `priv/brains/*` catalog, read-only, no provisioning yet).
4. Plan picked → Stripe Checkout with `client_reference_id = team_id`.
5. Webhook fires → team gets a tenant row, ProvisionJob runs.
6. During provisioning → "invite teammates" UI is live so the owner can do that in parallel.

**Invite flow:**

- Owner sends invite → email with signed token.
- Recipient signs up (if new) or logs in (if existing) → lands on team acceptance page.
- Acceptance creates the `team_members` row.
- No per-member OAuth dance at invite. Members can optionally connect integrations later if a specific ability needs them.

**What this phase isn't:** channel connection cards. Those were Phase 2 in the personal-brain plan and they're not the first thing a team sees anymore. A handful of abilities will still need per-member connections eventually (e.g. notify-me-on-Slack), but those live inside ability config, not a top-level signup gate.

### Phase 3 — Team-research features (the moat over DIY)

These are the things that make a team brain actually useful. Each one widens the gap between "pay us" and "build this yourself."

**3a — Work log**
- "What has the agent been doing for us?" — the dashboard centerpiece.
- Reads openclaw's session state (per-tenant JSONL transcripts); no separate persistence.
- Shows: cron fires, pages crawled, findings produced, notifications sent.
- Filterable by member, by ability, by time range.

**3b — Scheduled research (cron triggers)**
- Abilities register cron schedules at install time ("every weekday at 6am, crawl the SF meetings portal").
- Team UI shows what triggers are active, when they last ran, what they produced.
- Team members can add ad-hoc one-off triggers ("catch up on Planning Commission since last Tuesday").

**3c — Markdown output viewer + git history**
- gbrain writes findings as markdown pages; the tenant volume holds a git repo.
- Browser-side renderer: navigate the markdown tree, view file, see git history of that file.
- Sharing: private by default; per-page share link with optional password.
- See [docs/tenants/pages.md](docs/tenants/pages.md) for the git-as-substrate model.

**3d — Outbound notifications (email first, Slack later)**
- We ship email transport so the team doesn't set up SMTP.
- Abilities declare "notify this member(s) when a finding matches these filters."
- MVP is email-only; Slack comes once we've watched a few teams use the product.

**3e — Automatic updates**
- Pinned gbrain ref per tenant (`tenants.gbrain_ref`).
- Admin triggers: build new image → deploy to canary tenant → roll out.
- Team sees "Your brain was updated" note in the dashboard.

**3f — Import sources (CSV, URL lists)**
- Drag-and-drop: a CSV of town URLs to watch, or a list of PDFs to ingest.
- We run the appropriate gbrain ingest command inside the tenant machine.
- Turns "learn gbrain's CLI" into "upload a file."

### Phase 4 — Marketing landing + plan picker (1–2 days)

The public surface.

- Marketing landing with copy, FAQ, and plan pricing pulled from `priv/brains/*` frontmatter.
- Clear explanation of what a "team brain" does: "Your agent watches the sources your team cares about and tells you what matters." Two flagship use cases on the page (gov meetings, real estate).
- Sign-up button → team creation flow from Phase 2.
- Deploy to Fly under `<ourdomain>`.

### Phase 5 — Brains catalog + Stripe Checkout + billing (2–3 days)

- Dep: `stripity_stripe`
- `priv/brains/<id>/brain.md` frontmatter carries Stripe Price ID, machine size, volume size, display copy. `GBrain.Brains` loads them at compile time the same way `GBrain.Abilities` does.
- "Pick your plan" page renders the catalog with prices; clicking one opens a Stripe Checkout session referencing the `team_id` in `client_reference_id`.
- `/webhooks/stripe` — verify signature, idempotent. Handle: `checkout.session.completed` (→ provision), `subscription.updated`, `subscription.deleted`, `invoice.payment_failed`.
- Stripe Billing Portal for self-serve management.
- Stripe Tax enabled.

### Phase 6 — Post-payment provisioning + "You're live!" (2–3 days)

Triggered by `checkout.session.completed`, not by the user clicking a button. The owner sees "Launching your brain…" immediately after checkout redirects back to us.

- Stripe webhook → `ProvisionJob` enqueued with `team_id`.
- `ProvisionJob` creates a `tenant` row owned by the team, calls `Infra.GBrain.provision(tenant, brain)` — where `brain` carries the Dockerfile path from `priv/brains/<id>/`.
- Team context (name, slug, owner email, member count) is written to the tenant machine as env; abilities that need it can read it.
- `ProvisionJob` broadcasts progress via PubSub → live updates on the waiting-room page.
- On success: **"You're live!"** → team dashboard. Owner is nudged to invite members + pick abilities.
- Wildcard cert on `*.brain.<ourdomain>` (one-time setup).
- Failure: "Something went wrong — we've been notified" + support link + automatic Stripe refund if provisioning never succeeds.
- Machine starts with `min_machines_running = 1` during first-run setup, flips to `0` once idle detection kicks in.

### Phase 7 — Health, backups, ops (3–4 days; before public launch)

**Health checks:**
- Fly Machines API for status (no wake) — `started` / `stopped` / `failed`
- MCP probe + `gbrain doctor` when machine is awake (piggyback on cron wakes)
- 3 consecutive failures → `:degraded`, alert, auto-restart

**Backups:**
- Fly volume snapshots — automatic daily, 60-day retention
- Manual snapshot before risky ops via `Infra.FlyMachines.create_snapshot/1`
- Self-serve "download my brain" → tarball of markdown repo

**Admin LiveView (extends Phase 2):**
- Tenant list with status, health, plan, billing state
- Per-tenant: restart, logs, health history, snapshot, restore, suspend
- Bulk: degraded tenants, dead-letter Oban jobs

**Stripe reconciliation cron (daily):**
- Stripe subs ↔ tenant state, flag drift, kill orphans

### Phase 8 — Fly adapter + launch readiness (~3 days)

**Fly adapter swap:**
- Implement `MachineAdapter.Fly` — same behaviour, HTTP calls to Fly Machines API instead of `docker` CLI
- Config swap in `config/prod.exs`
- Wildcard cert on `*.brain.<ourdomain>`, DNS setup
- Smoke test: provision + teardown via prod adapter, confirm identical behavior to local

**Launch:**

- Status page
- Landing page polish: hero, demo video, ToS, privacy, refund policy
- Support inbox (Plain or Front)
- Refund flow (Stripe refund + teardown)
- Runbook: top 5 incidents

---

## Multi-region readiness

We launch single-region but architect so tenant compute can move close to users without a rewrite. gbrain's per-tenant design (one Machine, one volume, self-contained PGLite) already does most of the work — each tenant is a portable unit.

### What we do now (free or near-free)

1. **Store `region` on every tenant row.** Even though it's the same region for everyone at launch, the column exists and all provisioning code reads it. Moving a tenant = change the column + migrate the volume.
2. **No cross-tenant shared state.** Each tenant Machine is fully independent — no shared cache, no shared queue, no fan-out between tenants. This is already the design; just don't break it.
3. **Control plane stays centralized, and that's fine.** Billing, auth, admin, health aggregation — all low-frequency, latency-insensitive. Single Postgres, single Phoenix app. Don't distribute the control plane; it's not on the hot path.
4. **Setup chat proxies through control plane → tenant MCP.** This adds one hop. Accept it now; it's a one-time flow (setup), not ongoing usage. When it matters, the chat can connect directly to the tenant's regional endpoint.
5. **Tenant MCP endpoint is the user-facing hot path.** Claude Desktop / Cursor talk directly to `{slug}.brain.<domain>` — that's Fly-proxy → tenant Machine, no control plane hop. Already regional by default if the Machine is in the user's region.
6. **DNS: wildcard, not per-region.** `*.brain.<domain>` resolves via Fly's anycast. When we place a Machine in `cdg` instead of `iad`, Fly routes to it automatically. No DNS changes needed per region.
7. **Volume migration path exists.** Fly supports `fly volumes fork --region <new>` to clone a volume cross-region. We don't build tooling for this now, but the path is: fork volume → create Machine in new region → swap DNS → destroy old. Add a `migrate_region` Oban job later.

### What we don't do now

- No read replicas or Postgres distribution (tenant data is PGLite on a volume, not in our Postgres)
- No region picker in signup (auto-detect from IP or default to `iad`; add a dropdown later)
- No multi-region control plane (unnecessary complexity for admin/billing traffic)
- No edge workers or CDN (tenant MCP is WebSocket-like, not cacheable)

### When to revisit

- First customer outside North America, or first complaint about MCP latency from EU/APAC — add region picker + provision in their region
- 100+ tenants — consider a second control-plane region for resilience (not latency)
- Never for data replication — each brain is single-writer, single-reader; no consistency problem to solve

### Deferred (post-launch)

- Upgrade pipeline with canary cohort (needed by tenant ~#20)
- Concierge migration tooling (Notion/Obsidian/Logseq imports via gbrain `migrate`)
- BYO git brain repo
- Pro tier with Twilio voice, larger machine, higher LLM cap
- ChatGPT support (requires upstream OAuth 2.1 in gbrain)
- Multi-region

---

## Sleep strategy (cost lever)

A always-on 8GB Fly Machine runs ~$30–40/mo. At $169 revenue that's still healthy, but if we can get average runtime to ~20% we cut infra by 5x and turn one customer's bill into nearly all margin. The catch: gbrain runs **autonomous crons** (signal-detector, daily-task-prep, briefings, X polling), so we can't just sleep on HTTP idle and forget — we'd silently break the product.

### Fly primitives we'll use

- `auto_stop_machines = "stop"` + `auto_start_machines = true` on the tenant service. Fly-proxy stops the Machine after `min_machines_running = 0` and incoming requests cold-start it (~300ms–2s).
- Volume stays mounted across stop/start; PGLite picks up where it left off. State is preserved.
- Cold-start cost is paid by the *next* request, not us.

### The cron problem

gbrain crons are scheduled *inside* the tenant machine. If the machine is stopped, the cron doesn't fire. Two options:

1. **Hoist the scheduler to our control plane.** We store each tenant's cron schedule in our Postgres. An Oban cron in our app, at the right time, calls Fly Machines API to start the tenant machine, waits for `/health`, then triggers the gbrain skill via MCP, then lets the machine idle back to sleep. **Pro:** machine sleeps the rest of the time. **Con:** we own the scheduling, divergence risk if gbrain changes how crons work.
2. **Wake-on-schedule wrapper inside the machine.** Tiny supervisor process inside the image reads the cron list at boot, computes "next fire time," and writes it back to a sentinel file. Our control plane reads that sentinel via API and schedules a wake. Same outcome, less coupling.

**Decision: option 1.** We own scheduling in our Oban control plane. Hourly sync job reads each tenant's gbrain cron registry (via MCP or `fly exec`) and mirrors it into `tenant_cron_schedules`. Worth the coupling to gbrain's cron model — the infra savings (~5x) pay for the resync work if gbrain changes it.

### Idle policy

- Stop after **5 min of no MCP/HTTP activity** AND no scheduled cron in the next 5 min
- Hard floor: machine wakes for cron, runs to completion, stays up 5 more min in case it triggered a chain (e.g. signal-detector → enrich → write)
- User-facing latency: first MCP call after idle has a ~1–2s wake. Acceptable for chat/agent use; document it.
- Setup chat phase: keep machine forced-on (`min_machines_running = 1`) until setup completes, then flip to auto-stop.
- "Always-on" toggle in dashboard for users who want zero cold-start (no upcharge at MVP — bundle into the $169).

### Health checks under sleep

- HTTP `/health` would force the machine awake every minute — defeats the purpose.
- Use Fly Machines API `GET /machines/{id}` for liveness (state = `started`/`stopped`/`failed`) — free, no wake.
- MCP probe and `gbrain doctor` only run when the machine is already awake (piggyback on cron wakes), or daily during a forced wake window.
- Alert on `state = failed` or "should be running for cron but isn't started."

### What this changes in the build

- **Phase 3:** add `auto_stop_machines` + `auto_start_machines` to Machine config. Add `min_machines_running = 1` during setup, flip to 0 after.
- **Phase 4:** setup chat must lock the machine awake for its duration, then release.
- **Phase 5:** revise health-check crons to be sleep-aware (Fly API liveness instead of HTTP). Add a `tenant_cron_schedules` table + Oban scheduler that wakes machines on schedule.
- **Schema:** add `tenants.always_on boolean default false`, `tenants.last_active_at`, `tenant_cron_schedules(tenant_id, cron_expr, skill, last_run_at, next_run_at)`.

### Cost target

Average runtime per tenant: aim for **15–25% of wallclock** via auto-stop. Track `last_active_at` and daily uptime hours per tenant; revisit if usage trends >50%.

### Other cost moves (kept simple)

Auto-stop is the one real lever. Beyond that, just defaults — no complex tuning:

- `shared-cpu-2x` (not performance) on tenant Machines
- Single region at launch (closest to most customers); add regions only when latency complaints arrive
- Single shared Postgres for the control plane (small Fly Postgres), not per-customer
- Tigris for backups (cheap egress vs S3)
- No CDN, no edge cache, no read replicas at MVP

Don't pre-optimize beyond this. Measure for 30 days post-launch, then revisit the top spend line.

---

## Inference economics

We're betting inference costs keep dropping (they have, ~10x in 18 months) so we don't engineer around them at MVP. Two things we still do:

- **BYO API key.** User provides Anthropic/OpenAI key during setup, pays their provider directly. Zero margin risk, no metering plumbing.
- **Setup chat is on us.** Use prompt caching on the gbrain install doc to keep per-signup cost in the cents. Track in `setup_sessions.llm_cost_cents`; hard-escalate to human at $5.

Revisit if (a) inference costs plateau or rise, or (b) we want to offer a "managed inference" tier later. Don't pre-build either.

---

## Schema

```
-- Users: anyone with a login.
users(id, email, password_hash, name, inserted_at)
user_identities(id, user_id, provider, uid, token_encrypted_jsonb, inserted_at)

-- Teams: the billing + ownership unit. Owns one tenant.
teams(
  id, slug, name,
  stripe_customer_id, stripe_subscription_id,
  inserted_at, updated_at
)

team_members(
  id, team_id, user_id,
  role,                              -- :owner | :member
  inserted_at
)
-- unique(team_id, user_id)

team_invites(
  id, team_id, email, token,
  invited_by_user_id,
  accepted_at, expires_at, inserted_at
)

-- Brains catalog is filesystem (priv/brains/*) — no table. The brain_id
-- on tenants is the folder name.

tenants(
  id, team_id, slug, status, brain_id,
  fly_machine_id, fly_volume_id, region,
  gbrain_ref, mcp_token_encrypted,
  llm_provider, llm_key_encrypted, llm_monthly_cap_cents,
  always_on, last_active_at,
  last_healthy_at, suspended_at, inserted_at
)
-- status: pending | provisioning | running | degraded | suspended | past_due | archived

tenant_health_checks(tenant_id, kind, ok, latency_ms, payload_jsonb, inserted_at)
-- partition by month

tenant_backups(tenant_id, snapshot_id, size_bytes, location, verified_at, inserted_at)

tenant_cron_schedules(tenant_id, cron_expr, skill, last_run_at, next_run_at, last_status)

incidents(id, tenant_id, severity, opened_at, closed_at, summary, postmortem_url)

stripe_events(id PRIMARY KEY, type, payload_jsonb, processed_at)
```

Encrypted columns (`mcp_token_encrypted`, `llm_key_encrypted`, OAuth tokens on both `user_identities` and `setup_sessions.connected_channels`): use `cloak_ecto` with key in Fly secrets.

---

## Environment / secrets

Application secrets live in **encrypted credentials files** rather than the
process environment. See `lib/gbrain/credentials.ex`, the README "Credentials"
section, and [docs/architecture.md → Targets](docs/architecture.md) for the
full model.

- **Local dev/test (Mix env layout):** `config/credentials/<env>.{yml.enc,key}`
  for `dev` and `test`. Edit with `mix credentials.edit ENV=<env>`.
- **Deploy targets (target layout):** `targets/<target>/credentials.{yml.enc,key}`
  for `staging` and `production` (both run `MIX_ENV=prod`). Edit with
  `mix targets.edit <target>`. Master key ships as the `GBRAIN_TARGET_KEY` Fly
  secret; `GBRAIN_TARGET=<name>` selects which file to decrypt.
- Both layouts hold the same shape — `cloak_key`, `stripe.*`, `google_oauth.*`,
  `anthropic_api_key`, etc. — encrypted with AES-GCM.
- `ANTHROPIC_API_KEY` is the one value surfaced into the OS environment at boot
  (via `Credentials.export_env/1`) so that provisioning code can forward it to
  tenant containers.

Infrastructure/platform creds that need to be available at `mix release` time
or to ops tooling still live in the environment:

- `FLY_API_TOKEN`, `FLY_ORG`, `FLY_TENANTS_IMAGE`
- `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID`, `Tigris_BUCKET`, `Tigris_ACCESS_KEY`, `Tigris_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_MONTHLY`, `STRIPE_PRICE_ANNUAL` (webhook routing / price IDs — not secrets in the same sense)
- `SLACK_ALERT_WEBHOOK` or PagerDuty key

---

## Risks

- **gbrain churn.** Brand new, agent-operated. Pin a commit, gate upgrades behind canary. Subscribe to repo releases.
- **MCP coverage gap.** If MCP can't drive full install, we patch upstream or drive via `fly exec` — decide in Phase 0.
- **No OAuth 2.1 in gbrain.** No ChatGPT support yet. Restrict marketing claims to Claude/Cursor/Windsurf.
- **Setup chat cost runaway.** Hard cap per session; escalate to human after budget burn.
- **Volume loss.** Single point of failure per tenant. Backups are non-negotiable; restore drills must actually run.
- **Support load.** Premium price = premium expectation. Budget 30 min of human time per signup; revisit if >60 min.

---

## Definition of done for launch

Don't enable signups until all are true:

- [ ] End-to-end signup → checkout → provisioned → setup chat → working MCP in Claude Desktop, by a non-technical tester
- [ ] Health checks running, alerts firing on intentional outage
- [ ] Backups running nightly, one successful restore drill recorded
- [ ] Refund flow tested end-to-end (Stripe refund + machine teardown + volume archive)
- [ ] Status page live
- [ ] Support inbox monitored
- [ ] Soft SLA + ToS + privacy policy + refund policy published
- [ ] Runbook for the top 5 incidents (machine down, volume full, MCP token compromised, payment failed, gbrain crashed)
