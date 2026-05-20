defmodule GBrain.Inference.Providers do
  @moduledoc """
  Provider registry. Adding a new provider is one map entry — no new
  module, no new file. The proxy plug dispatches off the URL path
  prefix (`/inference/<provider>/...`) and reads the matching
  registry entry for auth header naming, header passthrough rules,
  model-field path, and usage-field paths.

  We carry *just enough* protocol awareness to:
    - rewrite the auth header (so the real provider key never reaches
      the tenant VM)
    - parse `model` from the request body for inspection
    - parse `usage` from the response (or final SSE event) to record
      token counts for visibility
  """

  require Logger

  @providers %{
    anthropic: %{
      upstream_base: "https://api.anthropic.com",
      auth: {:header, "x-api-key"},
      pass_headers: ["anthropic-version", "anthropic-beta"],
      streaming: %{
        content_type: "text/event-stream",
        final_event: "message_stop",
        # message_start event carries input_tokens + cache_*; message_delta
        # carries output_tokens. We watch for both during the stream and
        # only consider usage "complete" once message_stop has fired.
        input_event: "message_start",
        output_event: "message_delta",
        usage_paths: %{
          input: ~w(message usage input_tokens),
          cache_read: ~w(message usage cache_read_input_tokens),
          cache_write: ~w(message usage cache_creation_input_tokens),
          output: ~w(usage output_tokens)
        }
      },
      usage_paths: %{
        input: ~w(usage input_tokens),
        output: ~w(usage output_tokens),
        cache_read: ~w(usage cache_read_input_tokens),
        cache_write: ~w(usage cache_creation_input_tokens)
      },
      model_path: ~w(model)
    },
    openai: %{
      upstream_base: "https://api.openai.com",
      auth: {:header, "Authorization", "Bearer "},
      pass_headers: [],
      streaming: nil,
      usage_paths: %{
        input: ~w(usage prompt_tokens),
        output: ~w(usage completion_tokens)
      },
      model_path: ~w(model)
    }
  }

  @type provider_id :: :anthropic | :openai
  @type config :: map()
  @type usage :: %{
          optional(:input) => integer() | nil,
          optional(:output) => integer() | nil,
          optional(:cache_read) => integer() | nil,
          optional(:cache_write) => integer() | nil
        }

  @doc "Full registry as a map."
  @spec all() :: %{provider_id() => config()}
  def all, do: @providers

  @doc "Get the config for a provider id, or nil."
  @spec by_id(atom()) :: config() | nil
  def by_id(id) when is_atom(id), do: Map.get(@providers, id)

  @doc "True if the atom names a known provider."
  @spec valid?(atom()) :: boolean()
  def valid?(id) when is_atom(id), do: Map.has_key?(@providers, id)

  @doc """
  Pull the `model` field out of a parsed request body, using the
  provider's `model_path`. Returns nil if absent.
  """
  @spec extract_model(config(), map()) :: String.t() | nil
  def extract_model(%{model_path: path}, body) when is_map(body) do
    get_in(body, path)
  end

  def extract_model(_, _), do: nil

  @doc """
  Pull usage from a parsed non-streaming response body. Returns a
  map keyed by :input/:output/:cache_read/:cache_write (nil where
  the provider didn't supply the field).
  """
  @spec extract_usage(config(), map()) :: usage()
  def extract_usage(%{usage_paths: paths}, body) when is_map(body) do
    Map.new(paths, fn {key, path} -> {key, get_in(body, path)} end)
  end

  def extract_usage(_, _), do: %{}

  @doc """
  Pull a usage map out of an upstream `Req.Response`. Handles the
  three shapes a tenant call can land on:

    * `text/event-stream` body → split on newlines, hand to
      `extract_streaming_usage/2`, log a warning on a partial stream.
    * JSON binary body → decode + `extract_usage/2`. Garbage decodes
      to `%{}`.
    * Already-parsed map body (some Req middleware decodes for us)
      → `extract_usage/2` directly.

  Anything else → `%{}` (zero-cost).

  Extracted from the proxy plug so the parsing logic has its own
  test surface — provider response shapes drift (the dahlia shift
  bit us) and this is where we'd catch the next one.
  """
  @spec usage_from_response(map(), Req.Response.t()) :: map()
  def usage_from_response(cfg, %Req.Response{} = resp) do
    case content_type(resp) do
      ct when is_binary(ct) ->
        if String.starts_with?(ct, "text/event-stream") and is_binary(resp.body) do
          read_streaming(cfg, resp.body)
        else
          read_json_or_map(cfg, resp.body)
        end

      _ ->
        read_json_or_map(cfg, resp.body)
    end
  end

  defp content_type(%Req.Response{headers: %{"content-type" => [ct | _]}}), do: ct
  defp content_type(_), do: ""

  defp read_streaming(cfg, body) when is_binary(body) do
    lines = String.split(body, ~r/\r?\n/)

    case extract_streaming_usage(cfg, lines) do
      {:complete, usage} ->
        usage

      {:partial, usage} ->
        # Stream closed without the configured final event. Either we
        # truncated mid-stream or the provider changed shape. Log so
        # systematic occurrences show up in monitoring rather than
        # silently shrinking the cost ledger.
        expected =
          case cfg do
            %{streaming: %{final_event: ev}} -> inspect(ev)
            _ -> "(provider has no streaming config — unexpected SSE response)"
          end

        Logger.warning(
          "[inference] SSE stream ended without final event " <>
            "(expected=#{expected}); tokens recorded may be partial"
        )

        usage
    end
  end

  defp read_json_or_map(cfg, body) when is_binary(body) do
    case Jason.decode(body) do
      {:ok, parsed} -> extract_usage(cfg, parsed)
      _ -> %{}
    end
  end

  defp read_json_or_map(cfg, body) when is_map(body), do: extract_usage(cfg, body)
  defp read_json_or_map(_, _), do: %{}

  @doc """
  Parse a captured SSE stream (list of lines) and pull usage from
  the streaming usage_paths. We only return a populated usage map
  when the configured `final_event` has fired — otherwise the
  caller records `tokens: nil` (stream closed early).

  Returns `{:complete, usage}` if the stream completed cleanly,
  `{:partial, usage}` if we have some fields but never saw
  `final_event`.
  """
  @spec extract_streaming_usage(config(), [String.t()]) ::
          {:complete, usage()} | {:partial, usage()}
  def extract_streaming_usage(%{streaming: stream_cfg}, lines)
      when is_map(stream_cfg) and is_list(lines) do
    events = parse_sse_events(lines)
    saw_final = Enum.any?(events, fn {type, _} -> type == stream_cfg.final_event end)

    usage =
      events
      |> Enum.reduce(%{}, fn {type, payload}, acc ->
        cond do
          type == stream_cfg.input_event ->
            merge_paths(acc, stream_cfg.usage_paths, [:input, :cache_read, :cache_write], payload)

          type == stream_cfg.output_event ->
            merge_paths(acc, stream_cfg.usage_paths, [:output], payload)

          true ->
            acc
        end
      end)

    if saw_final, do: {:complete, usage}, else: {:partial, usage}
  end

  def extract_streaming_usage(_, _), do: {:partial, %{}}

  # SSE event-stream parser. Spec (WHATWG HTML §9.2.6) says field
  # lines are `<name>:<optional-space>?<value>`, blank lines separate
  # events. We handle:
  #   - `event:` and `data:` with 0-or-more whitespace after the colon
  #   - `data:` without a preceding `event:` defaulting to event type
  #     `message` (the SSE default)
  #   - other field names (`id:`, `retry:`, comments starting with `:`)
  #     are ignored
  #   - JSON parse failures Logger.warn rather than silently drop
  defp parse_sse_events(lines) do
    {events, _} =
      Enum.reduce(lines, {[], nil}, fn line, {events, current_event} ->
        cond do
          m = Regex.run(~r/^event:\s*(.*)$/, line) ->
            [_, type] = m
            {events, String.trim(type)}

          m = Regex.run(~r/^data:\s*(.*)$/, line) ->
            [_, data] = m
            event_type = current_event || "message"

            case Jason.decode(data) do
              {:ok, payload} ->
                {[{event_type, payload} | events], nil}

              {:error, reason} ->
                Logger.warning(
                  "[inference] SSE data line failed to parse as JSON, dropping " <>
                    "(event=#{inspect(event_type)} bytes=#{byte_size(data)} reason=#{inspect(reason)})"
                )

                {events, nil}
            end

          true ->
            {events, current_event}
        end
      end)

    Enum.reverse(events)
  end

  defp merge_paths(acc, paths, keys, payload) do
    Enum.reduce(keys, acc, fn key, acc ->
      case paths[key] do
        nil -> acc
        path -> Map.put(acc, key, get_in(payload, path))
      end
    end)
  end
end
