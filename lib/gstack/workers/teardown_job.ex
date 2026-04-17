defmodule GStack.Workers.TeardownJob do
  @moduledoc "Tear down a tenant's machine and volume, then archive the row."

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  alias GStack.Infra.GBrain
  alias GStack.Tenants

  @impl Oban.Worker
  def perform(%Oban.Job{args: %{"tenant_id" => tenant_id}}) do
    tenant = Tenants.get!(tenant_id)

    with :ok <- GBrain.teardown(tenant.machine_id, tenant.volume_id),
         {:ok, tenant} <- Tenants.archive(tenant) do
      {:ok, tenant}
    end
  end
end
