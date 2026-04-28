defmodule GBrain.OpenClaw.EventTranslator do
  @moduledoc """
  Translate one OpenClaw gateway event frame into zero-or-more
  `%GBrain.AgentEvent{}`s.

  This is the only openclaw-specific piece of the chat-stream path.
  Everything downstream (`Brains.record_agent_event/2`, the chat
  LiveView render) speaks `AgentEvent` and never touches openclaw's
  raw shapes. When a future agent (`hermes`, etc.) is added, it gets
  its own translator with the same shape — `translate/2` returning a
  list of normalized events — and nothing else needs to change.

  The verb is the agent module's responsibility. We turn raw payloads
  into one-line user-facing strings here so the chat UI never has to
  know about openclaw tools, file paths, or wire formats. Unknown
  event kinds degrade to a generic `:other` event with verb
  "Working…" — the activity feed keeps ticking instead of silently
  dropping the event.
  """

  alias GBrain.AgentEvent

  @type frame :: map()

  @doc """
  Translate a gateway event frame. `run_id` comes from the surrounding
  context (the gateway includes it on the frame's payload for events
  that belong to an agent run; the caller can also inject it from the
  active run state).

  Returns a list — usually 0 or 1 events. A list is the contract so a
  single gateway frame can fan out into multiple AgentEvents if a
  future event type warrants it.
  """
  @spec translate(frame(), String.t() | nil) :: [AgentEvent.t()]
  def translate(frame, run_id \\ nil)

  # session.tool — the agent invoked a tool. Phase 1 maps every tool
  # invocation to a single :tool_call event; we don't yet split out
  # tool_result vs tool_call because the gateway emits them as one
  # frame with both halves. Future translator could split if the UI
  # benefits.
  def translate(%{"event" => "session.tool", "payload" => payload}, run_id)
      when is_map(payload) do
    [
      %AgentEvent{
        run_id: run_id_from_payload(payload, run_id),
        kind: :tool_call,
        verb: tool_verb(payload),
        meta: payload
      }
    ]
  end

  # session.message — typically a partial text update from the agent
  # mid-stream (assistant token deltas, intermediate notes). We render
  # them as :thought so the trail shows progress without competing
  # with the final reply bubble.
  def translate(%{"event" => "session.message", "payload" => payload}, run_id)
      when is_map(payload) do
    [
      %AgentEvent{
        run_id: run_id_from_payload(payload, run_id),
        kind: :thought,
        verb: message_verb(payload),
        meta: payload
      }
    ]
  end

  # Catchall for unrecognized event kinds. Don't drop — emit a generic
  # :other event so the activity feed still shows *something* moving.
  def translate(%{"event" => name, "payload" => payload}, run_id) when is_binary(name) do
    [
      %AgentEvent{
        run_id: run_id_from_payload(payload || %{}, run_id),
        kind: :other,
        verb: "Working…",
        meta: %{"openclaw_event" => name, "payload" => payload}
      }
    ]
  end

  def translate(_other, _run_id), do: []

  # ── verb formatters ───────────────────────────────────────────────

  defp tool_verb(%{"tool" => tool, "args" => args}) when is_binary(tool) do
    case {tool, args} do
      {"fetch", %{"url" => url}} when is_binary(url) -> "Fetching " <> short_host(url)
      {"web.fetch", %{"url" => url}} when is_binary(url) -> "Fetching " <> short_host(url)
      {"read", %{"path" => path}} when is_binary(path) -> "Reading " <> short_path(path)
      {"file.read", %{"path" => path}} when is_binary(path) -> "Reading " <> short_path(path)
      {"write", %{"path" => path}} when is_binary(path) -> "Writing " <> short_path(path)
      {"file.write", %{"path" => path}} when is_binary(path) -> "Writing " <> short_path(path)
      {"search", %{"query" => q}} when is_binary(q) -> "Searching: " <> short_text(q)
      {"web.search", %{"query" => q}} when is_binary(q) -> "Searching: " <> short_text(q)
      {"bash", %{"command" => cmd}} when is_binary(cmd) -> "Running: " <> short_text(cmd)
      {"shell", %{"command" => cmd}} when is_binary(cmd) -> "Running: " <> short_text(cmd)
      _ -> "Using " <> tool
    end
  end

  defp tool_verb(%{"tool" => tool}) when is_binary(tool), do: "Using " <> tool
  defp tool_verb(%{"name" => name}) when is_binary(name), do: "Using " <> name
  defp tool_verb(_), do: "Using a tool"

  defp message_verb(%{"text" => text}) when is_binary(text), do: short_text(text)
  defp message_verb(%{"content" => text}) when is_binary(text), do: short_text(text)
  defp message_verb(_), do: "Thinking…"

  defp run_id_from_payload(%{"runId" => run_id}, _fallback) when is_binary(run_id), do: run_id
  defp run_id_from_payload(%{"run_id" => run_id}, _fallback) when is_binary(run_id), do: run_id
  defp run_id_from_payload(_, fallback), do: fallback

  # ── presentation helpers ──────────────────────────────────────────

  defp short_host(url) do
    case URI.parse(url) do
      %URI{host: host} when is_binary(host) -> host
      _ -> short_text(url)
    end
  end

  defp short_path(path) do
    # Long absolute paths are noisy in the trail. Keep the last two
    # segments — usually meaningful, never overflows a chat row.
    # `Path.join([])` raises, so guard the empty/blank case.
    case path |> Path.split() |> Enum.take(-2) do
      [] -> path
      segments -> Path.join(segments)
    end
  end

  defp short_text(text, limit \\ 80) do
    cleaned = text |> String.trim() |> String.replace(~r/\s+/, " ")

    if String.length(cleaned) > limit do
      String.slice(cleaned, 0, limit) <> "…"
    else
      cleaned
    end
  end
end
