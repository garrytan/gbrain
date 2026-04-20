# GStack

Managed hosting for [gbrain](https://github.com/garrytan/gbrain). Pick an ability, connect your accounts, pay, and your brain starts running — no terminal required.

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

## Stack

Elixir / Phoenix LiveView, Postgres, Oban, Fly Machines, Stripe, Tailwind CSS.
