defmodule GBrain.Harnesses.OpenClaw do
  @moduledoc """
  Mothership → openclaw protocol layer. The mothership calls into
  here when it needs the openclaw runtime inside a harness to do
  something — chat today, lifecycle controls (start/stop tasks, list
  sessions) as we add them. Application chat state (persisting
  messages, broadcasting, the pending registry) lives in
  `GBrain.Harnesses.Messages`; this module is pure transport.

  The matching module for a future Hermes runtime would be
  `GBrain.Harnesses.Hermes` — same shape, different protocol.

  This module is reachable from `GBrain.Harnesses` but never from the
  web layer directly: all callers go through the `Harnesses` context.

  ## Source-of-truth

  OpenClaw owns the chat transcript on its persistent volume. Our
  `openclaw_messages` table (schema `GBrain.Harnesses.Message`) is a
  fast-render cache + multi-player attribution layer (so we can show
  *who* sent each message — the gateway only sees "the user said X").
  When the two diverge, the gateway transcript wins.
  """

  alias GBrain.AgentControl
  alias GBrain.Harnesses.Harness
  alias GBrain.Machines

  @default_agent "main"
  @default_thinking "minimal"
  @default_timeout_seconds 600

  @doc """
  Send a chat message to the harness's agent and return its reply.

  Raw protocol primitive. Callers in the application layer
  (`GBrain.Harnesses.Messages`) handle persistence, broadcast, and
  the pending-task lifecycle around this.

  ## Options (all optional)

    * `:agent` — agent id (default `"main"`).
    * `:session_id` — gateway session key. Required to scope a chat
      to a particular thread; defaults to `"brain-<harness.id>"` so
      ad-hoc callers still work.
    * `:thinking` — `"off"|"minimal"|"low"|"medium"|"high"|"xhigh"`.
      Default `"minimal"`.
    * `:timeout_seconds` — server-side per-run timeout. Default 600
      (matches openclaw's `agents.defaults.timeoutSeconds`); turns
      that fetch + summarize multi-page PDFs blow past 120s easily.

  Wire shape pinned: openclaw v3 protocol, method name `"agent"`. If
  openclaw moves the method, change it here in one place.
  """
  @spec chat(Harness.t(), String.t(), keyword()) :: {:ok, String.t()} | {:error, term()}
  def chat(%Harness{} = harness, message, opts \\ []) when is_binary(message) do
    agent_id = Keyword.get(opts, :agent, @default_agent)
    session_id = Keyword.get(opts, :session_id, "brain-#{harness.id}")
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
end
