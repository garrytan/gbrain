defmodule GBrain.Harnesses.Messages do
  @moduledoc """
  Mothership-side chat application state for a harness.

  Persists user + assistant + system messages, broadcasts them on
  the harness PubSub topic, kicks the async assistant call into
  `GBrain.Harnesses.OpenClaw`, and exposes a refresh-resilient
  pending indicator backed by `GBrain.Harnesses.PendingRegistry`.

  This module is the application layer over the raw protocol. The
  wire — `OpenClaw.chat/3` — is pure transport; everything mothership
  needs to track about who-said-what-when lives here.
  """

  import Ecto.Query

  alias GBrain.Accounts.User
  alias GBrain.Harnesses.{Chat, Chats, Events, Harness, Message, OpenClaw, PendingRegistry}
  alias GBrain.Machines
  alias GBrain.Orgs
  alias GBrain.Repo
  alias GBrain.Timeline

  @doc """
  Persist a user message in a specific chat thread, broadcast to
  subscribers, kick off the async call to OpenClaw, and persist +
  broadcast the assistant reply when it lands. Multi-player: every
  subscriber to the harness topic receives both messages.

  Returns the inserted user-message. The chat's `last_active_at` is
  bumped so the sidebar floats it to the top. If the chat had no
  name, callers (the LiveView) trigger auto-title separately via
  `GBrain.Harnesses.Chats.auto_title_async/2`.
  """
  @spec send(Harness.t(), Chat.t(), User.t(), String.t(), keyword()) ::
          {:ok, Message.t(), GBrain.Timeline.Event.t() | nil} | {:error, term()}
  def send(%Harness{} = harness, %Chat{} = chat, %User{} = user, content, opts \\ [])
      when is_binary(content) do
    content = String.trim(content)

    # `:agent_content` lets callers send the brain a richer version
    # of the message than what's stored as the user's chat bubble.
    # Default is "what's stored == what's sent." The image-upload
    # path uses it to append "[image stored at <url>] …" hints for
    # the brain without leaking that prose into the user's bubble.
    agent_content = opts |> Keyword.get(:agent_content, content) |> to_string()

    cond do
      content == "" ->
        {:error, :empty}

      is_nil(external_machine_id(harness)) ->
        {:error, :no_machine}

      true ->
        case create_user_message(harness, chat, user, content) do
          {:ok, msg, event} ->
            _ = Chats.touch(chat)
            Events.broadcast_message(harness, msg)

            GBrain.Harnesses.AdminBus.broadcast(harness.id, %{
              kind: :chat_user_message,
              source: :open_claw,
              summary: "#{user.name || user.email}: #{preview(content)}",
              detail: %{user_id: user.id, chat_id: chat.id, content: content}
            })

            ask_assistant_async(harness, chat, agent_content)
            {:ok, msg, event}

          {:error, _} = err ->
            err
        end
    end
  end

  @doc """
  Recent messages for a chat thread, oldest first.

  Selects the *most-recent* `:limit` messages and returns them
  oldest-first so the LiveView can render top-to-bottom or
  reverse-flex the container without re-sorting.
  """
  @spec list(Chat.t(), keyword()) :: [Message.t()]
  def list(%Chat{id: chat_id}, opts \\ []) do
    limit = Keyword.get(opts, :limit, 200)

    from(m in Message,
      where: m.chat_id == ^chat_id,
      order_by: [desc: m.id],
      limit: ^limit,
      preload: :user
    )
    |> Repo.all()
    |> Enum.reverse()
  end

  @doc """
  Older messages for a chat thread, cursor-paginated.

  Returns the next page of messages with `id < before_id`,
  oldest-first. Caller-side contract: if the returned list is shorter
  than `:limit`, there are no more older messages to fetch.
  """
  @spec list_before(Chat.t(), integer(), keyword()) :: [Message.t()]
  def list_before(%Chat{id: chat_id}, before_id, opts \\ []) when is_integer(before_id) do
    limit = Keyword.get(opts, :limit, 50)

    from(m in Message,
      where: m.chat_id == ^chat_id and m.id < ^before_id,
      order_by: [desc: m.id],
      limit: ^limit,
      preload: :user
    )
    |> Repo.all()
    |> Enum.reverse()
  end

  @doc """
  Insert a Slack-style system message into a chat thread and
  broadcast it. Use for chat-stream metadata: errors, lifecycle
  events, "X joined", etc. — anything that is *not* the agent talking
  but belongs visually inline with the conversation.
  """
  @spec system(Harness.t(), Chat.t(), String.t()) :: {:ok, Message.t()} | {:error, term()}
  def system(%Harness{} = harness, %Chat{} = chat, content) when is_binary(content) do
    case %{harness_id: harness.id, chat_id: chat.id, content: content}
         |> Message.system_changeset()
         |> Repo.insert() do
      {:ok, msg} ->
        _ = mirror_text_to_timeline(harness, chat, :system, nil, content, msg.inserted_at)
        Events.broadcast_message(harness, msg)
        {:ok, msg}

      err ->
        err
    end
  end

  @doc """
  Tell the brain something the operator did out-of-band (e.g. confirmed
  and applied a Garry's List change set). Without this the brain's
  openclaw session — its only memory — never learns the apply happened,
  so "was it applied?" gets answered "no, still proposed" even though it
  IS live. We push a SYSTEM-tagged turn into the session (not a user
  message — the operator didn't type it).

  Context-sync ONLY: the turn lands in the openclaw session so the brain
  knows on its next real turn, but we deliberately discard the brain's
  reply. A "no reply needed" note makes the brain answer with a bare
  liveness/ack token ("HEARTBEAT_OK"); persisting that just renders
  confusing noise in the thread. The durable visible record is the
  `system/3` line the caller already wrote.

  Fire-and-forget, best-effort.
  """
  @spec inject_context(Harness.t(), Chat.t(), String.t()) :: :ok
  def inject_context(%Harness{} = harness, %Chat{} = chat, note) when is_binary(note) do
    PendingRegistry.mark_pending(harness.id)
    Events.broadcast_pending(harness, true)

    Task.Supervisor.start_child(GBrain.ChatTaskSupervisor, fn ->
      try do
        prompt =
          "SYSTEM NOTE (not from the user, no reply needed unless asked): " <> note

        # We don't care about the reply — calling chat/3 is what writes
        # the note into the openclaw session (the brain's memory). The
        # brain's ack ("HEARTBEAT_OK") is intentionally dropped, not
        # persisted or broadcast. On error the brain just re-syncs next
        # time it's asked; the durable system/3 line already told the
        # human either way.
        _ = safe_chat(harness, chat, prompt)
        :ok
      after
        PendingRegistry.mark_done(harness.id)
        Events.broadcast_pending(harness, false)
      end
    end)

    :ok
  end

  @doc """
  Whether this harness currently has an outstanding assistant request.
  Used by the chat LiveView so the "thinking…" indicator survives
  refreshes and renders for any newly-joined teammate too.
  """
  @spec pending?(Harness.t() | integer()) :: boolean()
  def pending?(%Harness{id: id}), do: pending?(id)
  def pending?(harness_id) when is_integer(harness_id), do: PendingRegistry.pending?(harness_id)

  @doc """
  Map an internal chat error reason (atom, tuple, or string) to
  user-facing prose. Strings from upstream pass through unchanged.

  Public so it can be unit-tested directly — every clause renders to
  the chat UI, so each one is a copy decision worth pinning down.
  Adding an internal error reason that bubbles up through `safe_chat`
  but doesn't have a clause here gets a `Logger.warning` and renders
  as the generic fallback; if you see that warning, add a clause.
  """
  @spec humanize_error(term()) :: String.t()
  def humanize_error(reason) when is_binary(reason) do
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

      # customer's provider account is out of funds. Anthropic
      # surfaces this as a 400 invalid_request_error with the literal
      # "credit balance is too low" phrase. Telling them "couldn't
      # reach the brain" when their account is broke is the wrong
      # diagnosis — point them at billing instead.
      Regex.match?(~r/credit balance is too low/i, reason) ->
        "Your AI provider account is out of credit. Top up at the " <>
          "provider console (Anthropic: console.anthropic.com/settings/billing) " <>
          "and the brain will start replying again."

      true ->
        reason
    end
  end

  def humanize_error(:gateway_readiness_timeout) do
    "The brain didn't answer in time. It may still be starting up — try again in a moment."
  end

  def humanize_error(:pairing_timeout) do
    "This brain hasn't finished pairing yet. Give it another minute, then try again."
  end

  def humanize_error(:no_machine) do
    "This brain hasn't been set up yet."
  end

  def humanize_error(:no_endpoint_url) do
    "This brain isn't reachable yet — its setup is still in progress."
  end

  def humanize_error(:no_credential) do
    "This brain hasn't been paired yet. Reload in a moment."
  end

  def humanize_error(:empty_reply) do
    "The brain replied with nothing. Try rephrasing the question."
  end

  def humanize_error(:empty) do
    "The brain replied with nothing. Try rephrasing the question."
  end

  def humanize_error({:agent_error, summary}) when is_binary(summary), do: summary

  def humanize_error({:rpc_error, _}) do
    "Couldn't reach this brain right now. Try again in a moment."
  end

  def humanize_error({:approve_failed, _}) do
    "Pairing this brain failed. Reload to retry."
  end

  def humanize_error({:unexpected_agent_payload, _}) do
    "The brain replied with something unexpected. Try again."
  end

  def humanize_error(other) do
    require Logger

    Logger.warning(
      "[messages] unmapped chat error reaching the UI: #{inspect(other)} — add a humanize_error/1 clause"
    )

    "Something went wrong reaching this brain. Try again in a moment."
  end

  # ── Internals ───────────────────────────────────────────────────

  defp preview(content) when is_binary(content) do
    case String.length(content) do
      n when n <= 80 -> content
      _ -> String.slice(content, 0, 77) <> "…"
    end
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
      {:ok, msg} ->
        event =
          mirrored_event(
            mirror_text_to_timeline(harness, chat, :user, user.id, content, msg.inserted_at)
          )

        {:ok, Repo.preload(msg, :user), event}

      err ->
        err
    end
  end

  defp create_assistant_message(harness, chat, content) do
    case %{harness_id: harness.id, chat_id: chat.id, content: content}
         |> Message.assistant_changeset()
         |> Repo.insert() do
      {:ok, msg} ->
        _ = mirror_text_to_timeline(harness, chat, :agent, nil, content, msg.inserted_at)
        _ = maybe_create_change_set_events(harness, chat, content, msg.inserted_at)
        {:ok, msg}

      err ->
        err
    end
  end

  # Garry's List change-set id in the brain's prose: "change set 42",
  # "changeset #42", "change set (ID: 42)". Same shape PR #52 used.
  @change_set_re ~r/change[ _]?set\s*(?:[#(]|id:?|\(id:?)?\s*(\d+)/i

  # When a GL-org brain reports a proposed change set, drop a :change_set
  # timeline event so the inline Confirm/Reject card renders below the
  # reply. Idempotent — timeline_change_sets.change_set_id is unique, so
  # a second mention of the same id is a no-op. Gated to the GL org so
  # other brains never get a spurious card. Best-effort: never blocks
  # or fails the chat reply.
  defp maybe_create_change_set_events(harness, chat, content, occurred_at) do
    if Orgs.garryslist_org?(Orgs.get(harness.org_id)) do
      @change_set_re
      |> Regex.scan(content, capture: :all_but_first)
      |> Enum.map(fn [id] -> id end)
      |> Enum.uniq()
      |> Enum.each(fn change_set_id ->
        case Timeline.create_change_set(harness, %{
               change_set_id: change_set_id,
               summary: preview(content),
               thread_id: chat.openclaw_session_id,
               occurred_at: occurred_at
             }) do
          {:ok, event} -> Events.broadcast_timeline_event(harness, event)
          {:error, _} -> :ok
        end
      end)
    end
  rescue
    # Narrow rescue: a concurrent insert losing the unique-index race is the
    # only expected failure here; anything else (programmer error, schema
    # mismatch) should crash and surface, not silently no-op the bridge.
    e in [Ecto.ConstraintError, Postgrex.Error] ->
      require Logger
      Logger.warning("[messages] change_set detection skipped: #{Exception.message(e)}")
      :ok
  end

  defp mirrored_event({:ok, event}), do: event
  defp mirrored_event(_), do: nil

  # Mirror every chat-row insert into the timeline tables so the
  # forthcoming LiveView (which reads `timeline_events`) sees the
  # same conversation as the legacy `openclaw_messages` consumer.
  # Failures are logged but never surface — the legacy write is the
  # source of truth until the cutover commit flips the read side.
  defp mirror_text_to_timeline(harness, chat, actor_kind, user_id, content, occurred_at) do
    case Timeline.create_text_message(harness, %{
           actor_kind: actor_kind,
           actor_user_id: user_id,
           content: content,
           thread_id: chat.openclaw_session_id,
           occurred_at: occurred_at,
           completed_at: occurred_at
         }) do
      {:ok, event} ->
        Events.broadcast_timeline_event(harness, event)
        {:ok, event}

      {:error, %Ecto.Changeset{}} = err ->
        # Validation failures here are silent drift between the legacy
        # changeset and the timeline schema — surface as a real signal,
        # not a warning that nobody reads.
        capture_mirror_failure(harness, "timeline mirror rejected by changeset", %{
          actor_kind: actor_kind,
          chat_id: chat.id,
          changeset_errors: inspect(elem(err, 1).errors)
        })

        err
    end
  rescue
    e in Ecto.ConstraintError ->
      # Concurrent dual-write + lazy-backfill collision against the
      # (harness_id, thread_id, occurred_at, event_type) unique index.
      # Expected; do nothing — the row we'd have inserted is already
      # there.
      require Logger
      Logger.debug("[messages] timeline mirror dedup hit: #{Exception.message(e)}")
      {:error, :duplicate}

    e ->
      capture_mirror_failure(harness, "timeline mirror raised", %{
        exception: Exception.format(:error, e, [])
      })

      {:error, :mirror_failed}
  end

  defp capture_mirror_failure(harness, message, extra) do
    require Logger

    Logger.warning("[messages] #{message} harness=#{harness.id} extra=#{inspect(extra)}")

    if Code.ensure_loaded?(Sentry) do
      Sentry.capture_message(message,
        extra: Map.put(extra, :harness_id, harness.id),
        level: :error
      )
    end

    :ok
  end

  defp ask_assistant_async(%Harness{} = harness, %Chat{} = chat, prompt) do
    PendingRegistry.mark_pending(harness.id)
    Events.broadcast_pending(harness, true)

    Task.Supervisor.start_child(GBrain.ChatTaskSupervisor, fn ->
      try do
        case safe_chat(harness, chat, prompt) do
          {:ok, reply} ->
            case create_assistant_message(harness, chat, reply) do
              {:ok, msg} -> Events.broadcast_message(harness, msg)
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
            _ = system(harness, chat, summary)

            GBrain.Harnesses.AdminBus.broadcast(harness.id, %{
              kind: :chat_error,
              source: :open_claw,
              summary: summary,
              detail: %{chat_id: chat.id, prompt_preview: preview(prompt)}
            })
        end
      after
        PendingRegistry.mark_done(harness.id)
        Events.broadcast_pending(harness, false)
      end
    end)
  end

  # Wraps OpenClaw.chat/3 so the spawned task gets a single tagged
  # result and never has to think about exceptions in the adapter
  # layer.
  defp safe_chat(harness, %Chat{openclaw_session_id: sid}, prompt) do
    case OpenClaw.chat(harness, prompt, session_id: sid) do
      {:ok, output} ->
        {:ok, output}

      {:error, reason} ->
        _ = maybe_mark_degraded(harness, reason)
        {:error, humanize_error(reason)}
    end
  rescue
    e ->
      require Logger

      Logger.warning(
        "[messages] chat exception for harness=#{harness.id}: #{Exception.message(e)}"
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

  defp external_machine_id(%Harness{} = harness) do
    case Machines.current_machine_for(harness) do
      %{external_id: id} when is_binary(id) -> id
      _ -> nil
    end
  end
end
