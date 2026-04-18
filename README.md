# GStack

Managed hosting for [gbrain](https://github.com/garrytan/gbrain). Pick an ability, connect your accounts, pay, and your brain starts running — no terminal required.

## macOS setup

Install system dependencies:

```bash
brew bundle
brew services start postgresql@17
```

Create a `.env` file with the required keys:

```
CLOAK_KEY=<base64-encoded 32-byte key — generate with: elixir -e "32 |> :crypto.strong_rand_bytes() |> Base.encode64() |> IO.puts()">
GOOGLE_CLIENT_ID=<from Google Cloud Console>
GOOGLE_CLIENT_SECRET=<from Google Cloud Console>
STRIPE_SECRET_KEY=<from Stripe Dashboard>
STRIPE_PUBLISHABLE_KEY=<from Stripe Dashboard>
```

Source the env and run setup:

```bash
export $(cat .env | xargs)
mix setup
```

Start the server:

```bash
mix phx.server
```

Visit [`localhost:4000`](http://localhost:4000).

## Running tests

```bash
export $(cat .env | xargs)
mix test
```

## Stack

Elixir / Phoenix LiveView, Postgres, Oban, Fly Machines, Stripe, Tailwind CSS.
