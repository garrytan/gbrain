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
  alias GBrain.Harnesses.{Harness, Machine}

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
              {:ok, %Machine{}} -> :ok
              {:error, reason} -> {:error, inspect(reason)}
            end
        end
    end
  end
end
