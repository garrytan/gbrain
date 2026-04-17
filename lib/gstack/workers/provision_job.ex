defmodule GStack.Workers.ProvisionJob do
  @moduledoc """
  Provisions the tenant's machine + volume and runs `gbrain init`.

  Idempotent: each step is safe to re-run. If the tenant is already
  past :ready_for_onboarding the job is a no-op.
  """

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  alias GStack.Infra.GBrain
  alias GStack.Tenants
  alias GStack.Tenants.Tenant

  @impl Oban.Worker
  def perform(%Oban.Job{args: %{"tenant_id" => tenant_id}}) do
    tenant = Tenants.get!(tenant_id)
    do_perform(tenant)
  end

  defp do_perform(%Tenant{status: status} = tenant)
       when status in [:ready_for_onboarding, :running, :degraded] do
    {:ok, tenant}
  end

  defp do_perform(%Tenant{status: :pending} = tenant) do
    with {:ok, tenant} <- Tenants.start_provisioning(tenant) do
      do_perform(tenant)
    end
  end

  defp do_perform(%Tenant{status: :provisioning} = tenant) do
    with {:ok, result} <- GBrain.provision(tenant.slug),
         {:ok, tenant} <- Tenants.complete_provisioning(tenant, result) do
      broadcast_ready(tenant)
      {:ok, tenant}
    end
  end

  defp do_perform(%Tenant{status: other}) do
    {:cancel, "tenant in unexpected status #{other}"}
  end

  defp broadcast_ready(%Tenant{id: id}) do
    Phoenix.PubSub.broadcast(GStack.PubSub, "tenant:#{id}", :ready)
  end
end
