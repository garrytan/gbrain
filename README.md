# GStack

Managed hosting for [gbrain](https://github.com/garrytan/gbrain) — a shared research brain for workgroups. Sign up, create a team, pick a plan, invite members. The brain crawls the sources your team cares about (government meetings, planning agendas, whatever the ability watches) and surfaces what matters. No terminal required.

First use cases we're shipping: editorial research on SF government meetings, and planning/zoning alerts for Silicon Valley real estate. See [docs/plans/group-think-pivot.md](docs/plans/group-think-pivot.md) for why we pivoted from personal brains to team brains (and what's parked, not gone).

## macOS setup

Install system dependencies:

```bash
brew bundle
brew services start postgresql@17
```

Make sure Docker is running (Docker Desktop, OrbStack, or Colima). Provisioning each tenant boots a container from the `gbrain-runtime:dev` image, so you also need to build that image once:

```bash
docker build -t gbrain-runtime:dev docker/gbrain-runtime/
```

Get the dev credentials key from a teammate and place it at `config/credentials/dev.key`.
The encrypted file `config/credentials/dev.yml.enc` is already in the repo; the key
unlocks it at boot. It carries Cloak, Stripe, Google OAuth, and the Anthropic API
key that drives the chat agent inside each tenant container. See
[Credentials](#credentials) below for details.

Run setup and start the server:

```bash
mix setup
mix phx.server
```

Visit [`localhost:4000`](http://localhost:4000).

## Running tests

```bash
mix test
```

Test credentials (`config/credentials/test.{key,yml.enc}`) are committed with
fake values, so tests work with zero setup.

## Credentials

Secrets live in per-environment encrypted files under `config/credentials/`:

```
config/credentials/
  dev.yml.enc      ← committed
  dev.key          ← gitignored, ask a teammate
  test.yml.enc     ← committed (fake values only)
  test.key         ← committed (fake values only)
  prod.yml.enc     ← committed
  prod.key         ← gitignored, kept in Fly secrets as CREDENTIALS_KEY
```

### Editing credentials

```bash
mix credentials.edit ENV=dev      # opens $EDITOR on decrypted contents
mix credentials.generate ENV=new  # create a new env's key + empty file
```

The edit flow uses atomic rename, so a failed re-encrypt leaves the original
file untouched.

### Rotating a key

1. `mix credentials.edit ENV=prod` — save current plaintext somewhere temporarily.
2. `rm config/credentials/prod.{key,yml.enc}`
3. `mix credentials.generate ENV=prod`
4. `mix credentials.edit ENV=prod` — paste the plaintext back.
5. `fly secrets set CREDENTIALS_KEY="$(cat config/credentials/prod.key)"`
6. Commit the new `prod.yml.enc`, deploy.

### Production

Fly only needs one secret: `CREDENTIALS_KEY` (the contents of `prod.key`).
The encrypted `prod.yml.enc` ships inside the release via a `:steps` callback
in `mix.exs`. At boot, `config/runtime.exs` calls `GStack.Credentials.load/1`
to decrypt it.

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
