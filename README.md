# GBrain

Managed hosting for [gbrain](https://github.com/garrytan/gbrain) — a shared research brain for workgroups. Sign up, create a team, pick a plan, invite members. The brain crawls the sources your team cares about (government meetings, planning agendas, whatever the ability watches) and surfaces what matters. No terminal required.

First use cases we're shipping: editorial research on SF government meetings, and planning/zoning alerts for Silicon Valley real estate. See [CLAUDE.md](CLAUDE.md) for the product thesis — why brains belong to a team rather than a person, and what's parked rather than gone.

## macOS setup

For a guided walkthrough, run the setup skill: invoke `/setup` from Claude Code, or read [`.claude/skills/setup/SKILL.md`](.claude/skills/setup/SKILL.md).

The short version:

```bash
brew bundle                              # elixir, postgres, colima, docker, overmind, flyctl, 1password-cli
brew services start postgresql@17
colima start                             # the docker daemon on macOS — must be running before mix setup
op signin                                # 1Password — mix setup fetches the dev key from it
```

`mix setup` fetches the dev credentials key from the team's 1Password `gbrain`
vault and writes it to `config/credentials/dev.key` (you need vault access — ask
an admin). The encrypted file `config/credentials/dev.yml.enc` is already in the
repo; the key unlocks it at boot. It carries Cloak, Stripe, Google OAuth, and the
Anthropic API key the in-container agent uses. No `op`? `mix setup` stops and
tells you how to install it or place the key by hand. Details under
[Credentials](#credentials) below.

Run setup and start the server:

```bash
mix setup                                # fetches dev.key + deps + DB + assets + builds gbrain-runtime:dev image
mix gbrain.server                        # http://localhost:4300, named-node BEAM (sname: gbrain-dev)
```

`mix gbrain.server` is `iex -S mix phx.server` with a named node so you can
remote-shell in from another terminal:

```bash
mix gbrain.console                       # IEx attached to the running dev server
```

`Procfile.dev` runs the same command, so `overmind start -f Procfile.dev`
works identically.

## Running tests

```bash
mix test
```

Test credentials (`config/credentials/test.{key,yml.enc}`) are committed with
fake values, so tests work with zero setup.

## Credentials

Two separate layouts on disk, one per audience:

```
config/credentials/             ← local Mix invocations (dev, test)
  dev.yml.enc                     committed
  dev.key                         gitignored — mix setup fetches it from 1Password
  test.yml.enc                    committed (fake values only)
  test.key                        committed (fake values only)

targets/                        ← deploy destinations (staging, production)
  staging/
    credentials.yml.enc           committed (ships in the release image)
    credentials.key               gitignored, in 1Password + Fly secret
  production/
    credentials.yml.enc           committed (when prod comes online)
    credentials.key               gitignored, in 1Password + Fly secret
```

Targets are **not** Mix envs — `staging` and `production` both build
with `MIX_ENV=prod` and pick which file to decrypt at boot from
`GBRAIN_TARGET`. See [docs/architecture.md → Targets](docs/architecture.md).

### Fetching keys from 1Password

The gitignored `*.key` files live in the team's 1Password `gbrain` vault.
`mix setup` fetches the dev key for you; to (re)fetch any key on demand:

```bash
mix gbrain.bootstrap dev              # → config/credentials/dev.key
mix gbrain.bootstrap staging          # → targets/staging/credentials.key
mix gbrain.bootstrap dev --force      # overwrite an existing key
```

Needs the `op` CLI (`brew bundle` installs it) plus `gbrain` vault access. One
Touch ID per fetch. If `op` isn't installed, the task prints how to install it
or place the key by hand.

### Editing credentials

```bash
# Local dev/test (Mix-env layout):
mix credentials.edit ENV=dev          # opens $EDITOR on decrypted contents

# Deploy targets (positional arg, no env vars):
mix targets.edit staging
mix targets.generate production       # create a new target's key + empty file
mix targets.list                      # what's on disk
mix targets.info staging              # show paths + key presence
mix targets.fly_secrets staging       # push targets/<t>/secrets.env to Fly
```

The edit flow uses atomic rename, so a failed re-encrypt leaves the
original file untouched.

### How the right file gets loaded at boot

Two env vars in a release:

```
GBRAIN_TARGET=staging
GBRAIN_TARGET_KEY=vw2av/Ni1/UpV8CvxJs91QFuoCGsvOKOkATESGJdffk=
```

- `GBRAIN_TARGET` names the directory (`staging` →
  `targets/staging/credentials.yml.enc`).
- `GBRAIN_TARGET_KEY` is the base64 master key.

When `GBRAIN_TARGET` is unset (local dev), `runtime.exs` falls back
to `Mix.env()` and reads `config/credentials/<env>.{key,yml.enc}`
from disk. So `mix phx.server` with no env vars Just Works in dev.

### Rotating a key

1. `mix targets.edit staging` — save current plaintext somewhere temporarily.
2. `rm targets/staging/credentials.{key,yml.enc}`
3. `mix targets.generate staging`
4. `mix targets.edit staging` — paste the plaintext back.
5. `fly secrets set GBRAIN_TARGET_KEY="$(cat targets/staging/credentials.key)" --app gbrain-staging`
6. Commit the new `targets/staging/credentials.yml.enc`, deploy.

### Production / staging

Each Fly app needs two Fly secrets: `GBRAIN_TARGET=<target>` (e.g.
`staging`) and `GBRAIN_TARGET_KEY=<base64key>`. The encrypted
`targets/<target>/credentials.yml.enc` files ship inside the release
via a `:steps` callback in `mix.exs`. The same image SHA can deploy
to either target — `GBRAIN_TARGET` is what selects which file to
decrypt.

## Deploying

Two deploy targets — `staging` (`https://gbrain-staging.fly.dev`) and
`production` (`https://gbrain.io`). Both build the same release image;
`GBRAIN_TARGET` selects which credentials file gets unlocked at boot.

The canonical command:

```bash
./gb staging fly deploy        # always rehearse here first
./gb production fly deploy     # only after staging is happy
```

`./gb <target>` is a per-target dispatcher (script at the repo root)
that loads your Fly credential, auto-injects `--config
targets/<target>/fly.toml`, and execs flyctl. It drops the boilerplate
of `--app gbrain-<target>` / `--config targets/<target>/fly.toml` on
every command, and adds shortcuts like `./gb <target> ssh <machine-id>`
(pop a shell into a tenant instance `gbrain-app-<machine-id>`). Subshell
mode (`./gb <target>` with no further args) opens a coloured prompt with
the env loaded for repeated invocations.

First-time setup per developer is **one login**:

```bash
cp .envrc.example .envrc   # if you haven't already (gitignored; sets PORT=4300)
flyctl auth login          # browser login with your @overton.xyz identity
```

`./gb` uses that ambient session, so `fly deploy`, `ssh`, and any other
`fly` command Just Work. A per-target `<UPPER_TARGET>_FLY_ACCESS_TOKEN`
via `./gb setup <target>` is **optional** — only for CI, or operators
juggling multiple Fly identities (flyctl holds one login at a time).
That `./gb setup` token is deploy-scoped and can't ssh; the ambient
login is what powers `./gb <target> ssh`.

**You must be a member of the target's Fly org first** — `gbrain` for
staging, `gbrain-production` for production. **Separate orgs per env is
a networking decision, not a billing one:** a Fly org *is* a
private-network boundary, so staging and production sit on completely
disjoint 6PN networks and can't reach each other internally — the
hardest env↔env isolation Fly offers. Membership is by `@overton.xyz`
email; ask an org admin to invite you to **both** orgs. Without it,
`./gb` can't reach the env. Full rationale in
[docs/fly.md → Organization & access](docs/fly.md).

Standing up a brand new target end-to-end (encrypted credentials,
Postgres, Fly app, secrets, deploy) is documented in
[docs/runbooks/target-setup.md](docs/runbooks/target-setup.md). Day-to-
day deploys, scaling, and the sizing rule live in
[docs/fly.md](docs/fly.md).

There is intentionally no `mix targets.deploy` — flyctl is the
canonical deploy CLI; we don't wrap it. Mix tasks exist only for
genuine Elixir work (`mix gbrain.brain.ssh`, `mix gbrain.brain.tail`,
`mix gbrain.runtime.publish`, …).

## Guardrails

This project ships with a deliberate stack of CI guardrails — compile-time
boundary checks, test coverage, secret scanning, migration-reversibility
verification, dependency auditing, and more. The philosophy is **hard gates
only for things that would break prod or leak secrets; everything else is a
non-blocking report**. The full inventory lives in
[CLAUDE.md → Guardrails](CLAUDE.md#guardrails).

### Asking the agent about them

The rails are designed to be agent-friendly: CLAUDE.md explains what each one
does, *why* it exists, and what the standard fix is when it fires. When you
work on this repo with Claude Code (or any agent that reads `CLAUDE.md`), you
can ask things like:

- *"What guardrails does this project have?"* — agent summarizes the table.
- *"Why did `mix compile` reject my change with a `forbidden reference` warning?"* — agent explains the boundary rule and points at the standard fix (add a passthrough on the context module, don't widen `exports:`).
- *"How do I mark a migration as irreversible?"* — agent points at the `Ecto.MigrationError` convention.
- *"What does the secret scanner look for?"* — agent reads `.github/scripts/secret-scan.sh` and explains the patterns and allowlist.
- *"Why is the `test` job red but `sobelow` green?"* — agent explains the hard-gate / report-tier split.

The agent will read `CLAUDE.md`, the workflow files in `.github/workflows/`,
and any referenced scripts to give a focused answer instead of guessing.

## Stack

Elixir / Phoenix LiveView, Postgres, Oban, Fly Machines, Stripe, Tailwind CSS.
