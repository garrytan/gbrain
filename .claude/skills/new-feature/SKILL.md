---
name: new-feature
description: Build a new feature with proper isolation, tests first, then integrate
user_invocable: true
---

# New Feature

Build features the right way: isolated module first, tests first, then integrate.

## Step 1: Plan the boundary

Before writing any code, answer:
- **What module does this logic belong in?** If it's going in a LiveView private function, stop. Extract it.
- **Does this touch shared state?** If other viewers/tenants should see the change, it must go through a GenServer or database, then broadcast/query — never local socket assigns.
- **What are the inputs and outputs?** Define the public API before implementation.

## Step 2: Write failing tests

Write the tests FIRST. Not after. Not "I'll add tests later." Now.

- **Unit tests** for the isolated module. Cover boundary conditions, not just happy paths.
- **Integration tests** if the feature touches the webhook/PubSub/Oban stack. Test the real path, not a mock.
- **ExUnit tags:** `@tag :external` for tests that hit Fly/Stripe APIs, `@tag :slow` for tests >1s.

Run the tests. Watch them fail. This proves the tests actually test something.

```bash
mix test path/to/test.exs
```

## Step 3: Build the isolated module

Write the module. It should:
- Live in `lib/gbrain/` (business logic) or `lib/gbrain_web/components/` (UI)
- Have a clear public API with `@doc` strings
- Accept injected dependencies for testing (e.g. the HTTP client behind `GBrain.Machines.http_*` accepts a `plug:` opt so tests substitute a fake)
- Have zero coupling to LiveView assigns or socket
- Respect the `:boundary` layering — application code routes compute through `GBrain.Machines`, never `GBrain.Infra.*` directly

Run the tests. Watch them pass.

## Step 4: Integrate into the app

Wire the module into the LiveView, controller, or Oban job that needs it. The LiveView should be thin: handle events, delegate to the module, render.

For features touching harness state:
- Changes go through the context module (e.g. `Harnesses.update/2`, `Harnesses.provision/1`)
- Oban jobs call through `GBrain.Machines` for compute; don't reach `GBrain.Infra.*` directly
- Broadcast via PubSub when UI should update live

## Step 5: Verify on the live system

Before declaring done, exercise the new public API against the running dev BEAM — via Tidewave (agent-driven, recommended) or `mix gbrain.console` (terminal). Don't trust that tests passing means it works end-to-end.

```elixir
# Exercise the new public API
GBrain.Harnesses.exec(harness, ["sh", "-lc", "echo hi"])

# Verify state changed as expected
GBrain.Harnesses.get(harness.id) |> GBrain.Harnesses.with_runtime()
```

## Step 6: Verify

- [ ] `mix check` passes (compile-warnings, format, credo, sobelow, dialyzer, mix_audit, xref cycles, migrations, full test suite)
- [ ] New module has its own test file
- [ ] Live-system verification passed
- [ ] No logic buried in LiveView private functions
