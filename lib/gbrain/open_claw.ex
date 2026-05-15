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
  `GBrain.Harnesses` (`Harnesses.exec/2`, etc.), which threads per-tenant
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
    # behind Harnesses. Adding `GBrain.Infra` here would defeat the
    # whole rule; refactor the call to go through `Harnesses.*`
    # instead.
    deps: [GBrain],
    exports: [Credential, Cron, GBrainCall, JWT, Message, Notes, Pairing, PendingRegistry]

  import Ecto.Query

  alias GBrain.Repo
  alias GBrain.Accounts.User
  alias GBrain.AgentControl
  alias GBrain.Harnesses.{Chat, Events, Harness}
  alias GBrain.Machines
  alias GBrain.OpenClaw.Message
  alias GBrain.OpenClaw.PendingRegistry

  @pubsub GBrain.PubSub

  @default_agent "main"
  @default_thinking "minimal"
  @default_timeout_seconds 600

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
    * `:session_id` — gateway session key. Required if not passing a
      `%Chat{}`; for ad-hoc calls, fall back to `"brain-<harness.id>"`
      so a fresh harness still works before the migration backfills
      its Main chat row.
    * `:thinking` — `"off"|"minimal"|"low"|"medium"|"high"|"xhigh"`.
      Default `"minimal"`.
    * `:timeout_seconds` — server-side per-run timeout. Default 600
      (matches openclaw's own `agents.defaults.timeoutSeconds`); turns
      that fetch + summarize multi-page PDFs blow past 120s easily.

  Wire shape pinned: openclaw v3 protocol, method name `"agent"`. If
  openclaw moves the method, change it here in one place.
  """
  @spec chat(Harness.t(), String.t(), keyword()) :: {:ok, String.t()} | {:error, term()}
  def chat(%Harness{} = harness, message, opts \\ []) when is_binary(message) do
    harness_id = Keyword.get(opts, :agent, @default_agent)
    session_id = Keyword.get(opts, :session_id, "brain-#{harness.id}")
    thinking = Keyword.get(opts, :thinking, @default_thinking)
    timeout_seconds = Keyword.get(opts, :timeout_seconds, @default_timeout_seconds)

    params = %{
      "message" => message,
      "idempotencyKey" => new_idempotency_key(),
      "agentId" => harness_id,
      "sessionId" => session_id,
      "thinking" => thinking,
      "timeout" => timeout_seconds
    }

    final_timeout_ms = timeout_seconds * 1_000 + 30_000

    with {:ok, %{endpoint_url: url}} <- Machines.endpoint(harness),
         {:ok, token} <- AgentControl.auth_token(harness),
         :ok <- AgentControl.ensure_paired(harness, timeout_ms: 30_000),
         client = AgentControl.client_for(harness),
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
  Persist a user message in a specific chat thread, broadcast to
  subscribers, kick off the async call to OpenClaw, and persist +
  broadcast the assistant reply when it lands. Multi-player: every
  subscriber to the harness topic receives both messages.

  Returns the inserted user-message. The chat's `last_active_at` is
  bumped so the sidebar floats it to the top. If the chat had no
  name, the caller is responsible for triggering auto-title — that
  lives at the application layer (`Harnesses.Chats.AutoTitler`) so
  the OpenClaw boundary stays minimal.
  """
  @spec send_message(Harness.t(), Chat.t(), User.t(), String.t()) ::
          {:ok, Message.t()} | {:error, term()}
  def send_message(%Harness{} = harness, %Chat{} = chat, %User{} = user, content)
      when is_binary(content) do
    content = String.trim(content)

    cond do
      content == "" ->
        {:error, :empty}

      is_nil(external_machine_id(harness)) ->
        {:error, :no_machine}

      true ->
        case create_user_message(harness, chat, user, content) do
          {:ok, msg} ->
            _ = GBrain.Harnesses.Chats.touch(chat)
            broadcast_message(harness, msg)

            GBrain.Harnesses.AdminBus.broadcast(harness.id, %{
              kind: :chat_user_message,
              source: :open_claw,
              summary: "#{user.name || user.email}: #{preview(content)}",
              detail: %{user_id: user.id, chat_id: chat.id, content: content}
            })

            ask_assistant_async(harness, chat, content)
            {:ok, msg}

          {:error, _} = err ->
            err
        end
    end
  end

  defp preview(content) when is_binary(content) do
    case String.length(content) do
      n when n <= 80 -> content
      _ -> String.slice(content, 0, 77) <> "…"
    end
  end

  @doc "Recent messages for a chat thread, oldest first."
  @spec list_messages(Chat.t(), keyword()) :: [Message.t()]
  def list_messages(%Chat{id: chat_id}, opts \\ []) do
    limit = Keyword.get(opts, :limit, 200)

    from(m in Message,
      where: m.chat_id == ^chat_id,
      order_by: [asc: m.id],
      limit: ^limit,
      preload: :user
    )
    |> Repo.all()
  end

  defp create_user_message(harness, chat, user, content) do
    case %{
           harness_id: harness.id,
           chat_id: chat.id,
           user_id: user.id,
           content: content
         }
         |> Message.user_changeset()
         |> Repo.insert() do
      {:ok, msg} -> {:ok, Repo.preload(msg, :user)}
      err -> err
    end
  end

  defp create_assistant_message(harness, chat, content) do
    %{harness_id: harness.id, chat_id: chat.id, content: content}
    |> Message.assistant_changeset()
    |> Repo.insert()
  end

  @doc """
  Insert a Slack-style system message into a chat thread and
  broadcast it. Use for chat-stream metadata: errors, lifecycle
  events, "X joined", etc. — anything that is *not* the agent talking
  but belongs visually inline with the conversation.
  """
  @spec system_message(Harness.t(), Chat.t(), String.t()) ::
          {:ok, Message.t()} | {:error, term()}
  def system_message(%Harness{} = harness, %Chat{} = chat, content)
      when is_binary(content) do
    case %{harness_id: harness.id, chat_id: chat.id, content: content}
         |> Message.system_changeset()
         |> Repo.insert() do
      {:ok, msg} ->
        broadcast_message(harness, msg)
        {:ok, msg}

      err ->
        err
    end
  end

  defp ask_assistant_async(%Harness{} = harness, %Chat{} = chat, prompt) do
    PendingRegistry.mark_pending(harness.id)
    broadcast_pending(harness, true)

    Task.Supervisor.start_child(GBrain.ChatTaskSupervisor, fn ->
      try do
        case safe_chat(harness, chat, prompt) do
          {:ok, reply} ->
            case create_assistant_message(harness, chat, reply) do
              {:ok, msg} -> broadcast_message(harness, msg)
              _ -> :ok
            end

            GBrain.Harnesses.AdminBus.broadcast(harness.id, %{
              kind: :chat_assistant_reply,
              source: :open_claw,
              summary: "brain replied (#{String.length(reply)} chars)",
              detail: %{chat_id: chat.id, preview: preview(reply)}
            })

          {:error, summary} ->
            # The agent failed — render this as a system message so it's
            # never confused for the brain talking. The UI shows it as
            # subtle inline metadata, like Slack's "X left the channel."
            _ = system_message(harness, chat, summary)

            GBrain.Harnesses.AdminBus.broadcast(harness.id, %{
              kind: :chat_error,
              source: :open_claw,
              summary: summary,
              detail: %{chat_id: chat.id, prompt_preview: preview(prompt)}
            })
        end
      after
        PendingRegistry.mark_done(harness.id)
        broadcast_pending(harness, false)
      end
    end)
  end

  # Wraps chat/3 so the spawned task gets a single tagged result and
  # never has to think about exceptions in the adapter layer.
  defp safe_chat(harness, %Chat{openclaw_session_id: sid}, prompt) do
    case chat(harness, prompt, session_id: sid) do
      {:ok, output} ->
        {:ok, output}

      {:error, reason} ->
        _ = maybe_mark_degraded(harness, reason)
        {:error, humanize_chat_error(reason)}
    end
  rescue
    e ->
      require Logger

      Logger.warning(
        "[open_claw] chat exception for harness=#{harness.id}: #{Exception.message(e)}"
      )

      {:error, "Something went wrong reaching this brain. Try again in a moment."}
  end

  # When chat fails because the gateway itself can't be reached in time
  # (readiness probe budget expired, pairing budget expired), flip a
  # currently-running machine to `:degraded` so the sidebar stops
  # claiming "Running." A later presence/health report from a recovered
  # gateway will move it back to `:running` via the agent_channel
  # writer — this is one-way, cosmetic, and safe to trigger here.
  #
  # Tightly scoped on purpose:
  #
  #   * Only on signals that mean "the gateway is wedged" — readiness
  #     and pairing timeouts. NOT `:no_endpoint_url` / `:no_credential`,
  #     which mean "provisioning hasn't finished," and `:rpc_error` /
  #     agent-side errors, which are per-turn, not per-brain.
  #   * Only if currently `:running`. If the machine is already
  #     `:provisioning` / `:pending` / `:degraded` / `:upgrading`, the
  #     existing status reflects reality — don't trample.
  defp maybe_mark_degraded(harness, reason)
       when reason in [:gateway_readiness_timeout, :pairing_timeout] do
    case Machines.current_machine_for(harness) do
      %GBrain.Machines.Machine{status: :running} ->
        GBrain.Harnesses.Lifecycle.mark_degraded(harness, reason: "chat: #{inspect(reason)}")

      _ ->
        :ok
    end
  end

  defp maybe_mark_degraded(_brain, _reason), do: :ok

  @doc """
  Map an internal chat error reason (atom, tuple, or string) to
  user-facing prose. Strings from upstream pass through unchanged.

  Public so it can be unit-tested directly — every clause renders to
  the chat UI, so each one is a copy decision worth pinning down.
  Adding an internal error reason that bubbles up through `safe_chat`
  but doesn't have a clause here gets a `Logger.warning` and renders
  as the generic fallback; if you see that warning, add a clause.
  """
  @spec humanize_chat_error(term()) :: String.t()
  def humanize_chat_error(reason) when is_binary(reason) do
    cond do
      # Raw upstream auth error surfaced from openclaw — the provider
      # rejected our key. Match the literal wire shape
      # (`HTTP 401 authentication_error: invalid x-api-key`); a
      # already-humanized message that happens to mention "401" won't
      # match because we require both the HTTP-prefix AND the
      # authentication_error tag.
      Regex.match?(~r/\bHTTP 40[13]\b.*authentication_error/, reason) ->
        "The AI provider rejected our credentials. An operator needs " <>
          "to rotate the configured API key — chat will work again once that's done."

      # Inference proxy 502 with no_provider_key reason.
      Regex.match?(~r/no_provider_key/, reason) ->
        "The AI provider isn't configured for this environment yet. " <>
          "An operator needs to set the provider API key."

      # Raw upstream 429 wire shape. Already-humanized prose with
      # "rate limit" passes through.
      Regex.match?(~r/\bHTTP 429\b/, reason) ->
        "The AI provider is rate-limiting us right now. Try again in a moment."

      true ->
        reason
    end
  end

  def humanize_chat_error(:gateway_readiness_timeout) do
    "The brain didn't answer in time. It may still be starting up — try again in a moment."
  end

  def humanize_chat_error(:pairing_timeout) do
    "This brain hasn't finished pairing yet. Give it another minute, then try again."
  end

  def humanize_chat_error(:no_machine) do
    "This brain hasn't been set up yet."
  end

  def humanize_chat_error(:no_endpoint_url) do
    "This brain isn't reachable yet — its setup is still in progress."
  end

  def humanize_chat_error(:no_credential) do
    "This brain hasn't been paired yet. Reload in a moment."
  end

  def humanize_chat_error(:empty_reply) do
    "The brain replied with nothing. Try rephrasing the question."
  end

  def humanize_chat_error(:empty) do
    "The brain replied with nothing. Try rephrasing the question."
  end

  def humanize_chat_error({:agent_error, summary}) when is_binary(summary), do: summary

  def humanize_chat_error({:rpc_error, _}) do
    "Couldn't reach this brain right now. Try again in a moment."
  end

  def humanize_chat_error({:approve_failed, _}) do
    "Pairing this brain failed. Reload to retry."
  end

  def humanize_chat_error({:unexpected_agent_payload, _}) do
    "The brain replied with something unexpected. Try again."
  end

  def humanize_chat_error(other) do
    require Logger

    Logger.warning(
      "[open_claw] unmapped chat error reaching the UI: #{inspect(other)} — add a humanize_chat_error/1 clause"
    )

    "Something went wrong reaching this brain. Try again in a moment."
  end

  @doc """
  Whether this brain currently has an outstanding assistant request.
  Used by the chat LiveView so the "thinking…" indicator survives
  refreshes and renders for any newly-joined teammate too.
  """
  @spec pending?(Harness.t() | integer()) :: boolean()
  def pending?(%Harness{id: id}), do: pending?(id)
  def pending?(harness_id) when is_integer(harness_id), do: PendingRegistry.pending?(harness_id)

  @doc "Broadcast a pending-state transition to the brain's topic."
  def broadcast_pending(%Harness{} = harness, pending?) when is_boolean(pending?) do
    Phoenix.PubSub.broadcast(
      @pubsub,
      Events.topic(harness),
      {:harness_event, :pending, pending?}
    )

    :ok
  end

  @doc "Broadcast a chat message to the brain's topic."
  def broadcast_message(%Harness{} = harness, %Message{} = msg) do
    Phoenix.PubSub.broadcast(@pubsub, Events.topic(harness), {:harness_event, :message, msg})
    :ok
  end

  # ── Internals ───────────────────────────────────────────────────

  defp external_machine_id(%Harness{} = harness) do
    case Machines.current_machine_for(harness) do
      %{external_id: id} when is_binary(id) -> id
      _ -> nil
    end
  end
end
