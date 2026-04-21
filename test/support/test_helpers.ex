defmodule GStack.TestHelpers do
  @moduledoc "Fixtures and helpers for tests."

  alias GStack.Tenants

  @doc "Create a tenant at a given status. Walks the state machine forward."
  def tenant_fixture(attrs \\ %{}) do
    {status, attrs} = Map.pop(attrs, :status, :pending)

    slug =
      Map.get(attrs, :slug, "t-" <> Integer.to_string(System.unique_integer([:positive])))

    base =
      %{slug: slug, plan_id: "test", region: "local"}
      |> Map.merge(Map.take(attrs, [:user_id, :ability]))

    {:ok, tenant} = Tenants.create(base)
    advance_to(tenant, status)
  end

  defp advance_to(tenant, :pending), do: tenant

  defp advance_to(tenant, :provisioning) do
    {:ok, t} = Tenants.start_provisioning(tenant)
    t
  end

  defp advance_to(tenant, :ready_for_onboarding) do
    tenant
    |> advance_to(:provisioning)
    |> then(fn t ->
      {:ok, t} =
        GStack.Tenants.complete_provisioning(t, %{
          machine_id: "m-" <> t.slug,
          volume_id: "v-" <> t.slug,
          host: "localhost",
          port: 18_000,
          gbrain_ref: "test"
        })

      t
    end)
  end

  defp advance_to(tenant, :running) do
    tenant
    |> advance_to(:ready_for_onboarding)
    |> then(fn t ->
      {:ok, t} = Tenants.mark_running(t)
      t
    end)
  end

  defp advance_to(tenant, :suspended) do
    tenant
    |> advance_to(:ready_for_onboarding)
    |> then(fn t ->
      {:ok, t} = Tenants.suspend(t)
      t
    end)
  end
end
