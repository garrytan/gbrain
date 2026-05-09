defmodule GBrain.Harnesses do
  @moduledoc """
  Brains: the runtime instance owned by an org. A brain has at most one
  Stripe subscription (via `Harnesses.Entitlement`) and at most one
  compute machine (via `Harnesses.Machine`).

  Brains are addressed by integer primary key (no slugs). Adapters
  receive a string `name` derived from `brain.id` for naming containers,
  machines, and volumes (`gbrain-42`).

  This context is the only place that talks to `MachineAdapter` from
  outside the Infra namespace.
  """

  import Ecto.Query
  alias GBrain.Repo
  alias GBrain.Harnesses.{Harness, Entitlement, Machine, MachineFlyDetail}
  alias GBrain.OpenClaw.Credential, as: OpenClawCredential
  alias GBrain.Orgs.Org
  alias GBrain.Infra.MachineAdapter

  @pubsub GBrain.PubSub

  # ── Brains ──────────────────────────────────────────────────────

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

  # Defense-in-depth check that mirrors `GBrainWeb.Gates.Waitlist`. The
  # HTTP plug already redirects unapproved users off the +New brain
  # surface; this guard catches the "what if the plug was bypassed?"
  # case so no brain is ever inserted for an unapproved user.
  #
  # No admin bypass here on purpose — keep this check pure ("is this
  # user approved?"). Admins flipping the gate on for the first time
  # approve their own entry once via console:
  #
  #     iex> alias GBrain.{Accounts, Waitlist}
  #     iex> me = Accounts.get_user_by_email("brad@overton.xyz")
  #     iex> Waitlist.approve(Waitlist.get_entry(me), by: me)
  defp waitlist_passes?(nil), do: false
  defp waitlist_passes?(user), do: GBrain.Waitlist.approved?(user)

  @spec get(integer()) :: Harness.t() | nil
  def get(id), do: Repo.get(Harness, id)

  @spec list_for_org(Org.t()) :: [Harness.t()]
  def list_for_org(%Org{id: org_id}) do
    from(b in Harness, where: b.org_id == ^org_id, order_by: [asc: b.name])
    |> Repo.all()
  end

  @doc "Brain plus its entitlement, machine, and machine_fly_detail (if any)."
  @spec with_runtime(Harness.t()) :: Harness.t()
  def with_runtime(%Harness{} = harness) do
    Repo.preload(harness, [:entitlement, machine: :fly_detail])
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

  @doc "The current Machine row for a brain (1:1) or nil."
  @spec current_machine(Harness.t()) :: Machine.t() | nil
  def current_machine(%Harness{id: harness_id}), do: Repo.get_by(Machine, harness_id: harness_id)

  # ── Health (Phase 7.8) ──────────────────────────────────────────
  # The new healthcheck system (`docs/healthcheck.md`) replaces the
  # Phoenix.Presence-based approach for liveness signaling. The
  # presence channel + AgentPresence module are still wired but no
  # longer the source of truth — `harness_health` is.

  @doc """
  List harnesses whose machines should be probed by `HealthMonitor`.
  Same lifecycle filter as `Memories.list_runnable/0`: probe
  `:running`, `:degraded`, and `:upgrading` machines; skip everything
  else.
  """
  @spec list_runnable() :: [{Harness.t(), Machine.t()}]
  def list_runnable do
    runnable_statuses = [:running, :degraded, :upgrading]

    from(b in Harness,
      join: m in Machine,
      on: m.harness_id == b.id,
      where: m.status in ^runnable_statuses and not is_nil(m.external_id),
      select: {b, m}
    )
    |> Repo.all()
  end

  @doc """
  Mothership-side L2 health probe — calls the openclaw gateway's
  `/health` endpoint over the host-mapped port. Returns one of:

    * `:ok` — gateway returned 200 with `{"ok": true}`
    * `:degraded` — gateway responded but body is unexpected
    * `:unreachable` — transport error / 5xx
    * `:unknown` — no machine row / no external_id (can't probe)

  Note: openclaw's `/health` is currently anonymous (any caller on the
  network can probe). For dev (Docker loopback) and prod (Fly 6PN
  private) the network itself is the auth — that's the same posture
  Memory's `/health` had before we layered MCP-OAuth on top of it.
  Tightening to an auth'd probe (e.g., a cheap RPC over the gateway's
  token-protected surface) is a future hardening, not a V1 blocker.
  See `docs/healthcheck.md` for the broader auth discussion.
  """
  @spec app_health(Harness.t()) :: :ok | :degraded | :unreachable | :unknown
  def app_health(%Harness{} = harness) do
    case current_machine(harness) do
      nil ->
        :unknown

      %Machine{external_id: nil} ->
        :unknown

      %Machine{} ->
        adapter = MachineAdapter.adapter()
        name = adapter_name(harness)
        opts = adapter.per_call_opts(harness.id)

        case adapter.endpoint_for(name, opts) do
          {:ok, %{host: host, port: port}} ->
            url = "http://#{host}:#{port}/health"

            case Req.get(url: url, retry: false, receive_timeout: 5_000) do
              {:ok, %Req.Response{status: 200, body: %{"ok" => true}}} -> :ok
              {:ok, %Req.Response{status: 200, body: _}} -> :degraded
              {:ok, %Req.Response{status: status}} when status >= 500 -> :unreachable
              {:ok, %Req.Response{}} -> :degraded
              {:error, _reason} -> :unreachable
            end

          {:error, _} ->
            :unreachable
        end
    end
  end

  @doc "Get the harness_health row for a machine, or nil."
  @spec get_health(Machine.t()) :: GBrain.Harnesses.Health.t() | nil
  def get_health(%Machine{id: id}), do: Repo.get_by(GBrain.Harnesses.Health, machine_id: id)

  @doc "Upsert the harness_health row for a machine. Called every monitor tick."
  @spec upsert_health(Machine.t(), map()) ::
          {:ok, GBrain.Harnesses.Health.t()} | {:error, Ecto.Changeset.t()}
  def upsert_health(%Machine{id: machine_id}, attrs) do
    case Repo.get_by(GBrain.Harnesses.Health, machine_id: machine_id) do
      nil ->
        attrs
        |> Map.put(:machine_id, machine_id)
        |> GBrain.Harnesses.Health.upsert_changeset()
        |> Repo.insert()

      %GBrain.Harnesses.Health{} = existing ->
        existing
        |> GBrain.Harnesses.Health.update_changeset(attrs)
        |> Repo.update()
    end
  end

  @doc "Append a row to harness_health_transitions. Status changes only."
  @spec record_health_transition(Machine.t(), map()) ::
          {:ok, GBrain.Harnesses.HealthTransition.t()} | {:error, Ecto.Changeset.t()}
  def record_health_transition(%Machine{id: machine_id}, attrs) do
    attrs
    |> Map.put(:machine_id, machine_id)
    |> GBrain.Harnesses.HealthTransition.changeset()
    |> Repo.insert()
  end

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
    name = adapter_name(harness)
    tenant_opts = adapter.per_call_opts(harness.id)
    plan = plan_for(harness)
    plan_opts = plan_opts(plan)

    log(harness, "Resolving adapter: #{adapter_kind}")
    log(harness, "Resolved plan: #{plan.id} (#{plan.docker.image})")

    labels = build_labels(harness)

    with {:ok, _machine} <- ensure_machine_record(harness, adapter_kind),
         {:ok, machine} <-
           GBrain.Harnesses.Lifecycle.mark_provisioning(harness,
             source: :provision_worker,
             reason: "provision worker started"
           ),
         {:ok, auth_token} <- ensure_agent_credentials(harness),
         _ <- log_persistent(harness, "Ensuring tenant app…"),
         :ok <- adapter.ensure_app(harness.id),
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
               # Fly L1 healthcheck path — Docker ignores this opt
               # (HEALTHCHECK lives in the Dockerfile). Fly polls
               # /health on the gateway port; openclaw exposes it
               # natively. See docs/healthcheck.md.
               health_check_path: "/health"
             ] ++
               tenant_opts ++
               plan_opts.machine
           ),
         _ <- log_persistent(harness, "Machine started (#{machine_external_id})"),
         {:ok, machine} <-
           persist_running_machine(harness, machine, adapter_kind, machine_external_id,
             endpoint: endpoint,
             volume_id: volume_id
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

  # Both provision/1 and recreate_machine/1 land here once the adapter
  # has handed back the new machine's external id + endpoint. Persist
  # the columns, mark :running, broadcast, and upsert the adapter-
  # specific detail row. The caller is responsible for the surrounding
  # status transitions (`:provisioning` → here, or `:upgrading` → here)
  # and the final pairing step (which has different logging context).
  defp persist_running_machine(harness, machine, adapter_kind, external_id, opts) do
    endpoint = Keyword.fetch!(opts, :endpoint)
    volume_id = Keyword.fetch!(opts, :volume_id)

    with {:ok, machine} <- store_external_id(machine, external_id),
         {:ok, _machine} <- store_endpoint_url(machine, endpoint),
         {:ok, machine} <-
           GBrain.Harnesses.Lifecycle.mark_running(harness,
             source: :provision_worker,
             reason: "machine started + endpoint stamped"
           ),
         :ok <-
           upsert_adapter_details(machine, adapter_kind, harness, %{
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

  @doc "Topic string for a brain's event stream."
  @spec topic(Harness.t() | integer()) :: String.t()
  def topic(%Harness{id: id}), do: topic(id)
  def topic(id) when is_integer(id), do: "harness:#{id}"

  @doc """
  Subscribe the calling process to a brain's event stream. Receives
  messages of shape `{:harness_event, type, payload}` where:

    * `{:harness_event, :log, message :: String.t()}` — orchestration
      step output
    * `{:harness_event, :status, status :: atom()}` — status transition
  """
  @spec subscribe(Harness.t() | integer()) :: :ok | {:error, term()}
  def subscribe(brain_or_id) do
    Phoenix.PubSub.subscribe(@pubsub, topic(brain_or_id))
  end

  @doc "Broadcast a step-log message to the brain's topic."
  def log(%Harness{} = harness, message) when is_binary(message) do
    Phoenix.PubSub.broadcast(@pubsub, topic(harness), {:harness_event, :log, message})
    :ok
  end

  @doc """
  Broadcast a step-log message **and** persist it onto the machine's
  timeline so it survives a page refresh. Use for milestone events in
  the provision flow ("Volume ready", "Machine started", …) — anything
  the operator should still see when re-opening the brain page hours
  later. High-frequency streaming output (LogStreamer's docker tail,
  per-line terminal output) keeps using `log/2` so we don't flood the
  transitions table.

  Falls back to broadcast-only when no machine row exists yet, since
  Lifecycle.log_event has nothing to attach to. Callers don't need to
  branch — early provision steps still get broadcast, just not stored
  until the row lands.
  """
  def log_persistent(%Harness{} = harness, message) when is_binary(message) do
    log(harness, message)

    _ =
      GBrain.Harnesses.Lifecycle.log_event(harness, :provision_worker, reason: message)

    :ok
  end

  @doc "Broadcast a status transition to the brain's topic."
  def broadcast_status(%Harness{} = harness, status) when is_atom(status) do
    Phoenix.PubSub.broadcast(@pubsub, topic(harness), {:harness_event, :status, status})
    :ok
  end

  @doc """
  Enqueue an Oban job to provision this brain. Used by the checkout
  success handler — keeps web layers from importing the worker module
  directly (boundary constraint).
  """
  @spec enqueue_provision(Harness.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def enqueue_provision(%Harness{id: harness_id}) do
    %{"harness_id" => harness_id}
    |> GBrain.Workers.ProvisionHarness.new()
    |> Oban.insert()
  end

  @doc """
  Enqueue an Oban job to permanently destroy this brain — Stripe
  cancel + machine teardown + DB row delete. Used by the brain
  confirmation LiveView so the user's POST returns immediately.

  Flips the machine to `:destroying` first (best-effort) so the org
  dashboard's brain card reflects the in-flight teardown instead of
  showing "Running" while the worker churns. If the brain has no
  machine row yet, or the transition fails, we still enqueue — the
  worker no-ops cleanly on missing rows.

  `confirmed_by_user_id` is recorded on the Lifecycle event for audit.
  """
  @spec enqueue_delete(Harness.t(), keyword()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def enqueue_delete(%Harness{id: harness_id} = harness, opts \\ []) do
    confirmed_by = Keyword.get(opts, :confirmed_by_user_id)

    _ =
      GBrain.Harnesses.Lifecycle.mark_destroying(harness,
        reason: "destroy confirmed by user",
        metadata: %{"confirmed_by_user_id" => confirmed_by}
      )

    %{
      "harness_id" => harness_id,
      "confirmed_by_user_id" => confirmed_by
    }
    |> GBrain.Workers.DeleteHarness.new()
    |> Oban.insert()
  end

  @doc """
  Wipe the machine row + adapter resources and re-enqueue provisioning.
  Used for "this brain is stuck, try again from scratch." Always
  returns `:ok` on the destroy step (errors are logged, not raised) so
  a missing-container in dev doesn't block the retry.
  """
  @spec reset(Harness.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def reset(%Harness{} = harness) do
    log(harness, "[reset] destroying current machine…")
    _ = destroy_machine(harness)
    log(harness, "[reset] re-enqueuing provisioning")
    enqueue_provision(harness)
  end

  @doc """
  Recreate the brain's container against the current runtime image
  while preserving its volume — and therefore the data on it: openclaw
  session JSONL, agent memory, notes, settings.

  This is the in-place upgrade path: edit `docker/runtimes/openclaw/`,
  rebuild the image with `mix gbrain.runtime.build`, then call this to
  roll a brain onto the new image without losing state.

  Idempotent. Returns `{:error, :no_machine}` if the brain has never
  been provisioned (use `provision/1` instead). Refuses on a brain
  mid-provisioning or already destroyed.
  """
  @spec recreate_machine(Harness.t()) :: {:ok, Machine.t()} | {:error, term()}
  def recreate_machine(%Harness{} = harness) do
    case current_machine(harness) do
      nil ->
        {:error, :no_machine}

      %Machine{status: :upgrading} ->
        # Refusing :upgrading at the gate is what makes this safe under
        # concurrency — `claim_upgrade/1` flips status atomically so the
        # second racer sees :upgrading here and bails.
        {:error, :concurrent_upgrade}

      %Machine{status: status} when status not in [:running, :degraded, :stopped] ->
        {:error, {:bad_status, status}}

      %Machine{} = machine ->
        case claim_upgrade(machine) do
          {:ok, machine} ->
            do_recreate(harness, Repo.preload(machine, :fly_detail))

          {:error, :concurrent_upgrade} = err ->
            err
        end
    end
  end

  # Atomically transition `machine.status` to `:upgrading`, refusing if
  # something else already moved the row out from under us. Postgres
  # `UPDATE ... WHERE status = ?` is the compare-and-swap: the second
  # caller's update matches zero rows because the first caller already
  # changed status. No row-level lock needed; CAS handles the race.
  defp claim_upgrade(%Machine{id: id, status: from_status, harness_id: harness_id}) do
    q = from(m in Machine, where: m.id == ^id and m.status == ^from_status)

    case Repo.update_all(q, set: [status: :upgrading, updated_at: DateTime.utc_now()]) do
      {1, _} ->
        # CAS succeeded — log the transition so the timeline carries
        # it. We can't go through Lifecycle because the row update
        # already happened atomically; just stamp the history row
        # directly. Source is `:brains` (the recreate flow's owner);
        # reason names the from→to so a reader can spot the upgrade.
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
          |> GBrain.Harnesses.MachineTransition.changeset()
          |> Repo.insert()

        _ = broadcast_status(%Harness{id: harness_id}, :upgrading)

        {:ok, machine}

      {0, _} ->
        {:error, :concurrent_upgrade}
    end
  end

  defp do_recreate(%Harness{} = harness, %Machine{} = machine) do
    adapter = MachineAdapter.adapter()
    name = adapter_name(harness)
    labels = build_labels(harness)
    tenant_opts = adapter.per_call_opts(harness.id)
    plan = plan_for(harness)
    plan_opts = plan_opts(plan)
    {existing_external_id, volume_id} = machine_external_ids(machine, name)

    # Reuse the same gateway auth token across recreates — the volume
    # already has it written into openclaw.json from the original
    # provision. Minting a new one would also need a fresh
    # entrypoint write into the existing config; not worth the complexity.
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

    # Status is already :upgrading — claim_upgrade/1 set it atomically
    # and stamped the transition row before we got here. Nothing to
    # log here; proceed.

    # ensure_app is idempotent and self-healing on Fly — re-runs
    # the Flycast IP allocation + custom 6PN check, which catches
    # the case where a tenant app's IP was destroyed out-of-band
    # (we hit this on staging 2026-04-28 with brain 2). Cheap on
    # Docker (no-op).
    with :ok <- adapter.ensure_app(harness.id),
         {:ok, %{id: new_external_id, endpoint: endpoint}} <-
           adapter.create_machine(
             name,
             [
               env: build_env(harness, auth_token),
               labels: labels,
               volume_id: volume_id,
               health_check_path: "/health"
             ] ++
               tenant_opts ++ plan_opts.machine
           ),
         {:ok, machine} <-
           persist_running_machine(harness, machine, machine.adapter, new_external_id,
             endpoint: endpoint,
             volume_id: volume_id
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
  destroys its machine + volume, then deletes the brain row (cascades
  to entitlement and machine_fly_details via FK on_delete: :delete_all).

  Order matters: Stripe is canceled BEFORE the compute teardown so a
  hung Fly destroy can't strand a paying customer with no resource.
  Stripe failures are logged but non-fatal — the destroy still
  proceeds. Operators should check the timeline event for any
  `stripe_cancel_error` metadata after a delete.

  Opts:
    * `:cancel_subscription` — default `true`. Set `false` to skip
      Stripe (used in tests, or when the sub is already canceled).
    * `:confirmed_by_user_id` — recorded on the Lifecycle event for
      audit. Required when called from the UI; optional for ops.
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
        # Final signal for watchers (org-deletion confirmation page,
        # any LV subscribed to this brain). The brain row is gone, so
        # we can't transition the lifecycle status to :destroyed via
        # Lifecycle (it'd fail) — broadcast directly.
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
  its captured output. Adapter-agnostic: `docker exec` in dev,
  `fly machine exec` in staging/prod.

  ## Two legitimate roles only

    1. **Bootstrap channel** — actions that genuinely cannot go
       through the OpenClaw protocol because the protocol isn't yet
       usable. Today the only such caller is
       `GBrain.OpenClaw.Pairing.default_approve/4`: pairing approval
       can't go over the protocol because pairing is what authorizes
       the protocol.

    2. **Operator escape hatch** — the debug surface behind
       `mix gbrain.harness.exec`, `mix gbrain.harness.info`, and
       `mix gbrain.harness.ask`, used by humans and AI agents when
       something is wedged.

  ## What this is *not*

  A substitute for missing OpenClaw protocol primitives. If you're
  reaching for `Harnesses.exec/2` to write files in `/data`, register
  cron jobs, or drive supervisord, the fix is to expose the
  behavior as an OpenClaw RPC, not to shell in. The
  `mix gbrain.email_recipe.migrate` task is an example of the smell
  it's a one-shot migration kept on this path because the
  alternative (building RPCs for code about to be deleted) wasn't
  worth it. New features don't get that pass.

  The allowlist is enforced by `GBrainCredo.RestrictHarnessesExec` at
  `credo_checks/restrict_harnesses_exec.ex` — new callers outside the
  allowlist surface as Credo findings on the PR.

  ## Returns

    * `{:ok, output}` on success.
    * `{:error, :no_machine}` if the brain has never been provisioned.
    * `{:error, :no_external_id}` if the machine row exists but has no
      provider id stamped yet.
  """
  @spec exec(Harness.t(), [String.t()]) :: {:ok, String.t()} | {:error, term()}
  def exec(%Harness{} = harness, cmd) when is_list(cmd) do
    case current_machine(harness) do
      nil ->
        {:error, :no_machine}

      %Machine{external_id: nil} ->
        {:error, :no_external_id}

      %Machine{external_id: external_id} ->
        adapter = MachineAdapter.adapter()
        adapter.exec(external_id, cmd, adapter.per_call_opts(harness.id))
    end
  end

  @doc """
  Recover a brain whose runtime image is stale or whose underlying
  container is wedged. Equivalent to `recreate_machine/1` but stamps
  the timeline with `source: :recovery_worker` so an operator can
  tell "this transition was a deliberate recovery, not a routine
  upgrade." The volume is preserved; only the container is replaced.

  Use when the brain's gateway no longer responds (HTTP /health
  closed, WS upgrade :closed) and `repair_endpoint/1` isn't enough —
  the runtime itself needs a current image.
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
  adapter's *current* configuration, without destroying or
  recreating the machine. Used when a config change in the
  mothership (port, hostname format) has invalidated existing rows.

  Cheaper than `recreate_machine/1` — no machine destruction, no
  volume recreation, no agent re-bootstrap. The trade-off is that
  the underlying machine still runs the *original* runtime image
  it was provisioned with; this only fixes mothership-side rot.
  Recreate when the brain itself needs a newer image.

  Logs an event row on the brain's timeline (source: `:repair_worker`)
  so the recovery is visible alongside lifecycle transitions.
  """
  @spec repair_endpoint(Harness.t()) :: {:ok, Machine.t()} | {:error, term()}
  def repair_endpoint(%Harness{} = harness) do
    adapter = MachineAdapter.adapter()
    name = adapter_name(harness)

    case current_machine(harness) do
      nil ->
        {:error, :no_machine}

      %Machine{} = machine ->
        with {:ok, %{host: _, port: _} = endpoint} <-
               adapter.endpoint_for(name, adapter.per_call_opts(harness.id)),
             {:ok, updated} <- store_endpoint_url(machine, endpoint),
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
  # Markdown pages the in-container agent writes under `/data/brain/`
  # via gbrain's brain-ops contract — people, companies, meetings,
  # concepts, civic, etc. Read-only surface for the workspace UI.
  #
  # The actual fetching is HTTP+JWT to the openclaw plugin's notes
  # server — see `GBrain.OpenClaw.Notes` for the transport, and
  # `docs/plans/openclaw-workspace-surfaces.md` for the design.
  # The functions below are passthroughs so the LiveView (and any
  # other web caller) doesn't have to import the protocol layer.

  @doc """
  List markdown notes on a brain's volume. Returns a list of maps
  shaped `%{path: "watches/sf-rules-committee/2026-04-22--abc.md",
  bytes: 1234, mtime: ~U[...]}` ordered newest first.

  Paths are relative to the notes root. The notes viewer uses them
  to build per-section groupings (the first path segment is the
  watch slug, e.g. `watches/<slug>/...`).

  Returns `{:error, :no_machine}` if the brain isn't provisioned.
  """
  @spec list_notes(Harness.t()) :: {:ok, [map()]} | {:error, term()}
  def list_notes(%Harness{} = harness) do
    GBrain.OpenClaw.Notes.list(harness)
  end

  @doc """
  Read a single markdown note from a brain's volume. `path` is the
  same relative path returned by `list_notes/1` (e.g.
  `"watches/sf-rules-committee/2026-04-22--abc.md"`).

  Refuses paths that contain `..`, start with `/`, or don't end in
  `.md`. The plugin's HTTP server enforces the same constraints
  server-side, but rejecting at the mothership boundary saves a
  round trip on obviously-bad input.
  """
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
    name = adapter_name(harness)
    tenant_opts = adapter.per_call_opts(harness.id)

    case current_machine(harness) do
      nil ->
        :ok

      %Machine{} = machine ->
        machine = Repo.preload(machine, :fly_detail)

        # Order: machine → volume → app (Fly only). On Fly, destroying
        # the app cascades, but we delete machine + volume first
        # explicitly so the per-resource pre-flight checks can run.
        with {external_id, volume_id} <- machine_external_ids(machine, name),
             :ok <- maybe_destroy_machine(adapter, external_id, tenant_opts),
             :ok <- maybe_destroy_volume(adapter, volume_id, tenant_opts),
             :ok <- adapter.destroy_app(harness.id),
             {:ok, _} <- Repo.delete(machine) do
          :ok
        end
    end
  end

  # ── Agent presence ──────────────────────────────────────────────

  # Once a brain has been silent for this long without a presence diff
  # or meta update, we treat it as unreachable on a cold mount even if
  # `last_agent_status == :ok`. The plugin pings every 30s; a 90s
  # window covers 3 missed beats — enough slack for transient network
  # blips, tight enough to not lie.
  @agent_staleness_threshold_ms 90_000

  @doc """
  Derives the user-facing status pill for a brain. Composes the
  operator-intent (`machines.status`) with observed reality
  (`last_agent_status`, freshness) — see
  `docs/plans/harness-health.md → Data model`.

  Returns one of:

    * `:no_machine` — brain has never been provisioned
    * `:pending` / `:provisioning` / `:upgrading` / `:stopped` / `:destroyed` —
      lifecycle states; render directly, agent presence is irrelevant
    * `:running` — machine is running AND the agent is reporting
      healthy presence within the freshness window
    * `:degraded` — machine is running, agent is connected, but its
      gateway_ok flag says otherwise (event loop hung)
    * `:unreachable` — machine is running but the agent isn't
      reporting (presence dropped or never arrived)

  Pure function over the brain's preloaded machine row. The LiveView
  may also have live presence diffs in its assigns; those override
  this derivation. This is the cold-mount fallback.
  """
  @spec derive_status(Harness.t(), DateTime.t()) :: atom()
  def derive_status(%Harness{} = harness, now \\ DateTime.utc_now()) do
    case current_machine(harness) do
      nil -> :no_machine
      %Machine{status: lifecycle} when lifecycle != :running -> lifecycle
      %Machine{} = machine -> derive_running_machine_status(machine, now)
    end
  end

  defp derive_running_machine_status(%Machine{} = machine, now) do
    cond do
      stale?(machine.last_agent_at, now) ->
        :unreachable

      machine.last_agent_status == :degraded ->
        :degraded

      machine.last_agent_status == :ok ->
        :running

      # No presence ever recorded; the machine is "running" per the
      # adapter but we have no proof from the agent itself yet. Tell
      # the user we don't know rather than asserting "Running."
      true ->
        :unreachable
    end
  end

  defp stale?(nil, _now), do: true

  defp stale?(%DateTime{} = at, %DateTime{} = now) do
    DateTime.diff(now, at, :millisecond) > @agent_staleness_threshold_ms
  end

  # Crash-loop threshold: at least this many `exit` events from the
  # adapter's recent history within the rolling window flip the
  # diagnosis to `:crash_looping`. Fly's restart cap is 10; we trip
  # well before that so the UI shows trouble while restarts are still
  # happening rather than after Fly gives up.
  @crash_loop_min_exits 3
  @crash_loop_window_seconds 300

  @typedoc """
  Tagged result from `compute_health/1`. Each tag carries a small
  detail map the UI + mix tasks render — `details` shape depends on
  the tag.

    * `:ok` — machine is started, no recent crashes
    * `:crash_looping` — multiple recent exit events; container is
      restart-looping. Fly stops restarting after 10; details.cap
      tells you whether we've already hit that.
    * `:stopped` — machine exists but isn't running and isn't
      crash-looping (was deliberately stopped, or has been quiet
      long enough that we're past the crash window).
    * `:missing` — no machine row, or the provider says 404. Carries
      a reason so the UI can pick the right copy.
    * `:error` — couldn't reach the provider. UI shows a transient
      "couldn't read brain status" rather than asserting health.
  """
  @type compute_health_tag :: :ok | :crash_looping | :stopped | :missing | :error
  @type compute_health ::
          {:ok, map()}
          | {:crash_looping, map()}
          | {:stopped, map()}
          | {:missing, map()}
          | {:error, term()}

  @doc """
  Read the compute-layer health of a brain — what the runtime
  platform (Fly / Docker) thinks about its machine, separate from
  whether the agent is checking in. See
  `docs/plans/harness-diagnostics.md` for why this is its own signal.

  One adapter call (a GET on Fly, a `docker inspect` in dev). Pure
  read; never mutates state. Safe to call from a user-visible error
  path because the cost is one HTTP request.

  Returns a tagged tuple — see `t:compute_health/0`. Callers consume
  the tag to pick UI copy; the detail map is for diagnostic surfaces
  (mix task output, brain detail banner).

  ## Auth + tenant isolation

  This function takes a `Brain` struct, not an id. Web callers MUST
  authorize the user against the brain *before* loading the struct
  (see `GBrainWeb.Workspace.HarnessAccess.authorize/2`); we trust the
  struct as already-vouched-for here. The adapter's `per_call_opts/1`
  callback computes the per-tenant scope (Fly returns
  `[app_name: tenant_app_name!(harness.id)]`), so the HTTP call can
  only ever ask about *this* brain's app — there's no way to widen
  scope by passing a different brain id mid-flight.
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

        # Wrap the adapter call so a host-platform hiccup (Fly API
        # down, rate-limited, network blip) never crashes the chat
        # page. The user-facing fallback is "couldn't read the
        # brain's host, try again." Diagnostic mix tasks see the
        # same tagged tuple.
        try do
          case adapter.inspect_machine(external_id, adapter.per_call_opts(harness.id)) do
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
  details. Renders the same in mix-task output and in the brain
  detail banner so operators see the same plain English everywhere.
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

  @doc """
  Writes the cached agent-health columns for a brain. Called by
  `HarnessAgentChannel` on join, on meta updates, and on leave so the
  sidebar can render a believable status before the first
  Phoenix.Presence diff lands on a cold mount.

  Silently no-ops if the brain has no machine row (e.g. the brain
  was destroyed mid-disconnect). Logs but does not crash on
  changeset errors — channel callbacks should not bring down a
  brain's connection over a write hiccup.
  """
  @spec update_agent_health(integer(), map()) :: :ok
  def update_agent_health(harness_id, attrs) when is_integer(harness_id) and is_map(attrs) do
    # Heartbeats arrive every ~30s. Any failure (bad changeset, missing
    # machine, transient DB error) drops the beat instead of crashing
    # the channel callback — the next beat will overwrite in 30s.
    try do
      do_update_agent_health(harness_id, attrs)
    rescue
      e ->
        require Logger

        Logger.warning(
          "[Harnesses.update_agent_health] dropped heartbeat for harness=#{harness_id}: " <>
            Exception.message(e)
        )

        :ok
    catch
      kind, reason ->
        require Logger

        Logger.warning(
          "[Harnesses.update_agent_health] dropped heartbeat for harness=#{harness_id} (#{kind}): " <>
            inspect(reason)
        )

        :ok
    end
  end

  defp do_update_agent_health(harness_id, attrs) do
    case Repo.get_by(Machine, harness_id: harness_id) do
      nil ->
        :ok

      %Machine{} = machine ->
        attrs = Map.reject(attrs, fn {_k, v} -> is_nil(v) end)

        machine
        |> Machine.agent_health_changeset(attrs)
        |> Repo.update()
        |> case do
          {:ok, _} ->
            :ok

          {:error, changeset} ->
            require Logger

            Logger.warning(
              "[Harnesses.update_agent_health] could not write for harness=#{harness_id}: " <>
                inspect(changeset.errors)
            )

            :ok
        end
    end
  end

  # ── Agent calls ─────────────────────────────────────────────────

  @doc """
  Ask a brain's agent for its skill inventory. Routes through
  `AgentControl` so the brain's `agent` enum picks the right protocol
  client and credential lookup.

  Requires a current machine with a stored `endpoint_url` and an
  agent-credential row. Returns the raw payload from the agent (for
  openclaw, an openclaw `SkillStatusReport`); the LiveView shapes it
  for display.
  """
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

  @doc """
  Return the brain's scheduled cron jobs. Same RPC pattern as
  `list_skills/1`: speaks to the brain's agent gateway over the
  protocol layer (`cron.list` JSONRPC over openclaw's WS — built-in
  openclaw method, no plugin handler needed).

  Response shape (from openclaw 2026.4.x — confirmed by hitting the
  cron CLI inside a brain container):

      %{
        "jobs" => [
          %{
            "id" => "uuid",
            "name" => "Morning briefing",
            "description" => "weekday morning roundup",
            "enabled" => true,
            "schedule" => %{"kind" => "cron", "expr" => "0 9 * * 1-5"},
            "payload" => %{"kind" => "agentTurn", "message" => "..."},
            "state" => %{"nextRunAtMs" => 1778144400000}
          }
        ],
        "total" => 1,
        "hasMore" => false
      }

  The schedule LiveView is the only consumer; it renders the cron
  via `GBrain.Cron.Humanize`.
  """
  @spec list_schedules(Harness.t()) :: {:ok, map()} | {:error, term()}
  def list_schedules(%Harness{} = harness) do
    # HTTP+JWT path — no ensure_paired handshake, hackney connection
    # pooled. Warm calls land at ~10-15ms; the WS-RPC version paid
    # ~200-400ms per call for the gateway protocol's Ed25519 device
    # challenge + scope auth, on every page load.
    GBrain.OpenClaw.Cron.list(harness)
  end

  @doc """
  The current machine row for a brain, ready for an agent RPC call —
  i.e. provisioned and carrying an `endpoint_url`. Returns
  `{:error, :no_machine}` or `{:error, :no_endpoint_url}` otherwise.

  Public so per-agent modules (e.g. `GBrain.OpenClaw`) can resolve the
  brain's endpoint without re-implementing the lookup.
  """
  @spec endpoint(Harness.t()) :: {:ok, Machine.t()} | {:error, term()}
  def endpoint(%Harness{} = harness) do
    case current_machine(harness) do
      nil -> {:error, :no_machine}
      %Machine{endpoint_url: nil} -> {:error, :no_endpoint_url}
      %Machine{} = machine -> {:ok, machine}
    end
  end

  @doc """
  Endpoint (`%{host:, port:}`) for the brain's in-container notes
  HTTP server. Computed by the same MachineAdapter that provisioned
  the machine, so each adapter encapsulates its own port-mapping
  convention (Docker host-port-map, Fly direct 6PN port).

  Returns `{:error, :no_machine}` if the brain isn't provisioned.
  """
  @spec notes_endpoint(Harness.t()) ::
          {:ok, %{host: String.t(), port: integer()}} | {:error, term()}
  def notes_endpoint(%Harness{} = harness) do
    with {:ok, %Machine{}} <- endpoint(harness) do
      adapter = MachineAdapter.adapter()
      name = adapter_name(harness)
      tenant_opts = adapter.per_call_opts(harness.id)
      adapter.notes_endpoint_for(name, tenant_opts)
    end
  end

  @doc """
  The auth token a brain uses to talk to its agent's gateway. Returns
  `{:error, :no_credentials}` if the brain has no agent credentials
  yet (provision in flight).

  Public so per-agent modules can authenticate WS calls.
  """
  @spec auth_token(Harness.t()) :: {:ok, String.t()} | {:error, :no_credentials}
  def auth_token(%Harness{} = harness) do
    case GBrain.AgentControl.credentials_for(harness) do
      nil -> {:error, :no_credentials}
      %{auth_token: token} -> {:ok, token}
    end
  end

  @doc """
  Compare live Fly state against the brains DB and return a list of
  drift findings. Used by `GBrain.Workers.TenantAppDrift` (the cron
  janitor) to flag orphaned tenant apps, missing apps, and unknown
  apps that don't fit any expected pattern.

  Returns a `{:ok, %{orphans: [...], missing: [...], unknown: [...]}}`.
  Empty lists in all three keys = clean.

  Categories:
    * `:orphans` — Fly app matches `is_tenant_app?` for this target,
      but no `Brain` row exists with the matching id. Either a leftover
      from a failed teardown, or a tenant the mothership lost track of.
    * `:missing` — `Brain` row says the brain has a Fly machine, but
      Fly doesn't have the corresponding tenant app. Brain is broken
      / stuck / never finished provisioning.
    * `:unknown` — Fly app in the org that isn't the mothership, isn't
      a tenant app for this target, and isn't in the operator
      allowlist (`:gbrain, :fly, :allowlisted_apps` config). Probably
      a Postgres cluster or some other operator-managed workload that
      should be added to the allowlist; could also be a stranger
      workload to investigate.

  Returns `{:ok, :not_applicable}` when the configured adapter doesn't
  do org-wide listings (Docker dev, Stub tests). Returns
  `{:error, reason}` if the platform call fails.
  """
  @spec audit_tenant_drift() ::
          {:ok, :not_applicable | MachineAdapter.drift()} | {:error, term()}
  def audit_tenant_drift do
    known_harness_ids =
      Harness
      |> select([b], b.id)
      |> Repo.all()

    MachineAdapter.adapter().audit_drift(known_harness_ids)
  end

  # ── Internals ───────────────────────────────────────────────────

  # Adapters receive a string identifier for naming (containers,
  # volumes, machines). We use `b<id>` — short, integer-derived,
  # stable across renames of `brain.name`.
  defp adapter_name(%Harness{id: id}), do: "b#{id}"

  defp ensure_machine_record(%Harness{id: harness_id}, adapter_kind) do
    case Repo.get_by(Machine, harness_id: harness_id) do
      %Machine{} = existing ->
        {:ok, existing}

      nil ->
        %{harness_id: harness_id, adapter: adapter_kind, status: :pending}
        |> Machine.create_changeset()
        |> Repo.insert()
    end
  end

  defp store_external_id(%Machine{} = machine, external_id) when is_binary(external_id) do
    machine
    |> Machine.external_id_changeset(external_id)
    |> Repo.update()
  end

  defp store_external_id(machine, _), do: {:ok, machine}

  defp upsert_adapter_details(%Machine{id: machine_id}, :fly, %Harness{} = harness, %{
         machine_external_id: external_id,
         volume_id: volume_id,
         endpoint: endpoint
       }) do
    app_name = GBrain.Infra.Adapters.Fly.Safety.tenant_app_name!(harness.id)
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

  defp upsert_adapter_details(%Machine{}, :docker, %Harness{}, _), do: :ok

  # Labels every adapter-managed resource gets stamped with so we can
  # find what we own (vs. unrelated containers/volumes) and which brain
  # owns each one. See GBrain.Infra.Adapters.Docker.@moduledoc.
  defp build_labels(%Harness{id: id}) do
    [
      {"app", "gbrain"},
      {"gbrain.harness_id", Integer.to_string(id)}
    ]
  end

  # Env passed into the brain runtime container. Includes the per-brain
  # gateway auth token (Phase 2 control channel) so the entrypoint can
  # stamp it into openclaw.json before supervisord starts the gateway,
  # plus the Host URL the openclaw-to-gbrain-host plugin uses to phone
  # home for presence (see docs/plans/harness-health.md).
  defp build_env(%Harness{} = harness, auth_token) when is_binary(auth_token) do
    base = [
      {"HARNESS_ID", Integer.to_string(harness.id)},
      {"GATEWAY_AUTH_TOKEN", auth_token},
      {"GBRAIN_HOST_URL", gbrain_host_url()}
    ]

    # Forward the GBrain Host's Anthropic key so the in-container entrypoint
    # can write openclaw's auth-profiles.json. Without this every chat fails
    # with "No API key found for provider anthropic".
    case System.get_env("ANTHROPIC_API_KEY") do
      key when is_binary(key) and key != "" -> base ++ [{"ANTHROPIC_API_KEY", key}]
      _ -> base
    end
  end

  # The WS URL of this Host that brain-side plugins (currently the
  # openclaw-to-gbrain-host presence plugin) use to phone home. In dev
  # we route through `host.docker.internal` so containers can reach
  # the Phoenix server running on the host. In Fly we use the public
  # WSS URL — brains land on the same Fly app's machines and connect
  # over the public HTTPS endpoint, no 6PN required for the inbound
  # direction (auth is the per-brain token).
  defp gbrain_host_url do
    Application.get_env(:gbrain, :gbrain_host_url) ||
      default_gbrain_host_url()
  end

  defp default_gbrain_host_url do
    config = Application.get_env(:gbrain, GBrainWeb.Endpoint, [])
    url_cfg = Keyword.get(config, :url, [])
    host = Keyword.get(url_cfg, :host, "localhost")
    port = Keyword.get(url_cfg, :port) || Keyword.get(config, :http, [])[:port] || 4300
    scheme = if Keyword.get(url_cfg, :scheme) == "https", do: "wss", else: "ws"

    # Inside Docker, "localhost" resolves to the container itself.
    # Rewrite to host.docker.internal so the brain can reach the Host
    # running on the developer's machine. In prod the configured host
    # is the public hostname and we leave it alone.
    final_host =
      case host do
        "localhost" -> "host.docker.internal"
        "127.0.0.1" -> "host.docker.internal"
        other -> other
      end

    # Omit the default port — `wss://host:443` is technically legal but
    # confuses some HTTP/2 stacks (Fly's edge has been observed to flake
    # on it for WS upgrades; standard form is just `wss://host`).
    default_port? = (scheme == "wss" and port == 443) or (scheme == "ws" and port == 80)

    if default_port? do
      "#{scheme}://#{final_host}"
    else
      "#{scheme}://#{final_host}:#{port}"
    end
  end

  # Mint or load the brain's openclaw gateway auth token. Idempotent: a
  # second call on the same brain returns the existing ciphertext's
  # plaintext (Cloak round-trips it on read). The runtime entrypoint
  # writes the same token into the volume's openclaw.json on first
  # boot — so reusing the token across recreates is exactly what keeps
  # the brain reachable after a `mix gbrain.runtime.upgrade`.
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

  defp store_endpoint_url(%Machine{} = machine, %{host: host, port: port})
       when is_binary(host) and is_integer(port) do
    url = "ws://#{host}:#{port}"

    machine
    |> Machine.endpoint_url_changeset(url)
    |> Repo.update()
  end

  defp store_endpoint_url(machine, _), do: {:ok, machine}

  defp machine_external_ids(%Machine{adapter: :fly, fly_detail: %MachineFlyDetail{} = detail}, _),
    do: {detail.fly_machine_id, detail.volume_id}

  # Docker adapter convention: container name == volume name == "gbrain-<brain-name>".
  # Prefer the actual external_id stamped by `provision/1`; fall back to the
  # derived name for legacy rows that pre-date the external_id column.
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

  # Resolve which plan a brain runs on. Today every brain uses the
  # default plan because we don't persist the plan a customer
  # purchased; the checkout flow tracks `plan_id` through Stripe
  # metadata only. When `Brain.plan_id` is added, swap this for
  # `Plans.get(harness.plan_id) || Plans.default()`.
  defp plan_for(%Harness{}), do: GBrain.Plans.default()

  # Translate the plan's `docker:` and `fly:` blocks into adapter opts
  # for `create_machine` and `create_volume`. The Fly adapter consumes
  # `:image`, `:size`, `:memory_mb`, and `:size_gb`; the Docker adapter
  # only consumes `:image` and ignores the rest.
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
