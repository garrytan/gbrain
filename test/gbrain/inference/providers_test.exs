defmodule GBrain.Inference.ProvidersTest do
  use ExUnit.Case, async: true

  alias GBrain.Inference.Providers

  describe "by_id/1 + valid?/1" do
    test "anthropic + openai are registered" do
      assert Providers.valid?(:anthropic)
      assert Providers.valid?(:openai)
      refute Providers.valid?(:nope)
      refute Providers.valid?(:voyage)
    end

    test "by_id returns nil for unknown providers" do
      assert Providers.by_id(:anthropic).upstream_base == "https://api.anthropic.com"
      assert Providers.by_id(:nope) == nil
    end
  end

  describe "extract_model/2" do
    test "pulls model from anthropic body" do
      cfg = Providers.by_id(:anthropic)
      assert Providers.extract_model(cfg, %{"model" => "claude-haiku-4-5"}) == "claude-haiku-4-5"
    end

    test "pulls model from openai body" do
      cfg = Providers.by_id(:openai)

      assert Providers.extract_model(cfg, %{"model" => "text-embedding-3-small"}) ==
               "text-embedding-3-small"
    end

    test "returns nil when model is absent" do
      cfg = Providers.by_id(:anthropic)
      assert Providers.extract_model(cfg, %{}) == nil
    end
  end

  describe "extract_usage/2 (non-streaming)" do
    test "anthropic usage block" do
      cfg = Providers.by_id(:anthropic)

      body = %{
        "usage" => %{
          "input_tokens" => 1000,
          "output_tokens" => 500,
          "cache_read_input_tokens" => 200,
          "cache_creation_input_tokens" => 100
        }
      }

      assert Providers.extract_usage(cfg, body) == %{
               input: 1000,
               output: 500,
               cache_read: 200,
               cache_write: 100
             }
    end

    test "openai usage block" do
      cfg = Providers.by_id(:openai)
      body = %{"usage" => %{"prompt_tokens" => 100, "completion_tokens" => 50}}

      assert Providers.extract_usage(cfg, body) == %{input: 100, output: 50}
    end

    test "missing usage fields come back as nil" do
      cfg = Providers.by_id(:anthropic)

      assert Providers.extract_usage(cfg, %{}) == %{
               input: nil,
               output: nil,
               cache_read: nil,
               cache_write: nil
             }
    end
  end

  describe "extract_streaming_usage/2" do
    test "complete Anthropic stream — usage from message_start + message_delta + message_stop" do
      cfg = Providers.by_id(:anthropic)

      lines = [
        "event: message_start",
        ~s|data: {"type":"message_start","message":{"usage":{"input_tokens":42,"cache_read_input_tokens":7,"cache_creation_input_tokens":3}}}|,
        "",
        "event: content_block_start",
        ~s|data: {"type":"content_block_start"}|,
        "",
        "event: message_delta",
        ~s|data: {"type":"message_delta","usage":{"output_tokens":13}}|,
        "",
        "event: message_stop",
        ~s|data: {"type":"message_stop"}|,
        ""
      ]

      assert Providers.extract_streaming_usage(cfg, lines) ==
               {:complete,
                %{
                  input: 42,
                  output: 13,
                  cache_read: 7,
                  cache_write: 3
                }}
    end

    test "partial stream (no message_stop) returns :partial with what we saw" do
      cfg = Providers.by_id(:anthropic)

      lines = [
        "event: message_start",
        ~s|data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}|,
        "",
        "event: message_delta",
        ~s|data: {"type":"message_delta","usage":{"output_tokens":5}}|,
        ""
      ]

      assert {:partial, usage} = Providers.extract_streaming_usage(cfg, lines)
      assert usage[:input] == 10
      assert usage[:output] == 5
    end

    test "garbage lines don't crash the parser" do
      cfg = Providers.by_id(:anthropic)
      lines = ["random text", "event: message_start", "data: not json", ""]

      assert {:partial, _} = Providers.extract_streaming_usage(cfg, lines)
    end

    test "data: without preceding event: defaults to event type 'message' (SSE spec)" do
      cfg = Providers.by_id(:anthropic)

      # A bare data: line shouldn't be silently dropped. Anthropic always
      # sends event-then-data, but we accept spec-compliant SSE so a
      # provider format tweak doesn't cause silent usage loss.
      lines = [
        ~s|data: {"type":"message_start","message":{"usage":{"input_tokens":42}}}|,
        ""
      ]

      # Parser accepts it as event type "message" — not in our config's
      # input_event, so no usage extracted, but it doesn't crash and
      # leaves a clear trail.
      assert {:partial, _} = Providers.extract_streaming_usage(cfg, lines)
    end

    test "malformed data: logs a warning instead of silently dropping" do
      import ExUnit.CaptureLog
      cfg = Providers.by_id(:anthropic)

      lines = [
        "event: message_start",
        "data: {malformed json here",
        ""
      ]

      log =
        capture_log(fn ->
          assert {:partial, _} = Providers.extract_streaming_usage(cfg, lines)
        end)

      assert log =~ "SSE data line failed to parse as JSON"
    end

    test "tolerates spec-edge spacing: 'data:foo' (no space), 'data:  foo' (two spaces)" do
      cfg = Providers.by_id(:anthropic)

      # Per WHATWG SSE spec, the space after `:` is optional. We
      # accept zero or more whitespace. Anthropic always sends one
      # space; defending against spec-valid variants costs nothing.
      lines = [
        "event:message_start",
        ~s|data:{"type":"message_start","message":{"usage":{"input_tokens":7}}}|,
        "",
        "event:  message_delta",
        ~s|data:  {"type":"message_delta","usage":{"output_tokens":3}}|,
        "",
        "event: message_stop",
        ~s|data: {"type":"message_stop"}|,
        ""
      ]

      assert {:complete, usage} = Providers.extract_streaming_usage(cfg, lines)
      assert usage[:input] == 7
      assert usage[:output] == 3
    end
  end
end
