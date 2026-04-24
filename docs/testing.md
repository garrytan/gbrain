# Testing

## Philosophy

**Every feature needs tests.** Write failing tests first, then implement. This prevents regressions that waste hours of debugging.

The cost of writing a test is 5 minutes. The cost of debugging a regression in production — with a customer's brain not responding — is measured in refunds and lost trust.

## Running tests

```bash
mix test                        # Run all tests (excludes :external, :slow)
mix test --trace                # Verbose output
mix test --include external     # Include tests that hit Fly/Stripe APIs
mix test --include slow         # Include tests >1s
mix test path/to/test.exs       # Run specific file
mix test path/to/test.exs:42    # Run specific test at line 42
```

## Test tags

| Tag | Meaning | When to use |
|-----|---------|-------------|
| `@tag :external` | Hits real Fly/Stripe/OAuth APIs | End-to-end integration tests. Skipped by default. |
| `@tag :slow` | Takes >1 second | Anything involving real network, volume ops, or polling |

Excluded by default in `test_helper.exs`. Include with `--include external` or `--include slow`.

## Test contracts

These are the invariants that tests must verify. If you break one of these, things cascade.

### Fly Machines API client

The `Infra.FlyMachines` module must:
- Accept an injected HTTP client for testing (no real API calls in unit tests)
- Return tagged tuples (`{:ok, _}` or `{:error, _}`) — never raise for expected failures
- Be idempotent — calling `start_machine` on an already-started machine should succeed

```elixir
test "start_machine is idempotent" do
  assert {:ok, _} = FlyMachines.start_machine(machine_id, client: stub_started())
  assert {:ok, _} = FlyMachines.start_machine(machine_id, client: stub_started())
end
```

### Tenant state transitions

Tenants transition through states: `:pending` → `:provisioning` → `:ready_for_onboarding` → `:running` → `:degraded` | `:suspended` | `:archived`.

Invalid transitions must raise or return an error. State transitions go through `Tenants` context, not directly on the schema.

### Stripe webhook idempotency

Every webhook event is idempotent on `event.id`. Replaying the same event must not create duplicate tenants, duplicate provisioning jobs, or duplicate charges.

```elixir
test "webhook is idempotent" do
  event = stripe_event_fixture()
  assert {:ok, _} = Billing.Webhooks.handle(event)
  assert {:ok, :already_processed} = Billing.Webhooks.handle(event)
  assert Tenants.count() == 1
end
```

### Oban job retries don't duplicate side effects

Provisioning jobs may retry on transient failures. Each run must be safe to re-execute — check-before-create on Fly resources (volume, machine), check-before-enqueue on downstream jobs.

### Channel connection credentials are encrypted

All credentials (API keys, OAuth tokens) stored in our DB must use `Cloak.Ecto.Binary` or equivalent. Never store plaintext secrets.

```elixir
test "api key is encrypted at rest" do
  tenant = tenant_fixture()
  Tenants.set_credential(tenant, :anthropic_key, "sk-ant-...")

  raw = GStack.Repo.query!("SELECT credentials FROM tenants WHERE id = $1", [tenant.id])
  refute raw.rows |> hd |> hd |> to_string() =~ "sk-ant-"
end
```

## Test file paths mirror source paths

`lib/foo/bar.ex` → `test/foo/bar_test.exs`. No table; the mapping is mechanical.

## Helpers

```elixir
# Tenant fixture
GStack.TestHelpers.tenant_fixture(%{status: :running})

# Stub Fly Machines client
GStack.TestHelpers.stub_fly_machines(responses: [...])

# Mock Stripe event
GStack.TestHelpers.stripe_event_fixture(type: "checkout.session.completed")
```

## Rules

- **Failing test first.** New feature: red before green. Bug fix: write a test that reproduces the bug, watch it fail, then fix.
- **Test the real path, not a mock of it.** If production goes through Oban → Fly API, the test does too (stub at the HTTP boundary).
- **Inject dependencies at the boundary**, not in the middle. `Infra.FlyMachines` takes an HTTP client option; `Tenants.provision_tenant/2` doesn't.
- **No mocks of our own code.** If you're tempted to mock a context module, refactor to pass data instead.
