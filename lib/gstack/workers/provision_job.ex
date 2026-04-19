defmodule GStack.Workers.ProvisionJob do
  @moduledoc """
  Provisions the tenant's machine + volume and runs `gbrain init`.

  Idempotent: each step is safe to re-run. If the tenant is already
  past :ready_for_onboarding the job is a no-op.

  Broadcasts `{:provision_progress, step}` on PubSub so BrainLive can
  show real-time boot progress.
  """

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  alias GStack.{Accounts, Infra.GBrain, Tenants, Tenants.Tenant}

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
    env = oauth_env(tenant.user_id) ++ anthropic_env()
    topic = "tenant:#{tenant.id}"

    on_progress = fn step ->
      broadcast(topic, {:provision_progress, step})
    end

    with {:ok, result} <- GBrain.provision(tenant.slug, env: env, on_progress: on_progress),
         _ = broadcast(topic, {:provision_progress, :connecting_channels}),
         _ = sleep(800),
         _ = broadcast(topic, {:provision_progress, :activating_ability}),
         _ = sleep(800),
         {:ok, tenant} <- Tenants.complete_provisioning(tenant, result) do
      broadcast(topic, :ready)
      {:ok, tenant}
    end
  end

  defp do_perform(%Tenant{status: other}) do
    {:cancel, "tenant in unexpected status #{other}"}
  end

  defp broadcast(topic, event) do
    Phoenix.PubSub.broadcast(GStack.PubSub, topic, event)
  end

  defp sleep(ms) do
    sleeper = Application.get_env(:gstack, :provision_sleep, &Process.sleep/1)
    sleeper.(ms)
  end

  defp anthropic_env do
    case System.get_env("ANTHROPIC_API_KEY") do
      key when is_binary(key) and key != "" -> [{"ANTHROPIC_API_KEY", key}]
      _ -> []
    end
  end

  defp oauth_env(nil), do: []

  # TODO (multi-gmail): propagate all linked identities to the tenant as
  # GOOGLE_ACCOUNTS_JSON or numbered env vars. Today we pass only the
  # primary (first-linked) identity — regression to pre-multi behavior,
  # not worse.
  defp oauth_env(user_id) do
    case Accounts.list_oauth_identities(user_id, :google) do
      [] ->
        []

      [identity | _rest] ->
        [
          {"GOOGLE_ACCESS_TOKEN", identity.access_token || ""},
          {"GOOGLE_REFRESH_TOKEN", identity.refresh_token || ""}
        ]
    end
  end
end
