# Testing

## Philosophy

**Every feature needs tests.** Write failing tests first, then implement. This prevents regressions that waste hours of debugging.

The cost of writing a test is 5 minutes. The cost of debugging a regression in production — with a customer's harness not responding — is measured in refunds and lost trust.

## Running tests

```bash
mix test                        # Run all tests (excludes :external, :slow)
mix test --trace                # Verbose output
mix test --include external     # Include tests that hit Fly/Stripe APIs
mix test --include slow         # Include tests >1s
mix test path/to/test.exs       # Run specific file
mix test path/to/test.exs:42    # Run specific test at line 42
mix coveralls                   # Coverage report
```

## Test tags

| Tag | Meaning | When to use |
|-----|---------|-------------|
| `@tag :external` | Hits real Fly/Stripe/OAuth APIs | End-to-end integration tests. Skipped by default. |
| `@tag :slow` | Takes >1 second | Anything involving real network, volume ops, or polling |

Excluded by default in `test_helper.exs`. Include with `--include external` or `--include slow`.

## Test contracts

These are the invariants that tests must verify. If you break one of these, things cascade.

### Smoke test the rendering of every public page

`test/gbrain_web/smoke_test.exs` renders every public route in both anonymous and signed-in states. This catches template-level regressions (bad assigns, missing imports, broken route refs) that more specific tests miss.

When you add a new route or template, add it to the smoke test.

### MachineAdapter implementations are idempotent

Every adapter — Docker, Fly, future — must:
- Accept the same call twice without erroring (`create_volume` for an existing slug, `start_machine` for an already-started machine)
- Return tagged tuples (`{:ok, _}` or `{:error, _}`) — never raise for expected failures

The `GBrain.Infra.Adapters.Stub` adapter (test support) makes this testable without real Docker/Fly.

```elixir
test "ProvisionHarness is idempotent" do
  brain = harness_fixture(org_fixture())
  Stub.with_agent(agent, fn ->
    :ok = perform_job(ProvisionHarness, %{"harness_id" => brain.id})
    first_calls = length(Stub.calls(agent))
    :ok = perform_job(ProvisionHarness, %{"harness_id" => brain.id})
    assert length(Stub.calls(agent)) == first_calls
  end)
end
```

### Harness machine state transitions

Machines transition through `:pending → :provisioning → :running → :degraded → :stopped → :destroyed`. The state-machine validator on `GBrain.Machines.Machine.transition_changeset/3` rejects skipping states (you can't go pending → running).

State transitions go through `Harnesses` context functions, never directly on the schema.

`test/gbrain/brains/machine_test.exs` tests the transition table exhaustively.

### Stripe webhook idempotency

Every webhook event is idempotent on `event.id`. Replaying the same event must not create duplicate harnesses, duplicate provisioning jobs, or duplicate charges.

The current `CheckoutController.success/2` uses `Harnesses.get_harness_by_subscription/1` to short-circuit when the harness already exists — that's the idempotency hook.

### Oban job retries don't duplicate side effects

Provisioning jobs may retry on transient failures. `Harnesses.provision/1` checks-before-creates: `ensure_machine_record` returns existing rows, the state transition is `pending → provisioning`, etc. Each retry is safe.

## Test file paths mirror source paths

`lib/foo/bar.ex` → `test/foo/bar_test.exs`. The web sections (marketing, auth, billing, workspace) are mirrored under `test/gbrain_web/controllers/<section>/` and `test/gbrain_web/live/<section>/`.

## Helpers (`test/support/test_helpers.ex`)

```elixir
import GBrain.TestHelpers

user = user_fixture(name: "Brad", email: "brad@example.com")
org  = org_fixture(creator: user, name: "Acme")
brain = harness_fixture(org, name: "Watch SF")
```

For LiveView tests:

```elixir
defp session_as(conn, user) do
  Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
end

{:ok, _view, html} = live(session_as(conn, user), ~p"/workspace")
```

For tests that need the MachineAdapter behaviour without hitting Docker/Fly:

```elixir
{:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()

GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
  # code here uses the Stub adapter for any MachineAdapter call
  Harnesses.provision(brain)
end)

calls = GBrain.Infra.Adapters.Stub.calls(agent)
```

## Rules

- **Failing test first.** New feature: red before green. Bug fix: write a test that reproduces the bug, watch it fail, then fix.
- **Test the real path, not a mock of it.** If production goes through Oban → adapter, the test does too (stub at the boundary, not in the middle).
- **Inject dependencies at the boundary**, not in the middle. `Infra.Adapters.*` are the boundary; tests configure `:gbrain, :machine_adapter` to swap them.
- **No mocks of our own code.** If you're tempted to mock a context module, refactor to pass data instead.
- **Smoke test broad, unit test deep.** The smoke test makes sure every page renders; specific tests verify behavior.
