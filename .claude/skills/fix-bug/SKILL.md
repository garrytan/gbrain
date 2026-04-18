---
name: fix-bug
description: Fix a bug by reproducing it in a test first, then fixing
user_invocable: true
---

# Fix Bug

Never ship a fix you haven't verified. Reproduce it in a test first.

## Step 1: Reproduce

Write a test that demonstrates the bug. The test must FAIL before you fix anything.

If the bug is in the Oban/webhook/PubSub stack, write an integration test that exercises the real path. Unit tests that pass on isolated layers while the integration is broken give false confidence.

If you can't reproduce it in a test, you don't understand the bug yet. Keep investigating.

**Debug tip:** Use the `/iex` skill to inspect live state on the running node:
```elixir
GStack.Tenants.get_tenant!("slug")
GStack.Infra.FlyMachines.get_status("machine_id")
Oban.Job |> Ecto.Query.where(state: "executing") |> GStack.Repo.all()
```

## Step 2: Run the test, watch it fail

```bash
mix test path/to/test.exs:LINE
```

If it passes, your test doesn't reproduce the bug. Go back to step 1.

## Step 3: Fix the code

Make the smallest change that fixes the bug. Don't refactor, don't improve, don't clean up nearby code. Just fix the bug.

## Step 4: Run the test, watch it pass

```bash
mix test path/to/test.exs:LINE
```

If it fails, your fix doesn't work. Go back to step 3.

## Step 5: Run the full suite

```bash
mix test
```

Make sure you didn't break anything else.

## Step 6: Verify on the live system

If the bug is about live-system behavior (Fly API, Stripe webhook, tenant state), jack into IEx and exercise the fix end-to-end. Tests can pass while the real integration is still broken.

## Step 7: Verify

- [ ] Test fails before fix, passes after
- [ ] `mix compile --warnings-as-errors` passes
- [ ] `mix test` passes
- [ ] Update CHANGELOG.md
