defmodule GBrain.Memories do
  @moduledoc """
  Memories: the hosted-gbrain product surface. Customer label is
  "Brain" — every Memory is one tenant's gbrain instance running
  upstream `gbrain serve --http` in its own machine + volume.

  This context is the single seam between the mothership and a Memory.
  All MCP traffic (internal + external proxy), provisioning, and
  lifecycle calls go through here. Web modules and workers never
  reach into `GBrain.Infra.*` directly — same boundary rule that
  Harnesses follows.

  Memories are addressed by integer primary key. Adapters derive a
  string `name` for naming containers/machines/volumes from
  `memory.id` (`gbrain-m42` — the `m` keeps Memory machines visually
  distinct from Harness ones in `docker ps`).

  Phase 1 here is CRUD only — provisioning, MCP routing, and external
  proxy are layered in by later phases.
  """

  import Ecto.Query

  alias GBrain.Memories.{Memory, Entitlement, Machine, ExternalClient}
  alias GBrain.Orgs.Org
  alias GBrain.Repo

  # ── Memories ─────────────────────────────────────────────────────

  @spec create(Org.t(), map()) :: {:ok, Memory.t()} | {:error, Ecto.Changeset.t()}
  def create(%Org{id: org_id}, attrs) do
    attrs
    |> Map.put("org_id", org_id)
    |> Memory.create_changeset()
    |> Repo.insert()
  end

  @spec get(integer()) :: Memory.t() | nil
  def get(id), do: Repo.get(Memory, id)

  @spec get!(integer()) :: Memory.t()
  def get!(id), do: Repo.get!(Memory, id)

  @spec list_for_org(Org.t()) :: [Memory.t()]
  def list_for_org(%Org{id: org_id}) do
    from(m in Memory, where: m.org_id == ^org_id, order_by: [asc: m.name])
    |> Repo.all()
  end

  @doc "Memory plus its entitlement, machine, and machine_fly_detail (if any)."
  @spec with_runtime(Memory.t()) :: Memory.t()
  def with_runtime(%Memory{} = memory) do
    Repo.preload(memory, [:entitlement, machine: :fly_detail])
  end

  @doc """
  The string passed to compute adapters when naming the container,
  Fly machine, and volume. `m` prefix avoids name collisions with
  Harness machines (`gbrain-1` is already a Harness).
  """
  @spec adapter_name(Memory.t()) :: String.t()
  def adapter_name(%Memory{id: id}) when is_integer(id), do: "gbrain-m#{id}"

  @spec delete(Memory.t()) :: {:ok, Memory.t()} | {:error, Ecto.Changeset.t()}
  def delete(%Memory{} = memory) do
    Repo.delete(memory)
  end

  # ── Entitlements ─────────────────────────────────────────────────

  @spec record_entitlement(Memory.t(), String.t() | nil) ::
          {:ok, Entitlement.t()} | {:error, Ecto.Changeset.t()}
  def record_entitlement(%Memory{id: memory_id}, stripe_subscription_id) do
    case Repo.get_by(Entitlement, memory_id: memory_id) do
      nil ->
        %{memory_id: memory_id, stripe_subscription_id: stripe_subscription_id}
        |> Entitlement.changeset()
        |> Repo.insert()

      %Entitlement{} = existing ->
        existing
        |> Entitlement.update_changeset(%{stripe_subscription_id: stripe_subscription_id})
        |> Repo.update()
    end
  end

  @spec get_memory_by_subscription(String.t()) :: Memory.t() | nil
  def get_memory_by_subscription(stripe_subscription_id) when is_binary(stripe_subscription_id) do
    from(m in Memory,
      join: e in Entitlement,
      on: e.memory_id == m.id,
      where: e.stripe_subscription_id == ^stripe_subscription_id
    )
    |> Repo.one()
  end

  # ── Machines ─────────────────────────────────────────────────────

  @doc "The current Machine row for a memory (1:1) or nil."
  @spec current_machine(Memory.t()) :: Machine.t() | nil
  def current_machine(%Memory{id: memory_id}), do: Repo.get_by(Machine, memory_id: memory_id)

  # ── External clients ─────────────────────────────────────────────

  @spec list_external_clients(Memory.t()) :: [ExternalClient.t()]
  def list_external_clients(%Memory{id: memory_id}) do
    from(c in ExternalClient,
      where: c.memory_id == ^memory_id and is_nil(c.revoked_at),
      order_by: [asc: c.name]
    )
    |> Repo.all()
  end
end
