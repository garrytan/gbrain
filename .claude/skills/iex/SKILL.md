---
name: iex
description: Jack into the running Elixir app to inspect state, run queries, debug live
user_invocable: true
---

# IEx — Jack Into the Running App

Connect to the running Phoenix app and execute Elixir expressions to inspect state, debug issues, or verify changes.

## When to use

- Verify a module works on the live system after implementing it
- Inspect ETS tables, GenServer state, Oban queues
- Debug a failing tenant, check Fly API responses
- Run one-off queries against the database
- Test a function before wiring it into a LiveView

## How to connect

If the server is running via `iex -S mix phx.server`, you're already in IEx.

If running as a release on Fly:
```bash
fly ssh console -C "/app/bin/gbrain remote"
```

Locally, connect to a running node:
```bash
iex --sname debug --cookie $(cat .cookie) --remsh gbrain@$(hostname -s)
```

## Useful expressions

```elixir
# Check tenant state
GBrain.Tenants.get_tenant!("slug")

# List all tenants
GBrain.Tenants.list_tenants()

# Check Fly Machine status
GBrain.Infra.FlyMachines.get_status("machine_id")

# Inspect Oban queues
Oban.Job |> Ecto.Query.where(state: "executing") |> GBrain.Repo.all()

# Check a specific Oban job
Oban.Job |> Ecto.Query.where(id: ^job_id) |> GBrain.Repo.one()

# Run a health check manually
GBrain.Infra.GBrain.health_check("machine_id")

# Provision a test tenant
GBrain.Infra.GBrain.provision("test-slug", "iad")

# Teardown a tenant
GBrain.Infra.GBrain.teardown("machine_id", "volume_id")

# Inspect Ecto schemas
GBrain.Repo.all(GBrain.Tenants.Tenant)

# Reload a module after hot code change
IEx.Helpers.recompile()
```

## Rules

- **Read-only by default.** Don't mutate production state unless you're debugging a specific issue and understand the impact.
- **Always verify your changes work.** After implementing a module, jack in and call its public functions. Don't just compile and hope.
- **Use this for debugging, not as a substitute for tests.** If you discover a bug via IEx, write a test that reproduces it before fixing it.
