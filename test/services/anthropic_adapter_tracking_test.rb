require "test_helper"

class AnthropicAdapterTrackingTest < ActiveSupport::TestCase
  # Exercises real AnthropicAdapter cost/token tracking; skip the global
  # any_instance chat stub which would intercept the real .chat path.
  uses_real_llm_adapter!

  setup do
    @adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    @mock_response = stub(
      content: [stub(type: "text", text: "Hello world", citations: nil)],
      stop_reason: "end_turn",
      model: "claude-sonnet-4-6",
      usage: stub(input_tokens: 1000, output_tokens: 500)
    )

    mock_client = stub
    mock_messages = stub
    mock_client.stubs(:messages).returns(mock_messages)
    mock_messages.stubs(:create).returns(@mock_response)
    @adapter.instance_variable_set(:@client, mock_client)
    @mock_messages = mock_messages
  end

  # ─────────────────────────────────────────────────────────
  # single_response success path
  # ─────────────────────────────────────────────────────────

  test "single_response calls track! with correct params on success" do
    ApiUsageLog.expects(:track!).with(
      service: "anthropic",
      operation: "chat",
      model: "claude-sonnet-4-6",
      input_tokens: 1000,
      output_tokens: 500,
      estimated_cost_cents: anything,
      duration_ms: anything,
      status: "success",
      error_class: nil,
      caller_class: anything,
      correlation_id: anything,
      metadata: has_entry(:stop_reason, "end_turn")
    ).returns(true)

    @adapter.send(:single_response, {
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      messages: [{ role: "user", content: "Hi" }]
    })
  end

  test "single_response computes cost in cents correctly" do
    # Capture the actual cost passed to track!
    cost_passed = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| cost_passed = attrs[:estimated_cost_cents]; true }

    @adapter.send(:single_response, {
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      messages: [{ role: "user", content: "Hi" }]
    })

    # Sonnet: $3/MTok input, $15/MTok output
    # 1000 input = $0.003, 500 output = $0.0075
    # Total = $0.0105 = 1.05 cents
    expected_cost_dollars = AnthropicAdapter.cost_estimate("claude-sonnet-4-6", 1000, 500)
    expected_cost_cents = expected_cost_dollars * 100

    assert_in_delta expected_cost_cents, cost_passed, 0.001
  end

  test "single_response includes thinking_enabled in metadata" do
    ApiUsageLog.stubs(:track!).returns(true)
    metadata_passed = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| metadata_passed = attrs[:metadata]; true }

    @adapter.send(:single_response, {
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      messages: [{ role: "user", content: "Hi" }],
      thinking: { type: "adaptive" }
    })

    assert_equal true, metadata_passed[:thinking_enabled]
  end

  # ─────────────────────────────────────────────────────────
  # single_response error paths
  # ─────────────────────────────────────────────────────────

  test "single_response calls track! with error status after retries exhausted" do
    @mock_messages.stubs(:create).raises(
      Anthropic::Errors::RateLimitError.for(url: nil, status: 429, headers: {}, body: nil, request: nil, response: nil)
    )
    @adapter.define_singleton_method(:sleep) { |_| nil }

    error_class_passed = nil
    status_passed = nil
    ApiUsageLog.stubs(:track!).with { |**attrs|
      status_passed = attrs[:status]
      error_class_passed = attrs[:error_class]
      true
    }

    assert_raises(Anthropic::Errors::RateLimitError) do
      @adapter.send(:single_response, {
        model: "claude-sonnet-4-6",
        max_tokens: 4096,
        messages: [{ role: "user", content: "Hi" }]
      })
    end

    assert_equal "error", status_passed
    assert_includes error_class_passed, "RateLimitError"
  end

  test "single_response calls track! with error status on non-retryable APIError" do
    @mock_messages.stubs(:create).raises(
      Anthropic::Errors::BadRequestError.for(url: nil, status: 400, headers: {}, body: nil, request: nil, response: nil)
    )

    status_passed = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| status_passed = attrs[:status]; true }

    assert_raises(Anthropic::Errors::BadRequestError) do
      @adapter.send(:single_response, {
        model: "claude-sonnet-4-6",
        max_tokens: 4096,
        messages: [{ role: "user", content: "Hi" }]
      })
    end

    assert_equal "error", status_passed
  end

  # ─────────────────────────────────────────────────────────
  # stream_response success path
  # ─────────────────────────────────────────────────────────

  test "stream_response calls track! with correct params on success" do
    stop_event = stub(
      type: :message_stop,
      message: stub(stop_reason: "end_turn", usage: stub(input_tokens: 2000, output_tokens: 800))
    )
    text_event = stub(type: :text, text: "Streamed response")

    mock_messages = Object.new
    mock_messages.define_singleton_method(:stream) { |**_kwargs| [text_event, stop_event] }

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    @adapter.instance_variable_set(:@client, mock_client)

    tracked_attrs = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| tracked_attrs = attrs; true }

    @adapter.send(:stream_response, {
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      messages: [{ role: "user", content: "Hi" }]
    }) { |_| }

    assert_not_nil tracked_attrs, "track! should have been called for streaming"
    assert_equal "anthropic", tracked_attrs[:service]
    assert_equal "chat", tracked_attrs[:operation]
    assert_equal 2000, tracked_attrs[:input_tokens]
    assert_equal 800, tracked_attrs[:output_tokens]
    assert_equal "success", tracked_attrs[:status]
  end

  test "stream_response calls track! with error on failure after retries" do
    mock_messages = Object.new
    mock_messages.define_singleton_method(:stream) do |**_kwargs|
      raise Anthropic::Errors::InternalServerError.for(url: nil, status: 500, headers: {}, body: nil, request: nil, response: nil)
    end

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    @adapter.instance_variable_set(:@client, mock_client)
    @adapter.define_singleton_method(:sleep) { |_| nil }

    status_passed = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| status_passed = attrs[:status]; true }

    assert_raises(Anthropic::Errors::InternalServerError) do
      @adapter.send(:stream_response, {
        model: "claude-sonnet-4-6",
        max_tokens: 4096,
        messages: [{ role: "user", content: "Hi" }]
      }) { |_| }
    end

    assert_equal "error", status_passed
  end

  # ─────────────────────────────────────────────────────────
  # track! failure doesn't break adapter
  # ─────────────────────────────────────────────────────────

  test "single_response returns valid result even when track! raises" do
    ApiUsageLog.stubs(:track!).raises(RuntimeError, "Redis exploded")

    result = @adapter.send(:single_response, {
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      messages: [{ role: "user", content: "Hi" }]
    })

    assert_equal "Hello world", result[:content]
    assert_equal 1000, result[:metadata][:input_tokens]
  end

  test "stream_response returns valid result even when track! raises" do
    stop_event = stub(
      type: :message_stop,
      message: stub(stop_reason: "end_turn", usage: stub(input_tokens: 100, output_tokens: 50))
    )
    text_event = stub(type: :text, text: "Works fine")

    mock_messages = Object.new
    mock_messages.define_singleton_method(:stream) { |**_kwargs| [text_event, stop_event] }

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    @adapter.instance_variable_set(:@client, mock_client)

    ApiUsageLog.stubs(:track!).raises(RuntimeError, "Redis down")

    result = @adapter.send(:stream_response, {
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      messages: [{ role: "user", content: "Hi" }]
    }) { |_| }

    assert_equal "Works fine", result[:content]
  end

  # ─────────────────────────────────────────────────────────
  # caller_class_name extraction
  # ─────────────────────────────────────────────────────────

  test "caller_class_name returns nil when no app caller in stack" do
    result = @adapter.send(:caller_class_name)
    # In test context, no app/ path in stack, so returns nil
    assert_nil result
  end
end
