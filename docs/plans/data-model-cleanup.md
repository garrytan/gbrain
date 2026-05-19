# Plan: Data model cleanup — teams layer, catalog→Plan, Machine split

**Status:** scoped, not started. Should land before [git-backed-harness-state.md](git-backed-harness-state.md) so the rest of that work is built on clean modeling. The [Group Think pivot](group-think-pivot.md) adds a team ownership layer that should land in the same coordinated pass — doing tenants once is cheaper than doing it three times.

## Why now

Three cleanup moves while the app is small (<10 tenants in prod), each of which gets proportionally more expensive the longer we wait:

0. **Team ownership layer.** The Group Think pivot replaces single-user tenant ownership with team ownership: a `teams` table, a `team_members` join table, and `tenants.team_id` instead of `tenants.user_id`. Every migration below touches the tenant row, so this should land in the same pass — not three separate migrations a week apart.

1. **Catalog name is tied to a specific component.** `priv/brains/<id>/` describes a *sellable plan* — price, machine size, Dockerfile, what's included. Calling it a "brain" conflates the product framing with a specific component (gbrain) that may not even be present in every tier (e.g., a future plan built on a different runtime). Renaming to `Plan` matches the existing `tenant.plan_id` field, matches "pick your plan" product copy, and is tool-neutral.

2. **Machine state inline on the tenant row.** The question this has to answer: *when a machine dies, do we have what we need to recreate the same brain on another machine?* Today `machine_id`, `volume_id`, `host`, `port`, `gbrain_ref` live as columns on `tenants` and get mutated in place on every upgrade. The tenant row and the machine's identity are the same row, which means:
   - There's no audit trail of what machine ran this tenant when — inline columns get overwritten on replacement, history is gone.
   - "Replace a dead machine" is a mutation of tenant state rather than a pointer-flip, so any code that touches tenants has to be aware of machine churn.
   - There's no place to hold a second, healthy machine for the same tenant while we cut over.

   Splitting `machines` into its own table with a `current_machine_id` FK on the tenant establishes the right invariant: **the tenant row is the durable identity (user, plan, abilities, connected channels, secrets); a machine row is disposable compute.** Replacing a machine becomes "retire the old row, create a new one, flip the pointer" — not mutating tenant state. That's the shape that lets us recover from machine death without losing who the tenant is or what they had.

   The split alone doesn't give us full recovery — the *data* on the machine's volume (pages, workflows, tools) also has to be reproducible from somewhere off-machine. That's [git-backed-harness-state.md](git-backed-harness-state.md)'s job, not this plan's. But the two compose: Machine split + git-backed state = "spin up a new machine anywhere, clone the repo, re-inject secrets from Postgres, back in business." This plan is the identity half of that contract.

   Once the split lands, the 1:many extensions — blue/green upgrade (new-image machine healthy alongside old before cutover), canary rollout, region migration, hot replicas — are all natural: add another role to the `machines` row, flip `current_machine_id` when ready.

## Naming principle

**Specific enough to mean something, general enough that changing the stack beneath doesn't force a rename.**

We're explicitly *not* renaming `Tenant`. The product UI says "brain" today; it may say "workspace" or "agent" tomorrow depending on framing. None of those are durable choices for a schema that will outlive multiple product iterations and runtime stacks. `Tenant` is a well-understood SaaS/multi-tenancy term that stays accurate regardless of what OpenClaw or gbrain do. UI copy is a translation layer on top of the schema, not a mirror of it.

Concretely:

| Term | Where it's used | Rationale |
|------|-----------------|-----------|
| **User** | Code + UI | Standard |
| **Plan** | Code (catalog + `plan_id` field) | Tool-neutral; describes what the user buys |
| **Ability** | Code + UI | Outcome-driven feature config |
| **Tenant** | Code only | Durable, tool-neutral. The running instance. |
| **Machine** | Code only | Durable. The container running a tenant. |
| "brain", "workspace", "agent", etc. | UI copy only | Whatever the product framing calls for. Translated from `Tenant` at the rendering layer. |

## Milestones

Three independent PR-sized chunks. Each leaves the system working and tested.

### 0. Teams layer + tenant ownership flip

Lands first — the other two milestones read cleanly once tenants are team-owned.

- New `teams`, `team_members`, `team_invites` tables (see schema in [group-think-pivot.md](group-think-pivot.md)).
- `GBrain.Teams` context: create, invite, accept, list_for_user, membership checks.
- Migration: create `teams` + `team_members` + `team_invites`; add `tenants.team_id` FK; for existing tenants, create a team per user and backfill `tenants.team_id`; drop `tenants.user_id` in a follow-up migration after a deploy to avoid downtime.
- Update every `Tenants` call that assumed `user_id` ownership: list-for-user becomes list-for-team-member, authorization flows through team membership.
- Update Stripe plumbing: `stripe_customer_id` / `stripe_subscription_id` move to `teams`; webhook handler resolves a team from `client_reference_id` (the team id) instead of a user.

**Tests:** creating a user then a team produces the expected `team_members` row with `role: :owner`. A second user invited + accepted becomes `:member`. Only owners can change the plan / delete the team. Tenant reads via team membership; a removed member loses access.

**Acceptance:** every tenant has a team; `tenants.user_id` is gone; billing rows are on `teams`.

### 1. Rename catalog: `Harnesses` → `Plans`

Smaller change, does it first.

- `lib/gbrain/harnesses.ex` → `lib/gbrain/plans.ex` (module `GBrain.Plans`).
- `priv/brains/` → `priv/plans/`.
- `priv/brains/<id>/brain.md` → `priv/plans/<id>/plan.md`. Look at the current frontmatter keys before committing to a schema — some may read naturally under the new name, some may need renaming (e.g., `brain_image` → `image` if it exists).
- Any test fixtures referencing the catalog.
- Any `alias GBrain.Harnesses` → `alias GBrain.Plans`.
- `tenant.plan_id` already matches — no schema change needed.
- Update `CLAUDE.md` catalog layout section.
- Update architecture docs that mention "brain = catalog folder."

**Tests:** existing catalog tests pass after rename. Grep for stray references.

**Acceptance:** `priv/brains/` no longer exists; `GBrain.Plans.list/0` returns the catalog; no code references the old module name.

### 2. Split `Machine` out of `Tenant`

Structural change. The part that earns its keep for the upgrade / canary / replica work downstream.

**Schema shape:**

```
tenants
  id, user_id, slug, ability, plan_id, status,
  connected_channels, mcp_token_encrypted,
  stripe_subscription_id, stripe_customer_id,
  last_healthy_at, last_active_at, suspended_at,
  current_machine_id  ← FK to machines.id (the "live" one), nullable for :pending/:provisioning

machines                                (NEW)
  id                  internal UUID
  tenant_id           FK
  role                :primary | :canary | :retiring   (enum; today only :primary exists)
  platform_machine_id what Fly/Docker gave us          (was: tenants.machine_id)
  volume_id           per-machine volume id            (was: tenants.volume_id)
  host                                                 (was: tenants.host)
  port                                                 (was: tenants.port)
  image_version       the image this machine was created against  (was: tenants.gbrain_ref)
  status              :starting | :running | :healthy | :degraded | :retired
  created_at
  retired_at          nil while active
```

- New `GBrain.Tenants.Machine` schema + context functions.
- Ecto migration: create `machines`, copy data from inline columns, add `tenants.current_machine_id`, drop inline columns (probably in a second migration after deploy to minimize any downtime).
- `GBrain.Tenants.complete_provisioning/2` creates a machine row with `role: :primary` and sets `tenants.current_machine_id`.
- `GBrain.Tenants.upgrade_container/1` will eventually be able to create a new machine without destroying the old first — but not in this milestone. This milestone just makes the split; the blue/green upgrade flow is a later plan.
- `GBrain.Tenants.Volume` path policies still apply at the machine level.
- Update `ProvisionJob`, `UpgradeJob`, `TeardownJob` to operate on machines.

**Tests:**
- Creating a tenant and completing provisioning produces a `machines` row with `role: :primary`.
- `tenants.current_machine_id` points at it.
- Existing upgrade flow still works (destroy old machine row → create new, mark old `:retired`, new becomes `current_machine_id`).
- `reset_brain/1` still correct (hits the current machine's volume).
- Volume-safety test continues to pass (no `destroy_volume` in upgrade path).

**Acceptance:** `machine_id`, `volume_id`, `host`, `port` are no longer columns on `tenants`. Every read of "the live machine" goes through `current_machine_id`. The 1:many generalization is a future extension (add `:canary` / `:retiring` behavior to the flow — the role enum is already there).

## What this unlocks

The test for this plan: *a machine dies — can we recreate the same brain on another machine without losing the tenant's identity or history?* After this plan, the identity half of that answer is yes. After [git-backed-harness-state.md](git-backed-harness-state.md), the data half is yes too. Together they're the substrate for everything below.

- **Machine-death recovery / restore.** Primary motivator. "Retire dead row, create new row on fresh machine, clone git repo onto the fresh volume, re-inject secrets from Postgres, flip `current_machine_id`." Same flow works for user-triggered restore-to-a-previous-point.
- **Blue/green upgrade** — future plan. Spin up a `:canary` machine on the new image, wait for healthy, flip `current_machine_id`, mark the old one `:retiring`, destroy after a grace window.
- **Rollback** — future plan. Keep retired machines around for N hours; rollback is "flip `current_machine_id` back."
- **Image + migration management** — future plan. `images` and `tenant_upgrade_log` tables become natural extensions onto the new `machines` lifecycle.
- **[git-backed-harness-state.md](git-backed-harness-state.md)** — "source of truth in git" becomes "a machine is created against git + a fresh volume," which is exactly the contract a recovery or blue/green flow needs.

## Open questions

- **`gbrain_ref` naming on the machine row.** Today it's on the tenant row under that name. On the machine row, should it become `image_version` (cleaner, and maps to a future images table) or keep `gbrain_ref` for continuity? Leaning toward `image_version` — the whole point of this cleanup is to avoid names tied to a specific component.
- **UI translation layer.** Where does the "tenant → brain / workspace / whatever the product calls it" mapping live? Probably a single helper in `GBrainWeb` (e.g., `GBrainWeb.Naming.tenant_noun/0` returning "brain") that every template calls. Not building it yet — flag when UI copy starts to reference this in earnest.

## Sequencing note

Each milestone lands independently. Between milestones, the system works. Between PRs, CI is green. Don't batch them into one giant PR — the audit trail matters here because it's all mechanical and a single typo is a silent regression.
