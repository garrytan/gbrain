defmodule GStack.Brains do
  @moduledoc """
  Brains: the runtime instance owned by an org. A brain has at most one
  Stripe subscription (via `Brains.Entitlement`) and at most one
  compute machine (via `Brains.Machine`).

  Brains are addressed by integer primary key (no slugs). Adapters
  receive a string `name` derived from `brain.id` for naming containers,
  machines, and volumes (`gbrain-42`).

  This context is the only place that talks to `MachineAdapter` from
  outside the Infra namespace.
  """

  import Ecto.Query
  alias GStack.Repo
  alias GStack.Brains.{Brain, Entitlement, Machine, MachineFlyDetail}
  alias GStack.Orgs.Org
  alias GStack.Infra.MachineAdapter

  # ── Brains ──────────────────────────────────────────────────────

  @spec create(Org.t(), map()) :: {:ok, Brain.t()} | {:error, Ecto.Changeset.t()}
  def create(%Org{} = org, attrs) do
    attrs = Map.put(attrs, "org_id", org.id)

    attrs
    |> Brain.create_changeset()
    |> Repo.insert()
  end

  @spec get(integer()) :: Brain.t() | nil
  def get(id), do: Repo.get(Brain, id)

  @spec list_for_org(Org.t()) :: [Brain.t()]
  def list_for_org(%Org{id: org_id}) do
    from(b in Brain, where: b.org_id == ^org_id, order_by: [asc: b.name])
    |> Repo.all()
  end

  @doc "Brain plus its entitlement, machine, and machine_fly_detail (if any)."
  @spec with_runtime(Brain.t()) :: Brain.t()
  def with_runtime(%Brain{} = brain) do
    Repo.preload(brain, [:entitlement, machine: :fly_detail])
  end

  # ── Entitlements ────────────────────────────────────────────────

  @spec record_entitlement(Brain.t(), String.t() | nil) ::
          {:ok, Entitlement.t()} | {:error, Ecto.Changeset.t()}
  def record_entitlement(%Brain{id: brain_id}, stripe_subscription_id) do
    case Repo.get_by(Entitlement, brain_id: brain_id) do
      nil ->
        %{brain_id: brain_id, stripe_subscription_id: stripe_subscription_id}
        |> Entitlement.changeset()
        |> Repo.insert()

      %Entitlement{} = existing ->
        existing
        |> Entitlement.update_changeset(%{stripe_subscription_id: stripe_subscription_id})
        |> Repo.update()
    end
  end

  @spec get_brain_by_subscription(String.t()) :: Brain.t() | nil
  def get_brain_by_subscription(stripe_subscription_id) when is_binary(stripe_subscription_id) do
    from(b in Brain,
      join: e in Entitlement,
      on: e.brain_id == b.id,
      where: e.stripe_subscription_id == ^stripe_subscription_id
    )
    |> Repo.one()
  end

  # ── Machines ────────────────────────────────────────────────────

  @doc "The current Machine row for a brain (1:1) or nil."
  @spec current_machine(Brain.t()) :: Machine.t() | nil
  def current_machine(%Brain{id: brain_id}), do: Repo.get_by(Machine, brain_id: brain_id)

  @doc """
  Provision a brain by creating a Machine via the configured adapter,
  creating a volume, then a machine, persisting adapter-specific
  details (Fly only at present).

  Returns {:ok, machine} or {:error, reason}.
  """
  @spec provision(Brain.t()) :: {:ok, Machine.t()} | {:error, term()}
  def provision(%Brain{} = brain) do
    adapter = MachineAdapter.adapter()
    adapter_kind = adapter_kind(adapter)
    name = adapter_name(brain)

    with {:ok, machine} <- ensure_machine_record(brain, adapter_kind),
         {:ok, machine} <- mark_status(machine, :provisioning),
         {:ok, %{id: volume_id}} <- adapter.create_volume(name),
         {:ok, %{id: machine_external_id, endpoint: endpoint}} <-
           adapter.create_machine(name, env: build_env(brain)),
         {:ok, machine} <- mark_status(machine, :running, %{last_healthy_at: now()}),
         :ok <-
           upsert_adapter_details(machine, adapter_kind, %{
             machine_external_id: machine_external_id,
             volume_id: volume_id,
             endpoint: endpoint
           }) do
      {:ok, machine}
    end
  end

  @doc """
  Enqueue an Oban job to provision this brain. Used by the checkout
  success handler — keeps web layers from importing the worker module
  directly (boundary constraint).
  """
  @spec enqueue_provision(Brain.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def enqueue_provision(%Brain{id: brain_id}) do
    %{"brain_id" => brain_id}
    |> GStack.Workers.ProvisionBrain.new()
    |> Oban.insert()
  end

  @doc """
  Tear down a brain's machine + volume via the adapter and delete the
  machine row. Brain row stays — destruction at that level is a
  separate org-side decision.
  """
  @spec destroy_machine(Brain.t()) :: :ok | {:error, term()}
  def destroy_machine(%Brain{} = brain) do
    adapter = MachineAdapter.adapter()
    name = adapter_name(brain)

    case current_machine(brain) do
      nil ->
        :ok

      %Machine{} = machine ->
        machine = Repo.preload(machine, :fly_detail)

        with {external_id, volume_id} <- machine_external_ids(machine, name),
             :ok <- maybe_destroy_machine(adapter, external_id),
             :ok <- maybe_destroy_volume(adapter, volume_id),
             {:ok, _} <- Repo.delete(machine) do
          :ok
        end
    end
  end

  # ── Internals ───────────────────────────────────────────────────

  # Adapters receive a string identifier for naming (containers,
  # volumes, machines). We use `b<id>` — short, integer-derived,
  # stable across renames of `brain.name`.
  defp adapter_name(%Brain{id: id}), do: "b#{id}"

  defp ensure_machine_record(%Brain{id: brain_id}, adapter_kind) do
    case Repo.get_by(Machine, brain_id: brain_id) do
      %Machine{} = existing ->
        {:ok, existing}

      nil ->
        %{brain_id: brain_id, adapter: adapter_kind, status: :pending}
        |> Machine.create_changeset()
        |> Repo.insert()
    end
  end

  defp mark_status(%Machine{} = machine, status, attrs \\ %{}) do
    machine
    |> Machine.transition_changeset(status, attrs)
    |> Repo.update()
  end

  defp upsert_adapter_details(%Machine{id: machine_id}, :fly, %{
         machine_external_id: external_id,
         volume_id: volume_id,
         endpoint: endpoint
       }) do
    app_name = fly_app_name()
    private_host = endpoint && Map.get(endpoint, :host)

    attrs = %{
      machine_id: machine_id,
      app_name: app_name,
      fly_machine_id: external_id,
      volume_id: volume_id,
      private_host: private_host
    }

    case Repo.get_by(MachineFlyDetail, machine_id: machine_id) do
      nil ->
        case attrs |> MachineFlyDetail.changeset() |> Repo.insert() do
          {:ok, _} -> :ok
          {:error, changeset} -> {:error, changeset}
        end

      %MachineFlyDetail{} = existing ->
        case existing |> MachineFlyDetail.update_changeset(attrs) |> Repo.update() do
          {:ok, _} -> :ok
          {:error, changeset} -> {:error, changeset}
        end
    end
  end

  defp upsert_adapter_details(%Machine{}, :docker, _), do: :ok

  defp build_env(%Brain{} = brain) do
    [{"BRAIN_ID", Integer.to_string(brain.id)}]
  end

  defp machine_external_ids(%Machine{adapter: :fly, fly_detail: %MachineFlyDetail{} = detail}, _),
    do: {detail.fly_machine_id, detail.volume_id}

  defp machine_external_ids(%Machine{adapter: :docker}, name), do: {name, name}

  defp machine_external_ids(_, _), do: {nil, nil}

  defp maybe_destroy_machine(_adapter, nil), do: :ok

  defp maybe_destroy_machine(adapter, external_id) do
    case adapter.destroy_machine(external_id) do
      :ok -> :ok
      {:error, _} = err -> err
    end
  end

  defp maybe_destroy_volume(_adapter, nil), do: :ok

  defp maybe_destroy_volume(adapter, volume_id) do
    case adapter.destroy_volume(volume_id) do
      :ok -> :ok
      {:error, _} = err -> err
    end
  end

  defp adapter_kind(GStack.Infra.Adapters.Docker), do: :docker
  defp adapter_kind(GStack.Infra.Adapters.Fly), do: :fly
  defp adapter_kind(_), do: :docker

  defp fly_app_name do
    Application.get_env(:gstack, :fly, [])
    |> Keyword.get(:app_name, "gbrain-tenants")
  end

  defp now, do: DateTime.utc_now() |> DateTime.truncate(:microsecond)
end
