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

  Idempotent: a memory whose machine is already `:running` is a no-op.
  Failures leave the machine in `:degraded` so an operator can re-
  enqueue (or run `mix gbrain.brain.recreate BRAIN=<id>`).
  """

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  alias GBrain.Memories
  alias GBrain.Memories.{Memory, Machine}

  @impl Oban.Worker
  def perform(%Oban.Job{args: %{"memory_id" => memory_id}}) do
    case Memories.get(memory_id) do
      nil ->
        {:error, "memory #{memory_id} not found"}

      %Memory{} = memory ->
        case Memories.current_machine(memory) do
          %Machine{status: :running, internal_client_id: id} when is_binary(id) ->
            :ok

          _ ->
            case Memories.provision(memory) do
              {:ok, %Machine{}} ->
                # Out-of-band one-shot probe so the UI status pill
                # flips off `:provisioning` within seconds rather than
                # waiting up to a full HealthMonitor tick (30s).
                _ = GBrain.HealthMonitor.probe_now({:memory, memory.id})
                :ok

              {:error, reason} ->
                {:error, inspect(reason)}
            end
        end
    end
  end
end
