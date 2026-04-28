defmodule GBrain.Brains do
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
  alias GBrain.Repo
  alias GBrain.Brains.{Brain, Entitlement, Machine, MachineFlyDetail}
  alias GBrain.OpenClaw.Credential, as: OpenClawCredential
  alias GBrain.Orgs.Org
  alias GBrain.Infra.MachineAdapter

  @pubsub GBrain.PubSub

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
  Most recent ProvisionBrain Oban job for a brain, with its state +
  errors. Used by the brain detail page to surface why provisioning
  failed without the user having to dig into the database.

  Returns nil if no jobs exist.
  """
  @spec last_provision_job(Brain.t()) :: map() | nil
  def last_provision_job(%Brain{id: brain_id}) do
    from(j in Oban.Job,
      where: j.worker == "GBrain.Workers.ProvisionBrain",
      where: fragment("(?->>'brain_id')::int = ?", j.args, ^brain_id),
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
  @spec update(Brain.t(), map()) :: {:ok, Brain.t()} | {:error, Ecto.Changeset.t()}
  def update(%Brain{} = brain, attrs) do
    brain
    |> Brain.update_changeset(attrs)
    |> Repo.update()
  end

  # ── Chat ────────────────────────────────────────────────────────
  # Persistence + agent transport live in `GBrain.OpenClaw` so the
  # per-agent rule holds. Brains exposes thin delegates so the LiveView
  # has one context to import.

  defdelegate send_message(brain, user, content), to: GBrain.OpenClaw
  def list_messages(brain, opts \\ []), do: GBrain.OpenClaw.list_messages(brain, opts)
  defdelegate thinking?(brain), to: GBrain.OpenClaw, as: :pending?

  @doc """
  Provision a brain by creating a Machine via the configured adapter,
  creating a volume, then a machine, persisting adapter-specific
  details (Fly only at present).

  Broadcasts step events to the brain's PubSub topic as it runs so
  LiveViews can show progress in real time. See `subscribe/1`.

  Returns {:ok, machine} or {:error, reason}.
  """
  @spec provision(Brain.t()) :: {:ok, Machine.t()} | {:error, term()}
  def provision(%Brain{} = brain) do
    adapter = MachineAdapter.adapter()
    adapter_kind = adapter_kind(adapter)
    name = adapter_name(brain)

    log(brain, "Resolving adapter: #{adapter_kind}")

    labels = build_labels(brain)

    with {:ok, machine} <- ensure_machine_record(brain, adapter_kind),
         {:ok, machine} <- mark_status(machine, :provisioning),
         _ <- broadcast_status(brain, :provisioning),
         {:ok, auth_token} <- ensure_agent_credentials(brain),
         _ <- log(brain, "Creating volume…"),
         {:ok, %{id: volume_id}} <- adapter.create_volume(name, labels: labels),
         _ <- log(brain, "Volume ready (#{volume_id})"),
         _ <- log(brain, "Starting machine…"),
         {:ok, %{id: machine_external_id, endpoint: endpoint}} <-
           adapter.create_machine(name,
             env: build_env(brain, auth_token),
             labels: labels
           ),
         _ <- log(brain, "Machine started (#{machine_external_id})"),
         {:ok, machine} <- store_external_id(machine, machine_external_id),
         {:ok, machine} <- store_endpoint_url(machine, endpoint),
         {:ok, machine} <- mark_status(machine, :running, %{last_healthy_at: now()}),
         _ <- broadcast_status(brain, :running),
         :ok <-
           upsert_adapter_details(machine, adapter_kind, %{
             machine_external_id: machine_external_id,
             volume_id: volume_id,
             endpoint: endpoint
           }),
         _ <- log(brain, "Pairing mothership with agent…"),
         :ok <- GBrain.AgentControl.ensure_paired(brain) do
      log(brain, "Brain is running")
      _ = GBrain.Brains.LogStreamer.start(brain)
      {:ok, machine}
    else
      {:error, reason} = err ->
        log(brain, "Provisioning failed: #{format_reason(reason)}")
        broadcast_status(brain, :degraded)
        err

      other ->
        other
    end
  end

  defp format_reason(reason) when is_binary(reason), do: reason
  defp format_reason(reason), do: inspect(reason)

  # ── PubSub: per-brain event stream ──────────────────────────────

  @doc "Topic string for a brain's event stream."
  @spec topic(Brain.t() | integer()) :: String.t()
  def topic(%Brain{id: id}), do: topic(id)
  def topic(id) when is_integer(id), do: "brain:#{id}"

  @doc """
  Subscribe the calling process to a brain's event stream. Receives
  messages of shape `{:brain_event, type, payload}` where:

    * `{:brain_event, :log, message :: String.t()}` — orchestration
      step output
    * `{:brain_event, :status, status :: atom()}` — status transition
  """
  @spec subscribe(Brain.t() | integer()) :: :ok | {:error, term()}
  def subscribe(brain_or_id) do
    Phoenix.PubSub.subscribe(@pubsub, topic(brain_or_id))
  end

  @doc "Broadcast a step-log message to the brain's topic."
  def log(%Brain{} = brain, message) when is_binary(message) do
    Phoenix.PubSub.broadcast(@pubsub, topic(brain), {:brain_event, :log, message})
    :ok
  end

  @doc "Broadcast a status transition to the brain's topic."
  def broadcast_status(%Brain{} = brain, status) when is_atom(status) do
    Phoenix.PubSub.broadcast(@pubsub, topic(brain), {:brain_event, :status, status})
    :ok
  end

  @doc """
  Enqueue an Oban job to provision this brain. Used by the checkout
  success handler — keeps web layers from importing the worker module
  directly (boundary constraint).
  """
  @spec enqueue_provision(Brain.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def enqueue_provision(%Brain{id: brain_id}) do
    %{"brain_id" => brain_id}
    |> GBrain.Workers.ProvisionBrain.new()
    |> Oban.insert()
  end

  @doc """
  Wipe the machine row + adapter resources and re-enqueue provisioning.
  Used for "this brain is stuck, try again from scratch." Always
  returns `:ok` on the destroy step (errors are logged, not raised) so
  a missing-container in dev doesn't block the retry.
  """
  @spec reset(Brain.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def reset(%Brain{} = brain) do
    log(brain, "[reset] destroying current machine…")
    _ = destroy_machine(brain)
    log(brain, "[reset] re-enqueuing provisioning")
    enqueue_provision(brain)
  end

  @doc """
  Recreate the brain's container against the current runtime image
  while preserving its volume — and therefore the data on it: openclaw
  session JSONL, agent memory, notes, settings.

  This is the in-place upgrade path: edit `docker/gbrain-runtime/`,
  rebuild the image with `mix gbrain.runtime.build`, then call this to
  roll a brain onto the new image without losing state.

  Idempotent. Returns `{:error, :no_machine}` if the brain has never
  been provisioned (use `provision/1` instead). Refuses on a brain
  mid-provisioning or already destroyed.
  """
  @spec recreate_machine(Brain.t()) :: {:ok, Machine.t()} | {:error, term()}
  def recreate_machine(%Brain{} = brain) do
    case current_machine(brain) do
      nil ->
        {:error, :no_machine}

      %Machine{status: status} when status not in [:running, :degraded, :stopped, :upgrading] ->
        {:error, {:bad_status, status}}

      %Machine{} = machine ->
        do_recreate(brain, Repo.preload(machine, :fly_detail))
    end
  end

  defp do_recreate(%Brain{} = brain, %Machine{} = machine) do
    adapter = MachineAdapter.adapter()
    name = adapter_name(brain)
    labels = build_labels(brain)
    {existing_external_id, volume_id} = machine_external_ids(machine, name)

    # Reuse the same gateway auth token across recreates — the volume
    # already has it written into openclaw.json from the original
    # provision. Minting a new one would also need a fresh
    # entrypoint write into the existing config; not worth the complexity.
    {:ok, auth_token} = ensure_agent_credentials(brain)

    log(brain, "[upgrade] removing existing container #{existing_external_id || "—"}…")

    _ =
      if existing_external_id,
        do: maybe_destroy_machine(adapter, existing_external_id),
        else: :ok

    log(
      brain,
      "[upgrade] starting container on current image (volume #{volume_id || "—"} preserved)…"
    )

    with {:ok, machine} <- mark_status(machine, :upgrading),
         _ <- broadcast_status(brain, :upgrading),
         {:ok, %{id: new_external_id, endpoint: endpoint}} <-
           adapter.create_machine(name,
             env: build_env(brain, auth_token),
             labels: labels
           ),
         {:ok, machine} <- store_external_id(machine, new_external_id),
         {:ok, machine} <- store_endpoint_url(machine, endpoint),
         {:ok, machine} <- mark_status(machine, :running, %{last_healthy_at: now()}),
         _ <- broadcast_status(brain, :running),
         :ok <-
           upsert_adapter_details(machine, machine.adapter, %{
             machine_external_id: new_external_id,
             volume_id: volume_id,
             endpoint: endpoint
           }),
         _ <- log(brain, "[upgrade] re-establishing mothership pairing…"),
         :ok <- GBrain.AgentControl.ensure_paired(brain) do
      log(brain, "[upgrade] running on current image")
      _ = GBrain.Brains.LogStreamer.start(brain)
      {:ok, machine}
    else
      {:error, reason} = err ->
        log(brain, "[upgrade] failed: #{format_reason(reason)}")
        broadcast_status(brain, :degraded)
        err

      other ->
        other
    end
  end

  @doc """
  Permanently delete a brain — destroys its machine + volume, then
  deletes the brain row (cascades to entitlement and machine_fly_details
  via FK on_delete: :delete_all).
  """
  @spec delete(Brain.t()) :: :ok | {:error, term()}
  def delete(%Brain{} = brain) do
    log(brain, "[delete] destroying machine…")
    _ = destroy_machine(brain)

    case Repo.delete(brain) do
      {:ok, _} -> :ok
      {:error, _} = err -> err
    end
  end

  @doc """
  Run a shell command inside the brain's runtime container and return
  its captured output. Adapter-agnostic: `docker exec` in dev,
  `fly machine exec` in staging/prod.

  Used by the `mix gbrain.brain.exec` task so operators (and AI
  agents) can talk to the openclaw gateway from outside the
  container without remembering the docker name. Wrapping it in the
  Brains context keeps the adapter call inside the boundary.

  Returns `{:error, :no_machine}` if the brain has never been
  provisioned, or `{:error, :no_external_id}` if the machine row
  exists but has no provider id stamped yet.
  """
  @spec exec(Brain.t(), [String.t()]) :: {:ok, String.t()} | {:error, term()}
  def exec(%Brain{} = brain, cmd) when is_list(cmd) do
    case current_machine(brain) do
      nil ->
        {:error, :no_machine}

      %Machine{external_id: nil} ->
        {:error, :no_external_id}

      %Machine{external_id: external_id} ->
        MachineAdapter.adapter().exec(external_id, cmd)
    end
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
  `docs/plans/brain-health.md → Data model`.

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
  @spec derive_status(Brain.t(), DateTime.t()) :: atom()
  def derive_status(%Brain{} = brain, now \\ DateTime.utc_now()) do
    case current_machine(brain) do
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

  @doc """
  Writes the cached agent-health columns for a brain. Called by
  `BrainAgentChannel` on join, on meta updates, and on leave so the
  sidebar can render a believable status before the first
  Phoenix.Presence diff lands on a cold mount.

  Silently no-ops if the brain has no machine row (e.g. the brain
  was destroyed mid-disconnect). Logs but does not crash on
  changeset errors — channel callbacks should not bring down a
  brain's connection over a write hiccup.
  """
  @spec update_agent_health(integer(), map()) :: :ok
  def update_agent_health(brain_id, attrs) when is_integer(brain_id) and is_map(attrs) do
    case Repo.get_by(Machine, brain_id: brain_id) do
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
              "[Brains.update_agent_health] could not write for brain=#{brain_id}: " <>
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
  @spec list_skills(Brain.t()) :: {:ok, map()} | {:error, term()}
  def list_skills(%Brain{} = brain) do
    with {:ok, %Machine{endpoint_url: url}} when is_binary(url) <- fetch_endpoint(brain),
         {:ok, token} <- fetch_auth_token(brain),
         client = GBrain.AgentControl.client_for(brain),
         {:ok, payload} <- client.call(url, token, "skills.status", %{}) do
      {:ok, payload}
    end
  end

  @doc """
  Send a single chat-style turn to the brain's agent over the gateway
  WebSocket and return the assistant's reply text.

  Bypasses the openclaw CLI entirely — the CLI has a known bug where
  `openclaw agent -m …` writes its reply to stdout but does not exit,
  hanging any caller doing `docker exec`. This path uses the same
  JSONRPC `agent` method the CLI calls into, but talks to the gateway
  directly over the operator-role WS.

  ## Options (all optional)

    * `:agent` — agent id (default `"main"`).
    * `:session_id` — gateway session key. Default `"brain-<id>"` so
      multiple turns hit the same conversation.
    * `:thinking` — `"off"|"minimal"|"low"|"medium"|"high"|"xhigh"`.
      Default `"minimal"`.
    * `:timeout_seconds` — server-side per-run timeout. Default 120.

  ## Errors

  Returns `{:error, {:rpc_error, %{...}}}` when the gateway reports a
  protocol-level failure, `{:error, :final_response_timeout}` if the
  agent run exceeds the WS final-response window, `{:error,
  {:agent_error, summary}}` when the run itself failed inside the
  brain. See `OpenclawGateway` for the full set.

  Wire shape pinned: openclaw v3 protocol, method name `"agent"`. If
  openclaw moves the method, change it here in one place.
  """
  @spec send_agent_message(Brain.t(), String.t(), keyword()) ::
          {:ok, String.t()} | {:error, term()}
  def send_agent_message(%Brain{} = brain, message, opts \\ []) when is_binary(message) do
    agent_id = Keyword.get(opts, :agent, "main")
    session_id = Keyword.get(opts, :session_id, "brain-#{brain.id}")
    thinking = Keyword.get(opts, :thinking, "minimal")
    timeout_seconds = Keyword.get(opts, :timeout_seconds, 120)

    params = %{
      "message" => message,
      "idempotencyKey" => new_idempotency_key(),
      "agentId" => agent_id,
      "sessionId" => session_id,
      "thinking" => thinking,
      "timeout" => timeout_seconds
    }

    final_timeout_ms = timeout_seconds * 1_000 + 30_000

    with {:ok, %Machine{endpoint_url: url}} when is_binary(url) <- fetch_endpoint(brain),
         {:ok, token} <- fetch_auth_token(brain),
         client = GBrain.AgentControl.client_for(brain),
         {:ok, payload} <-
           client.call(url, token, "agent", params,
             scopes: ["operator.read", "operator.write"],
             expect_final: true,
             final_timeout_ms: final_timeout_ms
           ) do
      extract_agent_reply(payload)
    end
  end

  defp new_idempotency_key do
    16 |> :crypto.strong_rand_bytes() |> Base.encode16(case: :lower)
  end

  # The final `res` payload for the `agent` method has shape:
  #   %{"runId" => _, "status" => "ok"|"error", "summary" => _, "result" => _}
  # where `result` for an `ok` run is `%{"payloads" => [...], "meta" => _}`,
  # and each payload is the *outbound-projected* shape
  # `%{"text" => "...", "mediaUrl" => "..." | nil}` — flatter than the
  # anthropic content-block form stored in the gateway's session JSONL.
  defp extract_agent_reply(%{"status" => "ok", "result" => %{"payloads" => payloads}})
       when is_list(payloads) do
    text =
      payloads
      |> Enum.map(&payload_text/1)
      |> Enum.reject(&(&1 == ""))
      |> Enum.join("\n")
      |> String.trim()

    case text do
      "" -> {:error, :empty_reply}
      _ -> {:ok, text}
    end
  end

  defp extract_agent_reply(%{"status" => "error", "summary" => summary}),
    do: {:error, {:agent_error, summary}}

  defp extract_agent_reply(other), do: {:error, {:unexpected_agent_payload, other}}

  defp payload_text(%{"text" => text}) when is_binary(text), do: text

  # Anthropic-style content blocks — present in some non-outbound payload
  # shapes; harmless to also support so we don't crash on a future shape
  # tweak.
  defp payload_text(%{"content" => content}) when is_list(content) do
    content
    |> Enum.filter(&(is_map(&1) and Map.get(&1, "type") == "text"))
    |> Enum.map_join("\n", &Map.get(&1, "text", ""))
  end

  defp payload_text(%{"content" => content}) when is_binary(content), do: content
  defp payload_text(_), do: ""

  defp fetch_endpoint(%Brain{} = brain) do
    case current_machine(brain) do
      nil -> {:error, :no_machine}
      %Machine{endpoint_url: nil} -> {:error, :no_endpoint_url}
      %Machine{} = machine -> {:ok, machine}
    end
  end

  defp fetch_auth_token(%Brain{} = brain) do
    case GBrain.AgentControl.credentials_for(brain) do
      nil -> {:error, :no_credentials}
      %{auth_token: token} -> {:ok, token}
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

  defp store_external_id(%Machine{} = machine, external_id) when is_binary(external_id) do
    machine
    |> Machine.external_id_changeset(external_id)
    |> Repo.update()
  end

  defp store_external_id(machine, _), do: {:ok, machine}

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

  # Labels every adapter-managed resource gets stamped with so we can
  # find what we own (vs. unrelated containers/volumes) and which brain
  # owns each one. See GBrain.Infra.Adapters.Docker.@moduledoc.
  defp build_labels(%Brain{id: id}) do
    [
      {"app", "gbrain"},
      {"gbrain.brain_id", Integer.to_string(id)}
    ]
  end

  # Env passed into the brain runtime container. Includes the per-brain
  # gateway auth token (Phase 2 control channel) so the entrypoint can
  # stamp it into openclaw.json before supervisord starts the gateway,
  # plus the Host URL the openclaw-to-gbrain-host plugin uses to phone
  # home for presence (see docs/plans/brain-health.md).
  defp build_env(%Brain{} = brain, auth_token) when is_binary(auth_token) do
    base = [
      {"BRAIN_ID", Integer.to_string(brain.id)},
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

    "#{scheme}://#{final_host}:#{port}"
  end

  # Mint or load the brain's openclaw gateway auth token. Idempotent: a
  # second call on the same brain returns the existing ciphertext's
  # plaintext (Cloak round-trips it on read). The runtime entrypoint
  # writes the same token into the volume's openclaw.json on first
  # boot — so reusing the token across recreates is exactly what keeps
  # the brain reachable after a `mix gbrain.runtime.upgrade`.
  defp ensure_agent_credentials(%Brain{id: brain_id}) do
    case Repo.get_by(OpenClawCredential, brain_id: brain_id) do
      %OpenClawCredential{auth_token: token} when is_binary(token) ->
        {:ok, token}

      nil ->
        token = OpenClawCredential.generate_token()

        case %{brain_id: brain_id, auth_token: token}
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

  defp adapter_kind(GBrain.Infra.Adapters.Docker), do: :docker
  defp adapter_kind(GBrain.Infra.Adapters.Fly), do: :fly
  defp adapter_kind(_), do: :docker

  defp fly_app_name do
    Application.get_env(:gbrain, :fly, [])
    |> Keyword.get(:app_name, "gbrain-tenants")
  end

  defp now, do: DateTime.utc_now() |> DateTime.truncate(:microsecond)
end
