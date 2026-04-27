defmodule GBrain.OpenClaw do
  @moduledoc """
  GBrain ↔ OpenClaw integration. The brain context calls into here
  when it needs the agent to do something — chat today, lifecycle
  controls (start/stop tasks, list sessions) as we add them.

  This module sits **above** `GBrain.Infra.MachineAdapter`. The
  adapter is the transport ("get me into this container/VM");
  OpenClaw is the protocol ("once you're in, here's what to say").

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

  import Ecto.Query

  alias GBrain.Repo
  alias GBrain.Accounts.User
  alias GBrain.Brains
  alias GBrain.Brains.Brain
  alias GBrain.OpenClaw.Message
  alias GBrain.OpenClaw.PendingRegistry
  alias GBrain.Infra.MachineAdapter

  @pubsub GBrain.PubSub

  @default_agent "main"
  @default_thinking "minimal"
  @default_timeout_seconds 120
  @retry_backoff_ms 1_000

  # ── Chat ────────────────────────────────────────────────────────

  @doc """
  Send a chat message to the brain's agent and return its reply.

  Stable session id keeps conversation context across calls. Caller
  is responsible for persisting via `send_message/3`; this is the
  raw "talk to the agent" primitive.

  Retries once on transient adapter errors (gateway might be
  mid-restart from supervisord).
  """
  @spec chat(Brain.t(), String.t(), keyword()) :: {:ok, String.t()} | {:error, term()}
  def chat(%Brain{} = brain, message, opts \\ []) when is_binary(message) do
    machine_id = external_machine_id(brain, opts)

    cond do
      is_nil(machine_id) ->
        {:error, :no_machine}

      true ->
        argv = chat_argv(brain, message, opts)
        adapter = adapter(opts)
        sleep = Keyword.get(opts, :sleep, &Process.sleep/1)
        backoff = Keyword.get(opts, :retry_backoff_ms, @retry_backoff_ms)

        case adapter.exec(machine_id, argv) do
          {:ok, output} ->
            {:ok, String.trim(output)}

          {:error, _} = first_err ->
            sleep.(backoff)

            case adapter.exec(machine_id, argv) do
              {:ok, output} -> {:ok, String.trim(output)}
              {:error, _} -> first_err
            end
        end
    end
  end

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

      is_nil(external_machine_id(brain, [])) ->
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

  # ── Session id ──────────────────────────────────────────────────

  @doc """
  The session id we use for a brain. Stable across calls; the
  gateway uses this as the key for its persistent transcript.
  """
  @spec session_id(Brain.t()) :: String.t()
  def session_id(%Brain{id: id}), do: "brain-#{id}"

  # ── Internals ───────────────────────────────────────────────────

  defp chat_argv(%Brain{} = brain, message, opts) do
    [
      "openclaw",
      "agent",
      "--agent",
      Keyword.get(opts, :agent, @default_agent),
      "--session-id",
      session_id(brain),
      "--thinking",
      Keyword.get(opts, :thinking, @default_thinking),
      "--timeout",
      Integer.to_string(Keyword.get(opts, :timeout_seconds, @default_timeout_seconds)),
      "-m",
      message
    ]
  end

  defp external_machine_id(%Brain{} = brain, opts) do
    case Keyword.get(opts, :machine_id) do
      id when is_binary(id) ->
        id

      nil ->
        case Brains.current_machine(brain) do
          %{external_id: id} when is_binary(id) -> id
          _ -> nil
        end
    end
  end

  defp adapter(opts), do: Keyword.get(opts, :adapter) || MachineAdapter.adapter()
end
