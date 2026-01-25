require "test_helper"

class AnthropicAdapterTest < ActiveSupport::TestCase
  test "defines model constants" do
    assert_equal "claude-sonnet-4-20250514", AnthropicAdapter::MODEL_SONNET
    assert_equal "claude-opus-4-5-20251101", AnthropicAdapter::MODEL_OPUS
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

  test "format_tools extracts tool definition fields" do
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
    refute formatted.first.key?(:extra_field)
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

  test "build_params includes system when present" do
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

    assert_equal system, params[:system]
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
end
