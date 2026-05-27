defmodule GBrain.Machines do
  @moduledoc """
  Compute layer for the mothership. Owns the single `machines` table
  plus its companions (`machine_health`, `machine_health_transitions`,
  `machine_fly_details`, `machine_transitions`). Applications point at
  a machine via their own `machine_id` foreign key — Harness today,
  future kinds tomorrow.

  This context is the only place that reads/writes machine rows from
  outside the Infra adapter. Lifecycle (Harnesses.Lifecycle) writes
  status transitions through here; HealthMonitor writes health; the
  Fly adapter doesn't touch the DB at all.
  """

  import Ecto.Query

  alias GBrain.Repo
  alias GBrain.Machines.{Machine, Health, HealthTransition, FlyDetail, RecoveryAttempt}
  alias GBrain.Harnesses.Harness
  alias GBrain.Infra.MachineAdapter

  # ── Machine rows ────────────────────────────────────────────────

  # Env vars permitted on a tenant machine. Adding a key here is a
  # security review event — these strings are the contract surface
  # between mothership and tenant. Anything not in this set is rejected
  # at `provision/2` and `recreate/2` entry. Real provider keys, Fly
  # tokens, Stripe keys, the Cloak master key, etc. must NEVER appear
  # in tenant env — this allow-list is the chokepoint that enforces
  # it. See `docs/secrets.md`.
  # Security-review event (2026-05-17): GARRYSLIST_MCP_URL/_TOKEN are
  # stamped only onto Garry's List org brains (gated in build_env via
  # Orgs.garryslist_org?). The token is GL's shared MCP bearer; placing
  # it on those tenant containers is the consciously-accepted design
  # for the GL edit bridge — the brain has no apply tool, writes are
  # operator-confirmed server-side only.
  @tenant_env_allowlist MapSet.new(~w(
    HARNESS_ID
    GATEWAY_AUTH_TOKEN
    PUBLIC_URL
    ANTHROPIC_BASE_URL
    ANTHROPIC_API_KEY
    OPENAI_BASE_URL
    OPENAI_API_KEY
    GARRYSLIST_MCP_URL
    GARRYSLIST_MCP_TOKEN
  ))

  @doc """
  Reject any tenant env var not in `@tenant_env_allowlist`. Called at
  the top of `provision/2` and `recreate/2`. Public so tests can pin
  the contract directly.

  Raises `ArgumentError` with the offending key. Loud-fail is correct:
  silent filter would hide a refactor mistake (someone adds a key in
  `build_env` and forgets the allow-list, or a real provider key gets
  in by accident). We want the deploy to red-light.
  """
  @spec validate_tenant_env!([{String.t(), String.t()}]) :: :ok
  def validate_tenant_env!(env) when is_list(env) do
    Enum.each(env, fn
      {key, _value} when is_binary(key) ->
        unless MapSet.member?(@tenant_env_allowlist, key) do
          raise ArgumentError, """
          tenant env rejected by allowlist: #{inspect(key)}

          GBrain.Machines.@tenant_env_allowlist is the contract for which env vars
          the mothership stamps on a tenant machine. Anything not listed is rejected
          to keep real provider keys, Fly tokens, etc. out of tenant containers.

          If this key is legitimate: add it to @tenant_env_allowlist in
          lib/gbrain/machines.ex (security review event).
          """
        end

      other ->
        raise ArgumentError,
              "tenant env entries must be {String.t(), String.t()}; got #{inspect(other)}"
    end)

    :ok
  end

  @doc """
  Return the canonical allow-list. Public so contract tests can assert
  the set hasn't drifted (and so docs can render it).
  """
  @spec tenant_env_allowlist() :: MapSet.t(String.t())
  def tenant_env_allowlist, do: @tenant_env_allowlist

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
  Adapter opts for talking to a specific machine. On Fly the only
  per-call opt is the machine's app name (`gbrain-app-<id>`) — every
  API call needs it. On Docker there are no per-call opts.

  Single source of truth for "how do I reach this machine" — used
  by `Machines.http_*` (L2 HTTP probes, MCP, OAuth) and the L1
  adapter probe (`Machines.machine_health/1`).
  """
  @spec adapter_opts_for(Machine.t()) :: keyword()
  def adapter_opts_for(%Machine{adapter: :fly, id: id}) when is_integer(id),
    do: [app_name: GBrain.Infra.Adapters.Fly.Safety.app_name!(id)]

  def adapter_opts_for(%Machine{adapter: :docker}), do: []

  # adapter: nil only safely returns [] when the configured adapter
  # doesn't care about per-machine opts. For Fly that's a silent
  # misroute (every call would land on a random tenant) so we
  # fail-closed instead.
  def adapter_opts_for(%Machine{adapter: nil} = m) do
    if MachineAdapter.adapter() == GBrain.Infra.Adapters.Fly do
      raise """
      adapter_opts_for/1 called on machine ##{m.id || "?"} with adapter: nil
      while the active adapter is Fly. The row was constructed in memory and
      never persisted, or the caller bypassed Machines.create/1. Fly opts
      would silently fall through to [] and every call would land on a
      random tenant. Fix the caller.
      """
    else
      []
    end
  end

  @spec create(map()) :: {:ok, Machine.t()} | {:error, Ecto.Changeset.t()}
  def create(attrs) do
    attrs
    |> Machine.create_changeset()
    |> Repo.insert()
  end

  @doc """
  The machine a harness currently points at, or nil. If the passed
  struct has `machine_id: nil` we refetch from the DB before giving
  up — callers often hold the pre-provision struct and we don't want
  every lookup to silently return nil for stale references.
  """
  @spec current_machine_for(Harness.t()) :: Machine.t() | nil
  def current_machine_for(%Harness{machine_id: id}) when is_integer(id), do: Repo.get(Machine, id)

  def current_machine_for(%Harness{id: id}) do
    case Repo.get(Harness, id) do
      %Harness{machine_id: m_id} when is_integer(m_id) -> Repo.get(Machine, m_id)
      _ -> nil
    end
  end

  @doc """
  Run a shell command inside a machine's container. Operator escape
  hatch and the single entry point cycle-bound submodules (pairing,
  log streamer, lifecycle) use to talk to a harness's container. Lives
  here, not on `Harnesses`, so callers can reach it without forming a
  back-edge into that context.

  ## Identity (`:as` opt)

  Brains running the v2 substrate (issue #263) have three users —
  `:platform` (mothership identity), `:tenant` (customer/agent), and
  `:root` (rare, kernel-y ops). Default is `:platform` on v2 brains
  and `:gbrain` on legacy v1 brains; pass an explicit `as:` opt to
  override (e.g. `as: :tenant` to write into customer-owned state from
  a debug context).

  Detection: `runtime_layout/1` reads `/etc/gbrain-runtime-layout`
  from inside the brain (cached on the `machines` row after first
  read). The brain self-declares its substrate; the mothership doesn't
  guess from `image_ref`.
  """
  @spec exec(Machine.t(), [String.t()], keyword()) ::
          {:ok, String.t()} | {:error, term()}
  def exec(machine, cmd, opts \\ [])

  def exec(%Machine{external_id: nil}, _cmd, _opts), do: {:error, :no_external_id}

  def exec(%Machine{external_id: external_id} = machine, cmd, opts)
      when is_binary(external_id) and is_list(cmd) and is_list(opts) do
    adapter = MachineAdapter.adapter()

    as = Keyword.get(opts, :as) || default_exec_identity(machine)
    adapter_opts = Keyword.put(adapter_opts_for(machine), :as, as)

    adapter.exec(external_id, cmd, adapter_opts)
  end

  @doc """
  Which runtime layout this machine is on. `:v2` is the three-user
  substrate (issue #263 — platform/tenant/root + /data/{platform,tenant}).
  `:v1` is the legacy single-user (gbrain + /data/.{gbrain,openclaw}).

  Source of truth: the brain itself. Every runtime image writes
  `/etc/gbrain-runtime-layout` containing literal "v1" or "v2" at build
  time (see the Dockerfile). The mothership reads that file once via a
  no-identity-wrap exec, caches the answer on the `machines` row, and
  returns the cached value on subsequent calls.

  This replaces the earlier regex-on-`image_ref` heuristic, which
  silently misrouted every brain whose `image_ref` didn't match a
  hardcoded pattern (the staging registry never did).

  Returns `:v1` as the conservative fallback when the brain isn't
  reachable yet — v1's exec wrap is more permissive (no platform/tenant
  split) so a misroute fails noisily rather than corrupting v2 state.
  """
  @spec runtime_layout(Machine.t()) :: :v1 | :v2
  def runtime_layout(%Machine{runtime_layout: "v2"}), do: :v2
  def runtime_layout(%Machine{runtime_layout: "v1"}), do: :v1

  def runtime_layout(%Machine{external_id: nil}), do: :v1

  def runtime_layout(%Machine{} = machine) do
    case discover_runtime_layout(machine) do
      {:ok, layout} ->
        _ = cache_runtime_layout(machine, layout)
        layout

      {:error, _} ->
        :v1
    end
  end

  # Discovery exec: read /etc/gbrain-runtime-layout from inside the
  # brain. Runs WITHOUT identity wrap — the file is image-baked and
  # root-readable, so no setuid is needed. Going through the adapter
  # directly bypasses default_exec_identity (which would call
  # runtime_layout, creating a cycle).
  defp discover_runtime_layout(%Machine{external_id: external_id} = machine) do
    adapter = MachineAdapter.adapter()
    adapter_opts = Keyword.put(adapter_opts_for(machine), :as, :root)

    case adapter.exec(external_id, ["cat", "/etc/gbrain-runtime-layout"], adapter_opts) do
      {:ok, body} ->
        case body |> to_string() |> String.trim() do
          "v2" -> {:ok, :v2}
          "v1" -> {:ok, :v1}
          other -> {:error, {:unknown_layout, other}}
        end

      {:error, _} = err ->
        err
    end
  end

  defp cache_runtime_layout(%Machine{} = machine, layout) when layout in [:v1, :v2] do
    machine
    |> Ecto.Changeset.change(runtime_layout: Atom.to_string(layout))
    |> Repo.update()
  end

  # Default identity for `exec/3`. v2 brains run under `:platform`
  # (the mothership identity); legacy v1 brains have only the single
  # `:gbrain` user. Callers that want customer-state ops pass
  # `as: :tenant` explicitly.
  defp default_exec_identity(%Machine{} = machine) do
    case runtime_layout(machine) do
      :v2 -> :platform
      :v1 -> :gbrain
    end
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
  Reconcile the stored `external_id` with whichever machine Fly
  currently has attached to this machine's volume. The volume → machine
  mapping is 1:1 by Fly contract, so it's the authoritative source
  when the stored FK has drifted — e.g. operator destroy+create,
  Fly-side hardware migration, region failover.

  Returns one of:
    * `{:ok, :no_change}` — stored FK already matches reality.
    * `{:ok, {:relinked, old_id, new_id, machine}}` — FK was stale,
      now updated to `new_id`.
    * `{:ok, :orphan}` — volume exists but no machine attached.
      User-visible "no machine" is the truthful state; reprovision
      is the next step. FK left alone.
    * `{:error, :not_supported_in_dev}` — Docker adapter doesn't rotate
      container ids the way Fly does; no reconciliation needed.
    * `{:error, :no_fly_detail}` — machine has no `fly_detail` row.
      Shouldn't happen for a provisioned Fly machine; surface
      explicitly rather than crash.
    * `{:error, reason}` — Fly API error.

  Deliberately a no-op for in-flight provisioning / destruction.
  Reconciling during a reprovision step would race the provisioner's
  own `store_external_id` call.
  """
  @spec relink(Machine.t()) ::
          {:ok, :no_change | :orphan | {:relinked, String.t(), String.t(), Machine.t()}}
          | {:error, term()}
  def relink(%Machine{adapter: :docker}), do: {:error, :not_supported_in_dev}

  def relink(%Machine{status: status}) when status in [:provisioning, :destroying, :destroyed],
    do: {:error, {:wrong_lifecycle_state, status}}

  def relink(%Machine{adapter: :fly} = machine) do
    machine = Repo.preload(machine, :fly_detail)

    with %FlyDetail{volume_id: vol} when is_binary(vol) <- machine.fly_detail,
         adapter = MachineAdapter.adapter(),
         {:ok, attached} <- adapter.find_machine_for_volume(vol, adapter_opts_for(machine)) do
      reconcile_external_id(machine, attached)
    else
      nil -> {:error, :no_fly_detail}
      %FlyDetail{volume_id: nil} -> {:error, :no_volume_id}
      {:error, _} = err -> err
    end
  end

  defp reconcile_external_id(_machine, :orphan), do: {:ok, :orphan}

  defp reconcile_external_id(%Machine{external_id: id}, id), do: {:ok, :no_change}

  defp reconcile_external_id(%Machine{external_id: old_id} = machine, new_id)
       when is_binary(new_id) do
    case store_external_id(machine, new_id) do
      {:ok, updated} -> {:ok, {:relinked, old_id, new_id, updated}}
      {:error, _} = err -> err
    end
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

  @doc """
  Stamp the resource-spec cache (fly_size, memory_mb, volume_gb) onto
  the machine row. Called from the provision flow alongside
  `store_image_ref/2` so the row records what we actually launched
  the container/VM with. The entitlement holds the source of truth;
  this cache lets `Fleet.Drift` detect divergence via a SQL diff
  without round-tripping to Fly's API per brain. See
  docs/plans/decouple-brain-config-from-plans.md.

  Accepts a partial spec — only the fields present in the map are
  written. Missing fields aren't cleared. Pass nil values explicitly
  if you want to wipe a cell.
  """
  @spec store_resource_spec(Machine.t(), map()) ::
          {:ok, Machine.t()} | {:error, Ecto.Changeset.t()}
  def store_resource_spec(%Machine{} = machine, spec) when is_map(spec) do
    attrs =
      spec
      |> Map.take([:fly_size, :memory_mb, :volume_gb, :size])
      # `size:` is the historical keyword in `Machines.provision_spec`;
      # accept either shape and normalize. Caller code may keep using
      # `:size` for backwards-compat with the existing facade.
      |> case do
        %{size: size} = m -> m |> Map.delete(:size) |> Map.put(:fly_size, size)
        m -> m
      end

    machine
    |> Machine.resource_spec_changeset(attrs)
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
  Resolve a Harness to its Machine if-and-only-if the machine has an
  `endpoint_url` set (i.e., the runtime is reachable). Used by the
  gateway-protocol layer (OpenClaw) so it doesn't have to go through
  the Harnesses context just to look up a machine.
  """
  @spec endpoint(Harness.t()) ::
          {:ok, Machine.t()} | {:error, :no_machine | :no_endpoint_url}
  def endpoint(owner) do
    case current_machine_for(owner) do
      nil -> {:error, :no_machine}
      %Machine{endpoint_url: nil} -> {:error, :no_endpoint_url}
      %Machine{} = machine -> {:ok, machine}
    end
  end

  @doc """
  Resolve `(machine, internal_port)` to a reachable `%{host:, port:}`
  via the configured adapter. The single network primitive on the
  compute facade — callers pass whichever internal port their workload
  listens on (gateway, plugin, future sidecar) and the adapter does
  its own mapping (Fly: app-wide flycast; Docker: hash-derived host
  port). Knowledge of which port hosts which workload stays with that
  workload's module, not in this facade.
  """
  @spec endpoint(Machine.t(), pos_integer()) ::
          {:ok, %{host: String.t(), port: integer()}} | {:error, term()}
  def endpoint(%Machine{} = machine, internal_port) when is_integer(internal_port) do
    adapter = MachineAdapter.adapter()
    adapter.endpoint(adapter_name(machine), adapter_opts_for(machine), internal_port)
  end

  @doc """
  Every Fly machine with a resolved volume id, in id order. Used by
  the fleet-wide snapshot enabler (`Fleet.Snapshots`) to walk every
  live tenant volume in one DB pass and apply a uniform retention
  policy via `update_volume/2`.

  Filters down to machines that are still alive on the platform —
  `:running`, `:degraded`, `:upgrading`, `:stopped`. Skips
  `:destroying` / `:destroyed` (their volumes are gone or about to
  be) and `:provisioning` / `:pending` (no fly_detail yet, no
  volume to touch). Docker machines are excluded by the
  `fly_detail` join; the Docker adapter has no snapshot concept.
  """
  @spec list_with_volumes() :: [Machine.t()]
  def list_with_volumes do
    statuses = [:running, :degraded, :upgrading, :stopped]

    from(m in Machine,
      join: d in FlyDetail,
      on: d.machine_id == m.id,
      where: m.adapter == :fly and m.status in ^statuses and not is_nil(d.volume_id),
      order_by: [asc: m.id],
      preload: [fly_detail: d]
    )
    |> Repo.all()
  end

  @doc """
  List every machine that should be probed by `HealthMonitor`. Joins
  to Harness so the monitor can dispatch the L2 probe. Returns
  `[{:harness, harness, machine}]`. Machines that no harness points
  at are skipped (we'd have nothing to probe with on the L2 side).
  """
  @spec list_runnable() :: [{:harness, Harness.t(), Machine.t()}]
  def list_runnable do
    runnable_statuses = [:running, :degraded, :upgrading]

    from(m in Machine,
      join: h in Harness,
      on: h.machine_id == m.id,
      where: m.status in ^runnable_statuses and not is_nil(m.external_id),
      select: {h, m}
    )
    |> Repo.all()
    |> Enum.map(fn {h, m} -> {:harness, h, m} end)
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

  # ── HTTP facade ─────────────────────────────────────────────────
  #
  # The four functions below are the *only* way application contexts
  # (`Harnesses`, …) talk HTTP to a tenant runtime.
  # Applications never construct URLs, never see flycast hostnames,
  # never thread `connect_options` or instance-routing headers. They
  # call `Machines.http_get(machine, port, path)` and get back a
  # `Req.Response`.
  #
  # Under the hood: the adapter's `endpoint(name, opts, port)`
  # resolves `(machine, internal_port) → {host, port}`; we layer on
  # dual-stack DNS (`connect_options`) and any per-call routing
  # headers the adapter requires. Identical caller code on Docker dev
  # and Fly staging.

  @doc "HTTP GET against a tenant runtime. See module docs."
  @spec http_get(Machine.t(), pos_integer(), String.t(), keyword()) ::
          {:ok, Req.Response.t()} | {:error, term()}
  def http_get(%Machine{} = machine, port, path, opts \\ [])
      when is_integer(port) and is_binary(path) do
    with {:ok, base, req_opts} <- adapter_request_opts(machine, port) do
      Req.get(merge_req_opts([url: base <> path], req_opts, opts))
    end
  end

  @doc "HTTP POST against a tenant runtime. See module docs."
  @spec http_post(Machine.t(), pos_integer(), String.t(), keyword()) ::
          {:ok, Req.Response.t()} | {:error, term()}
  def http_post(%Machine{} = machine, port, path, opts \\ [])
      when is_integer(port) and is_binary(path) do
    with {:ok, base, req_opts} <- adapter_request_opts(machine, port) do
      Req.post(merge_req_opts([url: base <> path], req_opts, opts))
    end
  end

  @doc """
  Arbitrary-method HTTP request against a tenant runtime. Caller
  supplies `:method` and `:path` in `opts`. Use the verb-specific
  helpers (`http_get/4`, `http_post/4`) by default; reach for this
  when the method varies at runtime.
  """
  @spec http_request(Machine.t(), pos_integer(), keyword()) ::
          {:ok, Req.Response.t()} | {:error, term()}
  def http_request(%Machine{} = machine, port, opts) when is_integer(port) do
    path = Keyword.get(opts, :path, "/")
    remaining = Keyword.delete(opts, :path)

    with {:ok, base, req_opts} <- adapter_request_opts(machine, port) do
      Req.request(merge_req_opts([url: base <> path], req_opts, remaining))
    end
  end

  @doc """
  Stream chunks of a tenant-runtime HTTP response through a callback.
  Defaults to `GET` (the SSE-upstream pattern). `chunk_fn` is invoked
  for every raw byte chunk; flow control is the caller's job. Returns
  `:ok` on a clean read, `{:error, reason}` on transport failure.
  """
  @spec http_stream(Machine.t(), pos_integer(), String.t(), keyword(), (binary() -> any())) ::
          :ok | {:error, term()}
  def http_stream(%Machine{} = machine, port, path, opts, chunk_fn)
      when is_integer(port) and is_binary(path) and is_function(chunk_fn, 1) do
    into = fn {:data, chunk}, acc ->
      chunk_fn.(chunk)
      {:cont, acc}
    end

    request_opts =
      Keyword.merge([method: :get, receive_timeout: :infinity, decode_body: false], opts)

    with {:ok, base, req_opts} <- adapter_request_opts(machine, port) do
      case Req.request(merge_req_opts([url: base <> path, into: into], req_opts, request_opts)) do
        {:ok, _resp} -> :ok
        {:error, reason} -> {:error, reason}
      end
    end
  end

  # Build the base URL + per-call Req opts (connect_options) for
  # talking to a specific machine on a specific internal port. With
  # one Fly app per machine, the app-wide flycast IP routes directly
  # to the machine — no per-instance routing header is needed.
  defp adapter_request_opts(%Machine{} = machine, port) do
    adapter = MachineAdapter.adapter()
    name = adapter_name(machine)
    tenant_opts = adapter_opts_for(machine)

    with {:ok, %{host: host, port: resolved_port}} <- adapter.endpoint(name, tenant_opts, port) do
      base = "http://#{host}:#{resolved_port}"
      opts = [connect_options: tenant_connect_options(base)]
      {:ok, base, opts}
    end
  end

  # Caller's per-call opts win on duplicate keys, but :headers gets
  # concatenated (so adapter-supplied routing headers + caller's
  # auth/content-type headers both make it onto the wire).
  defp merge_req_opts(seed, adapter_opts, caller_opts) do
    base = Keyword.merge(seed, adapter_opts)

    Enum.reduce(caller_opts, base, fn
      {:headers, extra}, acc ->
        Keyword.update(acc, :headers, extra, &(&1 ++ extra))

      {k, v}, acc ->
        Keyword.put(acc, k, v)
    end)
  end

  # Dual-stack `connect_options` — Fly's `.flycast` hostnames are
  # AAAA-only (IPv6); Erlang's `:gen_tcp.connect/3` defaults to
  # IPv4 and gets `:nxdomain`. We detect AAAA per call against the
  # OS resolver and force `inet6: true` when present. Literal IPv6
  # hosts (`[fdaa:…]`) parse-as-address and short-circuit the lookup.
  defp tenant_connect_options(url) when is_binary(url),
    do: tenant_connect_options(URI.parse(url))

  defp tenant_connect_options(%URI{host: host}) when is_binary(host) and host != "" do
    if host_has_aaaa?(host) do
      [transport_opts: [inet6: true]]
    else
      []
    end
  end

  defp tenant_connect_options(_), do: []

  defp host_has_aaaa?(host) do
    case :inet.parse_address(String.to_charlist(host)) do
      {:ok, addr} when tuple_size(addr) == 8 -> true
      {:ok, _ipv4} -> false
      _ -> aaaa_lookup?(host)
    end
  end

  defp aaaa_lookup?(host) do
    case :inet.gethostbyname(String.to_charlist(host), :inet6) do
      {:ok, _hostent} -> true
      _ -> false
    end
  end

  # ── Lifecycle facade ────────────────────────────────────────────
  #
  # Thin wrappers around the adapter's lifecycle callbacks. The point
  # is the same as the HTTP facade: application code never imports
  # `MachineAdapter`, never threads `per_call_opts`. It says
  # `Machines.start(machine)` and lets `Machines` figure out the rest.
  #
  # `Machines.provision/1` is the larger of the bunch — it builds a
  # fresh machine row, calls the adapter to create the underlying
  # volume + container, stamps the response back on the row.
  # `Harnesses.provision/1` will reduce to `Machines.provision(spec)`
  # in Phase 3 of the facade refactor.

  @typedoc """
  Platform-agnostic spec for `provision/1`. The adapter is free to
  ignore fields it doesn't need (Docker ignores `:size`, etc.).
  """
  @type provision_spec :: %{
          required(:image) => String.t(),
          required(:size) => String.t(),
          required(:memory_mb) => pos_integer(),
          required(:volume_gb) => pos_integer(),
          required(:env) => keyword(),
          required(:health_check_path) => String.t(),
          optional(:labels) => keyword()
        }

  @doc """
  Provision an existing machine row — adapter creates the volume +
  container + (on Fly) the per-tenant app. Returns the updated row
  with `external_id`, `image_ref`, and `endpoint_url` stamped.

  Status transitions (`:provisioning`, `:running`, `:degraded` on
  failure) are the caller's responsibility — application contexts run
  them through their `Lifecycle` module so the transition carries an
  audit `source` and `reason`. This function only deals with the
  adapter dance + persisting the machine's stamped fields.

  Spec is platform-agnostic; the adapter maps it onto its own
  primitives.
  """
  @spec provision(Machine.t(), provision_spec()) :: {:ok, Machine.t()} | {:error, term()}
  def provision(%Machine{} = machine, spec) when is_map(spec) do
    :ok = validate_tenant_env!(spec.env)
    adapter = MachineAdapter.adapter()
    tenant_opts = adapter_opts_for(machine)
    labels = Map.get(spec, :labels, [])

    case adapter.create_volume(
           adapter_name(machine),
           [labels: labels, size_gb: spec.volume_gb] ++ tenant_opts
         ) do
      {:ok, %{id: volume_id}} ->
        provision_machine_with_volume(machine, spec, adapter, tenant_opts, labels, volume_id)

      {:error, reason} = err ->
        require Logger
        Logger.error("[machines] provision (create_volume) failed: #{inspect(reason)}")
        err
    end
  end

  # Volume is created — now create the machine + stamp fields. If
  # `create_machine` fails we MUST clean up the orphaned volume, or
  # Phase-4 staging accumulates dangling Fly volumes that nothing in
  # the DB points at (and provisioning a fresh machine with the same
  # name fails because Fly thinks the volume is in use).
  defp provision_machine_with_volume(machine, spec, adapter, tenant_opts, labels, volume_id) do
    with {:ok, %{id: external_id, endpoint: endpoint} = create_result} <-
           adapter.create_machine(
             adapter_name(machine),
             [
               image: spec.image,
               size: spec.size,
               memory_mb: spec.memory_mb,
               env: spec.env,
               volume_id: volume_id,
               health_check_path: spec.health_check_path,
               labels: labels
             ] ++ tenant_opts
           ),
         {:ok, machine} <- store_external_id(machine, external_id),
         {:ok, machine} <- store_image_ref(machine, resolved_image_ref(create_result, spec)),
         {:ok, machine} <- store_resource_spec(machine, spec),
         {:ok, machine} <- store_endpoint_url(machine, endpoint),
         :ok <- refresh_fly_detail(machine, external_id, volume_id, endpoint) do
      {:ok, machine}
    else
      {:error, reason} = err ->
        require Logger
        Logger.error("[machines] provision (post-volume) failed: #{inspect(reason)}")

        case adapter.destroy_volume(volume_id, tenant_opts) do
          :ok ->
            Logger.warning("[machines] rolled back orphan volume #{volume_id}")

          {:error, cleanup_err} ->
            Logger.error(
              "[machines] failed to roll back volume #{volume_id}: #{inspect(cleanup_err)}"
            )
        end

        err

      other ->
        other
    end
  end

  @doc """
  Recreate a machine's container against the same volume. The volume
  is preserved (so the app's persistent state survives); the container
  is destroyed and re-created with the supplied `spec`. Returns the
  updated `%Machine{}` row with refreshed `external_id`, `image_ref`,
  and `endpoint_url`.

  Used by the runtime-upgrade path (`Harnesses.recreate_machine/1`)
  and the fleet recovery ladder's `:recreate_machine` action.
  """
  @spec recreate(Machine.t(), provision_spec()) :: {:ok, Machine.t()} | {:error, term()}
  def recreate(%Machine{} = machine, spec) when is_map(spec) do
    :ok = validate_tenant_env!(spec.env)
    machine = Repo.preload(machine, :fly_detail)
    adapter = MachineAdapter.adapter()
    tenant_opts = adapter_opts_for(machine)
    {existing_external_id, volume_id} = destroy_targets(machine)
    labels = Map.get(spec, :labels, [])

    with :ok <- maybe_destroy_machine(adapter, existing_external_id, tenant_opts),
         {:ok, %{id: new_external_id, endpoint: endpoint} = create_result} <-
           adapter.create_machine(
             adapter_name(machine),
             [
               image: spec.image,
               size: spec.size,
               memory_mb: spec.memory_mb,
               env: spec.env,
               volume_id: volume_id,
               health_check_path: spec.health_check_path,
               labels: labels
             ] ++ tenant_opts
           ),
         {:ok, machine} <- store_external_id(machine, new_external_id),
         {:ok, machine} <- store_image_ref(machine, resolved_image_ref(create_result, spec)),
         {:ok, machine} <- store_resource_spec(machine, spec),
         {:ok, machine} <- clear_runtime_layout(machine),
         {:ok, machine} <- store_endpoint_url(machine, endpoint),
         :ok <- refresh_fly_detail(machine, new_external_id, volume_id, endpoint) do
      {:ok, machine}
    end
  end

  # The cached `runtime_layout` is for the OLD image. Clear it so the
  # next exec rediscovers the layout from the freshly-booted container.
  # Without this, a v1→v2 image swap would silently keep wrapping exec
  # as the legacy gbrain user.
  defp clear_runtime_layout(%Machine{} = machine) do
    machine
    |> Ecto.Changeset.change(runtime_layout: nil)
    |> Repo.update()
  end

  # Prefer the adapter-resolved `image_ref` from the create response —
  # on Fly that's the requested image suffixed with the digest Fly
  # actually pulled (`…:latest@sha256:abc…`), which is the
  # content-addressed identity drift detection compares against.
  # Falls back to the requested image string when the adapter doesn't
  # surface one (older adapter contract, or platform race where Fly
  # returned the create response before resolving the digest — the
  # next inspect_machine call backfills).
  defp resolved_image_ref(%{image_ref: ref}, _spec) when is_binary(ref), do: ref
  defp resolved_image_ref(_create_result, spec), do: spec.image

  defp refresh_fly_detail(%Machine{adapter: :fly, id: machine_id}, fly_machine_id, volume_id, %{
         host: host
       }) do
    case upsert_fly_detail(%{
           machine_id: machine_id,
           app_name: GBrain.Infra.Adapters.Fly.Safety.app_name!(machine_id),
           fly_machine_id: fly_machine_id,
           volume_id: volume_id,
           private_host: host
         }) do
      {:ok, _} -> :ok
      {:error, changeset} -> {:error, changeset}
    end
  end

  defp refresh_fly_detail(_, _, _, _), do: :ok

  @doc """
  Destroy a machine + its volume via the adapter and delete the row.
  Idempotent — no-op when the machine has never been provisioned.

  Per-adapter quirks:
    * On Fly, the volume_id lives in `machine_fly_details.volume_id`
      and is distinct from the machine's external_id (the Fly machine
      id). Both get destroyed via separate API calls.
    * On Docker, the same name (`gbrain-machine-<id>`) names the
      container and the volume; the external_id IS the volume id.
  """
  @spec destroy(Machine.t()) :: :ok | {:error, term()}
  def destroy(%Machine{external_id: nil}), do: :ok

  def destroy(%Machine{} = machine) do
    machine = Repo.preload(machine, :fly_detail)
    adapter = MachineAdapter.adapter()
    tenant_opts = adapter_opts_for(machine)
    {external_id, volume_id} = destroy_targets(machine)

    # Order: machine instance → volume → (Fly only) the per-tenant
    # app. `destroy_machine` is volume-preserving by contract so
    # `recreate/2` can reuse it; terminal teardown therefore needs
    # the explicit volume + app calls on top.
    with :ok <- maybe_destroy_machine(adapter, external_id, tenant_opts),
         :ok <- maybe_destroy_volume(adapter, volume_id, tenant_opts),
         :ok <- maybe_destroy_app(adapter, tenant_opts),
         {:ok, _} <- Repo.delete(machine) do
      :ok
    end
  end

  defp maybe_destroy_app(adapter, opts) do
    if function_exported?(adapter, :destroy_app, 1) do
      adapter.destroy_app(opts)
    else
      :ok
    end
  end

  defp destroy_targets(%Machine{adapter: :fly, fly_detail: %FlyDetail{} = detail}),
    do: {detail.fly_machine_id, detail.volume_id}

  defp destroy_targets(%Machine{adapter: :docker, external_id: ext})
       when is_binary(ext) and ext != "",
       do: {ext, ext}

  defp destroy_targets(_), do: {nil, nil}

  defp maybe_destroy_machine(_adapter, nil, _opts), do: :ok
  defp maybe_destroy_machine(adapter, id, opts), do: adapter.destroy_machine(id, opts)

  @doc "Start a stopped machine via the adapter."
  @spec start(Machine.t()) :: :ok | {:error, term()}
  def start(%Machine{external_id: id} = machine) when is_binary(id) do
    adapter = MachineAdapter.adapter()
    adapter.start_machine(id, adapter_opts_for(machine))
  end

  @doc "Stop a running machine via the adapter."
  @spec stop(Machine.t()) :: :ok | {:error, term()}
  def stop(%Machine{external_id: id} = machine) when is_binary(id) do
    adapter = MachineAdapter.adapter()
    adapter.stop_machine(id, adapter_opts_for(machine))
  end

  @doc "Restart a machine via the adapter."
  @spec restart(Machine.t()) :: :ok | {:error, term()}
  def restart(%Machine{external_id: id} = machine) when is_binary(id) do
    adapter = MachineAdapter.adapter()
    adapter.restart_machine(id, adapter_opts_for(machine))
  end

  @doc """
  Default daily-snapshot retention window (days) for new tenant
  volumes. Reads from the active adapter so the runbook value, the
  call-site default in `provision/2`, and the fleet-wide back-fill
  are guaranteed to use the same number. Adapters that have no
  snapshot concept (Docker dev) return `nil`.
  """
  @spec default_snapshot_retention_days() :: pos_integer() | nil
  def default_snapshot_retention_days do
    MachineAdapter.adapter().default_snapshot_retention_days()
  end

  @doc """
  Update a tenant volume's platform-level snapshot policy. Drives
  `MachineAdapter.update_volume/2` for the machine's adapter; the
  fleet-wide enabler (`Fleet.Snapshots`) calls this per row.

  `opts` are forwarded verbatim to the adapter. The interesting
  knob today is `:snapshot_retention` (integer days).

  Returns the adapter's `volume_state` map (`%{id, retention_days}`)
  so callers can render what actually landed without a follow-up
  read. Idempotent — calling twice with the same retention is a
  no-op on the platform side.

  Resolves the volume id from `machine.fly_detail.volume_id`. Docker
  dev machines have no `fly_detail` row; the Docker adapter's
  `update_volume/2` is a no-op and the facade reflects that by
  returning `{:ok, %{retention_days: nil}}` keyed off
  `machine.external_id` (the container id doubles as its volume
  name in dev — see `Adapters.Docker.create_volume/2`).
  """
  @spec update_volume(Machine.t(), keyword()) ::
          {:ok, MachineAdapter.volume_state()} | {:error, term()}
  def update_volume(%Machine{} = machine, opts \\ []) when is_list(opts) do
    adapter = MachineAdapter.adapter()

    case volume_id_for(machine) do
      {:ok, volume_id} ->
        adapter.update_volume(volume_id, opts ++ adapter_opts_for(machine))

      {:error, _} = err ->
        err
    end
  end

  # Resolve the adapter-side volume identifier for a machine. On Fly
  # it lives in the `machine_fly_details` row (refetched if not
  # preloaded). On Docker the container name is the volume name.
  defp volume_id_for(%Machine{adapter: :fly} = machine) do
    machine = Repo.preload(machine, :fly_detail)

    case machine.fly_detail do
      %FlyDetail{volume_id: vol} when is_binary(vol) -> {:ok, vol}
      %FlyDetail{volume_id: nil} -> {:error, :no_volume_id}
      nil -> {:error, :no_fly_detail}
    end
  end

  defp volume_id_for(%Machine{adapter: :docker, external_id: id})
       when is_binary(id) and id != "",
       do: {:ok, id}

  defp volume_id_for(%Machine{adapter: :docker}), do: {:error, :no_external_id}
  defp volume_id_for(%Machine{adapter: nil}), do: {:error, :no_adapter}

  @doc """
  Read the adapter's lifecycle status for a machine
  (`:started | :stopped | :failed | :missing`). Wraps the existing
  `adapter.get_status/2` so callers don't import the adapter.
  """
  @spec get_status(Machine.t()) :: {:ok, atom()} | {:error, term()}
  def get_status(%Machine{external_id: nil}), do: {:ok, :missing}

  def get_status(%Machine{external_id: id} = machine) when is_binary(id) do
    adapter = MachineAdapter.adapter()
    adapter.get_status(id, adapter_opts_for(machine))
  end

  @doc """
  Read the platform's own healthcheck verdict (L1) for a machine.
  Wraps the existing `adapter.machine_health/2`.
  """
  @spec machine_health(Machine.t()) :: {:ok, atom()} | {:error, term()}
  def machine_health(%Machine{external_id: nil}), do: {:ok, :unknown}

  def machine_health(%Machine{external_id: id} = machine) when is_binary(id) do
    adapter = MachineAdapter.adapter()
    adapter.machine_health(id, adapter_opts_for(machine))
  end

  @typedoc """
  Compute-layer snapshot of a machine — what `snapshot/1` returns and
  what `Harnesses.classify_compute_health/2` consumes. Mirrors
  `GBrain.Infra.MachineAdapter.machine_snapshot/0`.
  """
  @type machine_snapshot :: %{
          required(:state) => :started | :stopped | :failed | :missing,
          required(:restart_count) => non_neg_integer(),
          required(:events) => [map()],
          optional(:image_ref) => String.t() | nil,
          optional(:exit_code) => integer() | nil,
          optional(:oom_killed) => boolean()
        }

  @typedoc "Cross-fleet drift report — mirrors MachineAdapter.drift/0."
  @type drift :: %{
          orphans: [String.t()],
          missing: [%{name: String.t(), machine_id: integer() | nil}],
          unknown: [String.t()]
        }

  @doc """
  Operator-grade compute-layer snapshot for a machine — restart count,
  recent state-change events, exit code, image ref. Wraps the existing
  `adapter.inspect_machine/2`. Used by `Harnesses.compute_health/2` to
  diagnose crash-loops and stopped machines in the UI.
  """
  @spec snapshot(Machine.t()) :: {:ok, machine_snapshot()} | {:error, term()}
  def snapshot(%Machine{external_id: nil}), do: {:error, :no_external_id}

  def snapshot(%Machine{external_id: id} = machine) when is_binary(id) do
    adapter = MachineAdapter.adapter()
    adapter.inspect_machine(id, adapter_opts_for(machine))
  end

  @doc """
  Read the content-addressed image string a machine is *actually*
  running, by asking the platform what it pulled — the platform's
  resolved digest, composed with the requested image into the form
  `<image>@<digest>` (or just `<image>` if no digest has been resolved
  yet, or just `<digest>` if the image string is missing).

  This is the canonical "what's running" string the backfill task
  stamps onto `machine.image_ref` and the drift detector compares
  against `entitlement.docker_image`. Wraps `adapter.inspect_machine/2`
  and the Fly adapter's composer so callers stay above the Infra
  boundary.

  Returns `{:ok, nil}` when the adapter has no snapshot (e.g.
  destroyed machine), `{:error, reason}` on transport failure.
  """
  @spec resolve_image_ref(Machine.t()) :: {:ok, String.t() | nil} | {:error, term()}
  def resolve_image_ref(%Machine{external_id: nil}), do: {:ok, nil}

  def resolve_image_ref(%Machine{external_id: id} = machine) when is_binary(id) do
    adapter = MachineAdapter.adapter()

    case adapter.inspect_machine(id, adapter_opts_for(machine)) do
      {:ok, snapshot} when is_map(snapshot) ->
        requested = Map.get(snapshot, :image_ref)
        digest = Map.get(snapshot, :image_digest)
        {:ok, compose_image_ref(adapter, requested, digest)}

      {:error, _} = err ->
        err
    end
  end

  # The canonical content-addressed image string the rest of the
  # system reads. Format: `<image>@<digest>` when both are present.
  # Idempotent — composing on a string that already carries the
  # digest is a no-op. Centralized here so the Fly adapter's
  # create-machine path and the backfill task agree on the shape
  # without each importing the other's composer.
  defp compose_image_ref(_adapter, nil, nil), do: nil
  defp compose_image_ref(_adapter, requested, nil), do: requested
  defp compose_image_ref(_adapter, nil, digest), do: digest

  defp compose_image_ref(_adapter, requested, digest)
       when is_binary(requested) and is_binary(digest) do
    if String.contains?(requested, "@" <> digest),
      do: requested,
      else: "#{requested}@#{digest}"
  end

  @doc """
  Compare live provider state against the machines DB and return a list
  of drift findings. Wraps the existing `adapter.audit_drift/1`.
  Returns `{:ok, :not_applicable}` for adapters with no provider-side
  inventory (Docker).
  """
  @spec audit_drift() :: {:ok, :not_applicable | drift()} | {:error, term()}
  def audit_drift do
    known_machine_ids =
      Machine
      |> Ecto.Query.select([m], m.id)
      |> Repo.all()

    MachineAdapter.adapter().audit_drift(known_machine_ids)
  end

  @doc """
  Destroy every orphan resource the active adapter knows about — a
  provider-side resource (Fly app, Docker container) that no `machines`
  row points at. Each orphan is identified by its adapter-side name
  (`gbrain-app-<id>` on Fly, `gbrain-machine-<id>` on Docker).

  Returns `{:ok, [{name, :ok | {:error, reason}}, …]}` so the caller
  (wipe task, future janitor) can render a per-row outcome. Idempotent.
  """
  @spec reconcile_orphans() ::
          {:ok, [{String.t(), :ok | {:error, term()}}]} | {:error, term()}
  def reconcile_orphans do
    case audit_drift() do
      {:ok, %{orphans: orphans}} -> {:ok, Enum.map(orphans, &destroy_orphan/1)}
      {:ok, :not_applicable} -> {:ok, []}
      err -> err
    end
  end

  defp destroy_orphan(name) when is_binary(name) do
    adapter = MachineAdapter.adapter()
    # Fly orphan = an app name (gbrain-app-<id>); destroy_app cascades
    # the machine + volume. Docker orphan = a container name
    # (gbrain-machine-<id>); destroy_machine + destroy_volume cover it
    # because Docker uses the same name for both.
    case adapter_kind() do
      :fly ->
        if function_exported?(adapter, :destroy_app, 1) do
          {name, adapter.destroy_app(app_name: name)}
        else
          {name, {:error, :destroy_app_not_implemented}}
        end

      :docker ->
        with :ok <- adapter.destroy_machine(name, []),
             :ok <- adapter.destroy_volume(name, []) do
          {name, :ok}
        else
          err -> {name, err}
        end
    end
  end

  # ── Internal helpers for the lifecycle wrappers ─────────────────

  @doc """
  Which compute adapter is configured for the current target. Returns
  `:docker` (dev) or `:fly` (staging/production). Used by application
  contexts to pick adapter-specific bits (URLs they expose to the
  runtime, which plan tier maps to which size, etc.) without having
  to import `GBrain.Infra.MachineAdapter`.
  """
  @spec adapter_kind() :: :docker | :fly
  def adapter_kind do
    case MachineAdapter.adapter() do
      GBrain.Infra.Adapters.Docker -> :docker
      GBrain.Infra.Adapters.Fly -> :fly
      _ -> :docker
    end
  end

  defp maybe_destroy_volume(_adapter, nil, _opts), do: :ok

  defp maybe_destroy_volume(adapter, volume_id, opts),
    do: adapter.destroy_volume(volume_id, opts)
end
