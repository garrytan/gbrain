---
name: iex
description: Inspect the running app — Tidewave (in-session, agent-facing) or mix gbrain.console (terminal IEx)
user_invocable: true
---

# Inspect the Running App

Two paths into a live BEAM, picked by who's driving:

| Driver | Tool | Reach |
|--------|------|-------|
| Agent in the dev session | **Tidewave** | `http://localhost:4300/tidewave` MCP endpoint — eval Elixir, fetch logs, walk the supervision tree, read docs |
| Human at a terminal | `mix gbrain.console` | IEx remote-shell into the running dev BEAM (same node as `mix gbrain.server`) |
| Anyone, against a deployed target | `./gb <target> fly ssh console` then `bin/gbrain remote` | IEx attached to the live release on staging/production |

Prefer Tidewave when an agent is doing the looking — it skips the `mix gbrain.console` hop entirely and works inline with the conversation. Reach for `mix gbrain.console` when a human wants to type at a prompt.

## When to use

- Verify a module works on the live system after implementing it
- Inspect ETS tables, GenServer state, Oban queues
- Debug a failing harness, check Machines adapter responses
- Run one-off queries against the database
- Test a function before wiring it into a LiveView

## Useful expressions

The contexts most things route through:

```elixir
# Harnesses (the hosted unit: machine + volume + agent runtime + gbrain)
GBrain.Harnesses.get(id)
GBrain.Harnesses.with_runtime(harness)
GBrain.Harnesses.last_provision_job(harness)
GBrain.Harnesses.list()

# Machines (compute facade — Docker locally, Fly Machine on staging/prod)
GBrain.Machines.get(machine_id)
GBrain.Machines.http_get(machine, 18789, "/health")
GBrain.Machines.exec(machine, ["sh", "-lc", "echo hi"])

# Oban — jobs in flight
Oban.Job |> Ecto.Query.where(state: "executing") |> GBrain.Repo.all()
Oban.Job |> Ecto.Query.where(id: ^job_id) |> GBrain.Repo.one()

# Reload a module after a hot edit
IEx.Helpers.recompile()
```

Application code never touches `GBrain.Infra.*` directly — `:boundary` enforces it. If you find yourself wanting to call into `FlyMachines` or a raw adapter from IEx, route through `Machines` instead.

## Process-level debugging

When the problem is "something is wedged" — growing mailbox, memory creep, stuck GenServer — eval doesn't help. From any IEx session attached to the BEAM:

```elixir
# Top 10 processes by memory / mailbox depth
:recon.proc_count(:memory, 10)
:recon.proc_count(:message_queue_len, 10)

# Refc-binary hoarders
:recon.bin_leak(10)

# Full terminal observer (q to detach)
:observer_cli.start()
```

`:observer_cli` ships as a runtime dep so it works inside deployed releases. Detach with `q` — don't kill the process.

## Rules

- **Read-only by default.** Don't mutate production state unless you're debugging a specific issue and understand the impact.
- **Always verify your changes work.** After implementing a module, jack in and exercise its public API. Don't just compile and hope.
- **Don't use IEx as a substitute for tests.** If you discover a bug via IEx, write a test that reproduces it before fixing it.
