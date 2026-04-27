# GBrain

Managed hosting for [gbrain](https://github.com/garrytan/gbrain) — a shared research brain for workgroups. Sign up, create a team, pick a plan, invite members. The brain crawls the sources your team cares about (government meetings, planning agendas, whatever the ability watches) and surfaces what matters. No terminal required.

First use cases we're shipping: editorial research on SF government meetings, and planning/zoning alerts for Silicon Valley real estate. See [docs/plans/group-think-pivot.md](docs/plans/group-think-pivot.md) for why we pivoted from personal brains to team brains (and what's parked, not gone).

## macOS setup

For a guided walkthrough, run the setup skill: invoke `/setup` from Claude Code, or read [`.claude/skills/setup/SKILL.md`](.claude/skills/setup/SKILL.md).

The short version:

```bash
brew bundle                              # elixir, postgres, colima, docker, overmind, flyctl
brew services start postgresql@17
colima start                             # the docker daemon on macOS — must be running before mix setup
```

Get the dev credentials key from a teammate and drop it at `config/credentials/dev.key`.
The encrypted file `config/credentials/dev.yml.enc` is already in the repo; the
key unlocks it at boot. It carries Cloak, Stripe, Google OAuth, and the
Anthropic API key the in-container agent uses. Details under
[Credentials](#credentials) below.

Run setup and start the server:

```bash
mix setup                                # deps + DB + assets + builds gbrain-runtime:dev image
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

Secrets live in per-target encrypted files under `config/credentials/`:

```
config/credentials/
  dev.yml.enc          ← committed
  dev.key              ← gitignored, ask a teammate
  test.yml.enc         ← committed (fake values only)
  test.key             ← committed (fake values only)
  staging.yml.enc      ← committed (deploy-only, ships in the release image)
  staging.key          ← gitignored, in 1Password + Fly secret
  production.yml.enc   ← committed (when prod comes online)
  production.key       ← gitignored, in 1Password + Fly secret
```

The file name is the *credentials target* — what we call a particular set
of secrets. `dev` and `test` happen to match `Mix.env()` names; `staging`
and `production` are deploy targets that all run with `MIX_ENV=prod` but
load their own credentials at boot.

### Editing credentials

```bash
mix credentials.edit ENV=dev          # opens $EDITOR on decrypted contents
mix credentials.edit ENV=staging
mix credentials.generate ENV=staging  # create a new target's key + empty file
```

The edit flow uses atomic rename, so a failed re-encrypt leaves the
original file untouched.

### How the right file gets loaded at boot

One env var carries both pieces of info as a `name:key` pair:

```
CREDENTIALS_KEY=staging:vw2av/Ni1/UpV8CvxJs91QFuoCGsvOKOkATESGJdffk=
```

- The **prefix** before `:` names the credentials file (`staging` →
  `config/credentials/staging.yml.enc`).
- The **suffix** is the base64 master key.
- One env var ships both pieces; they can't mismatch.

When `CREDENTIALS_KEY` is unset (local dev), `runtime.exs` falls back
to `Mix.env()` for the file name and reads the matching `<env>.key`
from disk. So `mix phx.server` with no env vars Just Works in dev.

### Rotating a key

1. `mix credentials.edit ENV=staging` — save current plaintext somewhere temporarily.
2. `rm config/credentials/staging.{key,yml.enc}`
3. `mix credentials.generate ENV=staging`
4. `mix credentials.edit ENV=staging` — paste the plaintext back.
5. `fly secrets set CREDENTIALS_KEY="staging:$(cat config/credentials/staging.key)" --app gbrain-staging`
6. Commit the new `staging.yml.enc`, deploy.

### Production / staging

Each Fly app needs **one** Fly secret: `CREDENTIALS_KEY` set to
`<target>:<base64key>` (e.g. `staging:vw2av/…` on `gbrain-staging`,
`production:…` on the prod app). The encrypted `<target>.yml.enc` files
ship inside the release via a `:steps` callback in `mix.exs`. The same
image SHA can deploy to either target — the prefix on the key is what
selects which file to decrypt.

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
