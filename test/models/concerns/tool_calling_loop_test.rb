# frozen_string_literal: true

require "test_helper"

class ToolCallingLoopTest < ActiveSupport::TestCase
  # Minimal tool class for testing
  class EchoTool
    def self.name
      "echo"
    end

    def self.description
      "Echoes back the input"
    end

    def self.input_schema
      { type: "object", properties: { text: { type: "string" } } }
    end

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def initialize(user:)
      @user = user
    end

    def call(input)
      "Echo: #{input['text'] || input[:text]}"
    end
  end

  # Test harness that includes the concern
  class LoopRunner
    include ToolCallingLoop

    attr_accessor :tools, :system, :client, :user_obj, :max_iter, :max_tok

    def initialize(tools:, client:, user:, system: "You are a test assistant", max_iterations: 5, max_tokens: nil)
      @tools = tools
      @client = client
      @user_obj = user
      @system = system
      @max_iter = max_iterations
      @max_tok = max_tokens
    end

    def tool_classes
      @tools
    end

    def loop_system_prompt
      @system
    end

    def loop_llm_client
      @client
    end

    def loop_user
      @user_obj
    end

    def loop_max_iterations
      @max_iter
    end

    def loop_max_tokens
      @max_tok
    end
  end

  # Stub LLM client that returns preconfigured responses
  class StubLlmClient
    attr_reader :call_count, :calls

    def initialize(responses)
      @responses = responses
      @call_count = 0
      @calls = []
    end

    def chat(messages:, system:, tools:, max_tokens: nil, thinking: nil, output_config: nil, stream: false, &block)
      @calls << { messages: messages, system: system, tools: tools, max_tokens: max_tokens, thinking: thinking, output_config: output_config, stream: stream }
      response = @responses[@call_count] || @responses.last
      @call_count += 1
      response
    end
  end

  setup do
    @user = users(:regular_user)
  end

  # ============================================
  # No tool calls — exits immediately
  # ============================================

  test "returns response directly when no tool calls" do
    client = StubLlmClient.new([
      { content: "Hello!", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Hi" }])

    assert_equal "Hello!", result[:content]
    assert_equal [], result[:tool_call_log]
    assert_equal 1, client.call_count
  end

  # ============================================
  # Single tool call → execute → response
  # ============================================

  test "executes one tool call then returns final response" do
    client = StubLlmClient.new([
      # First response: tool call
      {
        content: "Let me check...",
        tool_use: [{ id: "tu_1", name: "echo", input: { text: "hello" } }]
      },
      # Second response: final text
      { content: "The echo said: hello", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Echo this" }])

    assert_equal "The echo said: hello", result[:content]
    assert_equal 2, client.call_count
    assert_equal 1, result[:tool_call_log].length
    assert_equal "echo", result[:tool_call_log].first[:name]
    assert result[:tool_call_log].first[:duration_ms] >= 0
    assert result[:tool_call_log].first[:result_length] > 0
  end

  # ============================================
  # Multi-tool sequence
  # ============================================

  test "handles multiple sequential tool calls" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "echo", input: { text: "first" } }] },
      { content: "", tool_use: [{ id: "tu_2", name: "echo", input: { text: "second" } }] },
      { content: "Done with both echoes", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Do two things" }])

    assert_equal "Done with both echoes", result[:content]
    assert_equal 3, client.call_count
    assert_equal 2, result[:tool_call_log].length
    assert_equal "first", result[:tool_call_log][0][:input][:text]
    assert_equal "second", result[:tool_call_log][1][:input][:text]
  end

  # ============================================
  # Max iterations enforced
  # ============================================

  test "stops after max_iterations even if tools keep being called" do
    # Every response is a tool call — should stop after max_iterations
    infinite_tool_response = { content: "", tool_use: [{ id: "tu_inf", name: "echo", input: { text: "loop" } }] }
    client = StubLlmClient.new([infinite_tool_response])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user, max_iterations: 3)

    result = runner.run_tool_loop([{ role: "user", content: "Loop forever" }])

    # Should have called the client 3 times (max_iterations)
    assert_equal 3, client.call_count
    # No final text response, but accumulated content is empty — should return nil content
    assert_nil result[:content]
    assert_equal "empty_response", result.dig(:metadata, :error)
  end

  # ============================================
  # Unknown tool handled gracefully
  # ============================================

  test "handles unknown tool name gracefully" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "nonexistent_tool", input: { query: "test" } }] },
      { content: "I tried but that tool doesn't exist", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Use a fake tool" }])

    assert_equal "I tried but that tool doesn't exist", result[:content]
    # The tool result should contain the unknown tool message
    tool_result_message = client.calls[1][:messages].last
    assert_equal "user", tool_result_message[:role]
    assert_match(/Unknown tool/, tool_result_message[:content].first[:content])
  end

  # ============================================
  # Accumulated text preserved across iterations
  # ============================================

  test "accumulates text content across tool-calling iterations" do
    client = StubLlmClient.new([
      { content: "First part. ", tool_use: [{ id: "tu_1", name: "echo", input: { text: "check" } }] },
      # Second response has no content and no tool — final_response is empty
      { content: "", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Tell me things" }])

    # final_response[:content] is blank, so accumulated_content ("First part. ") should be used
    assert_equal "First part. ", result[:content]
  end

  # ============================================
  # Tool results are sent back to LLM correctly
  # ============================================

  test "sends tool results back to LLM in correct format" do
    client = StubLlmClient.new([
      { content: "Thinking...", tool_use: [{ id: "tu_abc", name: "echo", input: { text: "test" } }] },
      { content: "Got it", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    runner.run_tool_loop([{ role: "user", content: "Test format" }])

    # Check the second LLM call has correct message structure
    second_call = client.calls[1]
    messages = second_call[:messages]

    # Should have: original user message + assistant with tool_use + user with tool_result
    assert_equal 3, messages.length

    # Assistant message should have text + tool_use
    assistant_msg = messages[1]
    assert_equal "assistant", assistant_msg[:role]
    assert_equal 2, assistant_msg[:content].length
    assert_equal "text", assistant_msg[:content][0][:type]
    assert_equal "Thinking...", assistant_msg[:content][0][:text]
    assert_equal "tool_use", assistant_msg[:content][1][:type]
    assert_equal "tu_abc", assistant_msg[:content][1][:id]

    # Tool result message
    tool_result_msg = messages[2]
    assert_equal "user", tool_result_msg[:role]
    assert_equal 1, tool_result_msg[:content].length
    assert_equal "tool_result", tool_result_msg[:content][0][:type]
    assert_equal "tu_abc", tool_result_msg[:content][0][:tool_use_id]
    assert_equal "Echo: test", tool_result_msg[:content][0][:content]
  end

  # ============================================
  # Block callback invoked for tool events
  # ============================================

  test "calls block with tool execute and result events" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "echo", input: { text: "callback" } }] },
      { content: "Done", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    events = []
    runner.run_tool_loop([{ role: "user", content: "Test callbacks" }]) do |event|
      events << event
    end

    execute_events = events.select { |e| e[:type] == :tool_execute }
    result_events = events.select { |e| e[:type] == :tool_result }

    assert_equal 1, execute_events.length
    assert_equal "echo", execute_events.first[:name]
    assert_equal({ text: "callback" }, execute_events.first[:input])

    assert_equal 1, result_events.length
    assert_equal "echo", result_events.first[:name]
    assert_equal "Echo: callback", result_events.first[:result]
    assert result_events.first[:duration_ms] >= 0
  end

  # ============================================
  # Multiple parallel tool calls in one response
  # ============================================

  test "handles multiple tool calls in a single response" do
    client = StubLlmClient.new([
      {
        content: "",
        tool_use: [
          { id: "tu_1", name: "echo", input: { text: "alpha" } },
          { id: "tu_2", name: "echo", input: { text: "beta" } }
        ]
      },
      { content: "Both echoed", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Do two" }])

    assert_equal "Both echoed", result[:content]
    assert_equal 2, result[:tool_call_log].length

    # Tool results sent back should have both results
    second_call = client.calls[1]
    tool_result_msg = second_call[:messages].last
    assert_equal 2, tool_result_msg[:content].length
    assert_equal "tu_1", tool_result_msg[:content][0][:tool_use_id]
    assert_equal "tu_2", tool_result_msg[:content][1][:tool_use_id]
  end

  # ============================================
  # System prompt and tools passed correctly
  # ============================================

  test "passes system prompt and tool definitions to LLM" do
    client = StubLlmClient.new([{ content: "OK", metadata: {} }])
    runner = LoopRunner.new(
      tools: [EchoTool],
      client: client,
      user: @user,
      system: "Custom system prompt",
      max_tokens: 2048
    )

    runner.run_tool_loop([{ role: "user", content: "Test" }])

    call = client.calls.first
    assert_equal "Custom system prompt", call[:system]
    assert_equal [EchoTool.to_tool_definition], call[:tools]
    assert_equal 2048, call[:max_tokens]
  end

  # ============================================
  # Iteration boundary events
  # ============================================

  test "emits iteration_start and iteration_end for single iteration (no tools)" do
    client = StubLlmClient.new([
      { content: "Hello!", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    events = []
    runner.run_tool_loop([{ role: "user", content: "Hi" }]) do |event|
      events << event
    end

    start_events = events.select { |e| e[:type] == :iteration_start }
    end_events = events.select { |e| e[:type] == :iteration_end }

    assert_equal 1, start_events.length
    assert_equal 1, start_events.first[:iteration]
    assert_equal 1, end_events.length
    assert_equal 1, end_events.first[:iteration]
    assert_equal false, end_events.first[:has_tool_use]
  end

  test "emits iteration_start and iteration_end for multi-iteration (with tools)" do
    client = StubLlmClient.new([
      { content: "Let me check...", tool_use: [{ id: "tu_1", name: "echo", input: { text: "test" } }] },
      { content: "Done!", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    events = []
    runner.run_tool_loop([{ role: "user", content: "Check" }]) do |event|
      events << event
    end

    start_events = events.select { |e| e[:type] == :iteration_start }
    end_events = events.select { |e| e[:type] == :iteration_end }

    # Two iterations: one with tool_use, one without
    assert_equal 2, start_events.length
    assert_equal 2, end_events.length

    # First iteration had tool_use
    assert_equal 1, end_events[0][:iteration]
    assert_equal true, end_events[0][:has_tool_use]

    # Second iteration had no tool_use (final answer)
    assert_equal 2, end_events[1][:iteration]
    assert_equal false, end_events[1][:has_tool_use]
  end

  test "iteration_start fires before LLM call and iteration_end fires after" do
    client = StubLlmClient.new([
      { content: "Response", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    event_order = []
    runner.run_tool_loop([{ role: "user", content: "Test" }]) do |event|
      event_order << event[:type]
    end

    # iteration_start should come first, then iteration_end
    start_idx = event_order.index(:iteration_start)
    end_idx = event_order.index(:iteration_end)
    assert_operator start_idx, :<, end_idx
  end

  # ============================================
  # result_count extraction from tool results
  # ============================================

  # Tool that raises an exception (simulates external API failure)
  class FailingTool
    def self.name
      "failing_tool"
    end

    def self.description
      "A tool that always fails"
    end

    def self.input_schema
      { type: "object", properties: { query: { type: "string" } } }
    end

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def initialize(user:)
      @user = user
    end

    def call(input)
      raise RuntimeError, "Grok API timeout after 30s"
    end
  end

  # Tool that mimics search_knowledge output format
  class SearchTool
    def self.name
      "search_knowledge"
    end

    def self.description
      "Searches knowledge base"
    end

    def self.input_schema
      { type: "object", properties: { query: { type: "string" } } }
    end

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    attr_accessor :result_text

    def initialize(user:)
      @user = user
      @result_text = "Found 3 source(s) for \"housing\":\n\n1. [tweet] SF housing policy..."
    end

    def call(input)
      @result_text
    end
  end

  test "result_count extracted from search_knowledge tool results" do
    # Patch SearchTool to return a specific result
    SearchTool.any_instance.stubs(:call).returns('Found 3 source(s) for "housing": ...')

    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "search_knowledge", input: { query: "housing" } }] },
      { content: "Here's what I found", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [SearchTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Tell me about housing" }])

    assert_equal 3, result[:tool_call_log].first[:result_count]
  end

  test "result_count is nil for non-search tools" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "echo", input: { text: "hello" } }] },
      { content: "Done", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Echo" }])

    assert_nil result[:tool_call_log].first[:result_count]
  end

  test "result_count is 0 when no results found" do
    SearchTool.any_instance.stubs(:call).returns('Found 0 source(s) for "quantum physics": No relevant content found.')

    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "search_knowledge", input: { query: "quantum" } }] },
      { content: "No results", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [SearchTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Search quantum" }])

    assert_equal 0, result[:tool_call_log].first[:result_count]
  end

  # ============================================
  # Thinking blocks preserved across iterations
  # ============================================

  test "preserves thinking blocks in assistant content when tool_use present" do
    thinking_blocks = [
      { type: "thinking", thinking: "Let me reason about this...", signature: "sig123" }
    ]

    client = StubLlmClient.new([
      {
        content: "I'll search for that.",
        tool_use: [{ id: "tu_1", name: "echo", input: { text: "test" } }],
        thinking_blocks: thinking_blocks
      },
      { content: "Here's the result.", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    runner.run_tool_loop([{ role: "user", content: "Search for info" }])

    # Check the second LLM call includes thinking blocks in assistant content
    second_call = client.calls[1]
    assistant_msg = second_call[:messages][1]
    assert_equal "assistant", assistant_msg[:role]

    # First block should be the thinking block
    assert_equal "thinking", assistant_msg[:content][0][:type]
    assert_equal "Let me reason about this...", assistant_msg[:content][0][:thinking]
    assert_equal "sig123", assistant_msg[:content][0][:signature]

    # Then text
    assert_equal "text", assistant_msg[:content][1][:type]
    assert_equal "I'll search for that.", assistant_msg[:content][1][:text]

    # Then tool_use
    assert_equal "tool_use", assistant_msg[:content][2][:type]
  end

  test "handles nil thinking_blocks gracefully" do
    client = StubLlmClient.new([
      {
        content: "Checking...",
        tool_use: [{ id: "tu_1", name: "echo", input: { text: "test" } }]
        # No thinking_blocks key at all
      },
      { content: "Done", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Test" }])

    assert_equal "Done", result[:content]
    # Assistant content should only have text + tool_use (no thinking)
    second_call = client.calls[1]
    assistant_msg = second_call[:messages][1]
    assert_equal "text", assistant_msg[:content][0][:type]
    assert_equal "tool_use", assistant_msg[:content][1][:type]
  end

  test "passes thinking and output_config to LLM client" do
    client = StubLlmClient.new([{ content: "OK", metadata: {} }])

    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)
    # Override thinking/output config
    runner.define_singleton_method(:loop_thinking_config) { { type: "adaptive" } }
    runner.define_singleton_method(:loop_output_config) { { effort: "medium" } }

    runner.run_tool_loop([{ role: "user", content: "Test" }])

    call = client.calls.first
    assert_equal({ type: "adaptive" }, call[:thinking])
    assert_equal({ effort: "medium" }, call[:output_config])
  end

  test "no legacy :iteration event emitted" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "echo", input: { text: "test" } }] },
      { content: "Done", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    events = []
    runner.run_tool_loop([{ role: "user", content: "Test" }]) do |event|
      events << event
    end

    # The old { type: :iteration } event should NOT be emitted
    legacy_events = events.select { |e| e[:type] == :iteration }
    assert_equal 0, legacy_events.length
  end

  # ============================================
  # Tool error resilience
  # ============================================

  test "handles tool exception gracefully and continues loop" do
    client = StubLlmClient.new([
      # First response: call the failing tool
      { content: "", tool_use: [{ id: "tu_1", name: "failing_tool", input: { query: "test" } }] },
      # Second response: LLM recovers after seeing the error
      { content: "The search failed, but I can still help.", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [FailingTool, EchoTool], client: client, user: @user)

    # Should NOT raise — the loop catches the tool exception
    result = runner.run_tool_loop([{ role: "user", content: "Search for something" }])

    assert_equal "The search failed, but I can still help.", result[:content]
    assert_equal 2, client.call_count
  end

  test "tool_call_log records error for failed tool" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "failing_tool", input: { query: "test" } }] },
      { content: "Recovered", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [FailingTool, EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Try it" }])

    log_entry = result[:tool_call_log].first
    assert_equal "failing_tool", log_entry[:name]
    assert_equal true, log_entry[:error]
    assert_equal "RuntimeError", log_entry[:error_class]
  end

  test "emits tool_error callback on tool exception" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "failing_tool", input: { query: "test" } }] },
      { content: "OK", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [FailingTool, EchoTool], client: client, user: @user)

    events = []
    runner.run_tool_loop([{ role: "user", content: "Go" }]) do |event|
      events << event
    end

    error_events = events.select { |e| e[:type] == :tool_error }
    assert_equal 1, error_events.length
    assert_equal "failing_tool", error_events.first[:name]
    assert_equal "RuntimeError", error_events.first[:error_class]
    assert_match(/Grok API timeout/, error_events.first[:error_message])
  end

  # ============================================
  # Array content passthrough (Citations API document blocks)
  # ============================================

  # Tool that returns an array of document blocks (Citations API format)
  class DocumentTool
    def self.name
      "search_documents"
    end

    def self.description
      "Returns document blocks"
    end

    def self.input_schema
      { type: "object", properties: { query: { type: "string" } } }
    end

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def initialize(user:)
      @user = user
    end

    def call(input)
      [
        { type: "document", source: { type: "text", media_type: "text/plain", data: "Grass is green." },
          title: "Nature Facts", context: "source_id:1|type:article", citations: { enabled: true } },
        { type: "document", source: { type: "text", media_type: "text/plain", data: "Sky is blue." },
          title: "Sky Facts", context: "source_id:2|type:article", citations: { enabled: true } }
      ]
    end
  end

  test "array tool results pass through directly without to_s conversion" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "search_documents", input: { query: "nature" } }] },
      { content: "Nature facts found!", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [DocumentTool], client: client, user: @user)

    runner.run_tool_loop([{ role: "user", content: "Tell me about nature" }])

    # The tool_result content should be the array, not a stringified version
    second_call = client.calls[1]
    tool_result_msg = second_call[:messages].last
    tool_result_block = tool_result_msg[:content].first
    assert_equal "tool_result", tool_result_block[:type]
    assert_kind_of Array, tool_result_block[:content]
    assert_equal 2, tool_result_block[:content].length
    assert_equal "document", tool_result_block[:content][0][:type]
    assert_equal "Nature Facts", tool_result_block[:content][0][:title]
  end

  test "tool_call_log records array result_length as JSON bytesize" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "search_documents", input: { query: "test" } }] },
      { content: "Done", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [DocumentTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Search" }])

    log_entry = result[:tool_call_log].first
    assert_equal "search_documents", log_entry[:name]
    # result_count should be the array length (2 documents)
    assert_equal 2, log_entry[:result_count]
    # result_length should be JSON bytesize, not .to_s.length
    assert log_entry[:result_length] > 0
  end

  test "is_error flag sent in tool_result to LLM" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "failing_tool", input: { query: "test" } }] },
      { content: "Noted the error", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [FailingTool, EchoTool], client: client, user: @user)

    runner.run_tool_loop([{ role: "user", content: "Search" }])

    # Inspect the tool_result message sent to the LLM on the second call
    second_call = client.calls[1]
    tool_result_msg = second_call[:messages].last
    assert_equal "user", tool_result_msg[:role]

    tool_result_block = tool_result_msg[:content].first
    assert_equal "tool_result", tool_result_block[:type]
    assert_equal "tu_1", tool_result_block[:tool_use_id]
    assert_equal true, tool_result_block[:is_error]
    assert_match(/Grok API timeout/, tool_result_block[:content])
  end

  # ============================================
  # Prompt caching — cache_control on tool results
  # ============================================

  test "adds cache_control to last tool_result in single-tool response" do
    client = StubLlmClient.new([
      { content: "Searching...", tool_use: [{ id: "tu_1", name: "echo", input: { text: "cached" } }] },
      { content: "Found it", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    runner.run_tool_loop([{ role: "user", content: "Search" }])

    # Inspect the tool_result message sent to LLM on second call
    second_call = client.calls[1]
    tool_result_msg = second_call[:messages].last
    assert_equal "user", tool_result_msg[:role]

    # Single tool result should have cache_control
    tool_result_block = tool_result_msg[:content].last
    assert_equal "tool_result", tool_result_block[:type]
    assert_equal({ type: "ephemeral" }, tool_result_block[:cache_control],
      "Last tool_result should have cache_control for prompt caching")
  end

  test "adds cache_control only to last tool_result in multi-tool response" do
    client = StubLlmClient.new([
      {
        content: "",
        tool_use: [
          { id: "tu_1", name: "echo", input: { text: "alpha" } },
          { id: "tu_2", name: "echo", input: { text: "beta" } }
        ]
      },
      { content: "Both done", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    runner.run_tool_loop([{ role: "user", content: "Do both" }])

    second_call = client.calls[1]
    tool_result_msg = second_call[:messages].last
    assert_equal 2, tool_result_msg[:content].length

    # First tool result should NOT have cache_control
    refute tool_result_msg[:content][0].key?(:cache_control),
      "First tool_result should NOT have cache_control"

    # Last tool result should have cache_control
    assert_equal({ type: "ephemeral" }, tool_result_msg[:content][1][:cache_control],
      "Last tool_result should have cache_control for prompt caching")
  end

  test "only latest tool_result has cache_control (avoids exceeding 4-breakpoint limit)" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "echo", input: { text: "first" } }] },
      { content: "", tool_use: [{ id: "tu_2", name: "echo", input: { text: "second" } }] },
      { content: "All done", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    runner.run_tool_loop([{ role: "user", content: "Two steps" }])

    # Third call should have messages from both prior iterations
    third_call = client.calls[2]
    messages = third_call[:messages]

    # messages: [user, assistant+tool_use, user+tool_result, assistant+tool_use, user+tool_result(cached)]
    assert_equal 5, messages.length

    # Only the LAST tool_result message should have cache_control
    # (prior breakpoints stripped to stay within Anthropic's 4-breakpoint limit)
    first_tool_result_msg = messages[2]
    assert_equal "user", first_tool_result_msg[:role]
    assert_nil first_tool_result_msg[:content].last[:cache_control],
      "Prior iteration's tool_result should NOT have cache_control"

    second_tool_result_msg = messages[4]
    assert_equal "user", second_tool_result_msg[:role]
    assert_equal({ type: "ephemeral" }, second_tool_result_msg[:content].last[:cache_control],
      "Latest iteration's tool_result should have cache_control")
  end

  test "cache_control applied to tool_result even when tool errors" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "failing_tool", input: { query: "test" } }] },
      { content: "Recovered", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [FailingTool, EchoTool], client: client, user: @user)

    runner.run_tool_loop([{ role: "user", content: "Try it" }])

    second_call = client.calls[1]
    tool_result_msg = second_call[:messages].last
    tool_result_block = tool_result_msg[:content].last

    # Even errored tool results should be cached (they're still static across iterations)
    assert_equal true, tool_result_block[:is_error]
    assert_equal({ type: "ephemeral" }, tool_result_block[:cache_control],
      "Errored tool_result should still have cache_control")
  end

  # ============================================
  # Terminal tool short-circuit
  # ============================================

  # Tool that returns terminal? = true (like create_edit_plan)
  class TerminalTool
    def self.name
      "create_plan"
    end

    def self.description
      "Creates an edit plan"
    end

    def self.input_schema
      { type: "object", properties: { strategy: { type: "string" } } }
    end

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def self.terminal? = true

    def initialize(user:)
      @user = user
    end

    def call(input)
      "Plan created with strategy: #{input['strategy']}"
    end
  end

  test "terminal tool breaks loop without another LLM call" do
    client = StubLlmClient.new([
      # LLM calls the terminal tool — loop should break after this, no second LLM call
      {
        content: "I'll create the plan now.",
        tool_use: [{ id: "tu_1", name: "create_plan", input: { strategy: "surgical_edit" } }]
      },
      # This response should NEVER be reached
      { content: "THIS SHOULD NOT APPEAR", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [TerminalTool, EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Create a plan" }])

    # Only 1 LLM call — the short-circuit skipped the follow-up call
    assert_equal 1, client.call_count, "Terminal tool should break the loop without another LLM call"

    # Accumulated content from the first response is preserved
    assert_equal "I'll create the plan now.", result[:content]

    # Tool was executed and logged
    assert_equal 1, result[:tool_call_log].length
    assert_equal "create_plan", result[:tool_call_log].first[:name]
  end

  test "terminal tool with no prior text content provides summary content (not blank)" do
    client = StubLlmClient.new([
      {
        content: "",  # No text before tool call — LLM went straight to tool
        tool_use: [{ id: "tu_1", name: "create_plan", input: { strategy: "full_regen" } }]
      }
    ])
    runner = LoopRunner.new(tools: [TerminalTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Create plan" }])

    assert_equal 1, client.call_count
    assert_equal 1, result[:tool_call_log].length
    # CRITICAL: must NOT have error metadata — the tool succeeded
    refute_equal "empty_response", result[:metadata]&.dig(:error),
      "Terminal tool with no preamble text should not trigger empty_response error"
    # CRITICAL: content must be non-blank so ChatMessage validates
    assert result[:content].present?,
      "Terminal tool with empty accumulated_content must provide summary content for message save"
  end

  test "non-terminal tool continues loop normally" do
    client = StubLlmClient.new([
      { content: "", tool_use: [{ id: "tu_1", name: "echo", input: { text: "hello" } }] },
      { content: "Here's the echo result.", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Echo this" }])

    # Non-terminal tool should NOT short-circuit — 2 LLM calls
    assert_equal 2, client.call_count
    assert_equal "Here's the echo result.", result[:content]
  end

  test "one tool fails but parallel tool succeeds in same response" do
    client = StubLlmClient.new([
      {
        content: "",
        tool_use: [
          { id: "tu_1", name: "failing_tool", input: { query: "broken" } },
          { id: "tu_2", name: "echo", input: { text: "works" } }
        ]
      },
      { content: "One failed, one worked", metadata: {} }
    ])
    runner = LoopRunner.new(tools: [FailingTool, EchoTool], client: client, user: @user)

    result = runner.run_tool_loop([{ role: "user", content: "Do both" }])

    assert_equal "One failed, one worked", result[:content]
    assert_equal 2, result[:tool_call_log].length

    # First tool failed
    assert_equal true, result[:tool_call_log][0][:error]
    # Second tool succeeded
    assert_nil result[:tool_call_log][1][:error]

    # Check tool_result messages sent to LLM
    second_call = client.calls[1]
    tool_result_msg = second_call[:messages].last
    assert_equal 2, tool_result_msg[:content].length

    # First result has is_error
    assert_equal true, tool_result_msg[:content][0][:is_error]
    # Second result does NOT have is_error
    assert_nil tool_result_msg[:content][1][:is_error]
    assert_equal "Echo: works", tool_result_msg[:content][1][:content]
  end
end
