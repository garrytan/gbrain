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

**Debug tip:** Use Tidewave (or the `/iex` skill if you want a terminal) to inspect live state on the running dev BEAM:
```elixir
GBrain.Harnesses.get(id) |> GBrain.Harnesses.with_runtime()
GBrain.Machines.http_get(machine, 18789, "/health")
Oban.Job |> Ecto.Query.where(state: "executing") |> GBrain.Repo.all()
```

## Step 2: Run the test, watch it fail

```bash
mix test path/to/test.exs:LINE
```

If it passes, your test doesn't reproduce the bug. Go back to step 1.

> **Tip:** for any non-trivial bug, leave `mix test.watch path/to/test.exs:LINE` running in a side terminal. It re-runs the failing test on every save, so steps 3 → 4 collapse into "edit, glance at the watcher."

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

If the bug is about live-system behavior (Fly API, Stripe webhook, harness state), exercise the fix end-to-end against the running dev BEAM — via Tidewave (agent-driven) or `mix gbrain.console` (terminal). Tests can pass while the real integration is still broken.

## Step 7: Verify

- [ ] Test fails before fix, passes after
- [ ] `mix check` passes (compile-warnings, format, credo, sobelow, dialyzer, mix_audit, xref cycles, migrations, full test suite)
