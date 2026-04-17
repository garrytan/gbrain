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

## When to write tests

- **New feature**: Write tests BEFORE implementation. Red/green cycle.
- **Bug fix**: Write a failing test that reproduces the bug, then fix it. Non-negotiable.
- **Refactor**: Existing tests must still pass. Add tests if coverage is weak.
- **New Infra function**: Test with a stub HTTP client. Separately, write an `@tag :external` test that hits the real API (runs in CI).
- **New LiveView route**: Test that it renders, handles events, and updates on PubSub broadcasts.
- **New Oban job**: Test with `Oban.Testing` helpers. Verify idempotency and retry safety.

## Test file mapping

| Source file | Test file |
|-------------|-----------|
| `lib/gstack/infra/fly_machines.ex` | `test/gstack/infra/fly_machines_test.exs` |
| `lib/gstack/infra/gbrain.ex` | `test/gstack/infra/gbrain_test.exs` |
| `lib/gstack/accounts.ex` | `test/gstack/accounts_test.exs` |
| `lib/gstack/tenants.ex` | `test/gstack/tenants_test.exs` |
| `lib/gstack/billing.ex` | `test/gstack/billing_test.exs` |
| `lib/gstack/billing/webhooks.ex` | `test/gstack/billing/webhooks_test.exs` |
| `lib/gstack/workers/provision_job.ex` | `test/gstack/workers/provision_job_test.exs` |
| `lib/gstack/workers/teardown_job.ex` | `test/gstack/workers/teardown_job_test.exs` |
| `lib/gstack/workers/health_check_job.ex` | `test/gstack/workers/health_check_job_test.exs` |
| `lib/gstack_web/live/dashboard_live.ex` | `test/gstack_web/live/dashboard_live_test.exs` |
| `lib/gstack_web/controllers/stripe_webhook_controller.ex` | `test/gstack_web/controllers/stripe_webhook_controller_test.exs` |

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

- **Test the real path, not a mock of it.** If the production path goes through Oban → Fly API, the test should too (with a stub at the HTTP boundary).
- **Inject dependencies at the boundary**, not in the middle. `Infra.FlyMachines` takes an HTTP client option; `Tenants.provision_tenant/2` doesn't.
- **No mocks of our own code.** If you're tempted to mock a context module, refactor to pass data instead.
- **Prove the bug exists before fixing it.** Failing test first. Always.
