defmodule GStack.Tenants do
  @moduledoc """
  The tenant lifecycle context. All state transitions go through here —
  never flip a tenant's status directly on the schema.
  """

  import Ecto.Query

  alias GStack.Repo
  alias GStack.{Accounts, Channels}
  alias GStack.Infra.{GBrain, MachineAdapter}
  alias GStack.Tenants.Tenant

  # ---------------------------------------------------------------------
  # Reads
  # ---------------------------------------------------------------------

  @spec list() :: [Tenant.t()]
  def list, do: Repo.all(from t in Tenant, order_by: [desc: t.inserted_at])

  @spec count() :: non_neg_integer()
  def count, do: Repo.aggregate(Tenant, :count)

  @spec get!(integer()) :: Tenant.t()
  def get!(id), do: Repo.get!(Tenant, id)

  @spec get_by_slug(String.t()) :: Tenant.t() | nil
  def get_by_slug(slug), do: Repo.get_by(Tenant, slug: slug)

  @spec get_by_stripe_subscription(String.t()) :: Tenant.t() | nil
  def get_by_stripe_subscription(sub_id),
    do: Repo.get_by(Tenant, stripe_subscription_id: sub_id)

  @spec get_by_user(integer()) :: [Tenant.t()]
  def get_by_user(user_id),
    do: Repo.all(from t in Tenant, where: t.user_id == ^user_id, order_by: [desc: t.inserted_at])

  # ---------------------------------------------------------------------
  # Lifecycle
  # ---------------------------------------------------------------------

  @spec create(map()) :: {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def create(attrs) do
    attrs
    |> Tenant.create_changeset()
    |> Repo.insert()
  end

  @doc """
  Create a tenant from a completed Stripe Checkout. Generates a slug
  from the ability name. The tenant starts in `:pending` — the user
  clicks "Turn brain on" to kick off provisioning.
  """
  @spec create_from_checkout(map()) :: {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def create_from_checkout(attrs) do
    slug = generate_slug(attrs[:ability] || attrs["ability"])
    attrs = Map.put(attrs, :slug, slug) |> Map.put(:region, "local")

    with {:ok, tenant} <- create(attrs) do
      sync_oauth_channels(tenant)
    end
  end

  @doc "Enqueue a ProvisionJob for an existing pending tenant."
  @spec enqueue_provision(Tenant.t()) :: {:ok, Tenant.t()} | {:error, term()}
  def enqueue_provision(%Tenant{id: id, status: :pending} = tenant) do
    case %{tenant_id: id} |> GStack.Workers.ProvisionJob.new() |> Oban.insert() do
      {:ok, _job} -> {:ok, tenant}
      error -> error
    end
  end

  @doc "Create a tenant and immediately enqueue a ProvisionJob."
  @spec provision(map()) :: {:ok, Tenant.t()} | {:error, Ecto.Changeset.t() | term()}
  def provision(attrs) do
    with {:ok, tenant} <- create(attrs),
         {:ok, _job} <-
           %{tenant_id: tenant.id}
           |> GStack.Workers.ProvisionJob.new()
           |> Oban.insert() do
      {:ok, tenant}
    end
  end

  @doc "Enqueue teardown for an existing tenant."
  @spec teardown(Tenant.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def teardown(%Tenant{id: id}) do
    %{tenant_id: id}
    |> GStack.Workers.TeardownJob.new()
    |> Oban.insert()
  end

  # ---------------------------------------------------------------------
  # Machine ops — passthroughs to Infra so the web layer never touches
  # MachineAdapter / GBrain directly.
  # ---------------------------------------------------------------------

  @doc "Start a tenant's machine. No-op if the tenant has no machine_id."
  @spec start_machine(Tenant.t()) :: {:ok, map()} | {:error, term()} | :noop
  def start_machine(%Tenant{machine_id: nil}), do: :noop
  def start_machine(%Tenant{machine_id: id}), do: MachineAdapter.adapter().start_machine(id)

  @doc "Stop a tenant's machine. No-op if the tenant has no machine_id."
  @spec stop_machine(Tenant.t()) :: {:ok, map()} | {:error, term()} | :noop
  def stop_machine(%Tenant{machine_id: nil}), do: :noop
  def stop_machine(%Tenant{machine_id: id}), do: MachineAdapter.adapter().stop_machine(id)

  @doc """
  Ask a tenant's brain a question. Returns `{:ok, reply}` or `{:error, reason}`.
  `{:error, :no_machine}` if the tenant isn't provisioned yet.
  """
  @spec ask_brain(Tenant.t(), String.t()) :: {:ok, String.t()} | {:error, term()}
  def ask_brain(%Tenant{machine_id: nil}, _message), do: {:error, :no_machine}
  def ask_brain(%Tenant{machine_id: id}, message), do: GBrain.ask(id, message)

  @spec start_provisioning(Tenant.t()) :: {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def start_provisioning(%Tenant{} = tenant),
    do: transition(tenant, :provisioning, %{})

  @spec complete_provisioning(Tenant.t(), map()) ::
          {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def complete_provisioning(%Tenant{} = tenant, attrs),
    do: transition(tenant, :ready_for_onboarding, attrs)

  @spec mark_running(Tenant.t()) :: {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def mark_running(%Tenant{} = tenant),
    do: transition(tenant, :running, %{last_active_at: now()})

  @spec mark_degraded(Tenant.t()) :: {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def mark_degraded(%Tenant{} = tenant),
    do: transition(tenant, :degraded, %{})

  @spec suspend(Tenant.t()) :: {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def suspend(%Tenant{} = tenant),
    do: transition(tenant, :suspended, %{suspended_at: now()})

  @spec archive(Tenant.t()) :: {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def archive(%Tenant{} = tenant),
    do: transition(tenant, :archived, %{})

  @spec record_health(Tenant.t()) :: {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def record_health(%Tenant{} = tenant) do
    tenant
    |> Ecto.Changeset.change(%{last_healthy_at: now()})
    |> Repo.update()
  end

  @doc """
  Mark a channel as connected (or update its settings) on a tenant. The real
  OAuth flow lands in Phase 2 — for now this just flips the connection state
  so abilities can unlock.
  """
  @spec set_channel_connected(Tenant.t(), atom() | String.t(), map()) ::
          {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def set_channel_connected(%Tenant{} = tenant, channel_id, settings \\ %{}) do
    key = to_string(channel_id)

    entry =
      settings
      |> Map.new(fn {k, v} -> {to_string(k), v} end)
      |> Map.put("connected", true)
      |> Map.put_new("connected_at", DateTime.utc_now() |> DateTime.to_iso8601())

    updated = Map.put(tenant.connected_channels || %{}, key, entry)

    tenant
    |> Ecto.Changeset.change(%{connected_channels: updated})
    |> Repo.update()
  end

  @doc "Mark a channel as disconnected on a tenant."
  @spec set_channel_disconnected(Tenant.t(), atom() | String.t()) ::
          {:ok, Tenant.t()} | {:error, Ecto.Changeset.t()}
  def set_channel_disconnected(%Tenant{} = tenant, channel_id) do
    key = to_string(channel_id)
    updated = Map.delete(tenant.connected_channels || %{}, key)

    tenant
    |> Ecto.Changeset.change(%{connected_channels: updated})
    |> Repo.update()
  end

  defp transition(%Tenant{} = tenant, target, attrs) do
    tenant
    |> Tenant.transition_changeset(target, attrs)
    |> Repo.update()
  end

  defp now, do: DateTime.utc_now()

  defp sync_oauth_channels(%Tenant{user_id: nil} = tenant), do: {:ok, tenant}

  defp sync_oauth_channels(%Tenant{user_id: user_id} = tenant) do
    providers = Accounts.connected_providers(user_id)

    # Map OAuth providers → channels they cover (e.g. :google → [:gmail, :calendar])
    channels_to_connect =
      Channels.all()
      |> Enum.filter(fn ch -> MapSet.member?(providers, ch.provider) end)

    Enum.reduce(channels_to_connect, {:ok, tenant}, fn ch, {:ok, t} ->
      set_channel_connected(t, ch.id)
    end)
  end

  defp generate_slug(nil), do: "brain-#{short_hex()}"
  defp generate_slug(ability) do
    prefix = ability |> String.replace("_", "-") |> String.slice(0, 20)
    "brain-#{prefix}-#{short_hex()}"
  end

  defp short_hex, do: :crypto.strong_rand_bytes(3) |> Base.encode16(case: :lower)
end
