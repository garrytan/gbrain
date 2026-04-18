---
name: setup
description: Set up the GStack development environment on macOS from scratch
user_invocable: true
---

# Setup

Get the GStack dev environment running on macOS. Run each step in order, skip what's already installed.

## Step 1: Install system dependencies

```bash
brew bundle
```

This installs Elixir and PostgreSQL from the Brewfile.

## Step 2: Start PostgreSQL

```bash
brew services start postgresql@17
```

Verify it's running:

```bash
pg_isready
```

If the database user doesn't exist yet, create it:

```bash
createuser -s $(whoami)
```

## Step 3: Set up environment variables

Copy the example env file if it exists, or create `.env` with the required keys:

```
CLOAK_KEY=<base64-encoded 32-byte key>
GOOGLE_CLIENT_ID=<from Google Cloud Console>
GOOGLE_CLIENT_SECRET=<from Google Cloud Console>
STRIPE_SECRET_KEY=<from Stripe Dashboard>
STRIPE_PUBLISHABLE_KEY=<from Stripe Dashboard>
```

Generate a CLOAK_KEY if needed:

```elixir
32 |> :crypto.strong_rand_bytes() |> Base.encode64()
```

Source the env before running any mix commands:

```bash
export $(cat .env | xargs)
```

## Step 4: Install deps, create database, build assets

```bash
mix setup
```

This runs: `deps.get` → `ecto.create` → `ecto.migrate` → `seeds` → `tailwind.install` → `esbuild.install` → `assets.build`.

## Step 5: Start the server

```bash
mix phx.server
```

Visit http://localhost:4000 (or the PORT configured in `.env`).

## Step 6: Verify

- [ ] `pg_isready` reports accepting connections
- [ ] `mix compile --warnings-as-errors` passes
- [ ] `mix test` passes
- [ ] `mix phx.server` starts without errors
- [ ] http://localhost:4000 loads the homepage
