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

  # The brain (via `entrypoint.sh`'s stomp) sets agents.defaults.model
  # to sonnet-4-6, and openclaw's anthropic plugin then auto-resolves
  # thinking + timeout to model-appropriate values (adaptive thinking
  # for sonnet-4-6, sane long-running timeouts, etc.). We don't override
  # those from the caller side unless the caller explicitly passes
  # `thinking:` or `timeout_seconds:` — overriding silently would shadow
  # the brain's own defaults and re-create the drift class that bit us
  # repeatedly through May 2026 (custom-provider-name, default-haiku,
  # `thinking: "minimal"`).
  #
  # Belt for the timeout: the WS client still needs a wall-clock
  # ceiling on how long to wait for the final response. We pick 630s
  # (matches openclaw's documented 600s server-side default + 30s
  # slack) but DO NOT send that ceiling as the `timeout` param — the
  # brain decides.
  @client_timeout_seconds 600
  @client_timeout_slack_ms 30_000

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
    * `:thinking` — `"off"|"minimal"|"low"|"medium"|"high"|"xhigh"|"adaptive"`.
      Default: omit, let openclaw's per-model default fire (adaptive
      for sonnet-4-6, etc.).
    * `:timeout_seconds` — server-side per-run timeout. Default: omit,
      let the brain's `agents.defaults.timeoutSeconds` decide.

  Wire shape pinned: openclaw v3 protocol, method name `"agent"`. If
  openclaw moves the method, change it here in one place.
  """
  @spec chat(Harness.t(), String.t(), keyword()) :: {:ok, String.t()} | {:error, term()}
  def chat(%Harness{} = harness, message, opts \\ []) when is_binary(message) do
    agent_id = Keyword.get(opts, :agent, @default_agent)
    session_id = Keyword.get(opts, :session_id, "brain-#{harness.id}")

    # Build params with only what the caller explicitly set, so the
    # brain's own defaults apply for anything we don't name.
    params =
      %{
        "message" => message,
        "idempotencyKey" => new_idempotency_key(),
        "agentId" => agent_id,
        "sessionId" => session_id
      }
      |> maybe_put("thinking", opts[:thinking])
      |> maybe_put("timeout", opts[:timeout_seconds])

    client_timeout_ms =
      (opts[:timeout_seconds] || @client_timeout_seconds) * 1_000 + @client_timeout_slack_ms

    final_timeout_ms = client_timeout_ms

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

  defp maybe_put(map, _key, nil), do: map
  defp maybe_put(map, key, value), do: Map.put(map, key, value)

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
