# V1 decision: fly-native, with optionality preserved

**Status:** locked in 2026-04-25. **Target launch: 2026-05-16** (21 days).

**Decision:** ship [fly-native.md](fly-native.md) for V1. Build the Fly adapter against the existing `MachineAdapter` behaviour. Defer the rest.

The full pattern comparison and forcing-functions analysis lives in [README.md](README.md) and the assumptions in [../tenant-runtime.md](../tenant-runtime.md). This doc is the plan of record on top of those — what we actually ship by May 16, what we deliberately don't, and the moves that keep us free to switch later.

## Why this and not the others

- **custom-agent:** ~8–10 weeks of engineering. Cannot meet a 21-day launch. Ruled out by calendar, not by merit.
- **sprites:** ~3–4 weeks of engineering plus a young vendor we haven't operated against. Vendor risk is unacceptable when the launch goal is "this thing provisions and works." Ruled out by reliability, not by cost.
- **fly-native:** ~2–3 weeks of engineering, against a provider the mothership already runs on, with an operational surface the team already knows. Lowest unknown-unknowns. **The only one we can ship with confidence by May 16.**

## What we're locking in (the principles)

1. **fly-native is the implementation path for V1.** Tenant = Fly Machine in `gbrain-tenants-<env>`. Mothership talks to Fly's HTTP API. No agent on the tenant. No custom WSS. No restic.
2. **Reliability and ship-date dominate every other concern in V1.** A boring, on-rails launch beats a clever, ambitious launch.
3. **Cost is not the constraint right now.** A $1K/mo Fly bill at launch is fine. A $50K/mo bill at 500 tenants is also fine — it means we have 500 tenants and a great problem. Optimization waits until revenue says optimization matters.
4. **Reversibility IS the constraint.** Every line of code should be easy to throw out. Every machine should be easy to destroy and replace. The `Tenants` context abstraction is the load-bearing thing — Fly-specific behavior must not leak past it.

## How we keep options open while shipping fly-native

The fly-native plan is the spec. These are the deltas that turn "Fly V1" into "Fly V1 we can leave when we need to."

### 1. Fly-specific code lives only in `Infra.Adapters.Fly`

The existing `MachineAdapter` behaviour at `lib/gbrain/infra/machine_adapter.ex` is the seam. The Fly adapter goes at `lib/gbrain/infra/adapters/fly.ex`. **No `Fly.*` namespace references outside that one module.** `:boundary` already enforces architecture; this rule is the reason the boundary system exists. Don't widen exports to "make it easier" — widening is exactly the door we're keeping shut.

### 2. Off-platform backup export ships in V1, not Phase 2

The single most important "options open" move. The fly-native plan as written defers off-platform export to Phase 3. **We are bringing it forward to V1.** The reason: without it, "leave Fly" means "lose all backup history that existed before we left." With it, we always have weekly off-platform recovery data and the migration cost stays bounded.

Mechanism: daily Fly volume snapshot (Fly's API), weekly export of the latest snapshot to Cloudflare R2 (or equivalent S3-compatible target), retained ~3 months.

### 3. Per-tier configuration stays in `priv/brains/<tier>/brain.md` frontmatter

Machine size, volume size, region — all in frontmatter, not in `Infra.Adapters.Fly`. A plan-tier change is a YAML edit, not a code change. The same configuration shape works against a non-Fly adapter when one exists.

### 4. Active-CPU-hours instrumentation from V1 dashboards

Per-tenant active-CPU-hours/day in Grafana. This is the metric that tells us whether the "mostly idle" assumption is right. If it's wrong, this metric is what forces us back to the decision and toward custom-agent on commodity VMs. Without it, we'd find out from the bill.

### 5. Skip PTY in V1; operators use `flyctl ssh console` for break-glass

PTY-in-admin-LiveView is a fly-native-only feature that would need rebuilding against any other implementation. Defer. Operators use `flyctl ssh console -a gbrain-tenants --machine <id>` for the rare interactive-shell case in V1.

### 6. Always-on by default in V1; auto-stop is a Phase 2 lever

`min_machines_running = 1`. No cold-start UX surprises during the launch window. Predictable behavior, easier to debug. We measure real usage during V1, then flip auto-stop on in Phase 2 when we have data.

### 7. Migration triggers written down (see below)

Concrete numerical thresholds that, if hit, kick off the next implementation evaluation. Without trigger numbers, "we'll re-evaluate later" stays "later" forever.

## What ships by 2026-05-16

Launch-blocking scope only. Anything not on this list is Phase 2.

1. **Runtime image CI** — `.github/workflows/runtime-image.yml` builds and pushes `gbrain-runtime:<sha>` on changes to `docker/gbrain-runtime/`. Currently missing; small PR.
2. **`Infra.Adapters.Fly`** — implements the `MachineAdapter` behaviour against Fly Machines API. ~400 LOC + tests.
3. **`Tenants` wire-up** — `Tenants.provision/1`, `Tenants.exec/2`, `Tenants.snapshot/1`, `Tenants.destroy/1` route through the new adapter.
4. **Stripe → provision** — webhook on `checkout.session.completed` calls `Tenants.provision/1`. (Mostly already wired; verify and complete.)
5. **Backup + DR** — daily Fly volume snapshot Oban job; weekly export to R2; weekly automated restore drill in staging that fails the build if it fails.
6. **Observability** — prom_ex + Grafana with per-tenant active-CPU-hours/day, last-snapshot-at, last-export-at, machine state.
7. **Disaster runbook** at `docs/runbooks/tenant-restore.md` — how to recover a tenant from R2 archive when Fly is unavailable.
8. **End-to-end smoke test on staging** — sign up team, pay, brain provisions, `gbrain doctor` passes, snapshot succeeds, R2 export succeeds, restore drill from R2 succeeds.

Deliberately **NOT** in V1:
- Multi-region tenants (single region — IAD or ORD, decided in Open prerequisites).
- Auto-stop / `min_machines_running = 0`.
- PTY in admin LiveView.
- A second provider adapter.
- Audit log of every Fly API call.
- Per-tenant customer OAuth tokens (see Open prerequisites).
- Sprite-style wake-on-event routing.
- Custom-agent's restic + Cloak stack.

## Open prerequisites

Things that block V1 but aren't in this doc and may need their own small PRs/decisions in the next few days:

1. **Runtime image CI workflow** — `docker/gbrain-runtime/` exists; `.github/workflows/runtime-image.yml` doesn't. **First PR after this decision lands.**
2. **Per-tenant secrets distribution** — V1 scope: tenant abilities use mothership-held tokens (Anthropic API key, etc.) only. **No customer-supplied OAuth tokens or third-party API keys in V1.** If an ability needs them, that ability is Phase 2. This narrows the abilities catalog for launch — confirm with product.
3. **Tenant region** — IAD (US East) is the default given Anthropic-in-us-east-1 latency anchor. Confirm before adapter work starts.
4. **Lifecycle edge cases for V1** — payment failure pauses subscription but the Fly Machine and volume stay for a 30-day grace; manual destroy after grace. Other edge cases (customer-requested pause, GDPR delete, team transfer) deferred until they come up. Document this in the Tenants context.

## Migration triggers (the numbers we'll act on)

These are placeholders for what's roughly defensible today. Adjust before launch if any feel wrong.

- **Cost trigger:** monthly Fly bill exceeds **$30K consistently for 2+ months** → kick off custom-agent or sprites evaluation. ($30K ≈ ~350 always-on tenants on performance-2x, or ~1000 with auto-stop on idle workloads — the size where engineering payback math starts to compete.)
- **Customer trigger:** any signed contract requires non-Fly compute, BYOC, or customer-controlled backup keys → custom-agent migration starts within the week.
- **Idle-vs-busy trigger:** median active-CPU-hours/day across paying tenants drops below **1 hr/day for 3+ months** → sprites evaluation. Rises above **12 hr/day** → custom-agent on a commodity VM provider.
- **Reliability trigger:** Fly customer-impacting downtime exceeds **8 hours in any rolling 90-day window** → emergency multi-provider planning, regardless of cost.

Re-evaluate these numbers quarterly. Telemetry feeds them — none of these decisions should be a vibe call.

## What this commits us to

- 21 days of focused work from 2026-04-25 to 2026-05-16.
- Continued Fly billing for the duration of V1.
- A migration plan we re-read whenever a trigger fires.
- An off-platform backup pipeline from day 1, not as a Phase 2 retrofit.

## What this does NOT commit us to

- Fly forever.
- Custom-agent ever.
- Sprites ever.
- Any specific revenue, scale, or pricing tier.
- Multi-region anything.
- Auto-stop tuning.
- Per-tenant customer-supplied secrets.

## When to revisit this doc

- Whenever any migration trigger above fires.
- Quarterly, regardless of triggers.
- Immediately if the May 16 launch slips meaningfully — the calendar argument was load-bearing.
