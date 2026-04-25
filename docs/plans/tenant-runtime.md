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

## Implementations

We've worked out three. Each satisfies the constraints above with very different trade-offs.

| Implementation | Best for | Worst for |
|---|---|---|
| **[custom-agent.md](tenant-runtime/custom-agent.md)** | Multi-cloud cost optimization, provider portability, BYOC future | Time to first paying tenant (~8-10 weeks of engineering) |
| **[fly-native.md](tenant-runtime/fly-native.md)** | Time to first paying tenant (~2-3 weeks), zero custom agent code | Locked to Fly forever; per-tenant cost ceiling at scale |
| **[sprites.md](tenant-runtime/sprites.md)** | Genuinely-idle workloads — wake-on-event, sleep-when-done. Lowest steady-state cost. | Vendor risk (sprites.dev is small/young), wake-up latency on cold sprites, all triggers must come through mothership |

See each plan's "What this gives us / What we give up" sections for the explicit trade.

## Decision: not yet made

Both fly-native and sprites are dramatically less work than custom-agent. The choice between them depends on:

- **Workload idle ratio.** If tenants are awake >50% of the time, Fly is competitive. If <10%, sprites is meaningfully cheaper.
- **Tolerance for vendor risk.** Fly is older and more proven; sprites.dev is newer.
- **Wake-up latency tolerance.** Fly auto-stop wakes in 1–2s; sprites wake in 100ms-2s; custom-agent never sleeps so no wake-up at all.

custom-agent's case is harder to make. It earns its keep when (a) we have specific reason to leave Fly/sprites — capacity, price, compliance, customer mandate — or (b) we've reached scale where the multi-cloud cost differential pays for the engineering effort (probably 1k+ tenants always-on).

## Out of scope (separate plans)

- Multi-region tenant routing → `docs/tenants/topology.md`.
- Tenant quota / abuse prevention → separate plan.
- Incremental Gmail/Calendar OAuth at ability setup → separate.
- Image build pipeline (CI for `docker/gbrain-runtime/` changes) → small PR. **Must exist before any V1 implementation ships.**
- Mothership SPOF / multi-region mothership — accepted in V1, deferred to Year 2.
