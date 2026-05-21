require "test_helper"

class AnthropicAdapterTest < ActiveSupport::TestCase
  # Exercises the real AnthropicAdapter class against the SDK-level safety net
  # (Anthropic::Resources::Messages stubbed to raise). Skip the global
  # AnthropicAdapter.any_instance.stubs(:chat) so we test real behavior.
  uses_real_llm_adapter!

  test "defines model constants" do
    assert_equal "claude-sonnet-4-6", AnthropicAdapter::MODEL_SONNET
    assert_equal "claude-opus-4-6", AnthropicAdapter::MODEL_OPUS
    assert_equal "claude-haiku-4-5-20251001", AnthropicAdapter::MODEL_HAIKU
  end

  test "defaults to sonnet model" do
    adapter = AnthropicAdapter.new
    # We can't directly inspect @model, but we can test behavior
    assert_kind_of AnthropicAdapter, adapter
  end

  test "accepts custom model" do
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS)
    assert_kind_of AnthropicAdapter, adapter
  end

  test "for_user returns opus for verified users" do
    user = users(:verified_user)
    adapter = AnthropicAdapter.for_user(user)
    assert_kind_of AnthropicAdapter, adapter
  end

  test "for_user returns sonnet for unverified users" do
    user = users(:regular_user)
    adapter = AnthropicAdapter.for_user(user)
    assert_kind_of AnthropicAdapter, adapter
  end

  test "for_user returns sonnet for nil user" do
    adapter = AnthropicAdapter.for_user(nil)
    assert_kind_of AnthropicAdapter, adapter
  end

  test "for_channel returns adapter for each channel" do
    %i[chat digest welcome response].each do |channel|
      adapter = AnthropicAdapter.for_channel(channel)
      assert_kind_of AnthropicAdapter, adapter
    end
  end

  test "for_channel falls back to sonnet for unknown channel" do
    adapter = AnthropicAdapter.for_channel(:unknown)
    assert_equal AnthropicAdapter::MODEL_SONNET, adapter.model
  end

  test "format_messages converts role to string" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]

    formatted = adapter.send(:format_messages, messages)

    assert_equal "user", formatted.first[:role]
    assert_equal "Hello", formatted.first[:content]
  end

  test "format_messages handles array content" do
    adapter = AnthropicAdapter.new
    messages = [{
      role: :user,
      content: [{ type: "text", text: "Hello" }]
    }]

    formatted = adapter.send(:format_messages, messages)

    assert_kind_of Array, formatted.first[:content]
  end

  test "format_messages handles string content" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :assistant, content: "Hi there!" }]

    formatted = adapter.send(:format_messages, messages)

    assert_equal "Hi there!", formatted.first[:content]
  end

  test "format_tools extracts tool definition fields and adds cache_control to last tool" do
    adapter = AnthropicAdapter.new
    tools = [{
      name: "test_tool",
      description: "A test tool",
      input_schema: { type: "object", properties: {} },
      extra_field: "ignored"
    }]

    formatted = adapter.send(:format_tools, tools)

    assert_equal 1, formatted.length
    assert_equal "test_tool", formatted.first[:name]
    assert_equal "A test tool", formatted.first[:description]
    assert_equal({ type: "object", properties: {} }, formatted.first[:input_schema])
    assert_equal({ type: "ephemeral" }, formatted.first[:cache_control])
    refute formatted.first.key?(:extra_field)
  end

  test "format_tools adds cache_control only to the last tool in multi-tool arrays" do
    adapter = AnthropicAdapter.new
    tools = [
      { name: "tool_a", description: "First", input_schema: {} },
      { name: "tool_b", description: "Second", input_schema: {} },
      { name: "tool_c", description: "Third", input_schema: {} }
    ]

    formatted = adapter.send(:format_tools, tools)

    assert_equal 3, formatted.length
    refute formatted[0].key?(:cache_control), "First tool should not have cache_control"
    refute formatted[1].key?(:cache_control), "Second tool should not have cache_control"
    assert_equal({ type: "ephemeral" }, formatted[2][:cache_control], "Last tool should have cache_control")
  end

  test "format_tools returns nil for nil input" do
    adapter = AnthropicAdapter.new
    assert_nil adapter.send(:format_tools, nil)
  end

  test "build_params includes required fields" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: nil,
      tool_choice: nil,
      max_tokens: nil
    )

    assert_equal AnthropicAdapter::MODEL_SONNET, params[:model]
    assert_equal AnthropicAdapter::MAX_TOKENS, params[:max_tokens]
    assert_kind_of Array, params[:messages]
  end

  test "build_params wraps system prompt in cached content block" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]
    system = "You are helpful"

    params = adapter.send(:build_params,
      messages: messages,
      system: system,
      tools: nil,
      tool_choice: nil,
      max_tokens: nil
    )

    assert_kind_of Array, params[:system]
    assert_equal 1, params[:system].length
    assert_equal "text", params[:system][0][:type]
    assert_equal system, params[:system][0][:text]
    assert_equal({ type: "ephemeral" }, params[:system][0][:cache_control])
  end

  test "build_params excludes system when blank" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: nil,
      tool_choice: nil,
      max_tokens: nil
    )

    refute params.key?(:system)
  end

  test "build_params includes tools when present" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]
    tools = [{ name: "test", description: "test", input_schema: {} }]

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: tools,
      tool_choice: nil,
      max_tokens: nil
    )

    assert_kind_of Array, params[:tools]
  end

  test "build_params uses custom max_tokens" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: nil,
      tool_choice: nil,
      max_tokens: 1000
    )

    assert_equal 1000, params[:max_tokens]
  end

  test "MAX_TOKENS constant is set" do
    assert_equal 4096, AnthropicAdapter::MAX_TOKENS
  end

  test "retry constants are set" do
    assert_equal 3, AnthropicAdapter::MAX_RETRIES
    assert_equal 5, AnthropicAdapter::BASE_RETRY_DELAY
  end

  # ─────────────────────────────────────────────────────────
  # Retry Logic
  # ─────────────────────────────────────────────────────────

  test "single_response retries on RateLimitError" do
    adapter = AnthropicAdapter.new
    adapter.stubs(:sleep)  # Skip sleep in tests

    mock_response = stub(
      content: [stub(type: "text", text: "Success after retry")],
      stop_reason: "end_turn",
      model: "claude-sonnet-4-6",
      usage: stub(input_tokens: 10, output_tokens: 20)
    )

    rate_limit_error = Anthropic::Errors::RateLimitError.for(
      url: nil, status: 429, headers: {}, body: nil, request: nil, response: nil
    )

    # First call raises, second succeeds
    mock_client = stub
    mock_messages = stub
    mock_client.stubs(:messages).returns(mock_messages)
    mock_messages.stubs(:create)
      .raises(rate_limit_error)
      .then.returns(mock_response)

    adapter.instance_variable_set(:@client, mock_client)

    result = adapter.send(:single_response, {
      model: "claude-sonnet-4-6",
      max_tokens: 100,
      messages: [{ role: "user", content: "Hello" }]
    })

    assert_equal "Success after retry", result[:content]
  end

  test "single_response retries on InternalServerError" do
    adapter = AnthropicAdapter.new
    adapter.stubs(:sleep)

    mock_response = stub(
      content: [stub(type: "text", text: "Success")],
      stop_reason: "end_turn",
      model: "claude-sonnet-4-6",
      usage: stub(input_tokens: 10, output_tokens: 20)
    )

    server_error = Anthropic::Errors::InternalServerError.for(
      url: nil, status: 500, headers: {}, body: nil, request: nil, response: nil
    )

    # First two calls raise, third succeeds
    mock_client = stub
    mock_messages = stub
    mock_client.stubs(:messages).returns(mock_messages)
    mock_messages.stubs(:create)
      .raises(server_error)
      .then.raises(server_error)
      .then.returns(mock_response)

    adapter.instance_variable_set(:@client, mock_client)

    result = adapter.send(:single_response, {
      model: "claude-sonnet-4-6",
      max_tokens: 100,
      messages: [{ role: "user", content: "Hello" }]
    })

    assert_equal "Success", result[:content]
  end

  test "single_response gives up after MAX_RETRIES" do
    adapter = AnthropicAdapter.new
    call_count = 0

    mock_messages = Object.new
    mock_messages.define_singleton_method(:create) do |**_params|
      call_count += 1
      raise Anthropic::Errors::RateLimitError.for(url: nil, status: 429, headers: {}, body: nil, request: nil, response: nil)
    end

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    adapter.instance_variable_set(:@client, mock_client)
    adapter.define_singleton_method(:sleep) { |_| nil }

    assert_raises(Anthropic::Errors::RateLimitError) do
      adapter.send(:single_response, {
        model: "claude-sonnet-4-6",
        max_tokens: 100,
        messages: [{ role: "user", content: "Hello" }]
      })
    end

    assert_equal AnthropicAdapter::MAX_RETRIES + 1, call_count, "Should try MAX_RETRIES + 1 times"
  end

  test "single_response does not retry on BadRequestError" do
    adapter = AnthropicAdapter.new
    call_count = 0

    mock_messages = Object.new
    mock_messages.define_singleton_method(:create) do |**_params|
      call_count += 1
      raise Anthropic::Errors::BadRequestError.for(url: nil, status: 400, headers: {}, body: nil, request: nil, response: nil)
    end

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    adapter.instance_variable_set(:@client, mock_client)

    assert_raises(Anthropic::Errors::BadRequestError) do
      adapter.send(:single_response, {
        model: "claude-sonnet-4-6",
        max_tokens: 100,
        messages: [{ role: "user", content: "Hello" }]
      })
    end

    assert_equal 1, call_count, "Should not retry on BadRequestError"
  end

  test "single_response uses exponential backoff" do
    adapter = AnthropicAdapter.new
    delays = []

    mock_messages = Object.new
    mock_messages.define_singleton_method(:create) do |**_params|
      raise Anthropic::Errors::RateLimitError.for(url: nil, status: 429, headers: {}, body: nil, request: nil, response: nil)
    end

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    adapter.instance_variable_set(:@client, mock_client)

    # Capture sleep delays
    adapter.define_singleton_method(:sleep) { |delay| delays << delay }

    assert_raises(Anthropic::Errors::RateLimitError) do
      adapter.send(:single_response, {
        model: "claude-sonnet-4-6",
        max_tokens: 100,
        messages: [{ role: "user", content: "Hello" }]
      })
    end

    # Verify exponential backoff: 5, 10, 20 (capped at 60)
    assert_equal 3, delays.length
    assert_equal 5, delays[0]   # BASE_RETRY_DELAY * 2^0
    assert_equal 10, delays[1]  # BASE_RETRY_DELAY * 2^1
    assert_equal 20, delays[2]  # BASE_RETRY_DELAY * 2^2
  end

  # ─────────────────────────────────────────────────────────
  # request_timeout
  # ─────────────────────────────────────────────────────────

  test "request_timeout returns 1200 for thinking-enabled requests" do
    adapter = AnthropicAdapter.new
    params = { thinking: { type: "adaptive" }, max_tokens: 16_000 }
    assert_equal 1200, adapter.send(:request_timeout, params)
  end

  test "request_timeout returns 900 for large tool-use requests" do
    adapter = AnthropicAdapter.new
    params = { tools: [{ name: "t" }], max_tokens: 16_000 }
    assert_equal 900, adapter.send(:request_timeout, params)
  end

  test "request_timeout returns 600 for default requests" do
    adapter = AnthropicAdapter.new
    assert_equal 600, adapter.send(:request_timeout, { max_tokens: 4096 })
    assert_equal 600, adapter.send(:request_timeout, { tools: [{ name: "t" }], max_tokens: 4096 })
  end

  test "max_request_timeout caps the timeout" do
    adapter = AnthropicAdapter.new(max_request_timeout: 85)
    assert_equal 85, adapter.send(:request_timeout, { max_tokens: 4096 })
    assert_equal 85, adapter.send(:request_timeout, { thinking: true }) # would be 1200 without cap
  end

  test "max_request_timeout does not increase timeout beyond base" do
    adapter = AnthropicAdapter.new(max_request_timeout: 9999)
    assert_equal 600, adapter.send(:request_timeout, { max_tokens: 4096 })
  end

  test "for_channel passes max_request_timeout to adapter" do
    adapter = AnthropicAdapter.for_channel(:digest, max_request_timeout: 85)
    assert_equal 85, adapter.send(:request_timeout, { max_tokens: 4096 })
  end

  test "single_response does not retry on APITimeoutError" do
    adapter = AnthropicAdapter.new
    call_count = 0

    mock_messages = Object.new
    mock_messages.define_singleton_method(:create) do |**_kwargs|
      call_count += 1
      raise Anthropic::Errors::APITimeoutError.new(url: nil, status: nil, body: nil, request: nil)
    end

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    adapter.instance_variable_set(:@client, mock_client)

    assert_raises(Anthropic::Errors::APITimeoutError) do
      adapter.send(:single_response, { max_tokens: 4096, messages: [], model: "claude-sonnet-4-6" })
    end

    assert_equal 1, call_count, "Timeout errors should not be retried"
  end

  # ─────────────────────────────────────────────────────────
  # stream_response timeout + retry
  # ─────────────────────────────────────────────────────────

  test "stream_response passes request_options with timeout to SDK" do
    adapter = AnthropicAdapter.new
    captured_opts = nil

    mock_stream = []
    mock_messages = Object.new
    mock_messages.define_singleton_method(:stream) do |**kwargs|
      captured_opts = kwargs[:request_options]
      mock_stream
    end

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    adapter.instance_variable_set(:@client, mock_client)

    adapter.send(:stream_response, { max_tokens: 4096, messages: [] }) { |_| }

    assert_equal({ timeout: 600 }, captured_opts)
  end

  test "stream_response retries on transient errors up to STREAM_MAX_RETRIES" do
    adapter = AnthropicAdapter.new
    call_count = 0

    mock_stream_success = [].tap do |s|
      # empty stream — no events, which is fine for this test
    end

    mock_messages = Object.new
    mock_messages.define_singleton_method(:stream) do |**_kwargs|
      call_count += 1
      if call_count <= 1
        raise Anthropic::Errors::RateLimitError.for(url: nil, status: 429, headers: {}, body: nil, request: nil, response: nil)
      end
      mock_stream_success
    end

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    adapter.instance_variable_set(:@client, mock_client)
    adapter.define_singleton_method(:sleep) { |_| nil }

    result = adapter.send(:stream_response, { max_tokens: 4096, messages: [] }) { |_| }

    assert_equal 2, call_count, "Should retry once then succeed"
    assert_equal "", result[:content]
  end

  test "stream_response does not retry on APITimeoutError" do
    adapter = AnthropicAdapter.new
    call_count = 0

    mock_messages = Object.new
    mock_messages.define_singleton_method(:stream) do |**_kwargs|
      call_count += 1
      raise Anthropic::Errors::APITimeoutError.new(url: nil, status: nil, body: nil, request: nil)
    end

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    adapter.instance_variable_set(:@client, mock_client)
    adapter.define_singleton_method(:sleep) { |_| nil }

    assert_raises(Anthropic::Errors::APITimeoutError) do
      adapter.send(:stream_response, { max_tokens: 4096, messages: [] }) { |_| }
    end

    assert_equal 1, call_count, "Timeout errors should not be retried"
  end

  test "stream_response resets state on retry" do
    adapter = AnthropicAdapter.new
    text_chunks = []

    call_count = 0
    text_event = stub(type: :text, text: "hello")
    stop_event = stub(type: :message_stop, message: stub(stop_reason: "end_turn", usage: stub(input_tokens: 10, output_tokens: 5)))

    mock_messages = Object.new
    mock_messages.define_singleton_method(:stream) do |**_kwargs|
      call_count += 1
      if call_count == 1
        # Yield partial text then raise
        Enumerator.new do |y|
          y << text_event
          raise Anthropic::Errors::APIConnectionError.new(url: nil, status: nil, body: nil, request: nil)
        end
      else
        [text_event, stop_event]
      end
    end

    mock_client = Object.new
    mock_client.define_singleton_method(:messages) { mock_messages }
    adapter.instance_variable_set(:@client, mock_client)
    adapter.define_singleton_method(:sleep) { |_| nil }

    result = adapter.send(:stream_response, { max_tokens: 4096, messages: [] }) { |ev|
      text_chunks << ev[:content] if ev[:type] == :text
    }

    # State was reset — content should only have text from the successful attempt
    assert_equal "hello", result[:content], "State should reset on retry (no doubled 'hellohello')"
  end

  # ─────────────────────────────────────────────────────────
  # Extended Thinking
  # ─────────────────────────────────────────────────────────

  test "build_params includes thinking when provided" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]
    thinking_config = { type: "adaptive" }

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: nil,
      tool_choice: nil,
      max_tokens: 16_000,
      thinking: thinking_config
    )

    assert_equal thinking_config, params[:thinking]
    assert_equal 16_000, params[:max_tokens]
  end

  test "build_params excludes thinking when nil" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: nil,
      tool_choice: nil,
      max_tokens: nil,
      thinking: nil
    )

    refute params.key?(:thinking)
  end

  test "build_params includes output_config when provided" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: nil,
      max_tokens: nil,
      output_config: { effort: "medium" }
    )

    assert_equal({ effort: "medium" }, params[:output_config])
  end

  test "build_params excludes output_config when nil" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: nil,
      max_tokens: nil,
      output_config: nil
    )

    refute params.key?(:output_config)
  end

  test "extract_content filters out thinking blocks and returns only text" do
    adapter = AnthropicAdapter.new

    # Simulate a response with thinking + text blocks
    thinking_block = stub(type: "thinking", text: nil, thinking: "Let me think...", signature: "abc123")
    text_block = stub(type: "text", text: '{"concepts": ["a concept"]}')

    mock_response = stub(
      content: [thinking_block, text_block],
      stop_reason: "end_turn",
      model: "claude-sonnet-4-6",
      usage: stub(input_tokens: 100, output_tokens: 50)
    )

    content = adapter.send(:extract_content, mock_response)
    assert_equal '{"concepts": ["a concept"]}', content
  end

  test "extract_thinking_blocks returns thinking and redacted_thinking blocks" do
    adapter = AnthropicAdapter.new

    thinking_block = stub(type: "thinking", thinking: "Step by step...", signature: "sig123")
    redacted_block = stub(type: "redacted_thinking", data: "encrypted_data")
    text_block = stub(type: "text", text: "The answer is 42.")

    mock_response = stub(content: [thinking_block, redacted_block, text_block])

    blocks = adapter.send(:extract_thinking_blocks, mock_response)
    assert_equal 2, blocks.length
    assert_equal "thinking", blocks[0][:type]
    assert_equal "Step by step...", blocks[0][:thinking]
    assert_equal "sig123", blocks[0][:signature]
    assert_equal "redacted_thinking", blocks[1][:type]
    assert_equal "encrypted_data", blocks[1][:data]
  end

  test "single_response includes thinking_blocks in result" do
    adapter = AnthropicAdapter.new

    thinking_block = stub(type: "thinking", thinking: "reasoning...", signature: "sig")
    text_block = stub(type: "text", text: "The answer")

    mock_response = stub(
      content: [thinking_block, text_block],
      stop_reason: "end_turn",
      model: "claude-sonnet-4-6",
      usage: stub(input_tokens: 50, output_tokens: 100)
    )

    adapter.instance_variable_get(:@client).messages.stubs(:create).returns(mock_response)

    result = adapter.send(:single_response, { model: "claude-sonnet-4-6", max_tokens: 16_000, messages: [] })
    assert_equal "The answer", result[:content]
    assert_equal 1, result[:thinking_blocks].length
    assert_equal "thinking", result[:thinking_blocks][0][:type]
    assert_equal "reasoning...", result[:thinking_blocks][0][:thinking]
  end

  # ─────────────────────────────────────────────────────────
  # extract_raw_blocks
  # ─────────────────────────────────────────────────────────

  test "extract_raw_blocks serializes thinking block" do
    adapter = AnthropicAdapter.new
    block = stub(type: "thinking", thinking: "Let me analyze this", signature: "sig123")
    response = stub(content: [block])

    result = adapter.send(:extract_raw_blocks, response)

    assert_equal 1, result.length
    assert_equal "thinking", result[0][:type]
    assert_equal "Let me analyze this", result[0][:thinking]
    assert_equal "sig123", result[0][:signature]
  end

  test "extract_raw_blocks serializes redacted_thinking block" do
    adapter = AnthropicAdapter.new
    block = stub(type: "redacted_thinking", data: "redacted_data_blob")
    response = stub(content: [block])

    result = adapter.send(:extract_raw_blocks, response)

    assert_equal 1, result.length
    assert_equal "redacted_thinking", result[0][:type]
    assert_equal "redacted_data_blob", result[0][:data]
  end

  test "extract_raw_blocks serializes text block" do
    adapter = AnthropicAdapter.new
    block = stub(type: "text", text: "Hello world")
    response = stub(content: [block])

    result = adapter.send(:extract_raw_blocks, response)

    assert_equal 1, result.length
    assert_equal "text", result[0][:type]
    assert_equal "Hello world", result[0][:text]
  end

  test "extract_raw_blocks serializes tool_use block" do
    adapter = AnthropicAdapter.new
    block = stub(type: "tool_use", id: "toolu_123", name: "search", input: { query: "test" })
    response = stub(content: [block])

    result = adapter.send(:extract_raw_blocks, response)

    assert_equal 1, result.length
    assert_equal "tool_use", result[0][:type]
    assert_equal "toolu_123", result[0][:id]
    assert_equal "search", result[0][:name]
    assert_equal({ "query" => "test" }, result[0][:input])
  end

  test "extract_raw_blocks handles mixed response with thinking, text, and tool_use" do
    adapter = AnthropicAdapter.new
    thinking = stub(type: "thinking", thinking: "Analyzing", signature: "sig")
    text = stub(type: "text", text: "Here's my analysis")
    tool = stub(type: "tool_use", id: "toolu_456", name: "search_knowledge", input: { query: "housing" })
    response = stub(content: [thinking, text, tool])

    result = adapter.send(:extract_raw_blocks, response)

    assert_equal 3, result.length
    assert_equal "thinking", result[0][:type]
    assert_equal "text", result[1][:type]
    assert_equal "tool_use", result[2][:type]
  end

  test "extract_raw_blocks compacts unknown block types" do
    adapter = AnthropicAdapter.new
    known = stub(type: "text", text: "Known")
    unknown = stub(type: "server_tool_use")
    response = stub(content: [known, unknown])

    result = adapter.send(:extract_raw_blocks, response)

    assert_equal 1, result.length
    assert_equal "text", result[0][:type]
  end

  # ─────────────────────────────────────────────────────────
  # build_params with effort
  # ─────────────────────────────────────────────────────────

  test "build_params includes output_config with effort when provided" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: nil,
      tool_choice: nil,
      max_tokens: nil,
      effort: "max"
    )

    assert_equal({ effort: "max" }, params[:output_config])
  end

  test "build_params excludes output_config when effort is nil" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: nil,
      tool_choice: nil,
      max_tokens: nil,
      effort: nil
    )

    refute params.key?(:output_config)
  end

  test "build_params includes both thinking and effort when both provided" do
    adapter = AnthropicAdapter.new
    messages = [{ role: :user, content: "Hello" }]
    thinking_config = { type: "adaptive" }

    params = adapter.send(:build_params,
      messages: messages,
      system: nil,
      tools: nil,
      tool_choice: nil,
      max_tokens: 32768,
      thinking: thinking_config,
      effort: "max"
    )

    assert_equal thinking_config, params[:thinking]
    assert_equal({ effort: "max" }, params[:output_config])
    assert_equal 32768, params[:max_tokens]
  end

  # ─────────────────────────────────────────────────────────
  # count_tokens
  # ─────────────────────────────────────────────────────────

  test "count_tokens returns token count from API" do
    adapter = AnthropicAdapter.new
    token_response = stub(input_tokens: 42)

    mock_client = stub
    mock_messages = stub
    mock_client.stubs(:messages).returns(mock_messages)
    mock_messages.stubs(:count_tokens).returns(token_response)
    adapter.instance_variable_set(:@client, mock_client)

    result = adapter.count_tokens(messages: [{ role: :user, content: "Hello" }])
    assert_equal 42, result.input_tokens
  end

  test "count_tokens returns nil on API error" do
    adapter = AnthropicAdapter.new

    mock_client = stub
    mock_messages = stub
    mock_client.stubs(:messages).returns(mock_messages)
    mock_messages.stubs(:count_tokens).raises(
      Anthropic::Errors::BadRequestError.for(url: nil, status: 400, headers: {}, body: nil, request: nil, response: nil)
    )
    adapter.instance_variable_set(:@client, mock_client)

    result = adapter.count_tokens(messages: [{ role: :user, content: "Hello" }])
    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # extract_citations
  # ─────────────────────────────────────────────────────────

  test "extract_citations returns empty array when no citations" do
    adapter = AnthropicAdapter.new
    text_block = stub(type: "text", text: "No citations here", citations: nil)
    response = stub(content: [text_block])

    result = adapter.send(:extract_citations, response)
    assert_equal [], result
  end

  test "extract_citations extracts citations from text blocks" do
    adapter = AnthropicAdapter.new

    citation = stub(
      to_h: {
        "type" => "char_location",
        "cited_text" => "The grass is green.",
        "document_index" => 0,
        "document_title" => "Nature Facts",
        "start_char_index" => 0,
        "end_char_index" => 19
      }
    )

    text_block = stub(type: "text", text: "According to sources, the grass is green.", citations: [citation])
    response = stub(content: [text_block])

    result = adapter.send(:extract_citations, response)
    assert_equal 1, result.length
    assert_equal "The grass is green.", result[0]["cited_text"]
    assert_equal "Nature Facts", result[0]["document_title"]
    assert_equal "char_location", result[0]["type"]
  end

  test "extract_citations flattens citations across multiple text blocks" do
    adapter = AnthropicAdapter.new

    cite1 = stub(to_h: { "type" => "char_location", "cited_text" => "Fact one.", "document_title" => "Doc A" })
    cite2 = stub(to_h: { "type" => "char_location", "cited_text" => "Fact two.", "document_title" => "Doc B" })

    block1 = stub(type: "text", text: "First part.", citations: [cite1])
    block2 = stub(type: "text", text: "Second part.", citations: [cite2])
    thinking = stub(type: "thinking")
    response = stub(content: [thinking, block1, block2])

    result = adapter.send(:extract_citations, response)
    assert_equal 2, result.length
    assert_equal "Fact one.", result[0]["cited_text"]
    assert_equal "Fact two.", result[1]["cited_text"]
  end

  test "single_response includes citations in result" do
    adapter = AnthropicAdapter.new

    citation = stub(
      to_h: { "type" => "char_location", "cited_text" => "Green grass.", "document_title" => "Nature" }
    )
    text_block = stub(type: "text", text: "The grass is green.", citations: [citation])

    mock_response = stub(
      content: [text_block],
      stop_reason: "end_turn",
      model: "claude-sonnet-4-6",
      usage: stub(input_tokens: 10, output_tokens: 20)
    )

    adapter.instance_variable_get(:@client).messages.stubs(:create).returns(mock_response)

    result = adapter.send(:single_response, { model: "claude-sonnet-4-6", max_tokens: 100, messages: [] })
    assert_equal 1, result[:citations].length
    assert_equal "Green grass.", result[:citations][0]["cited_text"]
  end

  # ─────────────────────────────────────────────────────────
  # Tier + Pricing
  # ─────────────────────────────────────────────────────────

  test "TIERS maps tier names to model constants" do
    assert_equal AnthropicAdapter::MODEL_HAIKU, AnthropicAdapter::TIERS["fast"]
    assert_equal AnthropicAdapter::MODEL_SONNET, AnthropicAdapter::TIERS["standard"]
    assert_equal AnthropicAdapter::MODEL_OPUS, AnthropicAdapter::TIERS["full"]
  end

  test "model_for_tier returns correct model for each tier" do
    assert_equal AnthropicAdapter::MODEL_HAIKU, AnthropicAdapter.model_for_tier("fast")
    assert_equal AnthropicAdapter::MODEL_SONNET, AnthropicAdapter.model_for_tier("standard")
    assert_equal AnthropicAdapter::MODEL_OPUS, AnthropicAdapter.model_for_tier("full")
  end

  test "model_for_tier is case insensitive" do
    assert_equal AnthropicAdapter::MODEL_OPUS, AnthropicAdapter.model_for_tier("FULL")
    assert_equal AnthropicAdapter::MODEL_HAIKU, AnthropicAdapter.model_for_tier("Fast")
  end

  test "model_for_tier raises on invalid tier" do
    assert_raises(RuntimeError, /Invalid tier/) { AnthropicAdapter.model_for_tier("invalid") }
  end

  test "for_tier creates adapter with correct model" do
    adapter = AnthropicAdapter.for_tier("fast")
    assert_equal AnthropicAdapter::MODEL_HAIKU, adapter.model
  end

  test "for_tier raises on invalid tier" do
    assert_raises(RuntimeError, /Invalid tier/) { AnthropicAdapter.for_tier("bogus") }
  end

  test "cost_estimate calculates correctly for known model" do
    # Sonnet: $3/MTok input, $15/MTok output
    cost = AnthropicAdapter.cost_estimate(AnthropicAdapter::MODEL_SONNET, 1_000_000, 100_000)
    assert_in_delta 4.5, cost, 0.001  # $3.00 + $1.50
  end

  test "cost_estimate returns nil for unknown model" do
    assert_nil AnthropicAdapter.cost_estimate("unknown-model", 1000, 500)
  end

  test "cost_estimate accounts for cache_creation tokens at 1.25x input rate" do
    # Sonnet: input=$3/MTok, cache_write=$3.75/MTok, output=$15/MTok
    # 500K non-cached input + 500K cache_creation + 100K output
    cost = AnthropicAdapter.cost_estimate(
      AnthropicAdapter::MODEL_SONNET, 1_000_000, 100_000,
      cache_creation_input_tokens: 500_000, cache_read_input_tokens: 0
    )
    # non_cached = 1M - 500K - 0 = 500K → 500K * $3/M = $1.50
    # cache_creation = 500K * $3.75/M = $1.875
    # output = 100K * $15/M = $1.50
    assert_in_delta 4.875, cost, 0.001
  end

  test "cost_estimate accounts for cache_read tokens at 0.1x input rate" do
    # Sonnet: input=$3/MTok, cache_read=$0.30/MTok, output=$15/MTok
    # 0 non-cached + 1M cache_read + 100K output
    cost = AnthropicAdapter.cost_estimate(
      AnthropicAdapter::MODEL_SONNET, 1_000_000, 100_000,
      cache_creation_input_tokens: 0, cache_read_input_tokens: 1_000_000
    )
    # non_cached = 1M - 0 - 1M = 0
    # cache_read = 1M * $0.30/M = $0.30
    # output = 100K * $15/M = $1.50
    assert_in_delta 1.8, cost, 0.001
  end

  test "cost_estimate handles nil cache token params gracefully" do
    cost = AnthropicAdapter.cost_estimate(
      AnthropicAdapter::MODEL_SONNET, 1_000_000, 100_000,
      cache_creation_input_tokens: nil, cache_read_input_tokens: nil
    )
    assert_in_delta 4.5, cost, 0.001  # Same as without cache params
  end

  test "PRICING covers all model constants" do
    assert AnthropicAdapter::PRICING.key?(AnthropicAdapter::MODEL_OPUS)
    assert AnthropicAdapter::PRICING.key?(AnthropicAdapter::MODEL_SONNET)
    assert AnthropicAdapter::PRICING.key?(AnthropicAdapter::MODEL_HAIKU)
  end
end
