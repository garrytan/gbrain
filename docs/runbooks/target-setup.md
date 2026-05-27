# Runbook: stand up a new deploy target

A **target** is a deploy destination — `staging`, `production`, etc.
Each target has its own:

- Mothership Fly app (e.g. `gbrain-staging`, `gbrain-prod`) — public,
  serves the Phoenix LiveView UI at `https://<app>.fly.dev`.
- Encrypted credentials file (`targets/<target>/credentials.yml.enc`)
  shipped inside the release image.
- Master key (`targets/<target>/credentials.key`) — gitignored, in
  1Password, also a Fly secret.
- Pool of tenant Fly apps (`gbrain-tenant-<target>-<brain.id>`) — one
  per brain, provisioned on demand by the mothership. Locked-down:
  custom 6PN per app, `private_v6` only, no public ingress.
- `targets/<target>/fly.toml` describing the mothership app.
- `targets/<target>/secrets.env` (gitignored) holding the Fly
  platform secrets, fed in via `mix targets.fly_secrets <target>`.

This runbook walks through standing up a fresh target end to end.
The example uses `staging`; substitute your target name throughout
(and remember `MIX_ENV` is always `prod` on Fly — `staging` /
`production` are *targets*, not Mix envs; see
[architecture.md → Targets](../architecture.md)).

## Prereqs

- `flyctl` installed and authed as a member of the Fly org
  (`flyctl auth login`).
- `docker buildx` working (Docker / Colima / Orbstack — anything
  that can build linux/amd64 images).
- A Fly organization that will own this target's mothership app
  AND every tenant app it provisions. The runtime image lives in
  the same org so Fly auto-provides the pull credential.
- A 1Password vault entry to stash the master key + Fly token.

### Operator credential setup (per dev, per target)

Each developer needs their own per-target Fly deploy token in `.envrc`
(namespaced as `<UPPER_TARGET>_FLY_ACCESS_TOKEN`). The `./gb` script
mints one for you:

```bash
cp .envrc.example .envrc   # if you haven't already
direnv allow .             # if you use direnv; otherwise ./gb loads it itself
./gb setup staging         # generates a Fly deploy token, writes STAGING_FLY_ACCESS_TOKEN
./gb setup production      # same for production
```

`./gb setup` calls `flyctl tokens create deploy --org <FLY_ORG from
public.env> --name "$(whoami)-<target>"` so each token is named per
operator + target — individually revocable in the Fly UI later.

After that, deploy with:
- `./gb staging fly deploy` — the dispatcher loads the namespaced
  token, auto-injects `--config targets/staging/fly.toml`, and execs
  flyctl. There is no `mix targets.deploy` — flyctl is the canonical
  deploy CLI; we don't wrap it.

## 1. Generate target credentials

```bash
mix targets.generate <target>
```

Creates:
- `targets/<target>/credentials.key` — gitignored. **Copy into the
  1Password `gbrain` vault immediately** (as the target item's
  `master_key` field, so teammates can `mix gbrain.bootstrap <target>`
  to fetch it). This is the only thing that decrypts the yml.enc; lose
  it and the secrets are gone.
- `targets/<target>/credentials.yml.enc` — committed (encrypted),
  starts empty.

Then populate it:

```bash
mix targets.edit <target>
```

Drops you in `$EDITOR` on the decrypted YAML. Paste in:

```yaml
cloak_key: <run `mix phx.gen.secret` and base64-encode 32 bytes>
stripe:
  secret_key: sk_live_...
  publishable_key: pk_live_...
google_oauth:
  client_id: ...
  client_secret: ...
anthropic_api_key: sk-ant-...
```

Save & quit; the file is re-encrypted in place. Commit
`targets/<target>/credentials.yml.enc`.

## 2. Write `targets/<target>/fly.toml`

This goes before app creation because `./gb <target> ...` refuses to
run without a `fly.toml` (it auto-injects `--config targets/<target>/fly.toml`
for app-scoped flyctl subcommands and bails fast if the file is
missing). Creating the Fly app *before* the toml means falling back
to raw `flyctl` for one command and then switching tools — easier to
just write the toml first.

Copy `targets/staging/fly.toml` and swap the `app =` and
`PHX_HOST =` lines. Don't change `[[vm]]` size between targets —
see [docs/fly.md → Instance sizing](../fly.md).

```toml
app = "gbrain-<target>"
primary_region = "ord"
kill_signal = "SIGTERM"
kill_timeout = "5s"

[build]

[deploy]
  release_command = "/app/bin/migrate"

[env]
  PHX_HOST = "gbrain-<target>.fly.dev"      # swap for the prod hostname later
  PORT = "8080"
  PHX_SERVER = "true"

[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = "stop"
  auto_start_machines = true
  min_machines_running = 0
  processes = ["app"]

[[vm]]
  size = "shared-cpu-2x"
  memory = "1gb"
```

Commit it.

## 3. Create the mothership Fly app + Postgres

```bash
./gb <target> fly apps create gbrain-<target> --org <fly-org-slug>
./gb <target> fly mpg create --name gbrain-<target>-pg --region ord --org <fly-org-slug>
./gb <target> fly mpg attach <cluster-id-from-create-output> --app gbrain-<target>
```

`./gb` auto-skips `--config` injection for org-scoped flyctl
subcommands like `apps`, `mpg`, `tokens` (they'd reject the flag).

`fly mpg attach` writes `DATABASE_URL` to the app's secrets directly
AND prints it to stdout. Save the printed value into
`targets/<target>/secrets.env` (next step) so re-running `mix
targets.fly_secrets` stays idempotent.

## 4. Create runtime image registry apps + publish

The mothership boots tenants from per-runtime images at
`registry.fly.io/gbrain-runtime-<id>` — the registry path is target-
agnostic (staging and production share it). Plan frontmatter
(`priv/plans/<id>/plan.md` → `docker.image:`) pins which sha each
plan boots; promoting an image from staging to prod is a plan PR.

Fly's container registry refuses pushes to paths whose owning Fly
app doesn't exist, so first create the registry-only apps:

```bash
FLY_ORG=<your-org> mix gbrain.runtime.fly_setup
```

That walks `docker/runtimes/<id>/` and creates a Fly app per
runtime (idempotent — re-running once they exist is a no-op).
These apps never run a machine; they exist purely as a registry
namespace.

Then publish:

```bash
# CI does this automatically on push to main touching docker/runtimes/**.
# To run it by hand (use ./gb so the right per-target token is loaded):
SHA=$(git rev-parse --short HEAD)
./gb staging mix gbrain.runtime.publish openclaw --tag "$SHA" --tag latest
```

Both paths route through `GBrain.RuntimeImages.publish/2` — the
`docker login` + `docker build` + `docker push` sequence lives in
Elixir code with tests, not in a shell script.

Bump on every release: tag with the commit sha, push, update the
`docker.image:` field in any plan that should boot the new image,
deploy.

## 5. The mothership's Fly API token

The mothership needs a token that can **create** new apps inside the
org (so it can provision per-harness tenant Fly apps). The token
`./gb setup <target>` already minted for you in `.envrc` works for
**app-scoped** mothership operations (create per-tenant apps, push
secrets to those apps, deploy). It is **not** sufficient for pushing
to the org's runtime image registry — that needs an org-scoped
token. The same value goes in `targets/<target>/secrets.env`
as `FLY_API_TOKEN` (next step).

The five-layer safety in `GBrain.Infra.Adapters.Fly.Safety` is what
stops the control plane from getting destroyed by an over-privileged
token. That's why we're comfortable using the same broadly-scoped
token operator-side and runtime-side.

If you want a separate token for the mothership (rotation hygiene,
or an audit trail that distinguishes mothership traffic from
operator traffic), mint one in the Fly UI under the org's "Access
Tokens" page — `flyctl tokens create org` requires a higher-
privilege account than the existing token can mint from.

## 6. Fill in `secrets.env` and push it to Fly

Copy the template:

```bash
cp targets/<target>/secrets.env.example targets/<target>/secrets.env
```

Edit `targets/<target>/secrets.env` (gitignored — values stay off
GitHub):

| Key | Where it comes from |
|---|---|
| `FLY_API_TOKEN` | paste the namespaced token from root `.envrc` verbatim (with the `FlyV1 ` prefix; flyctl + the mothership both expect it) |
| `FLY_ORG` | the Fly org slug |
| `SECRET_KEY_BASE` | `mix phx.gen.secret` once, then 1Password |
| `DATABASE_URL` | step 3 (`fly mpg attach` output) |

Note: the runtime image isn't here. Image identity lives in plan
frontmatter (`priv/plans/<id>/plan.md` → `docker.image:`) where
it's version-controlled and PR-reviewable.

Then push the lot to Fly:

```bash
mix targets.fly_secrets <target>
```

That task:
- reads `targets/<target>/secrets.env`
- prepends `GBRAIN_TARGET=<target>` and `GBRAIN_TARGET_KEY=<contents
  of credentials.key>`
- looks up the app name from `targets/<target>/fly.toml`
- pipes everything to `fly secrets import --app <app>`

Idempotent — Fly upserts each key. Re-run any time the file changes.
Refuses to run while `secrets.env` still has `REPLACE_ME`
placeholders.

## 7. Deploy

```bash
./gb <target> fly deploy
```

> **Migrating an existing target from the old single-tenants-app
> config?** Drop `FLY_TENANTS_APP` (no longer used) and make sure
> `FLY_ORG` is set in `secrets.env` — `runtime.exs` will refuse to
> boot a release with `GBRAIN_TARGET` set if `FLY_API_TOKEN` and
> `FLY_ORG` aren't both present. Run `mix targets.fly_secrets
> <target>` after editing `secrets.env`, then deploy.

Watch the deploy land, then verify:

```bash
curl -I https://gbrain-<target>.fly.dev/
# expect HTTP/2 200
```

The mothership is now public on its `*.fly.dev` URL. Tenant apps
will be created on demand; they have no public route.

## 8. Smoke test brain provisioning

In the mothership console (`./gb <target> fly ssh console -C '/app/bin/gbrain remote'`):

```elixir
{:ok, org} = GBrain.Orgs.create(%{"name" => "Smoke", "slug" => "smoke"})
{:ok, harness} = GBrain.Harnesses.create(org, %{"name" => "Smoke", "slug" => "smoke-1"})
{:ok, _machine} = GBrain.Harnesses.provision(harness)
```

In the Fly dashboard, verify the new app:
- Name: `gbrain-tenant-<target>-<brain.id>`
- Network: `gbrain-tenant-<target>-<brain.id>` (its own custom 6PN,
  **not** `default`)
- Has **only** a `private_v6` IP — no public IPv4, no public IPv6
- One machine + one volume in `iad`
- Mothership reaches it at `gbrain-tenant-<target>-<brain.id>.flycast:8787`

The lockdown invariants are enforced in
[`lib/gbrain/infra/adapters/fly.ex`](../../lib/gbrain/infra/adapters/fly.ex)
(`ensure_app/1` audits the IP list after creation and aborts if
anything other than `private_v6` is allocated). **Never use the Fly
console to assign a public IP to a tenant app** — the next
`provision` will refuse to proceed.

Tear down:

```elixir
:ok = GBrain.Harnesses.destroy_machine(harness)
GBrain.Repo.delete(harness)
```

`destroy_machine/1` calls `destroy_app/1` after volume cleanup,
which runs the safety pre-flight (GET the app, confirm `app_name`
matches the harness's expected app) before issuing the cascading
delete. The control-plane app is structurally unreachable through
this path — see `Safety.assert_belongs_to_brain!/2`.

## Routine ops

### Tenant-app drift janitor

`GBrain.Workers.TenantAppDrift` runs hourly via Oban Cron (configured
in `runtime.exs` whenever `FLY_API_TOKEN` + `FLY_ORG` are set). It
lists the org's Fly apps, compares them to the brains DB, and logs
warnings for:

- **Orphans** — Fly tenant app exists, no matching `Harness` row.
  Usually a leftover from a teardown that crashed mid-flight.
- **Missing** — `Harness` row exists but Fly doesn't have its app.
  The brain is broken; investigate the provision job logs.
- **Unknown** — apps in the org that aren't the mothership, aren't
  tenant apps for this target, and aren't in the operator allowlist.
  Add expected non-tenant apps (e.g. `gbrain-<target>-pg` for
  Managed Postgres) to the allowlist:

  ```elixir
  # In secrets.env (then `mix targets.fly_secrets <target>`):
  # Not currently env-configurable — set via `:gbrain, :fly,
  # :allowlisted_apps` in runtime.exs if you need it. Default is [].
  ```

The janitor **only logs** — it never deletes or creates anything.
Drift is the cue for a human to look. Auto-deletion based on a drift
signal alone is exactly the kind of thing the safety layers in
`Adapters.Fly.Safety` are designed to prevent.

To check the latest run output:

```bash
fly logs --app gbrain-<target> | grep '\[drift\]'
```

### Roll the tenant runtime image

CI publishes on every push to `main` touching `docker/runtimes/**`.
To roll manually:

```bash
SHA=$(git rev-parse --short HEAD)
./gb staging mix gbrain.runtime.publish openclaw --tag "$SHA" --tag latest
```

Edit `priv/plans/<id>/plan.md` → `docker.image:` to pin the new
SHA in any plan that should pick up the new image (`:latest` is
fine for staging while you iterate; pin a SHA before you want
prod-grade reproducibility). Commit + deploy:

```bash
./gb <target> fly deploy
```

Existing tenant brains keep their old image until you call
`Brains.recreate_machine/1` on them; new brains pick up the new image
immediately.

### Rotate the master credentials key

```bash
mix targets.edit <target>            # save current plaintext to a tmp file
rm targets/<target>/credentials.{key,yml.enc}
mix targets.generate <target>
mix targets.edit <target>            # paste plaintext back
mix targets.fly_secrets <target>     # ships the new GBRAIN_TARGET_KEY
git add targets/<target>/credentials.yml.enc
git commit -m "chore(<target>): rotate credentials key"
./gb <target> fly deploy
```

### Rotate the Fly API token

```bash
fly tokens create org <your-org> --expiry 0h
# Update targets/<target>/secrets.env, then:
mix targets.fly_secrets <target>
```

(No deploy needed — `FLY_API_TOKEN` is read on demand by the Fly
adapter, not at boot.)

## Off-platform backup export — Phase 2 follow-up

The `decision.md` plan calls for off-platform checkpoint export from
day 1. Wire that up next:

1. Daily Oban job: snapshot every harness volume via Fly API
2. Weekly Oban job: copy the latest snapshot per brain to R2
   (Cloudflare) or another S3-compatible target
3. Weekly automated restore drill: pick a random brain in staging,
   restore from the latest off-platform snapshot, verify
   `gbrain doctor` passes, destroy the temp app

Until that lands, leaving Fly later means losing pre-migration backup
history. **Don't sign paying customers in production until #1+#2 are
in place.**
