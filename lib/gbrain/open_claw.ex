defmodule GBrain.OpenClaw do
  @moduledoc """
  GBrain ↔ OpenClaw integration. The brain context calls into here
  when it needs the agent to do something — chat today, lifecycle
  controls (start/stop tasks, list sessions) as we add them.

  This module sits **above** `GBrain.Infra.MachineAdapter`. The
  adapter is the transport ("get me into this container/VM");
  OpenClaw is the protocol ("once you're in, here's what to say").

  This separation is enforced at compile time by the boundary
  declaration below: `GBrain.OpenClaw` is a sub-boundary that
  depends on the parent `GBrain` context but explicitly does NOT
  list `GBrain.Infra` in its deps. Any direct reference from an
  OpenClaw module to `GBrain.Infra.*` fails `mix compile
  --warnings-as-errors`. Compute calls have to go through
  `GBrain.Brains` (`Brains.exec/2`, etc.), which threads per-tenant
  Fly safety opts internally.

  Today we reach OpenClaw by `exec`ing the `openclaw agent` CLI
  inside the container. The CLI is a thin client to the
  supervisord-managed `openclaw gateway` process (warm, plugins +
  MCP servers pre-loaded). Phase 2 swaps the exec hop for a direct
  WebSocket connection from mothership to the gateway —
  `GBrain.OpenClaw.Gateway` will live alongside this module then.

  Session continuity is on the gateway side. We pass a stable
  `session_key` on every call (`brain-<id>`); the gateway persists
  the transcript in `~/.openclaw/agents/main/sessions/`. Conversation
  context survives container restarts and any number of mothership
  reboots.

  ## Source-of-truth

  OpenClaw owns the chat transcript on its persistent volume. Our
  `openclaw_messages` table is a fast-render cache + multi-player
  attribution layer (so we can show *who* sent each message — the
  gateway only sees "the user said X"). When the two diverge, the
  gateway transcript wins.
  """

  use Boundary,
    # Gateway-protocol layer. Allowed to call into the parent
    # `GBrain` context (Brains, Repo, AgentControl, …) but
    # explicitly NOT into `GBrain.Infra` — compute is hidden
    # behind Brains. Adding `GBrain.Infra` here would defeat the
    # whole rule; refactor the call to go through `Brains.*`
    # instead.
    deps: [GBrain],
    exports: [Credential, Message, Pairing, PendingRegistry, SessionSubscriber, EventTranslator]

  import Ecto.Query

  alias GBrain.Repo
  alias GBrain.Accounts.User
  alias GBrain.Brains
  alias GBrain.Brains.Brain
  alias GBrain.OpenClaw.Message
  alias GBrain.OpenClaw.PendingRegistry

  @pubsub GBrain.PubSub

  @default_agent "main"
  @default_thinking "minimal"
  @default_timeout_seconds 120

  # ── Chat ────────────────────────────────────────────────────────

  @doc """
  Send a chat message to the brain's agent and return its reply.

  Talks to the gateway directly over the operator-role WebSocket via
  `OpenclawGateway.call/5`. Earlier revisions shelled out to
  `docker exec gbrain-bN openclaw agent -m …`, which hung because
  the openclaw CLI doesn't exit cleanly after a successful run.

  Stable session id keeps conversation context across calls. Caller
  is responsible for persisting via `send_message/3`; this is the
  raw "talk to the agent" primitive.

  ## Options (all optional)

    * `:agent` — agent id (default `"main"`).
    * `:session_id` — gateway session key. Default `"brain-<id>"` so
      multiple turns hit the same conversation.
    * `:thinking` — `"off"|"minimal"|"low"|"medium"|"high"|"xhigh"`.
      Default `"minimal"`.
    * `:timeout_seconds` — server-side per-run timeout. Default 120.

  Wire shape pinned: openclaw v3 protocol, method name `"agent"`. If
  openclaw moves the method, change it here in one place.
  """
  @spec chat(Brain.t(), String.t(), keyword()) :: {:ok, String.t()} | {:error, term()}
  def chat(%Brain{} = brain, message, opts \\ []) when is_binary(message) do
    agent_id = Keyword.get(opts, :agent, @default_agent)
    session_id = Keyword.get(opts, :session_id, "brain-#{brain.id}")
    thinking = Keyword.get(opts, :thinking, @default_thinking)
    timeout_seconds = Keyword.get(opts, :timeout_seconds, @default_timeout_seconds)

    params = %{
      "message" => message,
      "idempotencyKey" => new_idempotency_key(),
      "agentId" => agent_id,
      "sessionId" => session_id,
      "thinking" => thinking,
      "timeout" => timeout_seconds
    }

    final_timeout_ms = timeout_seconds * 1_000 + 30_000

    with {:ok, %{endpoint_url: url}} <- Brains.endpoint(brain),
         {:ok, token} <- Brains.auth_token(brain),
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

  # ── Multi-player chat persistence ───────────────────────────────

  @doc """
  Persist a user message, broadcast to subscribers, kick off the
  async call to OpenClaw, and persist+broadcast the assistant reply
  when it lands. Multi-player: every subscriber to the brain's topic
  receives both messages in real time.
  """
  @spec send_message(Brain.t(), User.t(), String.t()) ::
          {:ok, Message.t()} | {:error, term()}
  def send_message(%Brain{} = brain, %User{} = user, content) when is_binary(content) do
    content = String.trim(content)

    cond do
      content == "" ->
        {:error, :empty}

      is_nil(external_machine_id(brain)) ->
        {:error, :no_machine}

      true ->
        case create_user_message(brain, user, content) do
          {:ok, msg} ->
            broadcast_message(brain, msg)
            ask_assistant_async(brain, content)
            {:ok, msg}

          {:error, _} = err ->
            err
        end
    end
  end

  @doc "Recent messages for a brain, oldest first."
  @spec list_messages(Brain.t(), keyword()) :: [Message.t()]
  def list_messages(%Brain{id: brain_id}, opts \\ []) do
    limit = Keyword.get(opts, :limit, 200)

    from(m in Message,
      where: m.brain_id == ^brain_id,
      order_by: [asc: m.id],
      limit: ^limit,
      preload: :user
    )
    |> Repo.all()
  end

  defp create_user_message(brain, user, content) do
    case %{brain_id: brain.id, user_id: user.id, content: content}
         |> Message.user_changeset()
         |> Repo.insert() do
      {:ok, msg} -> {:ok, Repo.preload(msg, :user)}
      err -> err
    end
  end

  defp create_assistant_message(brain, content) do
    %{brain_id: brain.id, content: content}
    |> Message.assistant_changeset()
    |> Repo.insert()
  end

  @doc """
  Insert a Slack-style system message into the chat thread for a brain
  and broadcast it. Use for chat-stream metadata: errors, lifecycle
  events, "X joined", etc. — anything that is *not* the agent talking
  but belongs visually inline with the conversation.
  """
  @spec system_message(Brain.t(), String.t()) :: {:ok, Message.t()} | {:error, term()}
  def system_message(%Brain{} = brain, content) when is_binary(content) do
    case %{brain_id: brain.id, content: content}
         |> Message.system_changeset()
         |> Repo.insert() do
      {:ok, msg} ->
        broadcast_message(brain, msg)
        {:ok, msg}

      err ->
        err
    end
  end

  @doc """
  Persist one normalized agent event into the brain's chat stream and
  broadcast it. Called by the per-agent translator (today
  `GBrain.OpenClaw.EventTranslator`; future
  `GBrain.Hermes.EventTranslator`) after it converts a native gateway
  frame into a `%GBrain.AgentEvent{}`.

  Stores `verb` in `content`, `kind` and the agent-specific raw payload
  in `meta`, optional `run_id` for grouping. Broadcasts on the brain's
  topic so every connected chat LiveView picks it up.

  Public so agents not living in this module can also push events via
  `Brains.record_agent_event/2`.
  """
  @spec record_agent_event(Brain.t(), GBrain.AgentEvent.t()) ::
          {:ok, Message.t()} | {:error, Ecto.Changeset.t()}
  def record_agent_event(%Brain{} = brain, %GBrain.AgentEvent{} = event) do
    meta =
      event.meta
      |> Map.new(fn {k, v} -> {to_string(k), v} end)
      |> Map.put("kind", to_string(event.kind))

    attrs = %{
      brain_id: brain.id,
      content: event.verb,
      run_id: event.run_id,
      meta: meta
    }

    case attrs |> Message.agent_event_changeset() |> Repo.insert() do
      {:ok, msg} ->
        broadcast_message(brain, msg)
        {:ok, msg}

      err ->
        err
    end
  end

  defp ask_assistant_async(%Brain{} = brain, prompt) do
    PendingRegistry.mark_pending(brain.id)
    broadcast_pending(brain, true)

    Task.Supervisor.start_child(GBrain.ChatTaskSupervisor, fn ->
      try do
        case safe_chat(brain, prompt) do
          {:ok, reply} ->
            case create_assistant_message(brain, reply) do
              {:ok, msg} -> broadcast_message(brain, msg)
              _ -> :ok
            end

          {:error, summary} ->
            # The agent failed — render this as a system message so it's
            # never confused for the brain talking. The UI shows it as
            # subtle inline metadata, like Slack's "X left the channel."
            _ = system_message(brain, summary)
        end
      after
        PendingRegistry.mark_done(brain.id)
        broadcast_pending(brain, false)
      end
    end)
  end

  # Wraps chat/3 so the spawned task gets a single tagged result and
  # never has to think about exceptions in the adapter layer.
  defp safe_chat(brain, prompt) do
    case chat(brain, prompt) do
      {:ok, output} -> {:ok, output}
      {:error, reason} -> {:error, "Brain didn't reply: #{format_error(reason)}"}
    end
  rescue
    e -> {:error, "Brain crashed: #{Exception.message(e)}"}
  end

  defp format_error(reason) when is_binary(reason), do: reason
  defp format_error(reason), do: inspect(reason)

  @doc """
  Whether this brain currently has an outstanding assistant request.
  Used by the chat LiveView so the "thinking…" indicator survives
  refreshes and renders for any newly-joined teammate too.
  """
  @spec pending?(Brain.t() | integer()) :: boolean()
  def pending?(%Brain{id: id}), do: pending?(id)
  def pending?(brain_id) when is_integer(brain_id), do: PendingRegistry.pending?(brain_id)

  @doc "Broadcast a pending-state transition to the brain's topic."
  def broadcast_pending(%Brain{} = brain, pending?) when is_boolean(pending?) do
    Phoenix.PubSub.broadcast(@pubsub, Brains.topic(brain), {:brain_event, :pending, pending?})
    :ok
  end

  @doc "Broadcast a chat message to the brain's topic."
  def broadcast_message(%Brain{} = brain, %Message{} = msg) do
    Phoenix.PubSub.broadcast(@pubsub, Brains.topic(brain), {:brain_event, :message, msg})
    :ok
  end

  @doc """
  Lifecycle hook called by `AgentControl.on_status/2` after every
  status transition for an openclaw brain. Starts the
  `SessionSubscriber` while the brain is in a reachable state,
  terminates it when the machine is gone. Idempotent on both sides.

  Reachable states: `:running`, `:degraded`, `:upgrading`. The
  subscriber's own reconnect logic absorbs transient gateway
  disconnects within those states.

  Terminal/unreachable states (`:stopped`, `:destroyed`) tear the
  subscriber down so it isn't sitting in a reconnect loop against a
  machine that doesn't exist.

  Other states (`:no_machine`, `:pending`, `:provisioning`) are
  no-ops — the gateway isn't ready to subscribe to yet.
  """
  @spec on_status(Brain.t(), atom()) :: :ok
  def on_status(%Brain{} = brain, status)
      when status in [:running, :degraded, :upgrading] do
    _ = GBrain.OpenClaw.SessionSubscriber.ensure(brain)
    :ok
  end

  def on_status(%Brain{} = brain, status) when status in [:stopped, :destroyed] do
    GBrain.OpenClaw.SessionSubscriber.terminate(brain)
  end

  def on_status(_brain, _status), do: :ok

  # ── Session id ──────────────────────────────────────────────────

  @doc """
  The session id we use for a brain. Stable across calls; the
  gateway uses this as the key for its persistent transcript.
  """
  @spec session_id(Brain.t()) :: String.t()
  def session_id(%Brain{id: id}), do: "brain-#{id}"

  # ── Internals ───────────────────────────────────────────────────

  defp external_machine_id(%Brain{} = brain) do
    case Brains.current_machine(brain) do
      %{external_id: id} when is_binary(id) -> id
      _ -> nil
    end
  end
end
