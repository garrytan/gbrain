# Tenant runtime — implementation alternatives

This folder is the **implementations layer** of [../tenant-runtime.md](../tenant-runtime.md). The parent plan defines the problem (per-tenant agent runtime, VM-isolated, mothership-orchestrated, scale 1k–10k, mostly-idle workloads). This folder picks the *how*.

> **Decision locked in 2026-04-25:** ship **fly-native** for V1. See [decision.md](decision.md) for the plan of record, what ships by 2026-05-16, and the migration triggers. The rest of this README is the comparison that produced that decision and the framework for revisiting it.

Each plan satisfies the parent's settled constraints (VM isolation, persistent volume, mothership-driven lifecycle, backup/restore as DR). They differ on engineering cost, vendor coupling, idle-cost shape, and operational surface.

## The three implementations

| Plan | One-line | Engineering cost | Idle-cost shape | Vendor coupling |
|---|---|---|---|---|
| [custom-agent.md](custom-agent.md) | Custom Go agent on commodity VMs (any cloud), Phoenix.Channel WSS, restic backups | ~8–10 weeks; ~1000 LOC of agent + protocol + ops | Always-on (you pay for the VM 24/7) | None — pluggable across providers via adapter |
| [fly-native.md](fly-native.md) | Tenant = a Fly Machine; mothership talks to the Machines HTTP API; volume snapshots for backup | ~2–3 weeks; ~3 substantive PRs | Always-on by default; auto-stop available with cold-start cost | Locked to Fly |
| [sprites.md](sprites.md) | Tenant = a sprite; mothership becomes the event router and pokes sprites awake on demand; built-in checkpoints for backup | ~3–4 weeks; ~3–4 substantive PRs | Pay-per-second; sprites sleep automatically when idle | Locked to sprites.dev (small/young vendor) |

## Side-by-side: what each one is and isn't

| Dimension | custom-agent | fly-native | sprites |
|---|---|---|---|
| Per-tenant VM | yes (any provider) | yes (Firecracker on Fly) | yes (Firecracker on sprites.dev) |
| Mothership↔tenant protocol | custom WSS via Phoenix.Channel | provider HTTP API (`/exec`, machine state polling) | provider HTTP API + per-sprite URL with bearer token |
| In-tenant agent | custom Go binary (long-lived) | none (provider's management plane is the agent) | tiny HTTP shim on :8080 (~50 lines) |
| Real-time presence | push (WSS heartbeat) | pull (poll machine state every 15–30s) | implicit (last-poked-at is exact) |
| Backups | restic per-tenant repo, S3-compatible storage, Cloak'd passwords | provider volume snapshots | provider checkpoints + monthly off-platform export to S3 |
| Wake/sleep model | always-on | always-on or auto-stop (cold-start ~1–2s) | auto-sleep on idle (cold-start ~1–2s, warm ~100–500ms) |
| Long-running work | fine — agent is always there | fine — machine stays running | acknowledge-and-detach pattern; sprite stays awake while command runs |
| Scheduling | mothership Oban (provider has no scheduler) | mothership Oban (provider has no scheduler) | mothership Oban (sprite cannot self-wake; mothership is the only clock) |
| Trust boundary | Firecracker / hypervisor isolation per provider | Firecracker microVM | Firecracker microVM |
| Provider portability | high — adapter pattern, swap providers | none — Fly-only | none — sprites.dev-only |
| Migration off | rebuild image on new provider, restore restic | snapshot → export → restore on new provider | export checkpoint → restore on new provider |

## How to choose between them

The parent plan defers the decision. The shape of the choice:

- **If "time to first paying tenant" dominates**, fly-native and sprites are both ~3 weeks. custom-agent is ~3 months. Don't pay that cost without a reason — and "we might need it later" isn't a reason yet.
- **If the workload is genuinely idle** (tenants awake <2–3 hours/day), sprites is meaningfully cheaper than always-on alternatives. The cost curve crosses around 3–8 hours/day of activity, above which the always-on options win.
- **If we anticipate provider portability or BYOC mandates** (a customer who insists on AWS, or a compliance regime that requires customer-controlled keys), custom-agent earns its weight. It's the only one where moving providers is "write a new adapter" rather than "rebuild the runtime layer."
- **Vendor risk** runs in the opposite direction of engineering cost. custom-agent has the least (commodity VMs, commodity tools); fly-native depends on a proven vendor; sprites depends on a young one.

The honest read: **fly-native or sprites for V1**, with custom-agent reserved for the moment the choice is forced — by scale, by a customer, by a pricing change. The Tenants context abstracts `provision / exec / snapshot / destroy` symmetrically across all three, so the migration cost from V1 to custom-agent is bounded.

## What each plan contains

Each implementation plan covers:

- Architecture diagram and what's actually running
- What we build vs. what we delete
- Lifecycle map (provision → exec → backup → restore → upgrade → teardown)
- Trust model and auth
- Health checks and observability
- Failure modes and the migration path away from the choice
- Phase-1 milestone breakdown (PRs, scope)
- Open decisions

Read the one(s) you're evaluating end-to-end before picking. The trade-offs aren't capturable in a single table.

## Considered alternatives (and why they're not their own plans)

The three plans fall into three patterns:

- **Pattern A — own the runtime, rent the VM.** custom-agent. Works on any commodity Linux. Maximum portability; maximum engineering.
- **Pattern B — provider runs it, mothership polls.** fly-native. Always-on machines, provider's API + management plane is the agent.
- **Pattern C — wake-on-event, scale to zero.** sprites. Tenant compute idles for free; mothership pokes it when something happens.

Most other "obvious" options are variations within one of these three patterns. Adding a new provider in pattern A is a new `MachineAdapter` (~300 LOC). Adding a new pattern-C provider is a new `GStack.Sprites`-style HTTP client (~300 LOC). They don't earn separate plans; they earn an item in `Open decisions` of the relevant plan.

Things actively considered, where they map, and why each isn't a stand-alone implementation:

| Option | Pattern | Why not its own plan |
|---|---|---|
| AWS Fargate (Firecracker isolation, EventBridge wake) | C-ish | Fargate's stateful storage story is awkward (EFS, no per-task volumes), scale-to-zero requires EventBridge gymnastics, and the resulting design is sprites-shaped with worse ergonomics. If we like pattern C and don't trust sprites.dev as a vendor, this is the next thing to study — but the architecture doc is largely the sprites plan with the wake mechanism rewritten. |
| Cloudflare Containers | C | Beta as of 2026; small instance ceilings; not credibly evaluable yet. Worth re-checking in 6 months as a pattern-C alternative. |
| E2B (purpose-built AI agent sandboxes) | C | Closest competitor to sprites.dev; built specifically for LLM-driven sandboxes. Real candidate. Architecturally identical to the sprites plan — would swap `GStack.Sprites` for `GStack.E2B`. Treated as a substitution within pattern C, not a new pattern. |
| GCP Cloud Run + persistent disk | C | Cloud Run jobs scale to zero; persistent disk attaches; functionally a Google version of pattern C. Same swap-the-client comment as E2B. |
| HashiCorp Nomad + Firecracker (self-hosted) | A++ | Self-hosted orchestrator. Would let us run pattern A without a per-VM agent — Nomad fills that role. Real engineering investment to operate the orchestrator at 1k–10k tenants. Filed as "if custom-agent's per-VM agent becomes the bottleneck." |
| Kubernetes + Kata Containers / gVisor | A++ | Same shape as Nomad — orchestrator on top of provider VMs, with per-pod hypervisor isolation. Operational burden is the killer. Ruled out for the size of team running this. |
| AWS Lambda + EFS | (none) | Doesn't fit. Lambda is request/response with 15-minute ceiling; agent sessions can run hours. Ephemeral compute model fights persistent-stateful tenants. |
| Modal.com | C | Python-native serverless with attached volumes. Real candidate, well-funded. Same swap-the-client comment as E2B. The Python orientation matches gbrain itself. |
| Northflank / Railway / Render | (none) | PaaS layer with multi-tenant container hosts by default. **Fails the VM-isolation requirement** absent confirmation that they offer hypervisor-isolated tiers. |
| Self-hosted Firecracker on bare-metal | A++ | The "build your own sprites.dev" answer. Three orders of magnitude more engineering than custom-agent. Filed under "what billion-dollar companies do." |
| SSH from mothership + Ansible-style automation | A | Custom-agent without the agent. Hits two real problems: (1) tenants would need inbound SSH reachable from mothership, and (2) we lose the persistent control channel that makes presence/health/RPC cheap. Considered, rejected — phone-home WSS solves problems SSH doesn't. |

What this list is not: an audit of every PaaS and cloud. The three plans we've written are not "the only three things" — they're representatives of the three design patterns we'd actually consider building on.

## Decision triggers / forcing functions

Concrete signals that should push the choice. Use these to argue for/against in real conversations rather than relying on intuition.

### Forces that pick custom-agent

- **A customer signs a contract requiring non-{Fly, sprites.dev} compute** — AWS-only, EU-only, BYOC, on-prem. Provider-specific implementations can't satisfy this without rebuilding.
- **A customer requires customer-controlled-key backup encryption.** Provider-managed encryption (Fly volume encryption, sprite checkpoint encryption) is sufficient absent this; restic with a customer-held key is not.
- **Sustained 1k+ tenants with >50% always-on activity profile**, where the provider-VM cost differential vs. raw Hetzner/equivalent dwarfs the engineering cost of the agent. Crude break-even: if the difference is >$30/tenant/month and you have 1000 tenants, that's $360K/year — which more than pays for the build.
- **Provider risk concentration becomes an investor / customer concern.** "What happens to your customers if Fly fails / sprites.dev shuts down?" with no good answer.

### Forces that pick fly-native (or another mature pattern-B provider)

- **Time-to-first-paying-tenant is the bottleneck** and the workload mix has meaningful always-on activity (chat, voice).
- **Provider has a multi-region story we want to use without building it ourselves.**
- **Vendor-risk tolerance is "this needs to be a company that's been around 5+ years."** Mature pattern-B providers (Fly, AWS, GCP) clear this; sprites.dev and friends don't yet.
- **No customer is asking for portability.**

### Forces that pick sprites (or another pattern-C provider)

- **Active-time analytics show <2 hours/day median tenant activity.** This is the cost regime where pattern C wins decisively.
- **Bursty event-driven workloads dominate** — daily crawls, sporadic email/chat events — and the workload genuinely sleeps in between.
- **Tolerance for vendor risk** because the provider is small/young, OR a clean migration path off has been validated (checkpoint exports, etc.).
- **Cold-start latency budget is acceptable.** Voice/chat with strict sub-second SLA is the worst case; cron and email are easy.

### Forces that should make us re-evaluate after we pick

- Tenant active-hours profile drifts upward (sprites becomes uncompetitive).
- Phoenix mothership outages impact tenants disproportionately (push for resilience).
- Provider raises prices >2x or has reliability incidents that breach contracts.
- Customer pipeline shifts toward regulated verticals (healthcare, finance, gov).

The trigger model: **don't try to pick the right answer for 2030.** Pick what works for the next 12 months given today's signals; instrument the system so the forcing functions show up in dashboards; revisit when one fires.

## Cross-cutting concerns (none of the three plans address yet)

The following topics span all three implementations and are deliberately out of these plans. Flag them so a reader doesn't mistake "not in this folder" for "not a problem."

| Topic | Status | Where it'll be solved |
|---|---|---|
| Multi-region tenant placement | Settled at the parent level (single-region V1, multi-region in Year 2) | `docs/tenants/topology.md` (planned) |
| GPU access for local LLM inference | Not relevant in V1 (Anthropic API does the work). All three implementations support GPU with paid tier upgrades when needed | Re-evaluate when openclaw skills want local inference |
| Compliance posture (SOC2 / HIPAA / customer-key) | Not in V1 scope; ruled out as a customer requirement for now | Separate compliance plan when a customer forces the question |
| Cold-start UX during latency-sensitive interactions | Mentioned in fly-native and sprites; no symmetric "warm-up" plan across implementations | Implementation-specific tuning in Phase 2 of whichever plan is picked |
| Tenant churn cost (provision → teardown cycles for trials, cancellations) | Bounded by per-pattern pricing. Pattern A: cost of one VM-hour. Pattern B: cost of one machine-hour. Pattern C: cost of provision API calls + a few seconds of compute. None expensive enough to optimize in V1 | Revisit at 1000-tenant churn rates |
| Test/staging tenant strategy | Same image, same provider, separate app/org/account — implicit but worth documenting once an implementation is picked | Whichever implementation ships gets a `staging-tenants-*` namespace explicitly |
| Tenant abuse / quota enforcement | Out of scope in this folder | Separate plan referenced from parent |
| Mothership multi-region | Accepted V1 SPOF | Parent plan defers; separate Year-2 plan |

## Hybrid possibilities

The Tenants context abstracts `provision / exec / snapshot / destroy` symmetrically across implementations. That makes hybrid models technically straightforward, even if operationally we'd resist running two stacks before V2.

Two hybrids worth keeping in mind:

1. **Pattern C for trial/free, pattern A or B for paid.** Trial tenants are bursty and almost always idle — perfect for sprites-style cost shape. Paying tenants might justify the per-tenant $25-85/mo of always-on for chat/voice latency. Same Tenants context routes by tier.
2. **Pattern A as a "pro" tier, pattern B/C as default.** A future plan tier that promises BYOC, customer-controlled keys, or specific cloud — implemented via the custom-agent path while the bulk of tenants run on whatever the V1 provider was.

We will NOT build a hybrid in V1. The point of mentioning it: when a customer or a cost signal forces a *partial* migration, the migration's blast radius is bounded — we add a second adapter, not a second product.
