require "test_helper"

class LlmClientTest < ActiveSupport::TestCase
  # Exercises real LlmClient wrapper behavior; skip the global any_instance
  # chat stub so the wrapper's delegation can be observed directly.
  uses_real_llm_adapter!

  test "initializes with default adapter" do
    client = LlmClient.new
    assert_kind_of LlmClient, client
  end

  test "initializes with custom adapter" do
    adapter = AnthropicAdapter.new
    client = LlmClient.new(adapter: adapter)
    assert_kind_of LlmClient, client
  end

  test "delegates chat to adapter" do
    # Create a simple mock adapter using a Struct
    call_args = nil
    mock_adapter = Object.new
    mock_adapter.define_singleton_method(:chat) do |**kwargs|
      call_args = kwargs
      { content: "Hi there!", tool_use: nil }
    end

    client = LlmClient.new(adapter: mock_adapter)
    messages = [{ role: :user, content: "Hello" }]
    result = client.chat(messages: messages)

    assert_equal "Hi there!", result[:content]
    assert_equal messages, call_args[:messages]
  end

  test "passes system prompt to adapter" do
    call_args = nil
    mock_adapter = Object.new
    mock_adapter.define_singleton_method(:chat) do |**kwargs|
      call_args = kwargs
      { content: "Hi!", tool_use: nil }
    end

    client = LlmClient.new(adapter: mock_adapter)
    client.chat(messages: [{ role: :user, content: "Hello" }], system: "You are helpful")

    assert_equal "You are helpful", call_args[:system]
  end

  test "passes tools to adapter" do
    call_args = nil
    mock_adapter = Object.new
    mock_adapter.define_singleton_method(:chat) do |**kwargs|
      call_args = kwargs
      { content: "", tool_use: nil }
    end

    tools = [{ name: "test_tool", description: "A test tool" }]
    client = LlmClient.new(adapter: mock_adapter)
    client.chat(messages: [{ role: :user, content: "Hello" }], tools: tools)

    assert_equal tools, call_args[:tools]
  end

  test "passes max_tokens to adapter" do
    call_args = nil
    mock_adapter = Object.new
    mock_adapter.define_singleton_method(:chat) do |**kwargs|
      call_args = kwargs
      { content: "Hi!", tool_use: nil }
    end

    client = LlmClient.new(adapter: mock_adapter)
    client.chat(messages: [{ role: :user, content: "Hello" }], max_tokens: 1000)

    assert_equal 1000, call_args[:max_tokens]
  end

  test "passes stream flag to adapter" do
    call_args = nil
    mock_adapter = Object.new
    mock_adapter.define_singleton_method(:chat) do |**kwargs|
      call_args = kwargs
      { content: "Hi!", tool_use: nil }
    end

    client = LlmClient.new(adapter: mock_adapter)
    client.chat(messages: [{ role: :user, content: "Hello" }], stream: true)

    assert_equal true, call_args[:stream]
  end

  test "default class method returns singleton" do
    # Reset the singleton for clean test
    LlmClient.instance_variable_set(:@default, nil)

    client1 = LlmClient.default
    client2 = LlmClient.default

    assert_same client1, client2
  end
end
