defmodule GBrain.Workers.ProvisionMemory do
  @moduledoc """
  Provisions a Memory's compute via the configured `MachineAdapter`,
  then runs the OAuth pairing dance against the upstream gbrain
  instance.

  Triggered after Stripe checkout success: the success handler creates
  the `memories` row + the `memory_entitlements` row, then enqueues
  this worker. The actual `MachineAdapter.create_volume/2 +
  create_machine/2` happens here so the success-page response stays
  fast.

  Idempotent: a memory whose machine is already `:running` and whose
  upstream gbrain is already paired (`memory.internal_client_id`
  populated) is a no-op. Failures leave the machine in `:degraded` so
  an operator can re-enqueue.
  """

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  alias GBrain.Memories
  alias GBrain.Memories.Memory
  alias GBrain.Machines.Machine

  @doc """
  Enqueue a provisioning job for `memory`. Same reason as on
  `Workers.ProvisionHarness.enqueue/1`: lives on the worker so the
  `Memories` context doesn't reference the worker module.
  """
  @spec enqueue(Memory.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def enqueue(%Memory{id: memory_id}) do
    %{"memory_id" => memory_id}
    |> __MODULE__.new()
    |> Oban.insert()
  end

  @impl Oban.Worker
  def perform(%Oban.Job{args: %{"memory_id" => memory_id}}) do
    case Memories.get(memory_id) do
      nil ->
        {:error, "memory #{memory_id} not found"}

      %Memory{internal_client_id: cid} = memory when is_binary(cid) and cid != "" ->
        case Memories.current_machine(memory) do
          %Machine{status: :running} -> :ok
          _ -> do_provision(memory)
        end

      %Memory{} = memory ->
        do_provision(memory)
    end
  end

  defp do_provision(%Memory{} = memory) do
    case Memories.provision(memory) do
      {:ok, %Machine{}} ->
        # Out-of-band one-shot probe so the UI status pill flips off
        # `:provisioning` within seconds rather than waiting up to a
        # full HealthMonitor tick (30s).
        _ = GBrain.HealthMonitor.probe_now({:memory, memory.id})
        :ok

      {:error, reason} ->
        {:error, inspect(reason)}
    end
  end
end
