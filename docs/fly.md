# Fly.io deployment

Where and how we deploy the control plane (mothership) and harness
runtime machines on Fly. This is the operational side — accounts,
regions, sizing, secrets, deploy flow. The architectural overview
(adapters, lifecycle, two-plane model) lives in
[architecture.md](architecture.md). The setup runbook for the harness
runtime app lives in [runbooks/target-setup.md](runbooks/target-setup.md).

## Organization & access

- **Orgs:** one Fly organization per target — `gbrain` (staging) and
  `gbrain-production` (production). **The reason is networking, not
  billing.** A Fly org *is* a private-network boundary: every app in an
  org shares one 6PN private network and reaches the others over
  `.internal`/flycast, while apps in *different* orgs sit on completely
  disjoint private networks. Putting staging and production in separate
  orgs means nothing in staging can reach production over the internal
  network, and vice versa — the hardest env↔env isolation Fly gives
  you, for free. (Tenant↔tenant isolation *within* an org is a separate,
  inner layer: each tenant app gets its own custom 6PN + eBPF — see
  Apps below.) Three things ride along as bonuses: org-scoped tokens (a
  staging credential can't even authenticate against the prod org),
  per-org image registries, and per-org billing (a staging cost spike
  can't land on the production invoice).
- **Members:** added with `@overton.xyz` emails only. One identity domain
  for the Fly console, the billing email, and any SSO we layer on later.
  Personal Gmail addresses don't get invited to the org.
- **CLI:** day-to-day operations go through `./gb <target>`. Once you're
  a member of the org, **`flyctl auth login` is enough** — `./gb` falls
  back to your ambient Fly session, so it can `fly deploy`, `ssh` into a
  tenant instance (`./gb <target> ssh <machine-id>`, where machine-id is
  the integer in `gbrain-app-<id>`), and run any `fly` command with the
  app pre-scoped. A per-target `<UPPER_TARGET>_FLY_ACCESS_TOKEN` in
  `.envrc` (minted via `./gb setup <target>`) is **optional** — for CI,
  or for operators juggling multiple Fly identities (flyctl holds one
  login at a time, so a per-target token selects the identity). No
  shared service accounts. Note the `./gb setup` token is *deploy*-scoped
  and can't ssh; the ambient login or an ssh-scoped token is what powers
  `./gb <target> ssh`/`rpc`.

When someone leaves the team, revoke their Fly org memberships (both
orgs) AND their `<UPPER_TARGET>_FLY_ACCESS_TOKEN` entries (the Fly
console "Access Tokens" page lists them by `whoami-<target>` name)
at the same time their Overton Google account is deactivated. One
offboarding checklist, not three.

## Apps

Two classes of compute, deployed differently:

| Class | Deploy model | Who owns it |
|-------|-------------|-------------|
| **Mothership** (this repo) | One Fly app per target: `gbrain-staging` (in the `gbrain` org), `gbrain-production` (in the `gbrain-production` org). Deployed via `./gb <target> fly deploy`. | Us. |
| **Harness runtime apps** (gbrain + OpenClaw container) | One Fly app per brain, provisioned on demand by the mothership via the Fly Machines API. App name = `gbrain-tenant-<target>-<brain.id>`; each app holds one machine + one volume on its own custom 6PN, so kernel-level eBPF blocks tenant ↔ tenant traffic. | The mothership manages them; engineers rarely touch one by hand. |

The control plane's `GBrain.Infra.MachineAdapter` is the one entry point
that talks to the Machines API. Nothing else in the codebase pokes Fly
directly — see the "Architecture boundaries" section of the root
[CLAUDE.md](../CLAUDE.md).

## Regions

**Primary harness runtime region: ORD (Chicago).**

The choice is deliberate:

1. **Managed Postgres is available there.** Fly's new Managed Postgres
   (the replacement for the deprecated self-hosted `fly pg` clusters)
   is region-gated at launch. ORD is on the list.
2. **Largest additional capacity.** Per Fly's infra team, ORD and DFW
   are the two regions with the most headroom for new machines. Every
   other region is varying degrees of constrained, which turns into
   "no capacity, try again" errors at provisioning time.
3. **DFW is our secondary.** Same capacity story, same Managed
   Postgres availability. If ORD gets tight we lift harnesses into DFW
   without architecture changes; see [architecture.md](architecture.md)
   for the multi-region destination.

**The control plane also runs in ORD.** Co-locating the Phoenix app
with Postgres keeps the critical path (web request → DB) on the same
fabric; a cross-region control-plane deployment would need read
replicas before it was worth doing, which we don't have yet.

## Managed Postgres

- **Provider:** Fly Managed Postgres (not the legacy self-hosted
  `fly pg create` clusters, which are on a deprecation path).
- **One cluster per target:** `gbrain-staging-pg`, `gbrain-production-pg`.
- **Region:** ORD for both.
- **What it holds:** control-plane data only — users, orgs, harnesses
  metadata, subscriptions, Oban jobs. **Not** the harness runtime
  content. Each harness's runtime data lives on its Fly Volume,
  attached to its harness runtime machine.

Backups: Managed Postgres handles snapshots automatically. We still
keep a plan for logical restores of the control plane; that lives
alongside the harness-runtime-volume restore playbook (TBD).

## Instance sizing

**The rule: staging and production use the same machine size. Only the
instance count differs.**

Why: staging is supposed to catch memory and performance issues before
they hit prod. When staging is smaller than prod, "works on staging,
OOMs on prod" becomes a recurring failure mode — you can't rehearse a
regression you're not set up to see. Keeping CPU/memory identical
means a staging load test, memory profile, or crash report transfers
to prod behavior without a mental conversion factor.

Sizes (current plan — revise as we learn):

| App | Machine size | Why |
|-----|--------------|-----|
| Control plane (`gbrain-*`) | `shared-cpu-2x` / 1GB | Phoenix web + Oban; not CPU-heavy; light memory. |
| Harness runtime (per-harness) | `performance-2x` / 8GB | gbrain + OpenClaw + headless browser. 8GB is the MVP working size; browser-heavy agents need the headroom. |
| Managed Postgres | Smallest supported tier that meets throughput | Same tier across envs; bump both if we bump either. |

Counts:

| App | Staging | Prod |
|-----|---------|------|
| Control plane | 1 instance | 2+ instances (HA) |
| Harness runtime machines | created ad hoc for test brains | as provisioned for paying brains |

**Concrete rule for PRs:** if a PR changes `vm_size` in `fly.toml` for
one env, it must change it in both — or explain in the PR description
why the envs are diverging on purpose. Don't scale staging down to save
money; scale it down by running one instance instead of two.

## Secrets

Two flavors:

1. **Encrypted credentials file** — Cloak key, Stripe, Google OAuth,
   Anthropic API key. One encrypted file per *target* (staging,
   production, …) lives at `targets/<target>/credentials.yml.enc` in
   the repo. The release ships every target's encrypted file inside
   the image; two Fly secrets tell the running app which one to unlock:

   ```bash
   fly secrets set \
     GBRAIN_TARGET=staging \
     GBRAIN_TARGET_KEY="$(cat targets/staging/credentials.key)" \
     --app gbrain-staging
   ```

   `GBRAIN_TARGET` names the directory (`staging` →
   `targets/staging/credentials.yml.enc`); `GBRAIN_TARGET_KEY` is the
   base64 master key.

   For production, set `GBRAIN_TARGET=production` +
   `GBRAIN_TARGET_KEY=<that-key>` on the prod app. Same image SHA can
   deploy to either target — `GBRAIN_TARGET` is what selects which
   file gets decrypted at boot.

   See the README's [Credentials](../README.md#credentials) section
   for the rotation playbook, and
   [docs/architecture.md → Targets](architecture.md) for the layout.

2. **Runtime-only secrets** — never checked in, set directly via Fly:
   - `DATABASE_URL` — Managed Postgres connection string
   - `SECRET_KEY_BASE` — Phoenix session signing
   - `PHX_HOST` — the canonical public hostname for the env
   - `FLY_API_TOKEN` — so the control plane's `MachineAdapter` can
     call the Machines API to provision tenant apps + harnesses
   - `FLY_ORG` — Fly org slug where new tenant apps are created
   - `DNS_CLUSTER_QUERY` — libcluster discovery query (when multi-node)

Never put a runtime-only secret into the encrypted credentials file —
they're meant for things like `FLY_API_TOKEN` that are infrastructure
identity, not product identity. Keeping the split means a compromised
CI runner loses CI's deploy scope, not customer-facing Stripe keys.

## Deploy flow

**Deploys are manual today.** A push-to-`main` GitHub Action existed
briefly and accumulated silent failures behind the scenes; it has
been removed. We re-introduce CI deploys only after staging has built
enough confidence that an unattended deploy isn't a foot-gun.

```bash
# Staging — always first.
./gb staging fly deploy
# Verify. Click around. Check Oban. Smoke the main flows.

# Production.
./gb production fly deploy
```

`./gb` is the per-target dispatcher (script at the repo root). It
loads the operator's namespaced Fly token from `.envrc`, auto-injects
`--config targets/<target>/fly.toml`, and execs flyctl. There is
intentionally no `mix targets.deploy` — flyctl is the canonical
deploy CLI and we don't wrap it. See [README → Deploying](../README.md#deploying)
for the dispatcher's full surface and `./gb setup` first-time auth.

Rules:

- **Staging always goes first.** No "quick hotfix straight to prod."
  The hotfix is also a deploy; staging is where we prove it doesn't
  make things worse.
- **One human runs the deploy command.** Not CI, not a webhook. The
  person running `./gb <target> fly deploy` is on the hook for watching
  it boot and rolling back if it doesn't.
- **Migrations run as a release step.** `[deploy] release_command =
  "/app/bin/migrate"` in `fly.toml` runs `Elixir.GBrain.Release.migrate`
  before the new image serves traffic — same flow regardless of who
  triggers the deploy.
- **No `fly ssh console` for database mutations.** If it needs a
  migration, it gets a migration. If it needs one-off Ecto code, it
  gets a scripted mix task. Interactive console edits to prod are
  how incidents start.

## Scaling

Add control-plane instances (same size, more of them):

```bash
./gb production fly scale count 3
```

**Don't scale VM size between staging and prod.** `fly scale vm
<size>` changes the machine type. See the [sizing rule](#instance-sizing).

Harness runtime machines scale one-per-harness and are not governed by the
control plane's `fly scale` command — they're each a single Machine
provisioned via the API. Capacity planning for harnesses is "is ORD
still taking new machines?" and we watch that proactively with the
Fly infra team.

## Cost model

Rough monthly drivers:

- **Control plane:** small fixed — a couple of vms + one Managed
  Postgres cluster per env. Hundreds of dollars range.
- **Harness runtime machines:** variable and dominant. Each paid brain = one
  running 8GB machine + one persistent volume. Harness runtime cost is
  structurally per-customer and gets priced into the plan.
- **Managed Postgres:** fixed per env, scales with DB tier.

The business model passes harness runtime cost through to the team
that provisioned it (that's the whole point of the org-pays-for-a-
harness packaging). Control-plane cost is company overhead.

## What's not decided yet

- **Billing admin.** One named `@overton.xyz` account per org, not a
  rotating ownership.
- **When DFW activates.** Today ORD is where everything runs. DFW
  comes online when (a) ORD capacity tightens, (b) we want a regional
  failover test, or (c) we have a customer with a latency reason to
  live there. Not before.
- **Deploy-from-CI token scope.** CI will need its own Fly token; the
  scope ("deploy this app, create machines for this other app") is an
  open question until we wire it up.

Decide each of these in a PR that updates this doc, not in a Slack
thread that gets lost.
