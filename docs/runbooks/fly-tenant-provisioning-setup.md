# Runbook: configure the mothership to provision tenant Fly apps

This is a one-time setup per **target** (`staging`, `production`).
After this, each new brain provisions its own Fly app on demand —
`Infra.Adapters.Fly.ensure_app/1` creates `gbrain-tenant-<target>-<brain.id>`,
followed by a volume + machine inside it. There is no shared tenants
app — kernel-level isolation between tenants comes from each app
having its own custom 6PN (per Fly's [Custom Private Networks](https://fly.io/docs/networking/custom-private-networks/) docs).

Prereqs:
- `flyctl` installed and authed (`flyctl auth login`)
- `docker/gbrain-runtime/` builds locally
- A Fly organization that will own all tenant apps for this target

## 1. Build and push the runtime image

Tenant apps share a runtime image hosted in Fly's registry. Tag it
with the target so staging/prod can diverge independently.

```bash
docker buildx build --platform linux/amd64 \
  -t registry.fly.io/gbrain-runtime-staging:latest \
  -f docker/gbrain-runtime/Dockerfile docker/gbrain-runtime
fly auth docker
docker push registry.fly.io/gbrain-runtime-staging:latest
```

Each release: tag with the commit sha, push, and bump
`FLY_TENANTS_IMAGE` on the mothership.

> Fly's registry is org-scoped via the image name. The pull credential
> at machine boot time is auto-provided by Fly when both apps live in
> the same org — that's why every tenant app must be created in the
> same org as the registry image.

## 2. Mint an org-scoped API token

The mothership needs a token that can **create** new apps inside the
chosen org (a per-app deploy token can't do that). The four-layer
safety in `GBrain.Infra.Adapters.Fly.Safety` is what stops the
control plane from getting destroyed by an over-privileged token —
see [`docs/plans/fly-adapter.md`](../plans/fly-adapter.md).

```bash
fly tokens create org <your-org> --expiry 0h
```

Copy the token. This is what the mothership uses to provision and
destroy tenant apps + machines.

## 3. Set mothership envs

On the mothership Fly app (e.g., `gbrain-staging`):

```bash
fly secrets set \
  FLY_API_TOKEN="<token-from-step-2>" \
  FLY_ORG="<your-org>" \
  FLY_TENANTS_REGION="iad" \
  FLY_TENANTS_IMAGE="registry.fly.io/gbrain-runtime-staging:latest" \
  FLY_TENANTS_VOLUME_GB="1" \
  FLY_TENANTS_CPU_KIND="shared" \
  FLY_TENANTS_CPUS="1" \
  FLY_TENANTS_MEMORY_MB="1024" \
  --app gbrain-staging
```

When `FLY_API_TOKEN` and `FLY_ORG` are both present, `config/runtime.exs`
flips `:gbrain, :machine_adapter` to `GBrain.Infra.Adapters.Fly`.
Without them, the build-time default (Docker in dev, Stub in test) is
used.

`GBRAIN_TARGET` (`staging` or `production`) is set as a separate
secret already — it gates credential loading and gets baked into
every tenant app name as `gbrain-tenant-<target>-<brain.id>`.

## 4. Smoke test

After deploy, in the mothership console:

```elixir
{:ok, brain} = GBrain.Brains.create(some_org, %{"name" => "Smoke Test", "slug" => "smoke"})
{:ok, machine} = GBrain.Brains.provision(brain)
```

Verify in the Fly dashboard:
- A new app `gbrain-tenant-staging-<brain.id>` appeared in `<your-org>`
- It has one machine + one volume in `iad`
- The app's network is `gbrain-tenant-staging-<brain.id>` (its own custom 6PN, **not** `default`)
- The app has **only** a `private_v6` IP — no public IPv4, no public IPv6
- The mothership can reach it at `gbrain-tenant-staging-<brain.id>.flycast:8787`

The lockdown invariants — no public ingress, no peer-tenant visibility,
outbound internet only — are enforced by the adapter
([`lib/gbrain/infra/adapters/fly.ex`](../../lib/gbrain/infra/adapters/fly.ex) →
moduledoc). `ensure_app/1` audits the app's IPs after creation and
aborts if anything other than `private_v6` is allocated; **never use
the Fly console to assign a public IP to a tenant app** — the next
`provision` retry will refuse to proceed.

Then tear down:

```elixir
:ok = GBrain.Brains.destroy_machine(brain)
GBrain.Repo.delete(brain)
```

`destroy_machine/1` calls `destroy_app/1` after volume cleanup, which
runs the safety pre-flight (GET the app, confirm `app_name` matches
`gbrain-tenant-<target>-<brain.id>`) before issuing the cascading
delete. The control-plane app is structurally unreachable through
this path — see `Safety.assert_belongs_to_brain!/2`.

## 5. Off-platform backup export — Phase 2 follow-up

The `decision.md` plan calls for off-platform checkpoint export from
day 1. Wire that up next:

1. Daily Oban job: snapshot every brain volume via Fly API
2. Weekly Oban job: copy the latest snapshot per brain to R2
   (Cloudflare) or another S3-compatible target
3. Weekly automated restore drill: pick a random brain in staging,
   restore from the latest off-platform snapshot, verify
   `gbrain doctor` passes, destroy the temp app

Until that lands, leaving Fly later means losing pre-migration backup
history. **Don't sign paying customers in staging until #1+#2 are in
place.**
