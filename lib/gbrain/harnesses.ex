defmodule GBrain.Harnesses do
  use Boundary,
    # Application context. Allowed to call into the parent `GBrain`
    # context (Machines, Repo, Plans, AgentControl, …) but NOT into
    # `GBrain.Infra` — compute lives behind `GBrain.Machines`. Any
    # call from `GBrain.Harnesses.*` to `GBrain.Infra.*` fails
    # `mix compile --warnings-as-errors`; refactor through
    # `Machines.http_*`, `Machines.exec`, `Machines.provision`, etc.
    #
    # The protocol layer for talking into a harness's openclaw runtime
    # lives inside this boundary as `GBrain.Harnesses.OpenClaw.*` —
    # mothership reaches into OpenClaw, never the other way around. A
    # future Hermes runtime would slot in as `GBrain.Harnesses.Hermes.*`
    # under the same boundary.
    deps: [GBrain],
    exports: [
      Chat,
      Chats,
      Entitlement,
      Events,
      Harness,
      Lifecycle,
      AdminBus,
      Message,
      Messages,
      PendingRegistry,
      OpenClaw,
      OpenClaw.Config.MothershipFields,
      OpenClaw.Credential,
      OpenClaw.Pairing,
      OpenClaw.Policy,
      OpenClaw.SecurityAudit,
      SecurityFinding,
      SmokeTest
    ]

  @moduledoc """
  Harnesses: the runtime instance owned by an org. A harness has at most one
  Stripe subscription (via `Harnesses.Entitlement`) and at most one
  compute machine (via `harnesses.machine_id` → `GBrain.Machines.Machine`).

  Harnesses are addressed by integer primary key (no slugs). Adapters
  receive a string `name` derived from the unified `machines.id`
  (`gbrain-machine-<id>`) so naming is stable across compute layers.

  Application contexts speak only to `GBrain.Machines` for compute —
  this context never imports the adapter behaviour directly.
  """

  import Ecto.Query
  alias GBrain.Repo
  alias GBrain.Harnesses.{Harness, Entitlement, Events}
  alias GBrain.Machines
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.OpenClaw.Credential, as: OpenClawCredential
  alias GBrain.Orgs.Org
  alias GBrain.Plans

  # OpenClaw gateway's HTTP server inside the harness container. The
  # brain-content plugin server (POST /gbrain/call/<tool>, GET
  # /gbrain/cron) lives on 18790 and is owned by the modules under
  # `GBrain.Harnesses.OpenClaw.*` (GBrainCall + Cron). Adapters map
  # both onto reachable host:ports via `Machines.http_*`.
  @harness_gateway_port 18_789
  @harness_plugin_port 18_790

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

  # Inference attachments happen in `record_entitlement/3` — the first
  # point where the plan is known. A harness without an entitlement
  # (mid-creation, synthetic test fixture) has no attachment by design.

  defp waitlist_passes?(nil), do: false
  defp waitlist_passes?(user), do: GBrain.Waitlist.approved?(user)

  @spec get(integer()) :: Harness.t() | nil
  def get(id), do: Repo.get(Harness, id)

  @spec list_for_org(Org.t()) :: [Harness.t()]
  def list_for_org(%Org{id: org_id}) do
    from(b in Harness, where: b.org_id == ^org_id, order_by: [asc: b.name])
    |> Repo.all()
  end

  @doc """
  The most recently inserted harness in an org, or nil. Used by the
  promo controller's `redirect_to_user_harness` so a return visitor
  who just provisioned a brain lands on that brain, not whichever
  older one happens to sort first by name.
  """
  @spec most_recent_for_org(Org.t()) :: Harness.t() | nil
  def most_recent_for_org(%Org{id: org_id}) do
    from(h in Harness, where: h.org_id == ^org_id, order_by: [desc: h.inserted_at], limit: 1)
    |> Repo.one()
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

  @doc """
  Insert (or update if already present) the harness's entitlement
  row. `plan_id` points at `priv/plans/<plan_id>/plan.md` — the
  plan file declares the inference semantics (allowance, key
  source, machine size). `allowance_cents` is also stamped at
  signup for hot-path lookup without crossing back into the plan
  catalog on every request.

  Options:

    * `:trial_ends_at` — `DateTime.t()` for comp / trial entitlements
      (no Stripe subscription, but the harness should be cleaned up
      after that date).
  """
  @spec record_entitlement(Harness.t(), String.t() | nil, String.t() | nil, keyword()) ::
          {:ok, Entitlement.t()} | {:error, Ecto.Changeset.t()}
  def record_entitlement(
        %Harness{id: harness_id},
        stripe_subscription_id,
        plan_id \\ nil,
        opts \\ []
      ) do
    plan = plan_id && GBrain.Plans.get(plan_id)
    allowance_cents = plan && plan.inference.allowance_cents

    # Snapshot the plan's runtime config onto the entitlement so the
    # brain is self-describing. After this row exists, the plan file
    # is no longer consulted to decide what the brain runs as — edits
    # to the plan file only affect entitlements created after the edit.
    # See docs/plans/decouple-brain-config-from-plans.md.
    runtime = plan_runtime_snapshot(plan)

    attrs =
      %{
        harness_id: harness_id,
        stripe_subscription_id: stripe_subscription_id,
        plan_id: plan_id,
        allowance_cents: allowance_cents,
        trial_ends_at: Keyword.get(opts, :trial_ends_at)
      }
      |> Map.merge(runtime)

    result =
      case Repo.get_by(Entitlement, harness_id: harness_id) do
        nil ->
          attrs
          |> Entitlement.changeset()
          |> Repo.insert()

        %Entitlement{} = existing ->
          # On update, refresh runtime config only when the existing row
          # has nil there — never silently retarget a brain that's
          # already snapshotted. This keeps plan-file edits from leaking
          # through the `record_entitlement` re-call path.
          update_attrs =
            attrs
            |> Map.take([:stripe_subscription_id, :plan_id, :allowance_cents, :trial_ends_at])
            |> Map.merge(refresh_runtime_only_if_nil(existing, runtime))

          existing
          |> Entitlement.update_changeset(update_attrs)
          |> Repo.update()
      end

    # Stamp the inference attachments. Idempotent: only inserts when no
    # row exists for (harness, provider).
    with {:ok, _ent} <- result,
         %Harness{} = harness <- Repo.get(Harness, harness_id) do
      :ok = GBrain.Inference.Keys.attach_for_plan(harness, plan)
    end

    result
  end

  defp plan_runtime_snapshot(nil), do: %{}

  defp plan_runtime_snapshot(plan) do
    %{
      # `Plans.docker_image/1` resolves `:runtime_image_overrides` —
      # the env-specific mapping that swaps a plan-file image string
      # for its per-target equivalent (e.g. `gbrain-runtime-openclaw`
      # → `gbrain-runtime-openclaw-prod` on production). Snapshotting
      # the raw plan field would store an unresolvable image string
      # on prod; the machine row stamps the resolved value, drift
      # would then always report mismatch on every brain. Always go
      # through the resolver.
      docker_image: plan_docker_image_or_nil(plan),
      fly_size: get_in(plan, [Access.key(:fly), Access.key(:size)]),
      memory_mb: get_in(plan, [Access.key(:fly), Access.key(:memory_mb)]),
      volume_gb: get_in(plan, [Access.key(:fly), Access.key(:volume_gb)])
    }
    |> Enum.reject(fn {_, v} -> is_nil(v) end)
    |> Map.new()
  end

  defp plan_docker_image_or_nil(%{docker: %{image: image}}) when is_binary(image) do
    Plans.docker_image(%{docker: %{image: image}})
  end

  defp plan_docker_image_or_nil(_), do: nil

  defp refresh_runtime_only_if_nil(%Entitlement{} = ent, runtime) do
    Enum.reduce(runtime, %{}, fn {k, v}, acc ->
      if is_nil(Map.get(ent, k)), do: Map.put(acc, k, v), else: acc
    end)
  end

  @doc """
  True when this harness is on a Bring Your Own Key plan AND the
  user paying for its org has no inference key on file. Used by the
  workspace LiveViews as a hard gate: any brain-detail route checks
  this and redirects to `/workspace/harnesses/:id/setup-key` when
  it returns true.

  Platform-key brains (Explorer / Researcher / Savant) short-circuit
  to `false` on the plan check — they never see the wizard.
  """
  @spec needs_inference_key_setup?(Harness.t()) :: boolean()
  def needs_inference_key_setup?(%Harness{} = harness) do
    plan = plan_for(harness)

    if plan.inference[:customer_key] == true do
      not GBrain.Inference.Keys.attached?(harness.id, :anthropic) and
        not GBrain.Inference.Keys.attached?(harness.id, :openai)
    else
      false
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

  def app_health(%Harness{}, %Machine{external_id: ext} = machine) when is_binary(ext) do
    machine
    |> Machines.http_get(@harness_gateway_port, "/healthz", retry: false, receive_timeout: 5_000)
    |> classify_health_response()
  end

  def app_health(%Harness{}, %Machine{}), do: :unknown

  @doc """
  Mothership-side L2 plugin probe — verifies the in-container
  `openclaw-to-gbrain-host` plugin is actually serving on its port.
  Separate from `app_health/2` because the gateway and the plugin
  are independent failure modes: the gateway can be perfectly happy
  while the plugin failed to load (this is what the openclaw 2026.5.12
  upgrade did to us). Customer-facing status pills should reflect
  gateway health (`app_health`); plugin health is an internal alert
  signal so we know to ship a fix before customers notice.

  A `401` is the healthy response — the plugin's auth layer is
  enforcing JWTs but the listener is alive. Any other status
  (including transport failure) means the plugin is broken.

  Returns one of:

    * `:ok` — plugin returned 401 (alive + auth-enforced)
    * `:degraded` — plugin returned some other 4xx/2xx (alive but wrong)
    * `:unreachable` — transport error / 5xx (plugin didn't bind)
    * `:unknown` — no machine row / no external_id (can't probe)
  """
  @spec plugin_health(Harness.t()) :: :ok | :degraded | :unreachable | :unknown
  def plugin_health(%Harness{} = harness), do: plugin_health(harness, current_machine(harness))

  @spec plugin_health(Harness.t(), Machine.t() | nil) ::
          :ok | :degraded | :unreachable | :unknown
  def plugin_health(%Harness{}, nil), do: :unknown
  def plugin_health(%Harness{}, %Machine{external_id: nil}), do: :unknown

  def plugin_health(%Harness{}, %Machine{external_id: ext} = machine) when is_binary(ext) do
    machine
    |> Machines.http_get(@harness_plugin_port, "/gbrain/cron",
      retry: false,
      receive_timeout: 5_000
    )
    |> classify_plugin_response()
  end

  def plugin_health(%Harness{}, %Machine{}), do: :unknown

  @doc """
  Map a probe response against `/gbrain/cron` (no JWT) into our
  health vocabulary. 401 means the plugin is alive — that's the
  healthy signal. Connection-refused / 5xx means the plugin didn't
  load (the openclaw 2026.5.12 failure mode).
  """
  @spec classify_plugin_response({:ok, Req.Response.t()} | {:error, term()}) ::
          :ok | :degraded | :unreachable
  def classify_plugin_response({:ok, %Req.Response{status: 401}}), do: :ok

  def classify_plugin_response({:ok, %Req.Response{status: status}}) when status >= 500,
    do: :unreachable

  def classify_plugin_response({:ok, %Req.Response{}}), do: :degraded
  def classify_plugin_response({:error, _}), do: :unreachable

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
  # Persistence + agent transport live in `GBrain.Harnesses.OpenClaw` so the
  # per-agent rule holds. Brains exposes thin delegates so the LiveView
  # has one context to import.

  defdelegate send_message(harness, chat, user, content), to: GBrain.Harnesses.Messages, as: :send

  defdelegate send_message(harness, chat, user, content, opts),
    to: GBrain.Harnesses.Messages,
    as: :send

  def list_messages(chat, opts \\ []), do: GBrain.Harnesses.Messages.list(chat, opts)

  def list_messages_before(chat, before_id, opts \\ []),
    do: GBrain.Harnesses.Messages.list_before(chat, before_id, opts)

  defdelegate thinking?(harness), to: GBrain.Harnesses.Messages, as: :pending?
  defdelegate system_message(harness, chat, content), to: GBrain.Harnesses.Messages, as: :system
  defdelegate inject_context(harness, chat, note), to: GBrain.Harnesses.Messages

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
    adapter_kind = Machines.adapter_kind()
    plan = plan_for(harness)
    entitlement = Repo.get_by(Entitlement, harness_id: harness.id)

    log(harness, "Resolving adapter: #{adapter_kind}")
    log(harness, "Resolved plan: #{plan.id} (#{plan.docker.image})")

    with {:ok, harness} <- ensure_machine_record(harness, adapter_kind),
         {:ok, machine} <-
           GBrain.Harnesses.Lifecycle.mark_provisioning(harness,
             source: :provision_worker,
             reason: "provision worker started"
           ),
         {:ok, auth_token} <- ensure_agent_credentials(harness),
         spec = build_spec(harness, machine, plan, entitlement, auth_token),
         _ <- log_persistent(harness, "Setting up your brain…"),
         {:ok, _machine} <- Machines.provision(machine, spec),
         _ <- log_persistent(harness, "Your brain is starting up…"),
         {:ok, machine} <-
           GBrain.Harnesses.Lifecycle.mark_running(harness,
             source: :provision_worker,
             reason: "machine started + endpoint stamped"
           ),
         _ <- log_persistent(harness, "Almost ready…"),
         :ok <- GBrain.AgentControl.ensure_paired(harness) do
      log_persistent(harness, "Your brain is ready")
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

  # Entitlement is the source of truth for runtime config; plan is
  # the creation-time template + fallback for entitlements that haven't
  # been backfilled yet. Once `mix gbrain.entitlements.backfill_runtime_config`
  # runs in an environment, the plan fallback is dead code there.
  # See docs/plans/decouple-brain-config-from-plans.md.
  defp build_spec(%Harness{} = harness, %Machine{} = machine, plan, entitlement, auth_token) do
    Map.merge(runtime_spec_for(entitlement, plan), %{
      env: build_env(harness, auth_token),
      health_check_path: "/healthz",
      labels: build_labels(harness, machine)
    })
  end

  @doc """
  Resolve the runtime portion of the provision spec (image/size/memory_mb/
  volume_gb), preferring the entitlement's snapshotted values and
  falling back to the plan for any nil column or when the entitlement
  is itself missing. Public so the unit tests can hit the precedence
  rules without spinning up a real provision flow.
  """
  @spec runtime_spec_for(Entitlement.t() | nil, map()) :: %{
          image: String.t() | nil,
          size: String.t() | nil,
          memory_mb: integer() | nil,
          volume_gb: integer() | nil
        }
  def runtime_spec_for(entitlement, plan) do
    %{
      image: ent_or_plan(entitlement, :docker_image, Plans.docker_image(plan)),
      size: ent_or_plan(entitlement, :fly_size, plan.fly.size),
      memory_mb: ent_or_plan(entitlement, :memory_mb, plan.fly.memory_mb),
      volume_gb: ent_or_plan(entitlement, :volume_gb, plan.fly.volume_gb)
    }
  end

  defp ent_or_plan(nil, _key, fallback), do: fallback
  defp ent_or_plan(%Entitlement{} = ent, key, fallback), do: Map.get(ent, key) || fallback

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
    plan = plan_for(harness)
    entitlement = Repo.get_by(Entitlement, harness_id: harness.id)
    {:ok, auth_token} = ensure_agent_credentials(harness)
    spec = build_spec(harness, machine, plan, entitlement, auth_token)

    log(harness, "[upgrade] removing existing container and starting on current image…")

    with {:ok, _machine} <- Machines.recreate(machine, spec),
         {:ok, machine} <-
           GBrain.Harnesses.Lifecycle.mark_running(harness,
             source: :provision_worker,
             reason: "machine recreated"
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
  its captured output. Thin facade over `Machines.exec/3` — the actual
  adapter call lives on `Machines` so cycle-bound submodules can use
  it without bouncing through this context.

  ## Identity (`:as` opt)

  On v2 brains (issue #263) the default identity is `:platform` (the
  mothership user); pass `as: :tenant` to act as the customer/agent
  user, `as: :root` for the rare kernel-y op. Legacy v1 brains
  default to `:gbrain`.
  """
  @spec exec(Harness.t(), [String.t()], keyword()) :: {:ok, String.t()} | {:error, term()}
  def exec(harness, cmd, opts \\ [])

  def exec(%Harness{} = harness, cmd, opts) when is_list(cmd) and is_list(opts) do
    case current_machine(harness) do
      nil -> {:error, :no_machine}
      %Machine{} = machine -> Machines.exec(machine, cmd, opts)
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

    # openclaw CLI runs as :tenant — its config lives under tenant's
    # HOME (/data/tenant/.openclaw) on v2 brains. See the note on
    # Pairing.default_readiness/2 for the full story.
    exec(harness, ["openclaw", "mcp", "set", slug, config], as: :tenant)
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

  # ── Brain content (pages / facts / entities / search) ──────────
  #
  # Thin wrappers over `GBrain.Harnesses.OpenClaw.GBrainCall` — the in-harness
  # MCP-tool passthrough. The brain-browser LiveViews (Lately /
  # People / Records / Timeline / Search) speak this surface; this
  # context boundary keeps them off of `GBrain.Harnesses.OpenClaw.*` directly.
  #
  # Shape preserved from the prior `GBrain.Memories.*` calls so the
  # LiveView migration is mostly find-and-replace.

  @doc """
  List pages in the harness's brain. `opts` forwarded as MCP args:
  `:limit`, `:type`, `:tag`, `:updated_after`, `:sort`.
  """
  @spec list_pages(Harness.t(), keyword()) :: {:ok, [map()]} | {:error, term()}
  def list_pages(%Harness{} = harness, opts \\ []) do
    args = opts |> Map.new() |> stringify_keys()

    case GBrain.Harnesses.OpenClaw.GBrainCall.call(harness, "list_pages", args) do
      {:ok, %{"pages" => pages}} when is_list(pages) -> {:ok, pages}
      {:ok, pages} when is_list(pages) -> {:ok, pages}
      {:ok, _other} -> {:ok, []}
      {:error, _} = err -> err
    end
  end

  @doc "Get one page by slug. Returns the full page map."
  @spec get_page(Harness.t(), String.t()) :: {:ok, map()} | {:error, term()}
  def get_page(%Harness{} = harness, slug) when is_binary(slug) do
    GBrain.Harnesses.OpenClaw.GBrainCall.call(harness, "get_page", %{"slug" => slug})
  end

  @doc """
  Hybrid search across the harness's brain. Returns the upstream
  search results — typically `[%{"slug" => ..., "title" => ...,
  "score" => ..., "snippet" => ...}, ...]`.
  """
  @spec search(Harness.t(), String.t(), keyword()) :: {:ok, [map()]} | {:error, term()}
  def search(%Harness{} = harness, query, opts \\ []) when is_binary(query) do
    args = opts |> Map.new() |> Map.put("query", query) |> stringify_keys()

    case GBrain.Harnesses.OpenClaw.GBrainCall.call(harness, "search", args) do
      {:ok, %{"results" => results}} when is_list(results) -> {:ok, results}
      {:ok, results} when is_list(results) -> {:ok, results}
      {:ok, _other} -> {:ok, []}
      {:error, _} = err -> err
    end
  end

  @doc """
  Read facts from the brain's per-source hot memory. Wraps the `recall`
  MCP tool. `opts` forwarded as MCP args: `:entity` (entity slug),
  `:since`, `:limit`, `:include_expired`, `:grep`.

  Returns a flat list of fact maps (the `recall` tool wraps them under
  `{"facts": [...]}` — this unwraps).
  """
  @spec list_facts(Harness.t(), keyword()) :: {:ok, [map()]} | {:error, term()}
  def list_facts(%Harness{} = harness, opts \\ []) do
    args = opts |> Map.new() |> stringify_keys()

    case GBrain.Harnesses.OpenClaw.GBrainCall.call(harness, "recall", args) do
      {:ok, %{"facts" => facts}} when is_list(facts) -> {:ok, facts}
      {:ok, facts} when is_list(facts) -> {:ok, facts}
      {:ok, _other} -> {:ok, []}
      {:error, _} = err -> err
    end
  end

  @doc """
  Roll-up of every entity referenced by at least one fact, with a
  fact count + most-recent lead fact per entity. Derived from
  `list_facts/2` results in Elixir (gbrain's recall tool doesn't
  group by entity natively).

  Options:
    * `:prefix` — entity-slug prefix filter (e.g. `"people-"`).
    * `:limit` — cap on entities returned.
  """
  @spec list_entities(Harness.t(), keyword()) :: {:ok, [map()]} | {:error, term()}
  def list_entities(%Harness{} = harness, opts \\ []) do
    limit = opts |> Keyword.get(:limit, 200) |> min(1000) |> max(1)
    prefix = Keyword.get(opts, :prefix)

    # Fetch a generous batch of facts and aggregate. Pglite recall
    # tops out around a few thousand facts in a healthy brain — pull
    # 2000, group, slice.
    fetch_opts = [limit: 2000]

    with {:ok, facts} <- list_facts(harness, fetch_opts) do
      entities =
        facts
        |> Enum.filter(&entity_match?(&1, prefix))
        |> Enum.group_by(& &1["entity_slug"])
        |> Enum.map(&summarize_entity/1)
        |> Enum.sort_by(&{-Map.get(&1, :fact_count, 0), &1.entity_slug})
        |> Enum.take(limit)

      {:ok, entities}
    end
  end

  defp entity_match?(%{"entity_slug" => slug}, nil) when is_binary(slug), do: true

  defp entity_match?(%{"entity_slug" => slug}, prefix)
       when is_binary(slug) and is_binary(prefix) do
    String.starts_with?(slug, prefix)
  end

  defp entity_match?(_, _), do: false

  defp summarize_entity({entity_slug, facts}) do
    lead =
      facts
      |> Enum.sort_by(&{notability_rank(&1["notability"]), &1["valid_from"]}, :desc)
      |> List.first()

    last_seen =
      facts
      |> Enum.map(& &1["valid_from"])
      |> Enum.filter(&is_binary/1)
      |> Enum.max(fn -> nil end)

    %{
      entity_slug: entity_slug,
      fact_count: length(facts),
      last_seen: last_seen,
      lead_fact: lead
    }
  end

  defp notability_rank("high"), do: 3
  defp notability_rank("medium"), do: 2
  defp notability_rank("low"), do: 1
  defp notability_rank(_), do: 0

  defp stringify_keys(map) when is_map(map) do
    for {k, v} <- map, into: %{} do
      key = if is_atom(k), do: Atom.to_string(k), else: to_string(k)
      {key, v}
    end
  end

  @doc """
  Incoming backlinks for a page — pages that link TO `slug`.

  gbrain's MCP surface doesn't expose a `get_backlinks` tool in the
  current version. Returns `{:ok, []}` as a graceful no-op so the
  Records UI renders without a "feature unavailable" carve-out.
  When upstream adds the tool, swap this for a `GBrainCall.call/4`.
  """
  @spec get_backlinks(Harness.t(), String.t()) :: {:ok, [map()]} | {:error, term()}
  def get_backlinks(%Harness{} = _harness, slug) when is_binary(slug) do
    {:ok, []}
  end

  @doc """
  Tear down a brain's machine + volume via the adapter and delete the
  machine row. Brain row stays — destruction at that level is a
  separate org-side decision.
  """
  @spec destroy_machine(Harness.t()) :: :ok | {:error, term()}
  def destroy_machine(%Harness{} = harness) do
    case current_machine(harness) do
      nil -> :ok
      %Machine{} = machine -> Machines.destroy(machine)
    end
  end

  @doc """
  Reconcile the harness's stored `machines.external_id` with whichever
  machine Fly currently has attached to its volume. Manual ops escape
  hatch for the stale-FK case (mothership thinks the machine is
  `mach_A` but Fly destroyed it and the live one is `mach_B` —
  health monitor sees nothing and the UI shows "agent has no
  machine"). Wraps `Machines.relink/1`. See that function for the
  full set of return shapes.
  """
  @spec relink(Harness.t()) :: {:ok, term()} | {:error, term()}
  def relink(%Harness{} = harness) do
    case current_machine(harness) do
      nil -> {:error, :no_machine}
      %Machine{} = machine -> Machines.relink(machine)
    end
  end

  # ── Derived status ──────────────────────────────────────────────

  @doc """
  User-facing status pill for a brain.
  """
  @spec derive_status(Harness.t(), DateTime.t()) :: atom()
  def derive_status(%Harness{} = harness, now \\ DateTime.utc_now()) do
    case current_machine(harness) do
      nil ->
        :no_machine

      %Machine{status: lifecycle} when lifecycle != :running ->
        lifecycle

      %Machine{} = machine ->
        # `:booting` is for the warmup window after Fly says the machine
        # is running but the workload (openclaw gateway + provisioned
        # pglite + plugins) is still standing up. During that window
        # health probes legitimately fail — surfacing them as
        # "Degraded" makes a brand-new brain look broken when it's just
        # warming up. Once the workload settles (~30-90s) the monitor
        # flips to :healthy and we land on :running. Outside the window
        # any non-healthy state is a real signal.
        case {Machines.get_health(machine), recently_booted?(machine, now)} do
          {%{status: :healthy}, _} -> :running
          {%{status: :starting}, _} -> :booting
          {%{status: :degraded}, true} -> :booting
          {%{status: :degraded}, false} -> :degraded
          {%{status: :unknown}, true} -> :booting
          {%{status: :unknown}, false} -> :unreachable
          {%{status: :unreachable}, _} -> :unreachable
          {nil, _} -> :booting
        end
    end
  end

  # Three-minute warmup window from the moment the machine row was
  # inserted. Cheaply computable; doesn't require a transitions-table
  # lookup. Calibrated against observed Fly cold-boot times — adjust
  # if the runtime image grows materially heavier.
  @boot_window_seconds 180

  defp recently_booted?(%Machine{inserted_at: %DateTime{} = at}, now) do
    DateTime.diff(now, at, :second) < @boot_window_seconds
  end

  defp recently_booted?(_, _), do: false

  @doc """
  Weekly time-series of new harness activations. Returns the last
  `weeks` buckets, oldest first, each as `%{week_start: Date,
  count: integer}`. Empty weeks are present as zeros so the chart
  doesn't bunch up at one end.
  """
  @spec new_per_week(pos_integer()) :: [%{week_start: Date.t(), count: non_neg_integer()}]
  def new_per_week(weeks \\ 12) when weeks > 0 do
    today = Date.utc_today()
    this_week = Date.beginning_of_week(today)
    earliest = Date.add(this_week, -7 * (weeks - 1))
    since_dt = DateTime.new!(earliest, ~T[00:00:00.000000])

    buckets =
      from(h in Harness,
        where: h.inserted_at >= ^since_dt,
        select: %{
          # date_trunc returns a timestamp; cast to date.
          week_start: type(fragment("date_trunc('week', ?)::date", h.inserted_at), :date),
          count: count(h.id)
        },
        group_by: fragment("date_trunc('week', ?)", h.inserted_at)
      )
      |> Repo.all()
      |> Map.new(fn %{week_start: w, count: c} -> {w, c} end)

    for offset <- (weeks - 1)..0//-1 do
      w = Date.add(this_week, -7 * offset)
      %{week_start: w, count: Map.get(buckets, w, 0)}
    end
  end

  @doc """
  Weekly time-series of new MRR added — the sum of each new
  entitlement's plan price (in cents) bucketed by the week the
  entitlement was created.

  MRR is defined here as **entitlements with an active Stripe
  subscription**. Comp brains (provisioned via `mix gbrain.harness.provision`
  or `Promo`) have `plan_id` set but `stripe_subscription_id` NULL —
  they don't contribute revenue and don't appear in this series.
  BYOK plans price at zero so they don't contribute either way.
  """
  @spec new_mrr_per_week(pos_integer()) :: [%{week_start: Date.t(), cents: non_neg_integer()}]
  def new_mrr_per_week(weeks \\ 12) when weeks > 0 do
    today = Date.utc_today()
    this_week = Date.beginning_of_week(today)
    earliest = Date.add(this_week, -7 * (weeks - 1))
    since_dt = DateTime.new!(earliest, ~T[00:00:00.000000])

    rows =
      from(e in Entitlement,
        where: e.inserted_at >= ^since_dt,
        where: not is_nil(e.plan_id),
        where: not is_nil(e.stripe_subscription_id),
        select: %{
          week_start: type(fragment("date_trunc('week', ?)::date", e.inserted_at), :date),
          plan_id: e.plan_id,
          count: count(e.id)
        },
        group_by: [fragment("date_trunc('week', ?)", e.inserted_at), e.plan_id]
      )
      |> Repo.all()

    buckets =
      Enum.reduce(rows, %{}, fn %{week_start: w, plan_id: id, count: c}, acc ->
        price =
          case GBrain.Plans.get(id) do
            %{stripe: %{price_cents: cents}} when is_integer(cents) -> cents
            _ -> 0
          end

        Map.update(acc, w, c * price, &(&1 + c * price))
      end)

    for offset <- (weeks - 1)..0//-1 do
      w = Date.add(this_week, -7 * offset)
      %{week_start: w, cents: Map.get(buckets, w, 0)}
    end
  end

  @doc """
  Sum of `plan.stripe.price_cents` over every entitlement with an
  active Stripe subscription. The simplest "what we'd collect this
  month if nobody cancels."

  The Stripe subscription is the structural definition of "money
  flows." Comp brains (`stripe_subscription_id IS NULL` — provisioned
  via `mix gbrain.harness.provision` or `Promo.redeem/2`) carry a
  `plan_id` so backfill / provisioner branching works, but no
  invoice ever lands in our Stripe account. They're excluded here.

  BYOK plans price at zero so they don't contribute either way; the
  filter on `stripe_subscription_id` is what keeps comp Explorer /
  Researcher / Savant out of the number.

  When `customer.subscription.deleted` fires from Stripe, the
  webhook handler clears `stripe_subscription_id` on the matching
  entitlement — at which point that row stops contributing here.
  See `GBrainWeb.Billing.WebhookController.handle_subscription_deleted/1`.

  Returns cents.
  """
  @spec current_mrr_cents() :: non_neg_integer()
  def current_mrr_cents do
    from(e in Entitlement,
      where: not is_nil(e.plan_id) and not is_nil(e.stripe_subscription_id),
      select: e.plan_id
    )
    |> Repo.all()
    |> Enum.reduce(0, fn id, acc ->
      case GBrain.Plans.get(id) do
        %{stripe: %{price_cents: cents}} when is_integer(cents) -> acc + cents
        _ -> acc
      end
    end)
  end

  @doc """
  Recent paid signups for the operator surface — most recent first.
  One row per paid entitlement (i.e. one row per purchase event), so
  a single user buying two brains shows up twice. Each row carries:

    * `:harness` — the brain that got provisioned
    * `:org` — the workspace it belongs to
    * `:payor` — the user paying (org's `payor_user_id`)
    * `:plan_id` — which plan they bought (resolve via `Plans.get/1`)
    * `:purchased_at` — when the entitlement row was created (the
      moment Stripe Checkout finalized; close enough to "signup")

  Filters to `stripe_subscription_id IS NOT NULL` so admin grants,
  comp brains, and unprovisioned drafts don't show up.

  Used by `/ministry` (5 most recent inline) and `/ministry/customers`
  (full list).
  """
  @spec recent_paid_signups(pos_integer() | :all) :: [
          %{
            harness: Harness.t(),
            org: Org.t(),
            payor: GBrain.Accounts.User.t() | nil,
            plan_id: String.t(),
            purchased_at: DateTime.t()
          }
        ]
  def recent_paid_signups(limit \\ 5) do
    base =
      from(e in Entitlement,
        where: not is_nil(e.stripe_subscription_id),
        join: h in Harness,
        on: h.id == e.harness_id,
        join: o in Org,
        on: o.id == h.org_id,
        left_join: u in GBrain.Accounts.User,
        on: u.id == o.payor_user_id,
        order_by: [desc: e.inserted_at],
        select: %{
          harness: h,
          org: o,
          payor: u,
          plan_id: e.plan_id,
          purchased_at: e.inserted_at
        }
      )

    case limit do
      :all -> Repo.all(base)
      n when is_integer(n) and n > 0 -> from(q in base, limit: ^n) |> Repo.all()
    end
  end

  @doc """
  True when this harness's current machine was inserted recently
  enough that its plugin HTTP servers (notes / cron / etc.) may not
  be answering yet, even though the chat gateway is up. Pages/Schedule/
  Skills LiveViews use this to soften "Couldn't reach this brain right
  now" into "still warming up" copy during the cold-boot window.
  """
  @spec warming_up?(Harness.t(), DateTime.t()) :: boolean()
  def warming_up?(%Harness{} = harness, now \\ DateTime.utc_now()) do
    case current_machine(harness) do
      nil -> false
      %Machine{} = machine -> recently_booted?(machine, now)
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

      %Machine{} = machine ->
        try do
          case Machines.snapshot(machine) do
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
  @spec classify_compute_health(Machines.machine_snapshot(), DateTime.t()) ::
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
    GBrain.Harnesses.OpenClaw.Cron.list(harness)
  end

  # Thin facades over `Machines` / `AgentControl` for external callers
  # (mix tasks, controllers). The actual implementations live on those
  # modules so cycle-bound submodules can reach them without forming a
  # back-edge into this context.
  @spec endpoint(Harness.t()) :: {:ok, Machine.t()} | {:error, term()}
  defdelegate endpoint(harness), to: Machines

  @spec auth_token(Harness.t()) :: {:ok, String.t()} | {:error, :no_credentials}
  defdelegate auth_token(harness), to: GBrain.AgentControl

  @doc """
  Compare live provider state against the machines DB and return a list
  of drift findings. Thin facade over `Machines.audit_drift/0`.
  """
  @spec audit_tenant_drift() ::
          {:ok, :not_applicable | Machines.drift()} | {:error, term()}
  defdelegate audit_tenant_drift(), to: Machines, as: :audit_drift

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
      # The "api key" is a per-harness mothership token (looks like a
      # provider key so the SDK accepts it); the inference proxy swaps
      # it for the real Anthropic key on the way out. The real provider
      # key never reaches the harness VM.
      {"ANTHROPIC_BASE_URL", "#{inference_base}/inference/anthropic"},
      {"ANTHROPIC_API_KEY", inference_token}
    ] ++ garryslist_env(harness)
  end

  # GL editing tools are wired into the brain only for the Garry's List
  # org, and only when the bridge is configured. The entrypoint turns
  # these into an `openclaw mcp set garryslist ...` at boot. Org is
  # resolved fresh (harness.org is not preloaded in the provision path).
  defp garryslist_env(%Harness{org_id: org_id}) do
    cfg = Application.get_env(:gbrain, :garryslist, [])
    base = cfg[:base_url]
    token = cfg[:api_key]

    cond do
      not is_binary(token) or token == "" ->
        []

      not is_binary(base) or base == "" ->
        []

      not GBrain.Orgs.garryslist_org?(GBrain.Orgs.get(org_id)) ->
        []

      true ->
        [
          {"GARRYSLIST_MCP_URL", String.trim_trailing(base, "/") <> "/api/mcp"},
          {"GARRYSLIST_MCP_TOKEN", token}
        ]
    end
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

  # Resolve the plan for a harness from its entitlement's plan_id.
  # Falls back to "explorer" when:
  #   * the harness has no entitlement (test fixtures, mid-provision races)
  #   * the entitlement was inserted before plan_id existed
  #   * the entitlement explicitly has plan_id = nil (comp grants left it blank)
  defp plan_for(%Harness{} = harness) do
    plan_id =
      case Repo.get_by(Entitlement, harness_id: harness.id) do
        %Entitlement{plan_id: id} when is_binary(id) and id != "" -> id
        _ -> "explorer"
      end

    case GBrain.Plans.get(plan_id) do
      %{} = plan ->
        plan

      nil ->
        # Stamped plan_id doesn't resolve — folder was removed or
        # renamed. Fall back to explorer so the harness still
        # provisions; log loudly so the operator notices.
        require Logger

        Logger.warning(
          "[harnesses] entitlement plan_id #{inspect(plan_id)} not in priv/plans/, " <>
            "falling back to explorer for harness #{harness.id}"
        )

        GBrain.Plans.get("explorer") ||
          raise "explorer plan missing: priv/plans/explorer/plan.md should be present"
    end
  end
end
