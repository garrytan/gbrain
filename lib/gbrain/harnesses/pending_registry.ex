defmodule GBrain.Harnesses.PendingRegistry do
  @moduledoc """
  Tracks which brains have an outstanding assistant request in flight.

  The "thinking…" indicator in the chat UI was previously a per-LiveView
  flag. Refresh the page mid-request and the indicator vanished even
  though the OpenClaw task was still running. This registry holds that
  state in one place so any newly-mounted LiveView can ask
  `pending?(harness_id)` and render correctly.

  In-memory only. If the BEAM restarts, in-flight tasks die anyway, so
  there's nothing to recover.
  """

  use Agent

  @spec start_link(any()) :: Agent.on_start()
  def start_link(_opts \\ []) do
    Agent.start_link(fn -> MapSet.new() end, name: __MODULE__)
  end

  # All three calls swallow `:exit` from a missing/dead registry. This
  # is the registry, not the chat itself — if it's gone, the worst
  # outcome is "thinking indicator doesn't show," not "the page 500s."
  # Most likely cause in practice: a long-running dev server that was
  # booted before this module landed in the supervision tree.

  @spec mark_pending(integer()) :: :ok
  def mark_pending(harness_id) when is_integer(harness_id) do
    Agent.update(__MODULE__, &MapSet.put(&1, harness_id))
  catch
    :exit, _ -> :ok
  end

  @spec mark_done(integer()) :: :ok
  def mark_done(harness_id) when is_integer(harness_id) do
    Agent.update(__MODULE__, &MapSet.delete(&1, harness_id))
  catch
    :exit, _ -> :ok
  end

  @spec pending?(integer()) :: boolean()
  def pending?(harness_id) when is_integer(harness_id) do
    Agent.get(__MODULE__, &MapSet.member?(&1, harness_id))
  catch
    :exit, _ -> false
  end
end
