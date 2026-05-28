---
name: setup
description: Set up the GBrain development environment on macOS from scratch
user_invocable: true
---

# Setup

Get the GBrain dev environment running on macOS. Run each step in order; skip anything already installed.

GBrain provisions every tenant brain as a Docker container, so a working docker daemon is a hard requirement — not optional. On macOS we use **Colima** (open-source, no Docker Desktop license).

## Running this skill

This skill is meant to be **driven**, not just read aloud. The goal is a working dev environment — recovering from whatever breaks on the way there.

1. **Run the one-command bootstrap:**

   ```bash
   ./bin/setup
   ```

   It's idempotent — re-run it after fixing anything; finished steps no-op. It does Steps 1–6 below in order: Homebrew packages, Postgres + the DB role, Colima, `.envrc`, 1Password sign-in, then `mix setup` (deps, the dev key from 1Password, database, assets, runtime image).

2. **`op signin` is a human step.** It needs Touch ID / a browser, which an agent can't drive. When `bin/setup` reaches it — or `mix setup`'s key fetch reports `1Password session not active` — ask the user to run `! op signin` in their own session, then re-run `./bin/setup`.

3. **When it finishes,** run the Step 8 checklist to confirm.

### When a step fails

`bin/setup` stops at the first failure (`set -e`). Read the last command's output and fix the cause — most failures are in **Common stumbles** at the bottom (Postgres role, Colima down, missing `op`, vault access). Then re-run `./bin/setup`. The manual Steps 1–6 are the per-step detail for anything the stumble list doesn't cover.

### When `bin/setup` *itself* is broken

The manual **Steps 1–6 are the source of truth** — `bin/setup` is just those steps automated. If the script errors on something benign, exits early, has drifted from reality (a renamed package, a step that no longer matches), or won't parse:

1. `bash -n bin/setup` to catch syntax errors.
2. Get unblocked by running the relevant manual step(s) below by hand — they define the correct behavior.
3. **Fix `bin/setup` to match** so the next person gets a working one-command path, and commit the repair. A bootstrap script nobody fixes is worse than none.

(The two access grants in Step 7 — 1Password vault + Fly org — always need an admin; nothing automates those.)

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
- `1password-cli` (`op`) — `mix setup` uses it to fetch the dev credentials key (Step 4)

> Already have `op`? Fine. If you skipped `brew bundle` and don't have it, install just that one: `brew install 1password-cli`. Without `op`, `mix setup` still runs but stops at the key fetch with instructions for placing the key by hand.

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

## Step 4: Sign into 1Password

App secrets (Stripe, Google OAuth, Anthropic, Cloak master key) live in `config/credentials/dev.yml.enc`, an encrypted file checked into the repo. The decryption key (`config/credentials/dev.key`, gitignored) is **not** committed — `mix setup` (next step) fetches it from 1Password for you. You just need to be signed in first.

You need access to the Overton `gbrain` vault (ask an admin); the `op` CLI ships via `brew bundle`. Sign in once:

```bash
op signin
```

> If `op` isn't installed or you can't reach the vault, `mix setup` stops with instructions for placing the key by hand. You can also fetch it directly any time with `mix gbrain.bootstrap dev`. `mix gbrain.bootstrap staging` / `production` fetch the deploy keys the same way — only needed to **edit** a target's credentials.

> **Never run `mix credentials.generate ENV=dev` on an existing checkout.** It overwrites the real `dev.yml.enc` with an empty placeholder and poisons the repo for everyone. It exists only to stand up a brand-new environment from scratch. To inspect/edit the decrypted contents once set up: `mix credentials.edit ENV=dev`.

## Step 5: Run mix setup

```bash
mix setup
```

This runs:

1. `deps.get` — Hex deps
2. `gbrain.bootstrap dev` — fetches `config/credentials/dev.key` from 1Password if you don't have it yet (no-op, and no `op` needed, once it's on disk)
3. `ecto.create` + `ecto.migrate` + seeds — Postgres schema
4. `assets.setup` + `assets.build` — Tailwind + esbuild
5. `gbrain.runtime.build` — builds the `gbrain-runtime:dev` Docker image (this is what every tenant container is launched from; expect a few minutes the first time)

Re-run `mix gbrain.runtime.build` standalone whenever you edit anything under `docker/runtimes/<id>/` (today that's `docker/runtimes/openclaw/`). Re-run `mix setup` if you've pulled new deps/migrations.

## Step 6: Start the server

```bash
mix gbrain.server
```

Visit http://localhost:4300 (port set in `.envrc` as `PORT=4300` — copy `.envrc.example` to `.envrc` on a fresh clone).

`mix gbrain.server` runs `iex -S mix phx.server` with a named node (`sname: gbrain-dev`), so you can attach a remote IEx from another terminal:

```bash
mix gbrain.console
```

`Procfile.dev` runs the same command, so `overmind start -f Procfile.dev` works identically.

## Step 7: Fly org access (required to reach staging + production)

Running the app locally needs none of this — skip to Step 8 if you only want a dev environment. But you **cannot deploy, ssh into an instance, or even list the deployed apps** until you're a member of the Fly org for that target. This is the single most common thing that blocks a new contributor from production access.

**One Fly org per target — and the reason is networking, not billing:**

- `gbrain` — staging (serves gbrain.lol)
- `gbrain-production` — production (serves gbrain.io)

A Fly org *is* a private-network boundary. Every app in an org shares one 6PN private network and reaches the others over `.internal`/flycast; apps in **different** orgs sit on completely disjoint private networks. So keeping staging and production in separate orgs means nothing in staging can reach production over the internal network, and vice versa — the hardest isolation Fly gives you between envs, and it's free. (Org-scoped tokens, per-org image registries, and separate invoices ride along as bonuses.)

Membership is by `@overton.xyz` email only. A personal Gmail won't be invited. Ask an existing org admin to invite you to **both** orgs from the Fly dashboard (Members → Invite a member).

Once you're in, **one login is all you need** — `./gb` uses your ambient Fly session:

```bash
cp .envrc.example .envrc   # if you haven't already (gitignored; sets PORT=4300)
flyctl auth login          # browser login with your @overton.xyz identity
```

Then you can immediately reach either env:

```bash
./gb staging fly deploy                              # deploy (staging first, always)
./gb production ssh <machine-id>                     # pop a shell into instance gbrain-app-<machine-id>
./gb production ssh <machine-id> -- openclaw gateway health   # one-shot command
./gb staging fly status                              # any flyctl command, app pre-scoped
```

If `./gb` says it can't reach the org, that means "get invited first," not "your environment is broken."

**Optional — per-target tokens.** `./gb setup <target>` mints a Fly token and writes `<UPPER_TARGET>_FLY_ACCESS_TOKEN` to `.envrc`. You only need this for **CI** (no interactive login) or if you juggle **multiple Fly identities** (flyctl holds one `auth login` at a time, so a per-target token selects the identity). One catch: the token `./gb setup` mints is *deploy*-scoped — it can deploy but **can't** ssh, so `ssh`/`rpc` still want your ambient login or an ssh-scoped token.

Full Fly model (orgs, networking, regions, sizing) is in [docs/fly.md](docs/fly.md); deploy flow in [docs/operating-targets.md](docs/operating-targets.md).

## Step 8: Verify everything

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

**`mix gbrain.server` crashes at boot with credential errors** — `config/credentials/dev.key` is missing or wrong. Re-fetch it: `mix gbrain.bootstrap dev --force`.

**Port 4300 already in use** — a previous BEAM didn't fully exit. `lsof -ti tcp:4300 | xargs kill`.

**`./gb setup <target>` fails, or `flyctl` can't see the app** — you're not a member of that target's Fly org yet (`gbrain` for staging, `gbrain-production` for production). Get an org admin to invite your `@overton.xyz` email to **both** orgs, then re-run. See Step 7.

**Stripe checkout fails locally** — dev uses Stripe test mode. Use a [test card](https://docs.stripe.com/testing#cards) like `4242 4242 4242 4242`. We deliberately don't short-circuit Stripe in dev so the payment UX stays exercised on every brain creation.
