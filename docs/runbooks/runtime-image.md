# Runbook: runtime images

The Docker images that tenant brains boot from. **Target-agnostic** —
staging and production share the same registry path
(`registry.fly.io/gbrain-runtime-<id>`) because there's nothing
per-target about a runtime image. Plan frontmatter
(`priv/plans/<id>/plan.md` → `docker.image:`) pins which sha each
plan boots, so promotion from staging to prod is a plan PR, not a
re-tag.

If you're standing up a new target from scratch, this is step 3 of
[`target-setup.md`](target-setup.md). If you're rolling a new image
or debugging "why is the brain stuck in :provisioning?", this is
the focused doc.

## Mental model

| Thing | What it is |
|---|---|
| `docker/runtimes/<id>/` | Source: Dockerfile + entrypoint + sidecars + plugin vendoring. The folder name **is** the runtime id. |
| `gbrain-runtime-<id>` | Local Docker image tag built from the above. |
| `registry.fly.io/gbrain-runtime-<id>` | Where the image lives once published. **A Fly app of the same name must exist** for pushes to succeed (Fly's registry refuses unknown repos with `NAME_UNKNOWN`). |
| `priv/plans/<id>/plan.md` → `docker.image:` | The pinned ref each plan boots. Bumping a plan = rolling a tenant's image. |

## The four Mix tasks (when to use each)

```bash
mix gbrain.runtime.fly_setup [<id>]
```

Creates the registry-only Fly app(s). **Run once per fresh org**;
re-running is a no-op (idempotent). `FLY_ORG` env var controls
which org owns the app.

```bash
mix gbrain.runtime.build [<id>]
```

Local Docker build, tagged `gbrain-runtime-<id>:dev` (and the legacy
`gbrain-runtime:dev` tag the dev `Adapters.Docker` still hardcodes).
Wired into `mix setup`. Re-run after editing anything under
`docker/runtimes/<id>/`.

```bash
mix gbrain.runtime.publish [<id>] --tag <tag> [--tag <tag>...]
```

Build + push to `registry.fly.io/gbrain-runtime-<id>:<tag>`. CI
runs this on push to main touching `docker/runtimes/**`, with tags
`<commit-sha>` and `latest`. Run by hand only if you need to publish
ahead of CI (or fix a broken CI run).

```bash
mix gbrain.runtime.verify
```

Check every plan's pinned `docker.image:` resolves in its registry.
Read-only. The CI gate workflow runs this on PRs that touch
`priv/plans/**` or `docker/runtimes/**` — catches "plan bumped ahead
of image being published" before merge.

## Common operations

### First-time setup (new Fly org)

```bash
# Once per org — creates registry-only Fly apps.
FLY_ORG=<your-org> mix gbrain.runtime.fly_setup
```

After that, push to `main` and the `runtime-image` workflow
publishes for you.

### Roll a new image (typical iteration)

1. Edit `docker/runtimes/<id>/Dockerfile` (or anything it COPYs).
2. Open a PR. The `runtime-image-gate` workflow checks plans still
   resolve (it'll pass — plans still pin the old `:latest`).
3. Merge. The `runtime-image` workflow builds + pushes
   `<commit-sha>` and `latest`.
4. Bump a plan to the new sha (separate PR for reproducibility):

   ```yaml
   docker:
     image: registry.fly.io/gbrain-runtime-openclaw:abc123def
   ```

   The gate workflow now verifies the sha actually exists. If it
   doesn't, you bumped before publish — wait, then re-trigger the
   gate.
5. Deploy the mothership. Existing tenants do **not** pick up the new
   image automatically — Fly machines pin to digest at create time,
   not tag. They keep running their old image until you roll them
   forward.

### Rolling existing tenants to the new image

**Production has paying tenants — see the fleet-operations callout in
[`CLAUDE.md`](../../CLAUDE.md#operating-remote-targets)
before doing this on `gbrain.io`.** Yanking the container is fine in
mechanism — `Harnesses.recreate_machine/1` preserves the Fly volume —
but the wave plan + canary discipline matters.

```bash
# Single tenant (smoke-test the new image on one known harness):
./gb production mix gbrain.runtime.upgrade HARNESS=<id>

# Fleet-wide, with canary + waves:
./gb production mix gbrain.fleet.upgrade --plan   # preview only
./gb production mix gbrain.fleet.upgrade          # roll for real
```

The fleet task walks canary (1) → 5% (min 2) → 25% (min 5) → rest,
settling each wave on `:healthy` before advancing. It halts on
regression. **When it halts, or when a wave's smoke fails,
[`runtime-upgrade.md`](runtime-upgrade.md) is the rollback
playbook** — detect / pause / scope / reverse-roll / data-recovery
/ post-mortem. Don't improvise; the runbook covers the cases we
already know how to recover from.

### Bypass CI (publish manually)

```bash
# Source .envrc so namespaced operator tokens land in the environment.
# Or use direnv, which already did this on `cd`.
set -a; source .envrc; set +a

# Runtime image registry is org-scoped — a `./gb setup` deploy token
# won't work here (it's app-scoped to the target's mothership app).
# Mint an org token if needed:
#   flyctl tokens create org --org gbrain --name "$(whoami)-runtime"
export FLY_API_TOKEN=<your-org-scoped-fly-token>

SHA=$(git rev-parse --short HEAD)
mix gbrain.runtime.publish openclaw --tag "$SHA" --tag latest
```

The task accepts `FLY_ACCESS_TOKEN` (what `.envrc` carries for
`flyctl`) **or** `FLY_API_TOKEN` (CI-style) — same value, different
convention. The token must have org scope, not just deploy scope —
the registry is its own Fly app per runtime.

### Add a new runtime (e.g. `hermes`)

1. `mkdir docker/runtimes/hermes/` + write `Dockerfile`,
   `entrypoint.sh`, etc.
2. `FLY_ORG=<org> mix gbrain.runtime.fly_setup hermes` — creates
   the registry app.
3. Add a plan referencing `registry.fly.io/gbrain-runtime-hermes:latest`.
4. Push to main; the publish workflow auto-discovers the new dir
   and publishes it (the workflow loops over `RuntimeImages.list/0`).

## Why so many tasks?

Each does exactly one thing so CI can call them in isolation and
operators can debug at any layer:

- `fly_setup` is "infra exists" — runs flyctl.
- `build` is "image exists locally" — runs docker.
- `publish` is "image exists in registry" — combines build + push.
- `verify` is "the plans in this repo will boot" — read-only check.

All four route through tested Elixir functions in
`GBrain.RuntimeImages` (lib/gbrain/runtime_images.ex), with an
injectable `:runner` opt so the docker/flyctl shell-out is covered
without those binaries installed in the test env. No untested shell
scripts; one Elixir code path that the app, CI, and operators all
share.

## CI auth — what the GH `FLY_API_TOKEN` secret must be

Push needs to write to the registry path of every runtime app
(`registry.fly.io/gbrain-runtime-<id>`). An app-scoped deploy token
(the kind `fly launch` auto-creates) is only authorized for *one*
app, so it'll get `NAME_UNKNOWN: app repository not found` for any
other app's path.

**Use an org-scoped token.** Mint one from the Fly dashboard
(Personal → Access Tokens → New Org Deploy Token, scope = the org
that owns the runtime apps), then:

```bash
gh secret set FLY_API_TOKEN --body "<paste-token>"
```

Note: org-scoped tokens themselves cannot mint new tokens via
`fly tokens create org` — Fly restricts that to owner-level
credentials. So mint via the web dashboard, not `flyctl`.

The same token also works for local invocations of
`mix gbrain.runtime.publish` / `verify` / `fly_setup` (set as
`FLY_API_TOKEN` or `FLY_ACCESS_TOKEN` env var).

## Boundary

`GBrain.RuntimeImages` lives inside the `GBrain` context boundary,
not `GBrain.Infra`. It's an operator/build tool, not part of the
request-time tenant compute path — that's `Infra.MachineAdapter` /
`Adapters.Fly`. Keep them separate: provisioning is hot-path,
heavily safety-locked; runtime image management is cold-path,
operator-driven.

## Related

- [`harness-runtime-invariants.md`](harness-runtime-invariants.md) — load-bearing rules the runtime container must satisfy (uid parity, supervisord-as-root, runuser HOME, buildx). **Read before editing `docker/runtimes/<id>/`.**
- [`docs/runbooks/target-setup.md`](target-setup.md) — full target stand-up
- [`docs/architecture.md`](../architecture.md) — Targets vs runtime images
- `lib/gbrain/runtime_images.ex` — the module
- `test/gbrain/runtime_images_test.exs` — examples of runner stubs
- `.github/workflows/runtime-image.yml` — publish on push
- `.github/workflows/runtime-image-gate.yml` — verify on PR
