defmodule GBrainTest.OpenclawLifecycleStub do
  use Boundary, top_level?: true, check: [in: false, out: false]

  @moduledoc """
  No-op lifecycle hook for tests.

  In production, `Brains.broadcast_status/2` triggers
  `GBrain.OpenClaw.on_status/2`, which starts/stops a `SessionSubscriber`
  GenServer per brain. In tests that don't explicitly want to exercise
  the subscriber, we don't want every `broadcast_status` call to spawn
  a process under a `DynamicSupervisor` that lives outside the test's
  Ecto sandbox checkout — that just creates noise and racy DB lookups.

  Tests that DO want to exercise the subscriber call into it directly
  (`SessionSubscriber.ensure/1`) — they don't depend on the lifecycle
  hook to start it for them.
  """

  @spec on_status(GBrain.Brains.Brain.t(), atom()) :: :ok
  def on_status(_brain, _status), do: :ok
end
