defmodule GBrain.Harnesses.OpenClaw.Pairing.Stub do
  @moduledoc """
  Test-only no-op pairing. The Stub machine adapter doesn't run a real
  openclaw gateway, so the real `GBrain.Harnesses.OpenClaw.Pairing` would block
  for `timeout_ms` waiting for a connection that's never coming. This
  stub returns `:ok` immediately — provision/recreate tests can then
  assert on the real lifecycle work without thinking about the WS
  handshake at all.

  Tests that need to assert pairing was attempted should record the
  call via process dict (see `with_recording/1`).
  """

  @recording_key {__MODULE__, :calls}

  def ensure_paired(harness, opts \\ []) do
    record({:ensure_paired, harness.id, opts})
    :ok
  end

  @doc """
  Run `fun` with pairing-call recording enabled, returning the list of
  recorded calls (oldest first) plus the function's result.
  """
  def with_recording(fun) when is_function(fun, 0) do
    Process.put(@recording_key, [])

    try do
      result = fun.()
      {result, calls()}
    after
      Process.delete(@recording_key)
    end
  end

  def calls, do: @recording_key |> Process.get([]) |> Enum.reverse()

  defp record(call) do
    case Process.get(@recording_key) do
      nil -> :ok
      list -> Process.put(@recording_key, [call | list])
    end
  end
end
