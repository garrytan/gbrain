defmodule GBrain.Harnesses do
  @moduledoc """
  Harnesses: the runtime instance owned by an org. A harness has at most one
  Stripe subscription (via `Harnesses.Entitlement`) and at most one
  compute machine (via `harnesses.machine_id` → `GBrain.Machines.Machine`).

  Harnesses are addressed by integer primary key (no slugs). Adapters
  receive a string `name` derived from the unified `machines.id`
  (`gbrain-machine-<id>`) so naming is stable across compute layers
  and never collides with Memory machines.

  This context is one of two places (the other is `GBrain.Memories`)
  that talks to `MachineAdapter` from outside the Infra namespace.
  """

  import Ecto.Query
  alias GBrain.Repo
  alias GBrain.Harnesses.{Harness, Entitlement, Events}
  alias GBrain.Machines
  alias GBrain.Machines.{Machine, FlyDetail}
  alias GBrain.OpenClaw.Credential, as: OpenClawCredential
  alias GBrain.Orgs.Org
  alias GBrain.Infra.MachineAdapter

  # ── Harnesses ───────────────────────────────────────────────────

  @spec create(Org.t(), map(), keyword()) ::
          {:ok, Harness.t()}
          | {:error, Ecto.Changeset.t()}
          | {:error, :waitlist_pending}
  def create(%Org{} = org, attrs, opts \\ []) do
    acting_user = Keyword.get(opts, :acting_user)

    cond do
      GBrain.Target.gate?(:waitlist) and not waitlist_passes?(acting_user) ->
        {:error, :waitlist_pending}

      true ->
        attrs
        |> Map.put("org_id", org.id)
        |> Harness.create_changeset()
        |> Repo.insert()
    end
  end

  defp waitlist_passes?(nil), do: false
  defp waitlist_passes?(user), do: GBrain.Waitlist.approved?(user)

  @spec get(integer()) :: Harness.t() | nil
  def get(id), do: Repo.get(Harness, id)

  @spec list_for_org(Org.t()) :: [Harness.t()]
  def list_for_org(%Org{id: org_id}) do
    from(b in Harness, where: b.org_id == ^org_id, order_by: [asc: b.name])
    |> Repo.all()
  end

  @doc "Harness plus its entitlement, machine, and machine_fly_detail (if any)."
  @spec with_runtime(Harness.t()) :: Harness.t()
  def with_runtime(%Harness{} = harness) do
    Repo.preload(harness, [:entitlement, machine: :fly_detail])
  end

  @doc """
  Every Harness, with its runtime preloaded. Used by `Fleet` to build
  cross-fleet reports (drift, recovery, etc.). Skips destroyed
  machines so dead tenants don't show up.
  """
  @spec list_all_with_runtime() :: [Harness.t()]
  def list_all_with_runtime do
    from(h in Harness, order_by: [asc: h.id])
    |> Repo.all()
    |> Repo.preload([:entitlement, machine: :fly_detail])
  end

  # ── Entitlements ────────────────────────────────────────────────

  @spec record_entitlement(Harness.t(), String.t() | nil) ::
          {:ok, Entitlement.t()} | {:error, Ecto.Changeset.t()}
  def record_entitlement(%Harness{id: harness_id}, stripe_subscription_id) do
    case Repo.get_by(Entitlement, harness_id: harness_id) do
      nil ->
        %{harness_id: harness_id, stripe_subscription_id: stripe_subscription_id}
        |> Entitlement.changeset()
        |> Repo.insert()

      %Entitlement{} = existing ->
        existing
        |> Entitlement.update_changeset(%{stripe_subscription_id: stripe_subscription_id})
        |> Repo.update()
    end
  end

  @spec get_brain_by_subscription(String.t()) :: Harness.t() | nil
  def get_brain_by_subscription(stripe_subscription_id) when is_binary(stripe_subscription_id) do
    from(b in Harness,
      join: e in Entitlement,
      on: e.harness_id == b.id,
      where: e.stripe_subscription_id == ^stripe_subscription_id
    )
    |> Repo.one()
  end

  # ── Machines ────────────────────────────────────────────────────

  @doc """
  The current Machine row a harness points at, or nil. Resolves
  through `harness.machine_id`. Re-reads `harnesses.machine_id` from
  the DB when the in-memory struct has no machine attached, so a
  caller that holds a pre-provision struct after `provision/1` ran
  still sees the freshly-attached machine without an explicit reload.
  """
  @spec current_machine(Harness.t()) :: Machine.t() | nil
  def current_machine(%Harness{machine_id: nil, id: id}) do
    case Repo.get(Harness, id) do
      nil -> nil
      %Harness{} = fresh -> Machines.current_machine_for(fresh)
    end
  end

  def current_machine(%Harness{} = harness), do: Machines.current_machine_for(harness)

  # ── Health ──────────────────────────────────────────────────────

  @doc """
  Mothership-side L2 health probe — calls the openclaw gateway's
  `/healthz` endpoint over the host-mapped port. Returns one of:

    * `:ok` — gateway returned 200 with `{"ok": true}`
    * `:degraded` — gateway responded but body is unexpected
    * `:unreachable` — transport error / 5xx
    * `:unknown` — no machine row / no external_id (can't probe)

  Pass the machine struct when the caller already has it (the
  `HealthMonitor` does, on every tick) to skip the redundant
  `current_machine` lookup. The single-arg form re-queries.
  """
  @spec app_health(Harness.t()) :: :ok | :degraded | :unreachable | :unknown
  def app_health(%Harness{} = harness), do: app_health(harness, current_machine(harness))

  @spec app_health(Harness.t(), Machine.t() | nil) ::
          :ok | :degraded | :unreachable | :unknown
  def app_health(%Harness{}, nil), do: :unknown
  def app_health(%Harness{}, %Machine{external_id: nil}), do: :unknown

  def app_health(%Harness{}, %Machine{endpoint_url: url}) when is_binary(url) and url != "" do
    # Derive the L2 probe URL from `machine.endpoint_url` directly,
    # not by re-hashing the adapter name. The stamped URL has the
    # actual host:port that was wired at provision time — re-deriving
    # via `adapter_name(machine)` breaks for machines provisioned
    # under the old `gbrain-b<id>` shape (the hash differs from the
    # stored `gbrain-machine-<id>` derivation, no listener at the
    # computed port). Source of truth is the stored URL.
    healthz = url |> ws_to_http() |> Kernel.<>("/healthz")

    Req.get(
      url: healthz,
      retry: false,
      receive_timeout: 5_000,
      connect_options: GBrain.Net.TenantHTTP.connect_options(healthz)
    )
    |> classify_health_response()
  end

  def app_health(%Harness{}, %Machine{}), do: :unknown

  @doc """
  Map a `Req.get/1` result against the openclaw `/healthz` endpoint
  into our health vocabulary.

  Openclaw returns `{"ok":true,"status":"live"}` when healthy. Public
  so the body-shape contract has a unit test (HTTP-stubbing
  infrastructure isn't worth setting up just for this one classifier).
  """
  @spec classify_health_response({:ok, Req.Response.t()} | {:error, term()}) ::
          :ok | :degraded | :unreachable
  def classify_health_response({:ok, %Req.Response{status: 200, body: %{"ok" => true}}}), do: :ok
  def classify_health_response({:ok, %Req.Response{status: 200}}), do: :degraded

  def classify_health_response({:ok, %Req.Response{status: status}}) when status >= 500,
    do: :unreachable

  def classify_health_response({:ok, %Req.Response{}}), do: :degraded
  def classify_health_response({:error, _}), do: :unreachable

  defp ws_to_http("wss://" <> rest), do: "https://" <> rest
  defp ws_to_http("ws://" <> rest), do: "http://" <> rest
  defp ws_to_http(other), do: other

  @doc "Get the machine_health row for a machine. Forwards to Machines."
  @spec get_health(Machine.t()) :: GBrain.Machines.Health.t() | nil
  defdelegate get_health(machine), to: Machines

  @doc """
  Most recent ProvisionHarness Oban job for a brain, with its state +
  errors. Used by the brain detail page to surface why provisioning
  failed without the user having to dig into the database.

  Returns nil if no jobs exist.
  """
  @spec last_provision_job(Harness.t()) :: map() | nil
  def last_provision_job(%Harness{id: harness_id}) do
    from(j in Oban.Job,
      where: j.worker == "GBrain.Workers.ProvisionHarness",
      where: fragment("(?->>'harness_id')::int = ?", j.args, ^harness_id),
      order_by: [desc: j.id],
      limit: 1,
      select: %{
        id: j.id,
        state: j.state,
        attempt: j.attempt,
        max_attempts: j.max_attempts,
        errors: j.errors,
        scheduled_at: j.scheduled_at,
        completed_at: j.completed_at,
        discarded_at: j.discarded_at
      }
    )
    |> Repo.one()
  end

  @doc """
  Update mutable fields on a brain (currently just `name`).
  """
  @spec update(Harness.t(), map()) :: {:ok, Harness.t()} | {:error, Ecto.Changeset.t()}
  def update(%Harness{} = harness, attrs) do
    harness
    |> Harness.update_changeset(attrs)
    |> Repo.update()
  end

  # ── Chat ────────────────────────────────────────────────────────
  # Persistence + agent transport live in `GBrain.OpenClaw` so the
  # per-agent rule holds. Brains exposes thin delegates so the LiveView
  # has one context to import.

  defdelegate send_message(harness, user, content), to: GBrain.OpenClaw
  def list_messages(harness, opts \\ []), do: GBrain.OpenClaw.list_messages(harness, opts)
  defdelegate thinking?(harness), to: GBrain.OpenClaw, as: :pending?

  @doc """
  Provision a brain by creating a Machine via the configured adapter,
  creating a volume, then a machine, persisting adapter-specific
  details (Fly only at present).

  Broadcasts step events to the brain's PubSub topic as it runs so
  LiveViews can show progress in real time. See `subscribe/1`.

  Returns {:ok, machine} or {:error, reason}.
  """
  @spec provision(Harness.t()) :: {:ok, Machine.t()} | {:error, term()}
  def provision(%Harness{} = harness) do
    adapter = MachineAdapter.adapter()
    adapter_kind = adapter_kind(adapter)
    tenant_opts = adapter.per_call_opts()
    plan = plan_for(harness)
    plan_opts = plan_opts(plan)

    log(harness, "Resolving adapter: #{adapter_kind}")
    log(harness, "Resolved plan: #{plan.id} (#{plan.docker.image})")

    with {:ok, harness} <- ensure_machine_record(harness, adapter_kind),
         machine = current_machine(harness),
         name = Machines.adapter_name(machine),
         labels = build_labels(harness, machine),
         {:ok, machine} <-
           GBrain.Harnesses.Lifecycle.mark_provisioning(harness,
             source: :provision_worker,
             reason: "provision worker started"
           ),
         {:ok, auth_token} <- ensure_agent_credentials(harness),
         _ <- log_persistent(harness, "Ensuring tenant app…"),
         :ok <- adapter.ensure_app(),
         _ <- log_persistent(harness, "Creating volume…"),
         {:ok, %{id: volume_id}} <-
           adapter.create_volume(
             name,
             [labels: labels] ++ tenant_opts ++ plan_opts.volume
           ),
         _ <- log_persistent(harness, "Volume ready (#{volume_id})"),
         _ <- log_persistent(harness, "Starting machine…"),
         {:ok, %{id: machine_external_id, endpoint: endpoint}} <-
           adapter.create_machine(
             name,
             [
               env: build_env(harness, auth_token),
               labels: labels,
               volume_id: volume_id,
               health_check_path: "/healthz"
             ] ++
               tenant_opts ++
               plan_opts.machine
           ),
         _ <- log_persistent(harness, "Machine started (#{machine_external_id})"),
         {:ok, machine} <-
           persist_running_machine(harness, machine, adapter_kind, machine_external_id,
             endpoint: endpoint,
             volume_id: volume_id,
             image_ref: plan.docker.image
           ),
         _ <- log_persistent(harness, "Pairing mothership with agent…"),
         :ok <- GBrain.AgentControl.ensure_paired(harness) do
      log_persistent(harness, "Brain is running")
      _ = GBrain.Harnesses.LogStreamer.start(harness)
      {:ok, machine}
    else
      {:error, reason} = err ->
        log_persistent(harness, "Provisioning failed: #{format_reason(reason)}")

        _ =
          GBrain.Harnesses.Lifecycle.mark_degraded(harness,
            source: :provision_worker,
            reason: "provisioning failed: #{format_reason(reason)}"
          )

        err

      other ->
        other
    end
  end

  defp persist_running_machine(harness, machine, adapter_kind, external_id, opts) do
    endpoint = Keyword.fetch!(opts, :endpoint)
    volume_id = Keyword.fetch!(opts, :volume_id)
    image_ref = Keyword.get(opts, :image_ref)

    with {:ok, machine} <- Machines.store_external_id(machine, external_id),
         {:ok, machine} <- Machines.store_endpoint_url(machine, endpoint),
         {:ok, _machine} <- Machines.store_image_ref(machine, image_ref),
         {:ok, machine} <-
           GBrain.Harnesses.Lifecycle.mark_running(harness,
             source: :provision_worker,
             reason: "machine started + endpoint stamped"
           ),
         :ok <-
           upsert_adapter_details(machine, adapter_kind, %{
             machine_external_id: external_id,
             volume_id: volume_id,
             endpoint: endpoint
           }) do
      {:ok, machine}
    end
  end

  defp format_reason(reason) when is_binary(reason), do: reason
  defp format_reason(reason), do: inspect(reason)

  # ── PubSub: per-brain event stream ──────────────────────────────
  #
  # The actual broadcast/subscribe lives in `GBrain.Harnesses.Events`
  # so submodules can use it without forming a back-edge into this
  # context. The functions below are thin delegates kept for the
  # external API surface (LiveViews, tests, controllers).

  @doc "Topic string for a brain's event stream."
  @spec topic(Harness.t() | integer()) :: String.t()
  defdelegate topic(harness_or_id), to: Events

  @doc """
  Subscribe the calling process to a brain's event stream. Receives
  messages of shape `{:harness_event, type, payload}` where:

    * `{:harness_event, :log, message :: String.t()}` — orchestration
      step output
    * `{:harness_event, :status, status :: atom()}` — status transition
  """
  @spec subscribe(Harness.t() | integer()) :: :ok | {:error, term()}
  defdelegate subscribe(harness_or_id), to: Events

  @doc "Broadcast a step-log message to the brain's topic."
  @spec log(Harness.t(), String.t()) :: :ok
  defdelegate log(harness, message), to: Events

  @doc """
  Broadcast a step-log message **and** persist it onto the machine's
  timeline so it survives a page refresh.
  """
  def log_persistent(%Harness{} = harness, message) when is_binary(message) do
    Events.log(harness, message)

    _ =
      GBrain.Harnesses.Lifecycle.log_event(harness, :provision_worker, reason: message)

    :ok
  end

  @doc "Broadcast a status transition to the brain's topic."
  @spec broadcast_status(Harness.t(), atom()) :: :ok
  defdelegate broadcast_status(harness, status), to: Events

  @doc """
  Recreate the brain's container against the current runtime image
  while preserving its volume.
  """
  @spec recreate_machine(Harness.t()) :: {:ok, Machine.t()} | {:error, term()}
  def recreate_machine(%Harness{} = harness) do
    case current_machine(harness) do
      nil ->
        {:error, :no_machine}

      %Machine{status: :upgrading} ->
        {:error, :concurrent_upgrade}

      %Machine{status: status} when status not in [:running, :degraded, :stopped] ->
        {:error, {:bad_status, status}}

      %Machine{} = machine ->
        case claim_upgrade(harness, machine) do
          {:ok, machine} ->
            do_recreate(harness, Repo.preload(machine, :fly_detail))

          {:error, :concurrent_upgrade} = err ->
            err
        end
    end
  end

  defp claim_upgrade(%Harness{} = harness, %Machine{id: id, status: from_status}) do
    q = from(m in Machine, where: m.id == ^id and m.status == ^from_status)

    case Repo.update_all(q, set: [status: :upgrading, updated_at: DateTime.utc_now()]) do
      {1, _} ->
        machine = Repo.get!(Machine, id)

        _ =
          %{
            machine_id: id,
            from_status: Atom.to_string(from_status),
            to_status: "upgrading",
            source: "brains",
            reason: "claim_upgrade CAS",
            occurred_at: DateTime.utc_now() |> DateTime.truncate(:microsecond)
          }
          |> GBrain.Machines.Transition.changeset()
          |> Repo.insert()

        _ = broadcast_status(harness, :upgrading)

        {:ok, machine}

      {0, _} ->
        {:error, :concurrent_upgrade}
    end
  end

  defp do_recreate(%Harness{} = harness, %Machine{} = machine) do
    adapter = MachineAdapter.adapter()
    name = Machines.adapter_name(machine)
    labels = build_labels(harness, machine)
    tenant_opts = adapter.per_call_opts()
    plan = plan_for(harness)
    plan_opts = plan_opts(plan)
    {existing_external_id, volume_id} = machine_external_ids(machine, name)

    {:ok, auth_token} = ensure_agent_credentials(harness)

    log(harness, "[upgrade] removing existing container #{existing_external_id || "—"}…")

    _ =
      if existing_external_id,
        do: maybe_destroy_machine(adapter, existing_external_id, tenant_opts),
        else: :ok

    log(
      harness,
      "[upgrade] starting container on current image (volume #{volume_id || "—"} preserved)…"
    )

    with :ok <- adapter.ensure_app(),
         {:ok, %{id: new_external_id, endpoint: endpoint}} <-
           adapter.create_machine(
             name,
             [
               env: build_env(harness, auth_token),
               labels: labels,
               volume_id: volume_id,
               health_check_path: "/healthz"
             ] ++
               tenant_opts ++ plan_opts.machine
           ),
         {:ok, machine} <-
           persist_running_machine(harness, machine, machine.adapter, new_external_id,
             endpoint: endpoint,
             volume_id: volume_id,
             image_ref: plan.docker.image
           ),
         _ <- log(harness, "[upgrade] re-establishing mothership pairing…"),
         :ok <- GBrain.AgentControl.ensure_paired(harness) do
      log(harness, "[upgrade] running on current image")
      _ = GBrain.Harnesses.LogStreamer.start(harness)
      {:ok, machine}
    else
      {:error, reason} = err ->
        log(harness, "[upgrade] failed: #{format_reason(reason)}")

        _ =
          GBrain.Harnesses.Lifecycle.mark_degraded(harness,
            source: :brains,
            reason: "upgrade failed: #{format_reason(reason)}"
          )

        err

      other ->
        other
    end
  end

  @doc """
  Permanently delete a brain — cancels its Stripe subscription,
  destroys its machine + volume, then deletes the brain row.
  """
  @spec delete(Harness.t(), keyword()) :: :ok | {:error, term()}
  def delete(%Harness{} = harness, opts \\ []) do
    cancel_sub? = Keyword.get(opts, :cancel_subscription, true)
    confirmed_by = Keyword.get(opts, :confirmed_by_user_id)

    stripe_outcome =
      if cancel_sub?, do: maybe_cancel_subscription(harness), else: :skipped

    _ =
      GBrain.Harnesses.Lifecycle.log_event(harness, :operator,
        reason: "brain destroy initiated",
        metadata: %{
          "confirmed_by_user_id" => confirmed_by,
          "stripe_cancel_outcome" => inspect(stripe_outcome)
        }
      )

    log(harness, "[delete] destroying machine…")
    _ = destroy_machine(harness)

    case Repo.delete(harness) do
      {:ok, _} ->
        broadcast_status(harness, :destroyed)
        :ok

      {:error, _} = err ->
        err
    end
  end

  defp maybe_cancel_subscription(%Harness{} = harness) do
    brain = Repo.preload(harness, :entitlement)

    case brain.entitlement do
      %Entitlement{stripe_subscription_id: sub_id} when is_binary(sub_id) ->
        case GBrain.Billing.Stripe.cancel_subscription(sub_id) do
          {:ok, _} ->
            :canceled

          {:error, reason} ->
            log(harness, "[delete] stripe cancel failed: #{inspect(reason)}")
            {:error, reason}
        end

      _ ->
        :no_subscription
    end
  end

  @doc """
  Run a shell command inside the brain's runtime container and return
  its captured output. Thin facade over `Machines.exec/2` — the actual
  adapter call lives on `Machines` so cycle-bound submodules can use
  it without bouncing through this context.
  """
  @spec exec(Harness.t(), [String.t()]) :: {:ok, String.t()} | {:error, term()}
  def exec(%Harness{} = harness, cmd) when is_list(cmd) do
    case current_machine(harness) do
      nil -> {:error, :no_machine}
      %Machine{} = machine -> Machines.exec(machine, cmd)
    end
  end

  @doc """
  Wire an external MCP server into this harness's openclaw config —
  the equivalent of running `openclaw mcp set <slug> '<json>'`
  inside the container, but driven from the mothership.

  Used by the workspace UI to attach a hosted brain to a harness: we
  mint a connection token on the brain, then immediately call this
  with the brain's SSE URL + bearer. The token bytes live only in
  the openclaw config inside the harness — the customer never has to
  copy or paste it.

  Idempotent — `openclaw mcp set` overwrites any existing entry with
  the same slug.
  """
  @spec attach_mcp_server(Harness.t(), String.t(), String.t(), String.t()) ::
          {:ok, String.t()} | {:error, term()}
  def attach_mcp_server(%Harness{} = harness, slug, url, bearer_token)
      when is_binary(slug) and is_binary(url) and is_binary(bearer_token) do
    config =
      Jason.encode!(%{
        "url" => url,
        "headers" => %{"Authorization" => "Bearer #{bearer_token}"}
      })

    exec(harness, ["openclaw", "mcp", "set", slug, config])
  end

  @doc """
  Recover a brain whose runtime image is stale or whose underlying
  container is wedged. Equivalent to `recreate_machine/1`.
  """
  @spec recover_runtime(Harness.t()) :: {:ok, Machine.t()} | {:error, term()}
  def recover_runtime(%Harness{} = harness) do
    _ =
      GBrain.Harnesses.Lifecycle.log_event(harness, :recovery_worker,
        reason: "runtime recovery initiated (recreate_machine on current image)"
      )

    recreate_machine(harness)
  end

  @doc """
  In-place repair: re-stamp the brain's `endpoint_url` from the
  adapter's *current* configuration.
  """
  @spec repair_endpoint(Harness.t()) :: {:ok, Machine.t()} | {:error, term()}
  def repair_endpoint(%Harness{} = harness) do
    adapter = MachineAdapter.adapter()

    case current_machine(harness) do
      nil ->
        {:error, :no_machine}

      %Machine{} = machine ->
        name = Machines.adapter_name(machine)

        with {:ok, %{host: _, port: _} = endpoint} <-
               adapter.endpoint_for(name, adapter.per_call_opts()),
             {:ok, updated} <- Machines.store_endpoint_url(machine, endpoint),
             {:ok, _row} <-
               GBrain.Harnesses.Lifecycle.log_event(harness, :repair_worker,
                 reason:
                   "endpoint repaired: was #{machine.endpoint_url || "(nil)"}, now ws://#{endpoint.host}:#{endpoint.port}",
                 metadata: %{
                   "from_endpoint" => machine.endpoint_url,
                   "to_endpoint" => "ws://#{endpoint.host}:#{endpoint.port}"
                 }
               ),
             :ok <- GBrain.AgentControl.ensure_paired(harness, timeout_ms: 30_000) do
          {:ok, updated}
        end
    end
  end

  # ── Notes ───────────────────────────────────────────────────────

  @spec list_notes(Harness.t()) :: {:ok, [map()]} | {:error, term()}
  def list_notes(%Harness{} = harness) do
    GBrain.OpenClaw.Notes.list(harness)
  end

  @spec read_note(Harness.t(), String.t()) :: {:ok, String.t()} | {:error, term()}
  def read_note(%Harness{} = harness, path) when is_binary(path) do
    GBrain.OpenClaw.Notes.read(harness, path)
  end

  @doc """
  Tear down a brain's machine + volume via the adapter and delete the
  machine row. Brain row stays — destruction at that level is a
  separate org-side decision.
  """
  @spec destroy_machine(Harness.t()) :: :ok | {:error, term()}
  def destroy_machine(%Harness{} = harness) do
    adapter = MachineAdapter.adapter()
    tenant_opts = adapter.per_call_opts()

    case current_machine(harness) do
      nil ->
        :ok

      %Machine{} = machine ->
        machine = Repo.preload(machine, :fly_detail)
        name = Machines.adapter_name(machine)

        with {external_id, volume_id} <- machine_external_ids(machine, name),
             :ok <- maybe_destroy_machine(adapter, external_id, tenant_opts),
             :ok <- maybe_destroy_volume(adapter, volume_id, tenant_opts),
             {:ok, _} <- Repo.delete(machine) do
          :ok
        end
    end
  end

  # ── Derived status ──────────────────────────────────────────────

  @doc """
  User-facing status pill for a brain.
  """
  @spec derive_status(Harness.t(), DateTime.t()) :: atom()
  def derive_status(%Harness{} = harness, _now \\ DateTime.utc_now()) do
    case current_machine(harness) do
      nil ->
        :no_machine

      %Machine{status: lifecycle} when lifecycle != :running ->
        lifecycle

      %Machine{} = machine ->
        case Machines.get_health(machine) do
          %{status: :healthy} -> :running
          %{status: :degraded} -> :degraded
          %{status: :unreachable} -> :unreachable
          %{status: :starting} -> :running
          %{status: :unknown} -> :unreachable
          nil -> :running
        end
    end
  end

  @crash_loop_min_exits 3
  @crash_loop_window_seconds 300

  @typedoc """
  Tagged result from `compute_health/1`.
  """
  @type compute_health_tag :: :ok | :crash_looping | :stopped | :missing | :error
  @type compute_health ::
          {:ok, map()}
          | {:crash_looping, map()}
          | {:stopped, map()}
          | {:missing, map()}
          | {:error, term()}

  @doc """
  Read the compute-layer health of a brain.
  """
  @spec compute_health(Harness.t(), DateTime.t()) :: compute_health()
  def compute_health(%Harness{} = harness, now \\ DateTime.utc_now()) do
    case current_machine(harness) do
      nil ->
        {:missing, %{reason: :no_machine_row}}

      %Machine{external_id: nil} ->
        {:missing, %{reason: :no_external_id}}

      %Machine{external_id: external_id} ->
        adapter = MachineAdapter.adapter()

        try do
          case adapter.inspect_machine(external_id, adapter.per_call_opts()) do
            {:ok, snapshot} -> classify_compute_health(snapshot, now)
            {:error, reason} -> {:error, reason}
          end
        rescue
          error -> {:error, Exception.message(error)}
        catch
          :exit, reason -> {:error, {:exit, reason}}
        end
    end
  end

  @doc """
  Pure classifier over an adapter snapshot. Exposed so tests can
  exercise every branch without standing up a fake adapter.
  """
  @spec classify_compute_health(MachineAdapter.machine_snapshot(), DateTime.t()) ::
          compute_health()
  def classify_compute_health(%{state: :missing}, _now) do
    {:missing, %{reason: :machine_not_in_provider}}
  end

  def classify_compute_health(%{state: state} = snap, now) do
    recent_exits = recent_exit_events(snap.events, now)

    cond do
      length(recent_exits) >= @crash_loop_min_exits ->
        last = List.first(recent_exits)

        {:crash_looping,
         %{
           restart_count: snap.restart_count,
           cap_reached: snap.restart_count >= 10,
           last_event: last,
           exit_code: Map.get(last, :exit_code),
           oom_killed: snap.events |> Enum.any?(& &1.oom_killed),
           image_ref: Map.get(snap, :image_ref),
           events: Enum.take(snap.events, 8)
         }}

      state == :started ->
        {:ok,
         %{
           restart_count: snap.restart_count,
           image_ref: Map.get(snap, :image_ref),
           events: Enum.take(snap.events, 8)
         }}

      state in [:stopped, :failed] ->
        last = List.first(snap.events)

        {:stopped,
         %{
           since: last && Map.get(last, :timestamp),
           last_event: last,
           events: Enum.take(snap.events, 8)
         }}

      true ->
        {:error, {:unknown_state, state}}
    end
  end

  defp recent_exit_events(events, now) do
    cutoff = DateTime.add(now, -@crash_loop_window_seconds, :second)

    events
    |> Enum.filter(&(&1.type == "exit"))
    |> Enum.filter(&(DateTime.compare(&1.timestamp, cutoff) != :lt))
  end

  @doc """
  One-line diagnosis sentence keyed off the `compute_health` tag and
  details.
  """
  @spec diagnose_compute_health(compute_health()) :: String.t()
  def diagnose_compute_health({:ok, _}), do: "Compute layer is healthy."

  def diagnose_compute_health({:crash_looping, %{oom_killed: true}}) do
    "Container ran out of memory and is restart-looping. Bump the plan's memory_mb or check the agent's footprint."
  end

  def diagnose_compute_health({:crash_looping, %{exit_code: 1}}) do
    "Container is exiting with code 1. The image's entrypoint is failing — recent runtime image change is the usual cause."
  end

  def diagnose_compute_health({:crash_looping, %{cap_reached: true}}) do
    "Container has hit the host platform's restart cap. Manual reprovision is required to clear it."
  end

  def diagnose_compute_health({:crash_looping, _}) do
    "Container is restart-looping. Check `mix gbrain.harness.compute HARNESS=<id>` for the recent event stream."
  end

  def diagnose_compute_health({:stopped, _}) do
    "Machine is stopped. Start it from the brain detail page to bring it back online."
  end

  def diagnose_compute_health({:missing, %{reason: :no_machine_row}}) do
    "Brain has never been provisioned."
  end

  def diagnose_compute_health({:missing, %{reason: :no_external_id}}) do
    "Provisioning is still in flight — no provider id stamped yet."
  end

  def diagnose_compute_health({:missing, _}) do
    "Provider has no record of this brain's machine. It may have been destroyed out-of-band; reprovision from the brain detail page."
  end

  def diagnose_compute_health({:error, _}) do
    "Couldn't read machine state from the host platform. Try again in a moment."
  end

  # ── Agent calls ─────────────────────────────────────────────────

  @spec list_skills(Harness.t()) :: {:ok, map()} | {:error, term()}
  def list_skills(%Harness{} = harness) do
    with {:ok, %Machine{endpoint_url: url}} when is_binary(url) <- endpoint(harness),
         {:ok, token} <- auth_token(harness),
         :ok <- GBrain.AgentControl.ensure_paired(harness, timeout_ms: 30_000),
         client = GBrain.AgentControl.client_for(harness),
         {:ok, payload} <- client.call(url, token, "skills.status", %{}) do
      {:ok, payload}
    end
  end

  @spec list_schedules(Harness.t()) :: {:ok, map()} | {:error, term()}
  def list_schedules(%Harness{} = harness) do
    GBrain.OpenClaw.Cron.list(harness)
  end

  # Thin facades over `Machines` / `AgentControl` for external callers
  # (mix tasks, controllers). The actual implementations live on those
  # modules so cycle-bound submodules can reach them without forming a
  # back-edge into this context.
  @spec endpoint(Harness.t()) :: {:ok, Machine.t()} | {:error, term()}
  defdelegate endpoint(harness), to: Machines

  @spec notes_endpoint(Harness.t()) ::
          {:ok, %{host: String.t(), port: integer()}} | {:error, term()}
  defdelegate notes_endpoint(harness), to: Machines

  @spec auth_token(Harness.t()) :: {:ok, String.t()} | {:error, :no_credentials}
  defdelegate auth_token(harness), to: GBrain.AgentControl

  @doc """
  Compare live Fly state against the machines DB and return a list of
  drift findings.
  """
  @spec audit_tenant_drift() ::
          {:ok, :not_applicable | MachineAdapter.drift()} | {:error, term()}
  def audit_tenant_drift do
    known_machine_ids =
      Machine
      |> select([m], m.id)
      |> Repo.all()

    MachineAdapter.adapter().audit_drift(known_machine_ids)
  end

  # ── Internals ───────────────────────────────────────────────────

  @doc """
  The Fly machine / Docker container name for the harness's compute.
  Thin wrapper around `Machines.adapter_name/1` — kept here for
  callers that hold a harness struct and want the name for its
  attached machine. Raises if no machine is attached. Prefer the
  `Machines.adapter_name(machine)` form when you already have the
  machine in hand.
  """
  @spec adapter_name(Harness.t()) :: String.t()
  def adapter_name(%Harness{machine_id: id}) when is_integer(id),
    do: Machines.adapter_name(%Machine{id: id})

  defp ensure_machine_record(%Harness{machine_id: machine_id} = harness, _adapter_kind)
       when is_integer(machine_id) do
    {:ok, harness}
  end

  defp ensure_machine_record(%Harness{} = harness, adapter_kind) do
    with {:ok, machine} <-
           Machines.create(%{adapter: adapter_kind, status: :pending}),
         {:ok, harness} <-
           harness
           |> Harness.attach_machine_changeset(machine.id)
           |> Repo.update() do
      {:ok, harness}
    end
  end

  defp upsert_adapter_details(%Machine{id: machine_id}, :fly, %{
         machine_external_id: external_id,
         volume_id: volume_id,
         endpoint: endpoint
       }) do
    app_name = GBrain.Infra.Adapters.Fly.Safety.app_name!()
    private_host = endpoint && Map.get(endpoint, :host)

    attrs = %{
      machine_id: machine_id,
      app_name: app_name,
      fly_machine_id: external_id,
      volume_id: volume_id,
      private_host: private_host
    }

    case Machines.upsert_fly_detail(attrs) do
      {:ok, _} -> :ok
      {:error, changeset} -> {:error, changeset}
    end
  end

  defp upsert_adapter_details(%Machine{}, :docker, _), do: :ok

  # Labels every adapter-managed resource gets stamped with so we can
  # find what we own (vs. unrelated containers/volumes) and which
  # harness + machine each one belongs to.
  defp build_labels(%Harness{id: harness_id}, %Machine{id: machine_id}) do
    [
      {"app", "gbrain"},
      {"gbrain.harness_id", Integer.to_string(harness_id)},
      {"gbrain.machine_id", Integer.to_string(machine_id)}
    ]
  end

  defp build_labels(%Harness{id: harness_id}, _) do
    [
      {"app", "gbrain"},
      {"gbrain.harness_id", Integer.to_string(harness_id)}
    ]
  end

  defp build_env(%Harness{} = harness, auth_token) when is_binary(auth_token) do
    {:ok, inference_token} = GBrain.Inference.ensure_token({:harness, harness.id})
    inference_base = inference_tenant_base_url()

    [
      {"HARNESS_ID", Integer.to_string(harness.id)},
      {"GATEWAY_AUTH_TOKEN", auth_token},
      # Mothership-mediated inference. The entrypoint picks these up and
      # writes a `models.providers.anthropic-via-mothership` block in
      # openclaw.json with baseUrl + apiKey + api: "anthropic-messages".
      # The real Anthropic key never reaches the harness VM; the proxy
      # swaps the per-harness token for it on the way out.
      {"ANTHROPIC_BASE_URL", "#{inference_base}/inference/anthropic"},
      {"ANTHROPIC_API_KEY", inference_token}
    ]
  end

  defp inference_tenant_base_url do
    case Application.get_env(:gbrain, :inference)[:tenant_base_url] do
      url when is_binary(url) and url != "" -> String.trim_trailing(url, "/")
      _ -> "http://host.docker.internal:4300"
    end
  end

  defp ensure_agent_credentials(%Harness{id: harness_id}) do
    case Repo.get_by(OpenClawCredential, harness_id: harness_id) do
      %OpenClawCredential{auth_token: token} when is_binary(token) ->
        {:ok, token}

      nil ->
        token = OpenClawCredential.generate_token()

        case %{harness_id: harness_id, auth_token: token}
             |> OpenClawCredential.create_changeset()
             |> Repo.insert() do
          {:ok, _row} -> {:ok, token}
          {:error, changeset} -> {:error, changeset}
        end
    end
  end

  defp machine_external_ids(%Machine{adapter: :fly, fly_detail: %FlyDetail{} = detail}, _),
    do: {detail.fly_machine_id, detail.volume_id}

  defp machine_external_ids(
         %Machine{adapter: :docker, external_id: external_id},
         _name
       )
       when is_binary(external_id) and external_id != "" do
    {external_id, external_id}
  end

  defp machine_external_ids(%Machine{adapter: :docker}, name) do
    derived = "gbrain-" <> name
    {derived, derived}
  end

  defp machine_external_ids(_, _), do: {nil, nil}

  defp maybe_destroy_machine(_adapter, nil, _opts), do: :ok

  defp maybe_destroy_machine(adapter, external_id, opts) do
    case adapter.destroy_machine(external_id, opts) do
      :ok -> :ok
      {:error, _} = err -> err
    end
  end

  defp maybe_destroy_volume(_adapter, nil, _opts), do: :ok

  defp maybe_destroy_volume(adapter, volume_id, opts) do
    case adapter.destroy_volume(volume_id, opts) do
      :ok -> :ok
      {:error, _} = err -> err
    end
  end

  defp adapter_kind(GBrain.Infra.Adapters.Docker), do: :docker
  defp adapter_kind(GBrain.Infra.Adapters.Fly), do: :fly
  defp adapter_kind(_), do: :docker

  defp plan_for(%Harness{}) do
    case GBrain.Plans.get("starter") do
      nil -> raise "starter plan missing — priv/plans/starter/plan.md should be present"
      plan -> plan
    end
  end

  defp plan_opts(plan) do
    %{
      machine: [
        image: plan.docker.image,
        size: plan.fly.size,
        memory_mb: plan.fly.memory_mb
      ],
      volume: [size_gb: plan.fly.volume_gb]
    }
  end
end
