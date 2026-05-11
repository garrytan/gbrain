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

  # SSE events come as `event: TYPE` + `data: JSON` line pairs (plus
  # blank separators). Per the SSE spec, `data:` without a preceding
  # `event:` defaults to event type `message` — we accept that shape
  # so a provider format change doesn't silently strip usage. JSON
  # parse failures log a warning so operators notice if a provider
  # ships malformed events.
  defp parse_sse_events(lines) do
    {events, _} =
      Enum.reduce(lines, {[], nil}, fn line, {events, current_event} ->
        cond do
          String.starts_with?(line, "event: ") ->
            type = line |> String.replace_prefix("event: ", "") |> String.trim()
            {events, type}

          String.starts_with?(line, "data: ") ->
            data = String.replace_prefix(line, "data: ", "")
            # SSE default event type when no preceding `event:` line.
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
