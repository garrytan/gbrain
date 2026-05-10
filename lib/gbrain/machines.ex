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
  Harness or a Memory; both carry a `machine_id`.
  """
  @spec current_machine_for(Harness.t() | Memory.t()) :: Machine.t() | nil
  def current_machine_for(%Harness{machine_id: nil}), do: nil
  def current_machine_for(%Harness{machine_id: id}), do: Repo.get(Machine, id)
  def current_machine_for(%Memory{machine_id: nil}), do: nil
  def current_machine_for(%Memory{machine_id: id}), do: Repo.get(Machine, id)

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
