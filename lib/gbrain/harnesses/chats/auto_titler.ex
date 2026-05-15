defmodule GBrain.Harnesses.Chats.AutoTitler do
  @moduledoc """
  Derives a chat title from the user's first message. Fire-and-forget
  — runs in a Task so the message-send latency is unaffected. If the
  derivation fails or returns an empty string, the chat's `name`
  stays nil and the sidebar keeps showing "New chat" until a human
  renames.

  V1 is deterministic: trim, take the first sentence (or first 7
  words), cap at 60 chars. Cheap, predictable, no LLM dependency.
  When the LLM-derived path lands, swap out `derive_title/1` —
  callers don't change.
  """

  alias GBrain.Harnesses.Chats

  @max_words 7
  @max_chars 60

  @doc """
  Spawn a task that titles the chat and broadcasts the rename. Always
  returns :ok — failures are fail-quiet (chat stays unnamed).
  """
  @spec title_async(GBrain.Harnesses.Chat.t(), String.t()) :: :ok
  def title_async(chat, first_message) do
    parent = self()

    Task.Supervisor.start_child(GBrain.ChatTaskSupervisor, fn ->
      case derive_title(first_message) do
        "" ->
          :ok

        title ->
          case Chats.rename(chat, title) do
            {:ok, _chat} ->
              broadcast_renamed(chat, parent)

            _ ->
              :ok
          end
      end
    end)

    :ok
  end

  @doc """
  Pure derivation — takes the message body, returns a short title or
  "" if nothing useful comes out. Exposed for testing.
  """
  @spec derive_title(String.t()) :: String.t()
  def derive_title(message) when is_binary(message) do
    message
    |> String.trim()
    |> first_sentence()
    |> first_n_words(@max_words)
    |> truncate(@max_chars)
    |> capitalize_first()
  end

  def derive_title(_), do: ""

  # ── Helpers ─────────────────────────────────────────────────────

  defp first_sentence(""), do: ""

  defp first_sentence(text) do
    # Take everything up to the first sentence terminator on a non-trivial
    # head, falling back to the first line.
    case Regex.run(~r/^([^.!?\n]{3,}?)[.!?\n]/u, text) do
      [_, head] -> String.trim(head)
      _ -> String.split(text, "\n", parts: 2) |> hd() |> String.trim()
    end
  end

  defp first_n_words("", _n), do: ""

  defp first_n_words(text, n) do
    text
    |> String.split(~r/\s+/u, trim: true)
    |> Enum.take(n)
    |> Enum.join(" ")
  end

  defp truncate(text, max) when byte_size(text) <= max, do: text
  defp truncate(text, max), do: String.slice(text, 0, max) |> String.trim_trailing()

  defp capitalize_first(""), do: ""

  defp capitalize_first(<<first::utf8, rest::binary>>) do
    String.upcase(<<first::utf8>>) <> rest
  end

  defp broadcast_renamed(chat, _parent) do
    Phoenix.PubSub.broadcast(
      GBrain.PubSub,
      GBrain.Harnesses.Events.topic(chat.harness_id),
      {:chat_renamed, chat.id}
    )
  end
end
