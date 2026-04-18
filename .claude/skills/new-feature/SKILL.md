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
- Live in `lib/gstack/` (business logic) or `lib/gstack_web/components/` (UI)
- Have a clear public API with `@doc` strings
- Accept injected dependencies for testing (e.g. `Infra.FlyMachines` accepts a `http_client` option so tests use a stub)
- Have zero coupling to LiveView assigns or socket

Run the tests. Watch them pass.

## Step 4: Integrate into the app

Wire the module into the LiveView, controller, or Oban job that needs it. The LiveView should be thin: handle events, delegate to the module, render.

For features touching tenant state:
- Changes go through the context module (e.g. `Tenants.update_tenant/2`)
- Oban jobs call into Infra modules; don't put Fly API calls in LiveViews
- Broadcast via PubSub when UI should update live

## Step 5: Verify on the live system

Before declaring done, jack into IEx (see `/iex` skill) and verify the code actually works:

```elixir
# Exercise the new public API
GStack.Tenants.connect_channel(tenant, :gmail, oauth_token)

# Verify state changed as expected
GStack.Tenants.get_tenant!(tenant.id).connected_channels
```

Don't just trust that tests passing means it works end-to-end.

## Step 6: Verify

- [ ] `mix compile --warnings-as-errors` passes
- [ ] `mix test` passes
- [ ] New module has its own test file
- [ ] IEx verification passed
- [ ] No logic buried in LiveView private functions
- [ ] Update CHANGELOG.md
