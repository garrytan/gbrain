defmodule GBrain.Workers.DeleteMemory do
  @moduledoc """
  Tear down a brain (Memory) end-to-end after the user has confirmed
  via the brain confirmation page.

  Triggered by `MemoryConfirmationLive` on `answer=yes`. The async hop
  keeps the confirmation POST snappy — Stripe + adapter calls each
  take a few seconds and would otherwise block the user's redirect.

  Idempotent: `Memories.delete/2` no-ops cleanly on already-destroyed
  rows, so a retried job won't double-cancel a Stripe sub or 500 on a
  missing brain.

  Mirrors `Workers.DeleteHarness` — same pattern, same boundary
  rule (the worker owns its own `enqueue/2` so the `Memories` context
  doesn't reference this module and form a compile-time cycle).
  """

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  alias GBrain.Machines
  alias GBrain.Machines.Machine
  alias GBrain.Memories
  alias GBrain.Memories.Memory
  alias GBrain.Repo

  @doc """
  Enqueue a delete job for `memory`. Marks the underlying machine
  `:destroying` synchronously so the UI flips immediately and the
  user's redirect doesn't lie about what's happening.

  Memories don't have a `Lifecycle` module the way harnesses do —
  the status flip is a direct `Machines.transition_changeset` write.
  """
  @spec enqueue(Memory.t(), keyword()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def enqueue(%Memory{id: memory_id} = memory, opts \\ []) do
    confirmed_by = Keyword.get(opts, :confirmed_by_user_id)

    _ = mark_destroying(memory)

    %{
      "memory_id" => memory_id,
      "confirmed_by_user_id" => confirmed_by
    }
    |> __MODULE__.new()
    |> Oban.insert()
  end

  @impl Oban.Worker
  def perform(%Oban.Job{args: args}) do
    memory_id = args["memory_id"]
    confirmed_by = args["confirmed_by_user_id"]

    case Memories.get(memory_id) do
      nil ->
        # Already gone — treat as success so the job doesn't retry.
        :ok

      %Memory{} = memory ->
        case Memories.delete(memory, confirmed_by_user_id: confirmed_by) do
          :ok -> :ok
          {:error, reason} -> {:error, inspect(reason)}
        end
    end
  end

  defp mark_destroying(%Memory{} = memory) do
    case Machines.current_machine_for(memory) do
      nil ->
        :ok

      %Machine{status: status} = machine when status not in [:destroying, :destroyed] ->
        machine
        |> Machine.transition_changeset(:destroying)
        |> Repo.update()

      _ ->
        :ok
    end
  end
end
