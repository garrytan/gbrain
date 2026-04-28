defmodule GBrainTest.OpenclawGatewayStub do
  use Boundary, top_level?: true, check: [in: false, out: false]

  @moduledoc """
  Drop-in replacement for `OpenclawGateway` in tests.

  Wired in via `config :gbrain, :openclaw_subscribe_module,
  GBrainTest.OpenclawGatewayStub` so the `SessionSubscriber` can
  exercise its full code path without opening a real WS to a
  non-existent test gateway.

  `subscribe/6` returns `{:ok, idle_pid}` immediately. The idle pid
  is a Task that just sleeps — it gives the subscriber something
  real to monitor. Tests that want to drive events into the
  subscriber send `{:gateway_event, frame}` directly to the
  subscriber's pid.
  """

  @spec subscribe(String.t(), String.t(), String.t(), map(), pid(), keyword()) ::
          {:ok, pid()}
  def subscribe(_url, _token, _method, _params, _listener_pid, _opts \\ []) do
    {:ok, spawn(fn -> Process.sleep(:infinity) end)}
  end

  @spec unsubscribe(pid()) :: :ok
  def unsubscribe(pid) when is_pid(pid) do
    if Process.alive?(pid), do: Process.exit(pid, :kill)
    :ok
  end
end
