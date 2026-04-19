defmodule GStack.Workers.ProvisionJob do
  @moduledoc """
  Provisions the tenant's machine + volume and runs `gbrain init`.

  Idempotent: each step is safe to re-run. If the tenant is already
  past :ready_for_onboarding the job is a no-op.

  Broadcasts `{:provision_progress, step}` on PubSub so BrainLive can
  show real-time boot progress.

  Credential model — CENTRAL MINT:
  Tenant containers never hold long-lived Google credentials. They boot
  with a per-tenant bearer (mcp_token) that authorizes them to call
  Phoenix's token-mint endpoint. Phoenix does the refresh using our app's
  client_secret and returns a short-lived access token. The client_secret
  never leaves Phoenix; the refresh token never leaves the DB. See
  docker/gbrain-runtime/email-collector/README.md for why.
  """

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  alias GStack.{Infra.GBrain, Repo, Tenants, Tenants.Tenant}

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
    tenant = ensure_mcp_token!(tenant)

    env =
      hosted_credential_env(tenant) ++
        anthropic_env() ++
        [{"GBRAIN_DATA_DIR", "/data/email-collector"}]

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

  # ---------------------------------------------------------------------
  # Credential env for the tenant container
  # ---------------------------------------------------------------------

  defp hosted_credential_env(%Tenant{} = tenant) do
    [
      {"GBRAIN_HOSTED_URL", hosted_url()},
      {"GBRAIN_TENANT_TOKEN", tenant.mcp_token_encrypted || ""},
      {"GBRAIN_TENANT_SLUG", tenant.slug}
    ]
  end

  defp hosted_url do
    configured =
      Application.get_env(:gstack, :hosted_url) || System.get_env("GBRAIN_HOSTED_URL")

    cond do
      is_binary(configured) and configured != "" ->
        configured

      Application.get_env(:gstack, :environment, :dev) == :prod ->
        raise """
        hosted_url is not configured. Tenant containers call back to this URL
        to mint Google access tokens. Set :gstack, :hosted_url in prod config
        or export GBRAIN_HOSTED_URL before booting.
        """

      true ->
        # Dev-only default: macOS Docker Desktop routes this back to the host.
        "http://host.docker.internal:4300"
    end
  end

  # ---------------------------------------------------------------------
  # Per-tenant bearer token — generated once, persisted on the tenant row.
  # ---------------------------------------------------------------------

  # Public so tests can exercise it directly without standing up the full
  # provision pipeline. Internal callers are do_perform/1 only.
  @doc false
  @spec ensure_mcp_token!(Tenant.t()) :: Tenant.t()
  def ensure_mcp_token!(%Tenant{mcp_token_encrypted: token} = tenant)
      when is_binary(token) and byte_size(token) > 0 do
    tenant
  end

  def ensure_mcp_token!(%Tenant{} = tenant) do
    token = generate_mcp_token()

    {:ok, updated} =
      tenant
      |> Ecto.Changeset.change(%{mcp_token_encrypted: token})
      |> Repo.update()

    updated
  end

  defp generate_mcp_token do
    # 32 bytes of entropy, url-safe base64, stripped padding.
    # Stored in tenants.mcp_token_encrypted (plaintext for now — the column
    # was misnamed originally; actual encryption-at-rest is tracked as tech debt).
    :crypto.strong_rand_bytes(32) |> Base.url_encode64(padding: false)
  end

  # ---------------------------------------------------------------------
  # Misc
  # ---------------------------------------------------------------------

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
end
