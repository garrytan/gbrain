defmodule GBrain.Workers.ProvisionHarness do
  @moduledoc """
  Provisions a brain's compute via the configured `MachineAdapter`.

  Triggered after a successful Stripe checkout: the success handler
  creates the `brains` row and the `brain_entitlements` row, then
  enqueues this worker. The actual `MachineAdapter.create_volume/2 +
  create_machine/2` happens here so the success-page response stays
  fast.

  Idempotent: if the brain already has a running machine, this is a
  no-op. Failures leave the machine row in `degraded` so an operator
  can re-enqueue.
  """

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine

  @doc """
  Enqueue a provisioning job for `harness`. Lives on the worker (not
  on the `Harnesses` context) so the context doesn't reference the
  worker module — that back-edge is what would otherwise put
  `Harnesses` and `Workers.ProvisionHarness` in a compile-time cycle.
  """
  @spec enqueue(Harness.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def enqueue(%Harness{id: harness_id}) do
    %{"harness_id" => harness_id}
    |> __MODULE__.new()
    |> Oban.insert()
  end

  @doc """
  Wipe the machine + adapter resources and re-enqueue. Lives here for
  the same cycle-avoidance reason as `enqueue/1`.
  """
  @spec reset(Harness.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def reset(%Harness{} = harness) do
    GBrain.Harnesses.Events.log(harness, "[reset] destroying current machine…")
    _ = Harnesses.destroy_machine(harness)
    GBrain.Harnesses.Events.log(harness, "[reset] re-enqueuing provisioning")
    enqueue(harness)
  end

  @impl Oban.Worker
  def perform(%Oban.Job{args: %{"harness_id" => harness_id}}) do
    case Harnesses.get(harness_id) do
      nil ->
        {:error, "brain #{harness_id} not found"}

      %Harness{} = harness ->
        case Harnesses.current_machine(harness) do
          %Machine{status: :running} ->
            :ok

          _ ->
            case Harnesses.provision(harness) do
              {:ok, %Machine{}} ->
                # Out-of-band one-shot probe so the chat composer
                # un-bouncers within seconds of provision rather than
                # at the next monitor tick (up to 30s later).
                _ = GBrain.HealthMonitor.probe_now({:harness, harness.id})
                :ok

              {:error, reason} ->
                {:error, inspect(reason)}
            end
        end
    end
  end
end
