defmodule GBrain.Harnesses.Chats do
  @moduledoc """
  Multi-chat per harness. Each chat is a named thread backed by an
  arbitrary OpenClaw `sessionId` string. The mothership owns the
  list + names; OpenClaw just receives whichever sessionId we pass.

  See `lib/gbrain/harnesses/chat.ex` for the schema and the
  brain-to-harness-merge plan for the rationale (mothership-side
  metadata survives tenant rebuilds; transcripts on the tenant
  volume don't).
  """

  import Ecto.Query

  alias GBrain.Repo
  alias GBrain.Harnesses.{Chat, Harness}
  alias GBrain.Machines

  # ── Reads ───────────────────────────────────────────────────────

  @doc "All chats for a harness, most-recent-active first."
  @spec list(Harness.t()) :: [Chat.t()]
  def list(%Harness{id: harness_id}) do
    from(c in Chat,
      where: c.harness_id == ^harness_id,
      order_by: [desc: c.last_active_at, desc: c.id]
    )
    |> Repo.all()
  end

  @doc "A single chat scoped to its harness, or nil."
  @spec get(Harness.t(), integer() | String.t()) :: Chat.t() | nil
  def get(%Harness{id: harness_id}, chat_id) do
    case parse_id(chat_id) do
      nil -> nil
      id -> Repo.get_by(Chat, id: id, harness_id: harness_id)
    end
  end

  @doc """
  The chat to land on when the user hits `/chats` bare. Most recent
  by `last_active_at`; falls back to the oldest if there's a tie. If
  the harness has no chats at all (shouldn't happen after the migration
  backfill, but possible for a fresh-from-checkout harness before
  provision), creates a "Main" one on the fly.
  """
  @spec default(Harness.t()) :: Chat.t()
  def default(%Harness{} = harness) do
    case list(harness) do
      [chat | _] ->
        chat

      [] ->
        {:ok, chat} =
          create(harness, %{name: "Main", openclaw_session_id: "brain-#{harness.id}"})

        chat
    end
  end

  # ── Writes ──────────────────────────────────────────────────────

  @doc """
  Create a chat. Accepts `:name` (nullable) and `:openclaw_session_id`
  (auto-minted if absent).
  """
  @spec create(Harness.t(), map()) :: {:ok, Chat.t()} | {:error, Ecto.Changeset.t()}
  def create(%Harness{id: harness_id}, attrs \\ %{}) do
    # `harness_id` is the harness this caller authorized against —
    # always wins over any inbound key with that name (defense in
    # depth against future call sites that pipe raw params here).
    # Same for the auto-minted session id when no explicit one is
    # passed in.
    attrs =
      attrs
      |> Map.new(fn {k, v} -> {to_string(k), v} end)
      |> Map.put_new("openclaw_session_id", new_session_id(harness_id))
      |> Map.put_new("last_active_at", now())
      |> Map.put("harness_id", harness_id)

    Chat.create_changeset(attrs) |> Repo.insert()
  end

  @doc "Rename a chat. Blanks become nil (auto-title can still fire later)."
  @spec rename(Chat.t(), String.t() | nil) :: {:ok, Chat.t()} | {:error, Ecto.Changeset.t()}
  def rename(%Chat{} = chat, name) do
    chat |> Chat.rename_changeset(name) |> Repo.update()
  end

  @doc "Bump `last_active_at` so the chat floats to the top of the sidebar."
  @spec touch(Chat.t()) :: {:ok, Chat.t()} | {:error, Ecto.Changeset.t()}
  def touch(%Chat{} = chat) do
    chat |> Chat.touch_changeset() |> Repo.update()
  end

  @doc """
  Fire-and-forget auto-title for a chat from the user's first message.
  Web calls this; the work happens in `AutoTitler` via a Task.
  """
  @spec auto_title_async(Chat.t(), String.t()) :: :ok
  def auto_title_async(chat, first_message),
    do: GBrain.Harnesses.Chats.AutoTitler.title_async(chat, first_message)

  @doc """
  Hard-delete a chat. Cascades to its `openclaw_messages` rows (FK
  ON DELETE CASCADE). Best-effort cleanup of the OpenClaw transcript
  file on the tenant volume — if the machine isn't reachable, we
  still delete the row (the transcript file dies with the container).
  """
  @spec delete(Chat.t()) :: {:ok, Chat.t()} | {:error, term()}
  def delete(%Chat{} = chat) do
    _ = wipe_openclaw_transcript(chat)
    Repo.delete(chat)
  end

  defp wipe_openclaw_transcript(%Chat{openclaw_session_id: sid} = chat) do
    chat = Repo.preload(chat, :harness)

    case current_machine(chat.harness) do
      nil ->
        :ok

      machine ->
        # Defensive guard: openclaw_session_id is user-controlled in
        # principle, so refuse any value that looks like a path component
        # — even though the changeset doesn't allow `/` today, this is the
        # one place the value crosses into a shell.
        if String.contains?(sid, ["/", ".."]) do
          :ok
        else
          path = "/home/gbrain/.openclaw/agents/main/sessions/#{sid}.jsonl"
          _ = Machines.exec(machine, ["rm", "-f", path])
          :ok
        end
    end
  end

  defp current_machine(%Harness{} = harness), do: Machines.current_machine_for(harness)
  defp current_machine(_), do: nil

  # ── Helpers ─────────────────────────────────────────────────────

  defp new_session_id(harness_id) do
    "harness-#{harness_id}-" <>
      (16 |> :crypto.strong_rand_bytes() |> Base.url_encode64(padding: false))
  end

  defp now, do: DateTime.utc_now() |> DateTime.truncate(:second)

  defp parse_id(id) when is_integer(id), do: id

  defp parse_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {n, ""} -> n
      _ -> nil
    end
  end

  defp parse_id(_), do: nil
end
