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
  alias GBrain.Machines.{Machine, Health, HealthTransition, FlyDetail, RecoveryAttempt}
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

  @doc """
  Adapter `per_call_opts` to use when talking to *this specific*
  machine — as opposed to the global "current target's shared app"
  opts. On Fly, threads the machine's actual `app_name` (from
  `machine_fly_details`) so legacy per-tenant-app machines route
  to the right Fly app. Falls back to `adapter.per_call_opts()`
  when no fly_detail row exists (Docker dev, brand-new machines
  before fly_detail is stamped, future adapters).

  Single source of truth for "how do I reach this machine" — used
  by both the HealthMonitor L1 probe (`adapter.machine_health`)
  and `TenantHTTP.for_machine/2` (L2 HTTP probes, MCP, OAuth).
  """
  @spec adapter_opts_for(Machine.t()) :: keyword()
  def adapter_opts_for(%Machine{} = machine) do
    adapter = GBrain.Infra.MachineAdapter.adapter()

    case machine_app_name(machine) do
      app when is_binary(app) and app != "" -> [app_name: app]
      _ -> adapter.per_call_opts()
    end
  end

  defp machine_app_name(%Machine{fly_detail: %{app_name: name}}) when is_binary(name),
    do: name

  defp machine_app_name(%Machine{id: id}) when is_integer(id) do
    case Repo.get_by(GBrain.Machines.FlyDetail, machine_id: id) do
      %GBrain.Machines.FlyDetail{app_name: name} when is_binary(name) -> name
      _ -> nil
    end
  end

  defp machine_app_name(_), do: nil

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

  @doc """
  Stamp the runtime image the machine was created with. Called from
  the provision flow once the adapter has returned `:ok` from
  `create_machine` — and again from `recreate_machine` once the new
  container is up. Used by `Fleet.Drift` to detect pin drift.
  """
  @spec store_image_ref(Machine.t(), String.t() | nil) ::
          {:ok, Machine.t()} | {:error, Ecto.Changeset.t()}
  def store_image_ref(%Machine{} = machine, image_ref)
      when is_binary(image_ref) or is_nil(image_ref) do
    machine
    |> Machine.image_ref_changeset(image_ref)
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

  # ── Recovery attempts ──────────────────────────────────────────

  @doc """
  Latest recovery attempt for a machine, or nil if none. `Fleet.Recovery`
  reads this to decide the next attempt number and whether the
  cooldown window has elapsed.
  """
  @spec latest_recovery_attempt(Machine.t() | integer()) :: RecoveryAttempt.t() | nil
  def latest_recovery_attempt(%Machine{id: id}), do: latest_recovery_attempt(id)

  def latest_recovery_attempt(id) when is_integer(id) do
    from(a in RecoveryAttempt,
      where: a.machine_id == ^id,
      order_by: [desc: a.started_at],
      limit: 1
    )
    |> Repo.one()
  end

  @doc """
  Insert an in-flight recovery attempt. Returns the attempt with
  `finished_at: nil` — caller flips it via `finish_recovery_attempt/2`
  once the action completes.
  """
  @spec start_recovery_attempt(Machine.t(), integer(), String.t()) ::
          {:ok, RecoveryAttempt.t()} | {:error, Ecto.Changeset.t()}
  def start_recovery_attempt(%Machine{id: machine_id}, attempt_count, action)
      when is_integer(attempt_count) and is_binary(action) do
    %{
      machine_id: machine_id,
      attempt_count: attempt_count,
      action: action,
      started_at: DateTime.utc_now()
    }
    |> RecoveryAttempt.start_changeset()
    |> Repo.insert()
  end

  @spec finish_recovery_attempt(RecoveryAttempt.t(), :ok | {:error, term()}) ::
          {:ok, RecoveryAttempt.t()} | {:error, Ecto.Changeset.t()}
  def finish_recovery_attempt(%RecoveryAttempt{} = attempt, :ok) do
    attempt
    |> RecoveryAttempt.finish_changeset(%{
      finished_at: DateTime.utc_now(),
      result: "ok",
      reason: nil
    })
    |> Repo.update()
  end

  def finish_recovery_attempt(%RecoveryAttempt{} = attempt, {:error, reason}) do
    attempt
    |> RecoveryAttempt.finish_changeset(%{
      finished_at: DateTime.utc_now(),
      result: "error",
      reason: format_reason(reason)
    })
    |> Repo.update()
  end

  defp format_reason(reason) when is_binary(reason), do: String.slice(reason, 0, 2000)
  defp format_reason(reason), do: reason |> inspect() |> String.slice(0, 2000)

  @doc """
  Machines whose latest health row crosses the recovery threshold and
  are NOT currently mid-recovery. Returns a list of `{machine, health}`
  pairs so the caller doesn't need a separate query to compute next
  steps.

  Threshold: `:unreachable` with `consecutive_failures` ≥ `threshold`.
  Exclude machines with an open recovery row (`finished_at IS NULL`).
  """
  @spec list_recovery_candidates(pos_integer()) :: [{Machine.t(), Health.t()}]
  def list_recovery_candidates(threshold) when is_integer(threshold) and threshold > 0 do
    in_flight =
      from(a in RecoveryAttempt,
        where: is_nil(a.finished_at),
        select: a.machine_id
      )

    unreachable = :unreachable

    from(m in Machine,
      join: h in Health,
      on: h.machine_id == m.id,
      where:
        h.status == ^unreachable and
          h.consecutive_failures >= ^threshold and
          m.id not in subquery(in_flight),
      select: {m, h}
    )
    |> Repo.all()
  end

  # ── Topic helpers ───────────────────────────────────────────────

  @doc """
  PubSub topic the HealthMonitor broadcasts on for a given machine.
  Subscribers are LiveViews that need to update when health flips.
  """
  @spec health_topic(integer()) :: String.t()
  def health_topic(machine_id) when is_integer(machine_id),
    do: "machine_health:#{machine_id}"

  @doc """
  PubSub topic `Fleet.Recovery` broadcasts on when an attempt starts /
  ends / escalates. Per-machine, so admin UIs can subscribe scoped.
  """
  @spec recovery_topic(integer()) :: String.t()
  def recovery_topic(machine_id) when is_integer(machine_id),
    do: "machine_recovery:#{machine_id}"
end
