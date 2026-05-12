defmodule GBrain.Machines do
  @moduledoc """
  Compute layer for the mothership. Owns the single `machines` table
  plus its companions (`machine_health`, `machine_health_transitions`,
  `machine_fly_details`, `machine_transitions`). Applications point at
  a machine via their own `machine_id` foreign key — Harness today,
  Memory today, future kinds tomorrow.

  This context is the only place that reads/writes machine rows from
  outside the Infra adapter. Lifecycle (Harnesses.Lifecycle) writes
  status transitions through here; HealthMonitor writes health; the
  Fly adapter doesn't touch the DB at all.
  """

  import Ecto.Query

  alias GBrain.Repo
  alias GBrain.Machines.{Machine, Health, HealthTransition, FlyDetail}
  alias GBrain.Harnesses.Harness
  alias GBrain.Memories.Memory
  alias GBrain.Infra.MachineAdapter

  # ── Machine rows ────────────────────────────────────────────────

  @spec get(integer()) :: Machine.t() | nil
  def get(id) when is_integer(id), do: Repo.get(Machine, id)

  @spec get_by_external_id(String.t()) :: Machine.t() | nil
  def get_by_external_id(external_id) when is_binary(external_id) do
    Repo.get_by(Machine, external_id: external_id)
  end

  @doc """
  The compute-side name for a machine — the string passed to Docker /
  Fly when naming the container, the Fly machine, and the volume.
  Single source of truth: `gbrain-machine-<machines.id>`. Same string
  ties the DB row to the runtime resources.
  """
  @spec adapter_name(Machine.t()) :: String.t()
  def adapter_name(%Machine{id: id}) when is_integer(id), do: "gbrain-machine-#{id}"

  @spec create(map()) :: {:ok, Machine.t()} | {:error, Ecto.Changeset.t()}
  def create(attrs) do
    attrs
    |> Machine.create_changeset()
    |> Repo.insert()
  end

  @doc """
  The machine an application currently points at, or nil. Accepts a
  Harness or a Memory; both carry a `machine_id`. If the passed
  struct has `machine_id: nil` we refetch from the DB before giving
  up — callers often hold the pre-provision struct and we don't want
  every lookup to silently return nil for stale references.
  """
  @spec current_machine_for(Harness.t() | Memory.t()) :: Machine.t() | nil
  def current_machine_for(%Harness{machine_id: id}) when is_integer(id), do: Repo.get(Machine, id)

  def current_machine_for(%Harness{id: id}) do
    case Repo.get(Harness, id) do
      %Harness{machine_id: m_id} when is_integer(m_id) -> Repo.get(Machine, m_id)
      _ -> nil
    end
  end

  def current_machine_for(%Memory{machine_id: id}) when is_integer(id), do: Repo.get(Machine, id)

  def current_machine_for(%Memory{id: id}) do
    case Repo.get(Memory, id) do
      %Memory{machine_id: m_id} when is_integer(m_id) -> Repo.get(Machine, m_id)
      _ -> nil
    end
  end

  @doc """
  Run a shell command inside a machine's container. Operator escape
  hatch and the single entry point cycle-bound submodules (pairing,
  log streamer, lifecycle) use to talk to a brain's container. Lives
  here, not on `Harnesses` / `Memories`, so callers can reach it
  without forming a back-edge into those contexts.
  """
  @spec exec(Machine.t(), [String.t()]) :: {:ok, String.t()} | {:error, term()}
  def exec(%Machine{external_id: nil}, _cmd), do: {:error, :no_external_id}

  def exec(%Machine{external_id: external_id}, cmd)
      when is_binary(external_id) and is_list(cmd) do
    adapter = MachineAdapter.adapter()
    adapter.exec(external_id, cmd, adapter.per_call_opts())
  end

  @doc """
  Update the machine's `external_id` column. Idempotent for a
  matching value.
  """
  @spec store_external_id(Machine.t(), String.t()) ::
          {:ok, Machine.t()} | {:error, Ecto.Changeset.t()}
  def store_external_id(%Machine{} = machine, external_id) when is_binary(external_id) do
    machine
    |> Machine.external_id_changeset(external_id)
    |> Repo.update()
  end

  @doc "Update the machine's `endpoint_url`."
  @spec store_endpoint_url(Machine.t(), %{host: String.t(), port: integer()}) ::
          {:ok, Machine.t()} | {:error, Ecto.Changeset.t()}
  def store_endpoint_url(%Machine{} = machine, %{host: host, port: port})
      when is_binary(host) and is_integer(port) do
    url = "ws://#{host}:#{port}"

    machine
    |> Machine.endpoint_url_changeset(url)
    |> Repo.update()
  end

  @doc """
  Resolve a Harness/Memory to its Machine if-and-only-if the machine
  has an `endpoint_url` set (i.e., the runtime is reachable). Used by
  the gateway-protocol layer (OpenClaw) so it doesn't have to go
  through the Harnesses/Memories context just to look up a machine.
  """
  @spec endpoint(Harness.t() | Memory.t()) ::
          {:ok, Machine.t()} | {:error, :no_machine | :no_endpoint_url}
  def endpoint(owner) do
    case current_machine_for(owner) do
      nil -> {:error, :no_machine}
      %Machine{endpoint_url: nil} -> {:error, :no_endpoint_url}
      %Machine{} = machine -> {:ok, machine}
    end
  end

  @doc """
  Resolve a Harness/Memory to its OpenClaw notes-plugin endpoint
  (host + port). The plugin listens on a different port than the
  agent gateway; the adapter's `notes_endpoint_for/2` gives us the
  right one.
  """
  @spec notes_endpoint(Harness.t() | Memory.t()) ::
          {:ok, %{host: String.t(), port: integer()}} | {:error, term()}
  def notes_endpoint(owner) do
    with {:ok, %Machine{} = machine} <- endpoint(owner) do
      adapter = MachineAdapter.adapter()
      tenant_opts = adapter.per_call_opts()
      adapter.notes_endpoint_for(adapter_name(machine), tenant_opts)
    end
  end

  @doc """
  List every machine that should be probed by `HealthMonitor`. Joins
  to both Harness and Memory so the monitor can dispatch the right
  L2 probe per kind. Returns `[{:harness | :memory, owner_struct,
  machine_struct}]`. Machines that no application points at are
  skipped (we'd have nothing to probe with on the L2 side).
  """
  @spec list_runnable() :: [{:harness | :memory, Harness.t() | Memory.t(), Machine.t()}]
  def list_runnable do
    runnable_statuses = [:running, :degraded, :upgrading]

    harness_jobs =
      from(m in Machine,
        join: h in Harness,
        on: h.machine_id == m.id,
        where: m.status in ^runnable_statuses and not is_nil(m.external_id),
        select: {h, m}
      )
      |> Repo.all()
      |> Enum.map(fn {h, m} -> {:harness, h, m} end)

    memory_jobs =
      from(m in Machine,
        join: mem in Memory,
        on: mem.machine_id == m.id,
        where: m.status in ^runnable_statuses and not is_nil(m.external_id),
        select: {mem, m}
      )
      |> Repo.all()
      |> Enum.map(fn {mem, m} -> {:memory, mem, m} end)

    harness_jobs ++ memory_jobs
  end

  # ── Health ──────────────────────────────────────────────────────

  @doc "Get the machine_health row for a machine, or nil."
  @spec get_health(Machine.t()) :: Health.t() | nil
  def get_health(%Machine{id: id}), do: Repo.get_by(Health, machine_id: id)

  @doc """
  Fetch the `machine_health` row for many machines at once. Returns a
  map keyed by `machine_id`. Used by `HealthMonitor` to compute "which
  machines are due for a probe" without N+1'ing one health lookup per
  machine.
  """
  @spec health_map_for([Machine.t()] | [integer()]) :: %{integer() => Health.t()}
  def health_map_for([]), do: %{}

  def health_map_for([%Machine{} | _] = machines),
    do: machines |> Enum.map(& &1.id) |> health_map_for()

  def health_map_for(ids) when is_list(ids) do
    from(h in Health, where: h.machine_id in ^ids, select: {h.machine_id, h})
    |> Repo.all()
    |> Map.new()
  end

  @doc "Upsert the machine_health row for a machine. Called every monitor tick."
  @spec upsert_health(Machine.t(), map()) :: {:ok, Health.t()} | {:error, Ecto.Changeset.t()}
  def upsert_health(%Machine{id: machine_id}, attrs) do
    case Repo.get_by(Health, machine_id: machine_id) do
      nil ->
        attrs
        |> Map.put(:machine_id, machine_id)
        |> Health.upsert_changeset()
        |> Repo.insert()

      %Health{} = existing ->
        existing
        |> Health.update_changeset(attrs)
        |> Repo.update()
    end
  end

  @doc "Append a row to machine_health_transitions. Status changes only."
  @spec record_health_transition(Machine.t(), map()) ::
          {:ok, HealthTransition.t()} | {:error, Ecto.Changeset.t()}
  def record_health_transition(%Machine{id: machine_id}, attrs) do
    attrs
    |> Map.put(:machine_id, machine_id)
    |> HealthTransition.changeset()
    |> Repo.insert()
  end

  # ── Fly detail ──────────────────────────────────────────────────

  @doc """
  Insert or update the `machine_fly_details` row for a machine. Called
  from the provision flow on the Fly side; a no-op identity for
  callers on Docker.
  """
  @spec upsert_fly_detail(map()) ::
          {:ok, FlyDetail.t()} | {:error, Ecto.Changeset.t()}
  def upsert_fly_detail(%{machine_id: machine_id} = attrs) when is_integer(machine_id) do
    case Repo.get_by(FlyDetail, machine_id: machine_id) do
      nil ->
        attrs
        |> FlyDetail.changeset()
        |> Repo.insert()

      %FlyDetail{} = existing ->
        existing
        |> FlyDetail.update_changeset(attrs)
        |> Repo.update()
    end
  end

  # ── Topic helpers ───────────────────────────────────────────────

  @doc """
  PubSub topic the HealthMonitor broadcasts on for a given machine.
  Subscribers are LiveViews that need to update when health flips.
  """
  @spec health_topic(integer()) :: String.t()
  def health_topic(machine_id) when is_integer(machine_id),
    do: "machine_health:#{machine_id}"
end
