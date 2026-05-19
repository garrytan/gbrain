---
name: setup
description: Set up the GBrain development environment on macOS from scratch
user_invocable: true
---

# Setup

Get the GBrain dev environment running on macOS. Run each step in order; skip anything already installed.

GBrain provisions every tenant brain as a Docker container, so a working docker daemon is a hard requirement — not optional. On macOS we use **Colima** (open-source, no Docker Desktop license).

## Step 1: Install system dependencies

```bash
brew bundle
```

Installs from the `Brewfile`:

- `elixir` — app runtime
- `postgresql@17` — control-plane database
- `colima` — the docker daemon for macOS
- `docker` — the docker CLI
- `overmind` — Procfile runner for `Procfile.dev`
- `flyctl` — deploy tool for staging/production (not needed to run locally)

## Step 2: Start PostgreSQL

```bash
brew services start postgresql@17
pg_isready
```

If `mix ecto.create` later complains the role doesn't exist, create it:

```bash
createuser -s $(whoami)
```

## Step 3: Start the docker daemon

```bash
colima start
```

Verify the docker CLI can reach it:

```bash
docker ps
```

You should see an empty container list (not a connection error). Colima persists across reboots — `colima start` once per machine, then `colima status` to check it's still up.

## Step 4: Get the dev credentials key

App secrets (Stripe, Google OAuth, Anthropic, Cloak master key) live in `config/credentials/dev.yml.enc`, an encrypted file checked into the repo. The decryption key is **not** committed; ask a teammate for it and save it at:

```
config/credentials/dev.key
```

This file is gitignored. Without it, the app can't boot — it'll fail at startup trying to decrypt config.

To inspect or edit the decrypted contents:

```bash
mix credentials.edit ENV=dev
```

Generating a fresh key (only when bootstrapping a new env, not on existing dev):

```bash
mix credentials.generate ENV=dev
```

## Step 5: Run mix setup

```bash
mix setup
```

This runs:

1. `deps.get` — Hex deps
2. `ecto.create` + `ecto.migrate` + seeds — Postgres schema
3. `assets.setup` + `assets.build` — Tailwind + esbuild
4. `gbrain.runtime.build` — builds the `gbrain-runtime:dev` Docker image (this is what every tenant container is launched from; expect a few minutes the first time)

Re-run `mix gbrain.runtime.build` standalone whenever you edit anything under `docker/gbrain-runtime/`. Re-run `mix setup` if you've pulled new deps/migrations.

## Step 6: Start the server

```bash
mix gbrain.server
```

Visit http://localhost:4300 (port set in `.env`).

`mix gbrain.server` runs `iex -S mix phx.server` with a named node (`sname: gbrain-dev`), so you can attach a remote IEx from another terminal:

```bash
mix gbrain.console
```

`Procfile.dev` runs the same command, so `overmind start -f Procfile.dev` works identically.

## Step 7: Verify everything

- [ ] `pg_isready` reports accepting connections
- [ ] `docker ps` succeeds (Colima running)
- [ ] `docker images gbrain-runtime:dev` shows a built image
- [ ] `mix check` passes (full local gate set — compile-warnings, format, credo, sobelow, dialyzer, mix_audit, xref cycles, migrations, tests)
- [ ] `mix gbrain.server` starts without errors
- [ ] http://localhost:4300 loads the marketing homepage
- [ ] http://localhost:4300/tidewave responds (Tidewave MCP endpoint — agent introspection into the running dev BEAM)

## Common stumbles

**`mix ecto.create` fails with `role "..." does not exist`** — you skipped the `createuser` step. Run `createuser -s $(whoami)`.

**`mix gbrain.runtime.build` fails with `Cannot connect to the Docker daemon`** — Colima isn't running. `colima start`.

**`mix gbrain.server` crashes at boot with credential errors** — `config/credentials/dev.key` is missing or wrong. Get a fresh copy from a teammate.

**Port 4300 already in use** — a previous BEAM didn't fully exit. `lsof -ti tcp:4300 | xargs kill`.

**Stripe checkout fails locally** — dev uses Stripe test mode. Use a [test card](https://docs.stripe.com/testing#cards) like `4242 4242 4242 4242`. We deliberately don't short-circuit Stripe in dev so the payment UX stays exercised on every brain creation.
