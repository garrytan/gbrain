# Plan: Multi-tenant agent runtime

**Status:** designing 2026-04-25. Architecture-level. Picks a problem shape; defers implementation choice to one of the alternatives in [tenant-runtime/](tenant-runtime/).

## What we're solving

Every paying team gets a per-tenant agent runtime — a process running gbrain + openclaw (or any AI agent framework we ship — hermes, future stuff) on their behalf, with their team's data on a persistent volume. Mothership (Phoenix on Fly) orchestrates these runtimes and surfaces them to operators and customers.

## Constraints

### Trust model
The runtime executes LLM-directed code that can be subverted by prompt injection. **Every tenant runs on a separate VM with hardware-enforced isolation.** Multi-tenancy on a single host is permanently off the table. Any cloud or platform that gives us isolated VMs (Firecracker microVMs, hypervisor-isolated EC2/GCE/Hetzner) satisfies this.

### Scale targets
1k tenants soon, 10k if things go well. Zero per-tenant manual ops.

### Workload shape
- **Mostly idle.** Tenants typically wake for cron-driven crawls (~1× daily, 5–15 min) and intermittent operator chat (~minutes per day).
- **Bursty when active.** A crawl + LLM analysis cycle can use full 1–2 vCPU + 4–8GB RAM for the duration.
- **Stateful.** Tenant data (markdown notes, agent state, indexed sources) lives on a persistent volume. The compute is replaceable; the volume is not.

### Performance
- Mothership is on Fly (single-region, accepted SPOF). Tenant connection latency to mothership: <200ms acceptable.
- LLM API calls (Anthropic) dominate hot-path latency. Tenants near AWS us-east-1 preferred for chat-heavy workloads.

### Cost shape
- Compute is the dominant cost. Egress is negligible at our profile (~1GB/mo per tenant).
- Mostly-idle workloads strongly favor pay-per-use or auto-stop pricing models.

### Workflow surface
- Tenant lifecycle: provision → connect → run → backup → restore → upgrade → destroy.
- Operators need: live (or fast-polled) presence, exec into tenants, see tenant state, run interactive shell sessions.
- Customers need: chat with their brain, view its outputs, manage abilities.

## What's settled at this level

These hold across any implementation:

- **VM-level isolation** per tenant (hardware boundary, not container-on-shared-host).
- **Persistent volume** holds tenant state; compute is replaceable.
- **Mothership is the orchestrator.** Tenants don't talk to each other; tenants don't initiate operator workflows.
- **Authenticated channel** between mothership and tenant (whatever protocol).
- **Backup/restore is the DR mechanism.** Lose a node, restore the volume on a fresh one. Same machinery serves "upgrade in place is risky" cases.
- **Mothership-driven lifecycle.** Provisioning, exec, snapshot, destroy — all initiated from mothership.
- **External event sources route through mothership.** Stripe webhooks, inbound email, voice/SMS, scheduled cron, customer chat — all enter the system at Phoenix and dispatch to the right tenant.

## What's NOT settled

These are implementation-level choices, deferred to the alternatives:

- The protocol between mothership and tenant (custom WSS? HTTP per-event? provider's API?)
- The compute provider (multi-cloud? Fly? sprites.dev? something else?)
- The agent on each VM (custom Go binary? sshd + shell? none — let the platform handle it?)
- The backup tool (restic? provider snapshots? hosted offering?)
- The scheduler (mothership Oban? built into the platform?)
- The wake/sleep model (always-on? auto-stop? wake-on-event?)

## Base assumptions (and what happens if they're wrong)

The constraints above are stated as facts; they're really *load-bearing assumptions*. Everything in this folder consumes them. This section names them so a future "wait — is this still right?" check can be specific.

For each: what we get if it holds, what's at stake if it doesn't, the early-warning signal, and whether it changes the implementation pick or just what we'd build inside it.

### 1. Tenant workload is mostly idle

**Claim:** Cron-driven crawls (~daily, 5–15 min) + intermittent operator chat (~minutes/day). Most tenants asleep most of the time.

**If correct:** sprites wins on cost. fly-native auto-stop captures most of the same savings. custom-agent leaves money on the table running 24/7.

**If wrong — tenants are always parsing / reading / crawling:**
- Cost ordering flips. custom-agent on commodity VMs (~$25/tenant/mo flat) beats fly-native always-on (~$85) by ~3.4× and beats sprites running 24/7 (~$130) by ~5×. At 1k tenants × 24h/day the gap is ~$720K/yr — enough to pay for custom-agent's engineering twice.
- sprites is strictly worse than fly-native in this world. Per-second billing loses to flat-rate the moment "active" approaches "always."
- Cold-start design (warm-up pings, acknowledge-and-detach, wake-on-event routing) is dead weight.

**If wrong the other way — tenants are even more idle than expected:** sprites' lead widens further; fly-native's auto-stop savings become decisive over fly-native always-on; custom-agent's case weakens further.

**Signal:** per-tenant active-CPU-hours/day. Above ~3hr/day median, sprites loses ground; above ~12hr/day, custom-agent becomes urgent. **Instrument from V1 regardless of pick.**

**Changes the pick.**

### 2. Hardware-isolated VMs are required

**Claim:** Every tenant gets Firecracker / hypervisor isolation. Multi-tenant containers on shared hosts are off the table.

**If correct:** All three plans satisfy it. Container-PaaS layers without confirmed isolated tiers (Northflank/Railway/Render) stay rejected.

**If wrong — runtime sandboxing inside one container is good enough, OR LLM injection isn't a real exploit at our scale:**
- Design space opens 5-10× cheaper. Container PaaS, one big VM with namespaces, Cloud Run on shared hosts, etc. become viable. None of the three plans are "the cheapest possible thing."
- Mostly hypothetical — regulated customers will eventually require isolation. Walking it back later is more expensive than over-isolating now.

**If wrong the other way — Firecracker isn't enough (side-channel risk, supply-chain attacks):**
- Need defense in depth. custom-agent has the most room to add layers (gVisor + SELinux + namespace tightening). fly-native and sprites are stuck with what the provider gives.

**Signal:** customer security questionnaires asking for isolation evidence; LLM-tooling exploit reports in the wild; regulator guidance on AI-agent execution.

**Mostly opens or closes the design space; less effect on the choice among the three current plans.**

### 3. Per-tenant infra cost has to fit a B2B-team ARPU (~$50–500/mo)

**Claim:** Cost is the dominant economic constraint. $200/tenant/mo of infra at $200/mo ARPU is not a business.

**If correct:** Cost differentials between implementations matter. custom-agent's break-even at scale is decisive once volume crosses payback.

**If wrong — we land enterprise ($5K+/mo ARPU):**
- Per-tenant infra cost stops mattering. fly-native wins because time-to-market beats cost optimization in a high-ARPU market.
- custom-agent's engineering investment is wasted *unless* it's also serving compliance / BYOC needs (assumption 5).
- The "10k tenants" framing is wrong. Enterprise pipelines are 10s to 100s of accounts.

**Signal:** ARPU of the first 20 paying teams. Whether sales conversations land at the team-research tier ($50-500/mo) or the enterprise tier ($5K+/mo).

**Changes the pick.**

### 4. We grow to 1k → 10k tenants

**Claim:** Scale targets: 1k tenants soon, 10k if things go well.

**If correct:** Cost differentials compound. custom-agent's payback math works.

**If wrong — we plateau at 100-200 paying tenants:**
- custom-agent is over-engineered. The Tenants context abstraction is still useful; the multi-cloud adapter pattern is overhead we never recoup.
- fly-native at ~$85/tenant/mo always-on is fine forever. 200 × $85 = $17K/mo — manageable.
- The "engineering effort to save $30/tenant/mo" calculus inverts. fly-native or sprites wins on pure-laziness grounds.

**If wrong the other way — we exceed 10k:** custom-agent's case becomes overwhelming. Migration timeline pulls forward. The cost differential compounds into seven figures annually.

**Signal:** monthly net-new paying teams in the first 12 months post-launch. Inflection points: 50, 100, 250.

**Changes the pick (combined with assumption 3).**

### 5. No customer mandates non-{chosen-provider} compute or customer-controlled keys

**Claim:** B2B teams with editorial/research data — not healthcare, gov, finance. Provider-managed encryption is sufficient.

**If correct:** fly-native and sprites are viable. Provider lock-in is an accepted trade.

**If wrong — a regulated customer signs, OR enterprise requires BYOC, OR EU-resident-only processing is demanded:**
- custom-agent becomes mandatory for that customer segment.
- May force a tier split (default tier on fly-native/sprites; Pro tier on custom-agent) — a hybrid we said we wouldn't build in V1.
- Migration urgency depends on contract value. One $50K/yr contract may not move us; one $500K/yr will.

**Signal:** "compliance," "data residency," "BYOC," or "customer-held keys" appearing in sales pipeline.

**Changes the pick for affected segments.**

### 6. Mothership single-region SPOF is tolerable

**Claim:** 4–12 hours/year of customer-visible outage during regional incidents is an acceptable trade for not building multi-region mothership in V1.

**If correct:** All three plans share the same single-region mothership.

**If wrong — customers churn over the first 4-hour outage, OR an SLA contract demands four-9s:**
- Multi-region mothership becomes V2 must-have, not Year-2 nice-to-have. Real engineering.
- custom-agent's portability story matters more (different mothership regions provisioning tenants on different providers natively).

**Signal:** customer reaction to the first real outage; uptime-SLA asks in sales.

**Affects what we'd build inside any pick; not the pick itself.**

### 7. Tenant data fits one persistent volume per tenant

**Claim:** Implicit across all plans — one volume per tenant, snapshot-able as a unit, ~10s of GB.

**If correct:** Volume snapshots / restic / sprite checkpoints all work. One backup operation per tenant per day.

**If wrong — tenants accumulate 100s of GB to TB of crawled artifacts (PDFs, video, raw web archives):**
- Backup mechanisms strain. restic at 500GB/tenant takes hours; provider snapshots become expensive.
- Direct-to-S3 storage for large artifacts becomes mandatory; volume holds pointers only.
- Restore drills become real engineering line items, not a nightly Oban job.

**Signal:** per-tenant volume size growth in the first 6 months. Threshold: above 100GB median, the simple snapshot model strains.

**Affects what we'd build inside any pick; not the pick itself.**

### How to use this section

When a "which implementation?" argument feels stuck, pull the most uncertain assumption above and pressure-test it. **Most arguments collapse to assumption 1 (idle?) or assumptions 3+4 combined (do per-tenant costs matter at the scale we'll reach?).** The implementation choice is largely a function of those.

Re-read this section quarterly. Assumptions decay.

## Implementations

We've worked out three, one per architectural pattern. Each satisfies the constraints above with very different trade-offs.

| Implementation | Pattern | Best for | Worst for |
|---|---|---|---|
| **[custom-agent.md](tenant-runtime/custom-agent.md)** | Own the runtime, rent the VM | Multi-cloud cost optimization, provider portability, BYOC future | Time to first paying tenant (~8-10 weeks of engineering) |
| **[fly-native.md](tenant-runtime/fly-native.md)** | Provider runs it, mothership polls | Time to first paying tenant (~2-3 weeks), zero custom agent code | Locked to chosen provider; per-tenant cost ceiling at scale |
| **[sprites.md](tenant-runtime/sprites.md)** | Wake-on-event, scale to zero | Genuinely-idle workloads — wake-on-event, sleep-when-done. Lowest steady-state cost. | Vendor risk (current pattern-C providers are small/young), wake-up latency on cold tenants, all triggers must come through mothership |

The three plans are illustrative of their patterns rather than exhaustive. Pattern B has multiple credible provider choices (Fly Machines is the one designed against; AWS/GCP/equivalents fit the same architecture). Pattern C has multiple credible vendors (sprites.dev is the one designed against; E2B, Modal, Cloud Run, Cloudflare Containers fit the same architecture). See [tenant-runtime/README.md](tenant-runtime/README.md#considered-alternatives-and-why-theyre-not-their-own-plans) for which provider variations sit inside which plan.

See each plan's "What this gives us / What we give up" sections for the explicit trade.

## Decision: locked in 2026-04-25 — fly-native for V1

**See [tenant-runtime/decision.md](tenant-runtime/decision.md) for the full plan of record, what ships by 2026-05-16, and the migration triggers we'll act on.**

Short version: ship fly-native for V1 because it's the only one we can deliver with confidence in 21 days. Bring off-platform backup export forward into V1 (not Phase 2) so leaving Fly later is bounded engineering. Instrument per-tenant active-CPU-hours/day from day 1 so the "mostly idle" assumption can be validated or invalidated against real data. Skip features unique to fly-native (PTY in admin, auto-stop tuning) so we don't build code we'd have to throw away.

The rationale below is preserved for context.

### Rationale (preserved)

The implementations cluster into three patterns:

- **Pattern A — own the runtime, rent the VM** (custom-agent). Maximum portability; maximum engineering.
- **Pattern B — provider runs it, mothership polls** (fly-native, or any equivalent provider with a Machines-style HTTP API). Always-on by default.
- **Pattern C — wake-on-event, scale to zero** (sprites, or any equivalent: E2B, Modal, Cloud Run, Cloudflare Containers, Fargate-with-EventBridge). Idle compute pays nothing.

Both pattern B and pattern C are dramatically less work than pattern A. The choice between them depends on:

- **Workload idle ratio.** Above ~50% awake, pattern B is competitive on cost. Below ~10% awake, pattern C is meaningfully cheaper. The middle (~10–50%) goes to whichever pattern's vendor risk and wake-up latency are easier to swallow.
- **Wake-up latency tolerance.** Pattern B auto-stop wakes in 1–2s; pattern C wakes in 100ms–2s; pattern A never sleeps.
- **Vendor risk tolerance.** Pattern A bottoms out at "any commodity Linux provider"; pattern B picks one mature provider; pattern C currently means a young vendor.

Pattern A's case is harder to make. It earns its keep when (a) a specific signal forces a move off the chosen pattern-B/C provider — capacity, price, compliance, customer mandate — or (b) scale is reached where the multi-cloud cost differential pays for the engineering effort (roughly 1k+ tenants always-on with a >$30/tenant/mo cost gap).

See [tenant-runtime/README.md](tenant-runtime/README.md#decision-triggers--forcing-functions) for the observable thresholds and forcing functions that should drive this decision when it's finally made.

## Out of scope (separate plans)

- Multi-region tenant routing → `docs/tenants/topology.md`.
- Tenant quota / abuse prevention → separate plan.
- Incremental Gmail/Calendar OAuth at ability setup → separate.
- Image build pipeline (CI for `docker/gbrain-runtime/` changes) → small PR. **Must exist before any V1 implementation ships.**
- Mothership SPOF / multi-region mothership — accepted in V1, deferred to Year 2.
