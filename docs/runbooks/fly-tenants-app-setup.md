# Runbook: stand up the Fly tenants app

This is a one-time setup per environment (staging, prod). After this,
new brains provision automatically via `Infra.Adapters.Fly` whenever a
checkout completes.

Prereqs:
- `flyctl` installed and authed (`flyctl auth login`)
- `docker/gbrain-runtime/` builds locally
- A Fly organization to own the app

## 1. Create the tenants app

```bash
fly apps create gbrain-tenants-staging --org <your-org>
```

Naming convention: `gbrain-tenants-<env>`. One app holds many tenant
machines — cheaper than one app per brain, and the private DNS
(`<machine-id>.vm.gbrain-tenants-staging.internal`) works cleanly.

The app does NOT need a `fly.toml` — we provision machines via the
Machines API, not via `fly deploy`.

## 2. Build and push the runtime image

```bash
docker buildx build --platform linux/amd64 \
  -t registry.fly.io/gbrain-tenants-staging:latest \
  -f docker/gbrain-runtime/Dockerfile docker/gbrain-runtime
fly auth docker
docker push registry.fly.io/gbrain-tenants-staging:latest
```

Each release: tag with the commit sha, push, and bump
`FLY_TENANTS_IMAGE` env on the mothership.

## 3. Mint a deploy token scoped to the tenants app

```bash
fly tokens create deploy --app gbrain-tenants-staging --expiry 0h
```

Copy the token. This is what the mothership uses to provision/destroy
machines on behalf of customers.

## 4. Set mothership envs

On the mothership Fly app (e.g., `gbrain-staging`):

```bash
fly secrets set \
  FLY_API_TOKEN="<token-from-step-3>" \
  FLY_TENANTS_APP="gbrain-tenants-staging" \
  FLY_TENANTS_REGION="iad" \
  FLY_TENANTS_IMAGE="registry.fly.io/gbrain-tenants-staging:latest" \
  FLY_TENANTS_VOLUME_GB="1" \
  FLY_TENANTS_CPU_KIND="shared" \
  FLY_TENANTS_CPUS="1" \
  FLY_TENANTS_MEMORY_MB="1024" \
  --app gbrain-staging
```

When all four `FLY_*` envs are present, `config/runtime.exs` flips
`:gbrain, :machine_adapter` to `GBrain.Infra.Adapters.Fly`. Without
them, the build-time default (Docker in dev, Stub in test) is used.

## 5. Smoke test

After deploy, in the mothership console:

```elixir
{:ok, brain} = GBrain.Brains.create(some_org, %{"name" => "Smoke Test", "slug" => "smoke"})
{:ok, machine} = GBrain.Brains.provision(brain)
```

Verify in the Fly dashboard that a new Machine + Volume appeared in
`gbrain-tenants-staging`. Then tear down:

```elixir
:ok = GBrain.Brains.destroy_machine(brain)
GBrain.Repo.delete(brain)
```

## 6. Off-platform backup export — Phase 2 follow-up

The `decision.md` plan calls for off-platform checkpoint export from
day 1. Wire that up next:

1. Daily Oban job: snapshot every brain volume via Fly API
2. Weekly Oban job: copy the latest snapshot per brain to R2
   (Cloudflare) or another S3-compatible target
3. Weekly automated restore drill: pick a random brain in staging,
   restore from the latest off-platform snapshot, verify
   `gbrain doctor` passes, destroy the temp machine

Until that lands, leaving Fly later means losing pre-migration backup
history. **Don't sign paying customers in staging until #1+#2 are in
place.**
