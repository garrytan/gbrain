# Hosted GBrain — MVP Plan

Managed hosting for [gbrain](https://github.com/garrytan/gbrain) targeting non-technical buyers. A working brain with a stable URL, ready for Claude Desktop / Cursor in under 15 minutes, no terminal involved.

**Pricing is configurable, not hardcoded.** Plans live in config (Stripe Price IDs + display metadata); add/change/remove without code edits. Don't optimize the build around any specific price point.

We collect money, spin up a dedicated Fly Machine per customer, and make connecting services (Gmail, Slack, WhatsApp, Claude Desktop) a button-click. Then we run the fleet (health, backups, upgrades, support).

**Core thesis:** gbrain is powerful but requires a terminal. We remove the terminal. If the setup flow is effortless, gbrain is awesome and we're the reason people can use it. If it's not, there's no reason to pay us — they'd just DIY. The channel connection experience is the product; everything else is plumbing.

---

## Stack

- **Phoenix 1.7 + LiveView** (Elixir) — web app, setup chat, admin
- **Postgres** — control plane (users, tenants, billing, health, backups index)
- **Oban** — provisioning, health checks, backups, Stripe reconciliation
- **Stripe Checkout** (hosted) — subscription billing; webhook is source of truth
- **Fly Machines + Fly Volumes** — one machine + one volume per tenant; runs the OpenClaw gateway (warm agent backend for chat) with gbrain reachable as an MCP tool, all under supervisord
- **[OpenClaw](https://openclaw.ai)** (bundled inside tenant image) — Node.js, agent runtime that powers the LiveView chat. Runs as a warm WebSocket gateway under supervisord so chat requests avoid the ~8s per-turn cold start. Exposes gbrain to Claude via an MCP bridge configured at container boot.
- **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** (also bundled, off by default) — MIT, Python, stays idle until the user connects a messaging channel (Telegram/Discord/WhatsApp/etc.); then `hermes gateway run` turns on to route those channels.
- **Fly Volume Snapshots** — automatic daily backups, 60-day retention
- **Anthropic API** — drives the setup chat (server-side, our key, prompt-cached)
- **Ueberauth** — email/password + Google + Apple

Why Phoenix over Rails: Fly-native, OTP fits provisioning supervision, LiveView removes the need for separate WebSocket plumbing for the setup chat and live status pages.

---

## Architecture

```
Landing (ability gallery) → Pick an ability (e.g. "Keep notes on everyone you talk to")
                                                    ↓
                                            Connect the channels it needs
                                            (Gmail OAuth, Slack OAuth, Calendar…)
                                            ← first OAuth also creates the account;
                                              email/name come from the provider.
                                                    ↓
                                            "Here's your brain" — pick a tier
                                            (brain tiers are folders under priv/brains/*;
                                             price comes from frontmatter)
                                                    ↓
                                            Stripe Checkout ($169/mo biz-pro by default)
                                                    ↓  (webhook: checkout.session.completed)
                                            Provision Fly Machine + Volume from the
                                            selected brain's Dockerfile; migrate
                                            setup_session tokens → tenant secrets;
                                            install the pitched ability.
                                                    ↓
                                            "You're live!" — ability already configured
                                                    ↓
                                            Dashboard (ongoing use)
```

**Pre-payment state lives in `setup_sessions`, not `tenants`.** A tenant row only exists after Stripe confirms. The setup session accumulates the user's OAuth identities, the pitched ability, and the channel tokens — all of which are migrated onto the newly-provisioned tenant in one transaction when the webhook fires. If the user abandons before checkout, nothing is spun up; nothing to clean up.

Per tenant:
- Subdomain: `{slug}.brain.<ourdomain>`
- Fly Machine: shared-cpu-2x / **8GB** (gbrain + Bun + PGLite + Hermes agent + embedding work)
- Fly Volume: 25GB at `/data` (holds PGLite DB + markdown brain repo + Hermes state)
- **Two processes on the machine:**
  - `gbrain serve` — MCP HTTP server (external clients: Claude Desktop, Cursor, Windsurf connect here)
  - `hermes` — autonomous agent (runs crons, handles webhooks, connects to local gbrain via MCP)
- Supervised by `s6-overlay` (or `supervisord`) so both restart cleanly
- Bearer token for MCP, generated via `gbrain` CLI on the machine
- **Auto-stop when idle** (see Sleep strategy below) — biggest single cost lever

**Why Hermes bundled:** gbrain's value prop includes autonomous operation — "wake up and the brain is smarter than when you went to bed." Without an agent running continuously, signal-detector doesn't fire, nightly briefings don't generate, enrichment doesn't happen. Claude Desktop / Cursor are reactive clients. Hermes is the autonomous driver. Chosen over OpenClaw/AlphaClaw because: simpler (single Python CLI vs multi-process stack), more mature (~90k stars, Nous Research), better security posture, smaller footprint, first-class MCP integration, and gbrain's lineage is OpenClaw → Hermes (Hermes ships `claw migrate` specifically).

---

## Build order

Build order: value-creation first, monetization later. Get the product right before adding billing.

**Tests are mandatory.** Write ExUnit tests alongside every module, every feature, every phase. Not after. Not later. Along the way.

### Phase 1 — Phoenix + Docker adapter + end-to-end local provisioning

The whole interesting problem is Phoenix orchestrating gbrain + Hermes. Fly is a known quantity; it's just HTTP calls swapped in for `docker` CLI calls. Build and validate everything locally with the Docker adapter. Fly comes later.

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

RUN git clone https://github.com/NousResearch/hermes-agent.git /opt/hermes \
    && cd /opt/hermes && git checkout <pinned-hermes-ref> \
    && uv sync

COPY supervisord.conf /etc/supervisor/conf.d/services.conf

ENV GBRAIN_HOME=/data
ENV HERMES_HOME=/data/hermes
EXPOSE 8787

ENTRYPOINT ["/usr/bin/supervisord", "-n", "-c", "/etc/supervisor/conf.d/services.conf"]
```

`supervisord.conf` autostarts `openclaw gateway run` (warm, loopback-bound). OpenClaw spawns `gbrain serve` as an MCP subprocess on demand. Hermes's `gateway run` and `gbrain autopilot` are defined but `autostart=false` — they turn on only when the user configures a messaging channel or connects a repo. All processes log to stdout.

Quick hand-validation: `docker run` the image with a named volume, confirm gbrain responds on :8787 and Hermes is alive. That's it — don't overthink this step.

**1b — Phoenix scaffold (half day)**

- `mix phx.new gstack --live`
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
- Watch progress stream in live: "Creating volume... Starting machine... Waiting for gbrain... Running init... Configuring Hermes... Ready!"
- See `test1` appear in the list with a "Running" badge and a `localhost:41287` link
- Copy the generated MCP config JSON, paste into Claude Desktop → query the brain, it works
- Hit "Stop" on `test1`, status flips. Hit "Start", it resumes. State persists.
- Spin up 4 more tenants in parallel, tear them all down with one button each
- **All of this happens on your laptop with no Fly account, no network, no cost**

**What's NOT there yet:** auth, billing, channel connections dashboard, Fly adapter, wildcard subdomains, health monitoring. Those are separate phases layered on top of this working fleet manager.

**Kill criteria:** if end-to-end provisioning (click → running tenant with MCP reachable) doesn't work in under ~60 seconds locally, something is wrong with either the image design or the adapter — rethink before layering more on top.

### Phase 2 — Connect Your Channels (this is the product AND the signup)

**This is the reason someone pays instead of DIY, and it's also how we create the account.** The first OAuth a visitor completes (Google, Slack) becomes their account — we pull email + name from the provider. No email/password screen, no "create account" step. Every channel connection that's a button-click instead of a terminal command is value delivered. Spend the time here. Polish matters.

At this phase the channels are attached to a `setup_session`, not a `tenant` — no Fly Machine exists yet. The exact same UI / LiveView surface is used again post-provisioning for the brain-owner dashboard, reading from `tenants.connected_channels` instead.

LiveView dashboard with channel connection cards. Each card: icon, description, "Connect" button, status badge.

**Channel cards (MVP set):**

| Channel | How it connects | What it does |
|---------|----------------|-------------|
| **API keys** | Guided flow: step-by-step instructions to get key from provider ("Go to console.anthropic.com → API Keys → Create"), or agent-assisted (chat agent walks them through it, potentially even opens the page). Paste into form → written as Fly secret | Powers the brain's inference — do this first |
| **Claude Desktop** | Copy-paste MCP config JSON (we generate it with their token) | Primary AI client — query brain, ingest, etc. |
| **Cursor / Windsurf** | Same MCP config, different target path | Dev-focused AI client |
| **Gmail** | Google OAuth → credentials to tenant as Fly secret | Email → brain ingestion via the `email-to-brain` ability |
| **Google Calendar** | Same OAuth + Calendar readonly scope | Meeting prep via the `calendar-to-brain` ability |
| **Slack** | Slack OAuth install → webhook URL on tenant | Messages → brain via `webhook-transforms` |
| **WhatsApp** | Twilio WhatsApp sandbox/Business API → webhook on tenant | Messages → brain via `webhook-transforms` |

**Implementation:**
- OAuth flows (Gmail, Calendar, Slack) or simple form (API key paste, WhatsApp config)
- Credentials encrypted (`cloak_ecto`), written to tenant Machine as Fly secrets, Machine restarted
- gbrain abilities auto-register crons when env vars are present — we just set the env vars
- Webhook URL per channel: `{slug}.brain.<domain>/webhooks/{channel}`
- Checklist state on tenant row (JSONB `connected_channels`)
- Same page is the ongoing dashboard — come back anytime to manage channels

### Phase 3 — Value-add features (the moat over DIY)

These are things that are hard/annoying to do yourself but trivial for us since we control the machine. Each one widens the gap between "pay us" and "do it yourself."

**4a — Usage insights + weekly digest**
- Oban cron: weekly per tenant, query `gbrain doctor` output + brain stats
- "Your brain grew by 47 pages this week, enriched 12 people, ingested 83 emails"
- Email digest (Postmark/SES) + in-dashboard summary
- Proves the product is working — huge for retention

**4b — Shareable brain pages**
- gbrain's `publish` skill generates password-protected HTML
- We host at `{slug}.brain.<domain>/share/{page-slug}`
- Dashboard button: "Share this page" → generates link + optional password
- No ngrok, no deploy, just a button

**4c — Automatic updates**
- Pinned gbrain ref per tenant (`tenants.gbrain_ref`)
- Admin triggers: build new image → deploy to canary tenant → roll out
- User sees "Your brain was updated" note in dashboard
- DIY users have to `git pull` and hope nothing breaks

**4d — One-click import (Notion, Obsidian, etc.)**
- Upload page: drag-and-drop zip/folder export
- We run `gbrain migrate --from notion|obsidian|logseq` on their Machine via `fly exec`
- Turns a 30-min CLI task into a file upload

**4e — Mobile-friendly dashboard**
- Check brain stats, recent ingestions, triggered crons from your phone
- DIY gbrain has zero UI

**4f — Voice (phone number) — stretch**
- Provision Twilio number, wire to tenant via an ability
- "Call your brain" is a killer demo
- DIY requires Twilio account + ngrok + manual config

### Phase 4 — Setup sessions + OAuth-as-signup (2–3 days)

The new pre-payment surface. A `setup_session` is the record a visitor builds as they pick an ability and OAuth their accounts; it becomes a `tenant` when Stripe confirms payment.

- Deps: `ueberauth`, `ueberauth_google`, `ueberauth_slack` (provider per channel)
- `setup_sessions` table: `id`, `pitched_ability_id`, `email`, `name`, `connected_channels` (jsonb, same shape we eventually write to `tenants`), `selected_brain_id`, `last_active_at`, `expires_at`. No password column — identity is established by the first successful OAuth.
- `user_identities` keyed on setup_session (nullable user_id) — upgraded to a real `user_id` at provisioning.
- Public pages use the session-id cookie; no "sign up" screen. Landing → ability → OAuth establishes identity implicitly; the user's name/avatar from the first OAuth provider becomes the account.
- Marketing landing page with copy, FAQ, brain-tier pricing pulled from `priv/brains/*`.
- Deploy to Fly under `<ourdomain>`.

### Phase 5 — Brains catalog + Stripe Checkout + billing (2–3 days)

- Dep: `stripity_stripe`
- `priv/brains/<id>/brain.md` frontmatter carries Stripe Price ID, machine size, volume size, display copy. `GStack.Brains` loads them at compile time the same way `GStack.Abilities` does.
- "Pick your brain" page renders the catalog with prices; clicking one opens a Stripe Checkout session referencing the setup_session id in `client_reference_id`.
- `/webhooks/stripe` — verify signature, idempotent. Handle: `checkout.session.completed` (→ provision), `subscription.updated`, `subscription.deleted`, `invoice.payment_failed`.
- Stripe Billing Portal for self-serve management.
- Stripe Tax enabled.

### Phase 6 — Post-payment provisioning + "You're live!" (2–3 days)

Triggered by `checkout.session.completed`, not by the user clicking a button. The user sees "Launching your brain…" immediately after checkout redirects back to us.

- Stripe webhook → `ProvisionJob` enqueued with `setup_session_id`.
- `ProvisionJob` looks up the setup_session, creates the `tenant` + `user` (if not already), calls `Infra.GBrain.provision(tenant, brain)` — where `brain` carries the Dockerfile path from `priv/brains/<id>/`.
- Channel tokens migrate from `setup_session.connected_channels` onto the tenant's Fly Machine as secrets. The user does not re-connect anything.
- The pitched ability is installed on first boot (env flags in the image).
- `ProvisionJob` broadcasts progress via PubSub → live updates on the waiting-room page.
- On success: **"You're live!"** → brain dashboard with the ability already active.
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
-- Users exist only after a real OAuth has landed. No password column —
-- identity is always established by an upstream provider.
users(id, email, name, inserted_at)
user_identities(id, user_id, provider, uid, token_encrypted_jsonb, inserted_at)

-- Pre-payment state. A visitor picks an ability, does OAuth, selects a brain tier.
-- Converted into (user, tenant) rows at checkout.session.completed.
setup_sessions(
  id, session_token,                 -- cookie-scoped token
  pitched_ability_id,
  selected_brain_id,
  email, name,                       -- pulled from first successful OAuth
  connected_channels jsonb,          -- same shape as tenants.connected_channels
  stripe_checkout_session_id,
  last_active_at, expires_at, converted_tenant_id, inserted_at
)

-- Brains catalog is filesystem (priv/brains/*) — no table. The brain_id
-- on tenants is the folder name.

tenants(
  id, user_id, slug, status, brain_id,
  stripe_customer_id, stripe_subscription_id,
  fly_machine_id, fly_volume_id, region,
  gbrain_ref, mcp_token_encrypted,
  connected_channels jsonb,
  pitched_ability_id,                -- the ability that sold them on signup
  llm_provider, llm_key_encrypted, llm_monthly_cap_cents,
  always_on, last_active_at,
  last_healthy_at, suspended_at, inserted_at
)
-- status: pending | provisioning | running | degraded | suspended | past_due | archived
-- Note: no `ready_for_setup` — channels are already connected by the
-- time this row exists, so there's no setup phase after provisioning.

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

Application secrets live in **encrypted per-env credentials files** rather than
the process environment. See `lib/gstack/credentials.ex` and the README
"Credentials" section for the full model.

- `config/credentials/<env>.yml.enc` — committed, AES-GCM encrypted YAML.
  Contains `cloak_key`, `stripe.secret_key`, `stripe.publishable_key`,
  `google_oauth.client_id`/`client_secret`, `anthropic_api_key`, and any other
  app-level secrets. Edit with `mix credentials.edit ENV=<env>`.
- `config/credentials/<env>.key` — the master key. Gitignored. Lives on each
  developer's machine and as `CREDENTIALS_KEY` in Fly secrets for prod.
- `ANTHROPIC_API_KEY` is the one value surfaced into the OS environment at boot
  (via `Credentials.export_env/1`) so that provisioning code can forward it to
  tenant containers.

Infrastructure/platform creds that need to be available at `mix release` time
or to ops tooling still live in the environment:

- `FLY_API_TOKEN`, `FLY_APP_TENANT_NAMESPACE`, `FLY_RUNTIME_IMAGE`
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
