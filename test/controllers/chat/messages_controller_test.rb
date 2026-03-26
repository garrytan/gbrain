# frozen_string_literal: true

require "test_helper"

module Chat
  class MessagesControllerTest < ActionDispatch::IntegrationTest
    include SessionTestHelper

    setup do
      @user = users(:verified_user)
      @conversation = @user.chat_conversations.create!(title: "Test")
      sign_in_as(@user)
    end

    test "stream endpoint requires auth" do
      # Start fresh session (no login)
      reset!

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello" }

      assert_response :redirect
    end

    test "stream endpoint sets SSE headers" do
      # Stub the service to avoid real LLM calls
      ChatResponderService.any_instance.stubs(:call).returns({
        content: "Hello!",
        metadata: {},
        title_updated: false
      })

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello" }

      assert_equal "text/event-stream", response.headers["Content-Type"]
    end

    test "tool_result_summary for search_knowledge" do
      controller = Chat::MessagesController.new
      result = "[Source 1] Housing article\n[Source 2] Transit article\n[Source 3] Safety article"
      summary = controller.send(:tool_result_summary, "search_knowledge", result)
      assert_equal "Found 3 sources", summary
    end

    test "tool_result_summary for browse_news" do
      controller = Chat::MessagesController.new
      result = "[Article 1] SF Examiner headline"
      summary = controller.send(:tool_result_summary, "browse_news", result)
      assert_equal "Found 1 article", summary
    end

    test "tool_result_summary for unknown tool" do
      controller = Chat::MessagesController.new
      summary = controller.send(:tool_result_summary, "save_memory", "saved")
      assert_equal "Completed", summary
    end

    test "greeting returns created for JSON requests" do
      ChatResponderService.stubs(:generate_greeting)

      post greeting_chat_conversation_messages_path(@conversation),
        headers: { "Accept" => "application/json" }

      assert_response :created
    end

    test "greeting returns no_content if messages already exist" do
      @conversation.chat_messages.create!(role: "assistant", content: "Hi")

      post greeting_chat_conversation_messages_path(@conversation),
        headers: { "Accept" => "application/json" }

      assert_response :no_content
    end

    test "stream emits error event on service failure" do
      ChatResponderService.any_instance.stubs(:call).raises(StandardError, "LLM exploded")

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello" }

      body = response.body
      assert_includes body, "event: error"
      assert_includes body, "Something went wrong"
    end

    # ─── Silent tools ────────────────────────────────────────────

    test "silent_tool? returns true for user profiling tools" do
      controller = Chat::MessagesController.new
      %w[save_memory update_user_profile recall_memories get_profile_context].each do |name|
        assert controller.send(:silent_tool?, name), "#{name} should be silent"
      end
    end

    test "silent_tool? returns false for visible tools" do
      controller = Chat::MessagesController.new
      %w[search_knowledge browse_news lookup_candidate lookup_measure get_endorsements].each do |name|
        refute controller.send(:silent_tool?, name), "#{name} should NOT be silent"
      end
    end

    test "stream suppresses SSE events for silent tools but emits visible tools" do
      # Simulate a service.call that yields both silent and visible tool events
      ChatResponderService.any_instance.stubs(:call).with(stream: true).multiple_yields(
        [{ type: :iteration_start, iteration: 1 }],
        [{ type: :text, content: "Let me look that up." }],
        [{ type: :tool_start, name: "search_knowledge" }],
        [{ type: :tool_result, name: "search_knowledge", result: "[Source 1] Housing", duration_ms: 100 }],
        [{ type: :tool_start, name: "save_memory" }],
        [{ type: :tool_result, name: "save_memory", result: "saved", duration_ms: 50 }],
        [{ type: :tool_start, name: "recall_memories" }],
        [{ type: :tool_result, name: "recall_memories", result: "memories", duration_ms: 30 }],
        [{ type: :iteration_end, iteration: 1, has_tool_use: true }],
        [{ type: :iteration_start, iteration: 2 }],
        [{ type: :text, content: "Here is the answer." }],
        [{ type: :iteration_end, iteration: 2, has_tool_use: false }]
      ).returns({
        content: "Here is the answer.",
        metadata: {},
        title_updated: false
      })

      # Need an assistant message for the done event to render
      @conversation.chat_messages.create!(role: "user", content: "Hello")
      @conversation.chat_messages.create!(role: "assistant", content: "Here is the answer.")

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello" }

      body = response.body

      # Visible tool: search_knowledge SSE events SHOULD be emitted
      assert_includes body, "search_knowledge", "search_knowledge should appear in SSE stream"

      # Silent tools: save_memory and recall_memories SSE events should NOT be emitted
      refute_includes body, "save_memory", "save_memory should NOT appear in SSE stream"
      refute_includes body, "recall_memories", "recall_memories should NOT appear in SSE stream"
    end

    # ─── Stream retry (interrupted streaming recovery) ────────────

    test "stream with retry=1 skips user_message SSE event" do
      ChatResponderService.any_instance.stubs(:call).returns({
        content: "Recovered response.",
        metadata: {},
        title_updated: false
      })

      # Pre-existing user message (from the interrupted stream)
      @conversation.chat_messages.create!(role: "user", content: "Hello")
      @conversation.chat_messages.create!(role: "assistant", content: "Recovered response.")

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello", retry: "1" }

      body = response.body
      assert_equal "text/event-stream", response.headers["Content-Type"]
      refute_includes body, "event: user_message", "retry should not emit user_message event"
      assert_includes body, "event: done"
    end

    test "stream with retry=1 passes skip_user_message to service" do
      # Verify the service is constructed with skip_user_message: true
      ChatResponderService.expects(:new).with(
        conversation: @conversation,
        user_message: "Hello",
        skip_user_message: true,
        model_override: nil,
        thinking_mode: nil
      ).returns(stub(call: {
        content: "Response",
        metadata: {},
        title_updated: false
      }))

      @conversation.chat_messages.create!(role: "user", content: "Hello")
      @conversation.chat_messages.create!(role: "assistant", content: "Response")

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello", retry: "1" }

      assert_equal "text/event-stream", response.headers["Content-Type"]
    end

    # ─── Client disconnect resilience ────────────────────────

    test "client disconnect with no text saves interrupted message" do
      # Simulate: service.call raises ClientDisconnected (e.g., tool running, SSE write fails)
      # In the controller, the user message is saved by the service before call raises,
      # but since we're stubbing call entirely, we need to pre-create the user message.
      @conversation.chat_messages.create!(role: "user", content: "Run a fact check")

      ChatResponderService.any_instance.stubs(:call).raises(
        ActionController::Live::ClientDisconnected.new
      )

      assert_difference -> { @conversation.chat_messages.where(role: "assistant").count }, 1 do
        post stream_chat_conversation_messages_path(@conversation),
          params: { content: "Run a fact check", retry: "1" }
      end

      assistant_msg = @conversation.chat_messages.where(role: "assistant").last
      assert_includes assistant_msg.content, "Response interrupted"
      assert_includes assistant_msg.content, "Try your request again"
      assert_equal true, assistant_msg.metadata["interrupted"]
      assert_equal "client_disconnected", assistant_msg.metadata["error"]
    end

    test "client disconnect interrupted message has correct metadata" do
      @conversation.chat_messages.create!(role: "user", content: "Tell me about this post")

      ChatResponderService.any_instance.stubs(:call).raises(
        ActionController::Live::ClientDisconnected.new
      )

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Tell me about this post", retry: "1" }

      assistant_msg = @conversation.chat_messages.where(role: "assistant").last
      assert assistant_msg.present?, "Should have saved an assistant message on disconnect"
      assert_equal true, assistant_msg.metadata["interrupted"]
      assert_equal "client_disconnected", assistant_msg.metadata["error"]
    end

    test "interrupted message is visible on conversation reload" do
      @conversation.chat_messages.create!(role: "user", content: "Run a fact check")

      ChatResponderService.any_instance.stubs(:call).raises(
        ActionController::Live::ClientDisconnected.new
      )

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Run a fact check", retry: "1" }

      # Simulate page reload — fetch conversation JSON
      get chat_conversation_path(@conversation), headers: { "Accept" => "application/json" }
      assert_response :success

      json = JSON.parse(response.body)
      messages = json["messages"]
      assert messages.any? { |m| m["role"] == "assistant" && m["content"]&.include?("interrupted") },
        "Interrupted message should appear in conversation JSON on reload"
    end

    test "general stream error also saves error message" do
      @conversation.chat_messages.create!(role: "user", content: "Hello")

      ChatResponderService.any_instance.stubs(:call).raises(
        RuntimeError.new("Anthropic API timeout")
      )

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello", retry: "1" }

      assistant_msg = @conversation.chat_messages.where(role: "assistant").last
      assert assistant_msg.present?, "Should save an error message for general errors too"
      assert_includes assistant_msg.content, "Something went wrong"
    end

    # ─── Thinking persistence ─────────────────────────────────

    test "stream persists model thinking in reasoning_traces metadata" do
      ChatResponderService.any_instance.stubs(:call).with(stream: true).multiple_yields(
        [{ type: :iteration_start, iteration: 1 }],
        [{ type: :thinking_start }],
        [{ type: :thinking, content: "Let me reason about " }],
        [{ type: :thinking, content: "this question carefully." }],
        [{ type: :thinking_end }],
        [{ type: :text, content: "Here is the answer." }],
        [{ type: :iteration_end, iteration: 1, has_tool_use: false }]
      ).returns({
        content: "Here is the answer.",
        metadata: {},
        title_updated: false
      })

      @conversation.chat_messages.create!(role: "user", content: "Hello")
      @conversation.chat_messages.create!(role: "assistant", content: "Here is the answer.")

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello" }

      body = response.body
      assert_includes body, "event: thinking_start"
      assert_includes body, "event: thinking_chunk"
      assert_includes body, "event: thinking_block_end"

      # Verify thinking was persisted in message metadata
      msg = @conversation.chat_messages.where(role: "assistant").last
      traces = msg.metadata&.dig("reasoning_traces")
      assert_not_nil traces, "reasoning_traces should be persisted"

      thinking_trace = traces.find { |t| t["type"] == "model_thinking" }
      assert_not_nil thinking_trace, "model_thinking trace should exist"
      assert_equal "Let me reason about this question carefully.", thinking_trace["content"]
    end

    test "stream persists multi-turn thinking + tools in correct trace order" do
      # Exercises the real-world scenario: thinking in both iterations with a tool call between.
      #
      # Iter 1: thinking → text → tool → iteration_end(tool_use: true)
      # Iter 2: thinking → text → iteration_end(tool_use: false)
      #
      # Expected reasoning_traces order (tool traces emit during tool_result,
      # reasoning/answer traces emit retroactively at iteration_end):
      #   [model_thinking, tool, reasoning, model_thinking, answer]
      ChatResponderService.any_instance.stubs(:call).with(stream: true).multiple_yields(
        [{ type: :iteration_start, iteration: 1 }],
        [{ type: :thinking_start }],
        [{ type: :thinking, content: "I should search for housing data." }],
        [{ type: :thinking_end }],
        [{ type: :text, content: "Let me look that up." }],
        [{ type: :tool_start, name: "search_knowledge" }],
        [{ type: :tool_result, name: "search_knowledge", result: "[Source 1] Housing data", duration_ms: 150 }],
        [{ type: :iteration_end, iteration: 1, has_tool_use: true }],
        [{ type: :iteration_start, iteration: 2 }],
        [{ type: :thinking_start }],
        [{ type: :thinking, content: "Now I can synthesize the results." }],
        [{ type: :thinking_end }],
        [{ type: :text, content: "Housing costs have risen 15%." }],
        [{ type: :iteration_end, iteration: 2, has_tool_use: false }]
      ).returns({
        content: "Housing costs have risen 15%.",
        metadata: {},
        title_updated: false
      })

      @conversation.chat_messages.create!(role: "user", content: "Tell me about housing")
      @conversation.chat_messages.create!(role: "assistant", content: "Housing costs have risen 15%.")

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Tell me about housing" }

      msg = @conversation.chat_messages.where(role: "assistant").last
      traces = msg.metadata&.dig("reasoning_traces")
      assert_not_nil traces, "reasoning_traces should be persisted"

      # Verify trace types in order
      trace_types = traces.map { |t| t["type"] }
      assert_equal %w[model_thinking tool reasoning model_thinking answer], trace_types

      # Verify both thinking blocks have correct content (accumulator resets between iterations)
      thinking_traces = traces.select { |t| t["type"] == "model_thinking" }
      assert_equal 2, thinking_traces.length
      assert_equal "I should search for housing data.", thinking_traces[0]["content"]
      assert_equal "Now I can synthesize the results.", thinking_traces[1]["content"]
    end

    # ─── Model/thinking params ─────────────────────────────────

    test "admin stream passes model param to service" do
      admin = users(:admin_user)
      sign_in_as(admin)
      conversation = admin.chat_conversations.create!(title: "Admin Test")

      ChatResponderService.expects(:new).with(
        conversation: conversation,
        user_message: "Hello",
        skip_user_message: false,
        model_override: "opus",
        thinking_mode: "extended"
      ).returns(stub(call: {
        content: "Response",
        metadata: {},
        title_updated: false
      }))

      conversation.chat_messages.create!(role: "user", content: "Hello")
      conversation.chat_messages.create!(role: "assistant", content: "Response")

      post stream_chat_conversation_messages_path(conversation),
        params: { content: "Hello", model: "opus", thinking_mode: "extended" }

      assert_equal "text/event-stream", response.headers["Content-Type"]
    end

    test "non-admin stream ignores model param" do
      ChatResponderService.expects(:new).with(
        conversation: @conversation,
        user_message: "Hello",
        skip_user_message: false,
        model_override: nil,
        thinking_mode: nil
      ).returns(stub(call: {
        content: "Response",
        metadata: {},
        title_updated: false
      }))

      @conversation.chat_messages.create!(role: "user", content: "Hello")
      @conversation.chat_messages.create!(role: "assistant", content: "Response")

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello", model: "opus", thinking_mode: "extended" }

      assert_equal "text/event-stream", response.headers["Content-Type"]
    end

    test "admin stream emits token_usage SSE event" do
      admin = users(:admin_user)
      sign_in_as(admin)
      conversation = admin.chat_conversations.create!(title: "Admin Test")

      ChatResponderService.any_instance.stubs(:call).returns({
        content: "Response",
        metadata: {},
        title_updated: false
      })

      conversation.chat_messages.create!(role: "user", content: "Hello")
      conversation.chat_messages.create!(
        role: "assistant",
        content: "Response",
        metadata: { "input_tokens" => 500, "output_tokens" => 200, "model" => "claude-sonnet-4-6" }
      )

      post stream_chat_conversation_messages_path(conversation),
        params: { content: "Hello" }

      body = response.body
      # token_usage is now embedded in the html_ready event (not a separate SSE event)
      assert_includes body, "event: html_ready"
      assert_includes body, "token_usage"
      assert_includes body, "input_tokens"
    end

    test "non-admin stream omits token_usage SSE event" do
      ChatResponderService.any_instance.stubs(:call).returns({
        content: "Response",
        metadata: {},
        title_updated: false
      })

      @conversation.chat_messages.create!(role: "user", content: "Hello")
      @conversation.chat_messages.create!(
        role: "assistant",
        content: "Response",
        metadata: { "input_tokens" => 500, "output_tokens" => 200, "model" => "claude-sonnet-4-6" }
      )

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello" }

      body = response.body
      refute_includes body, "event: token_usage"
    end

    test "stream emits connected event before any content" do
      ChatResponderService.any_instance.stubs(:call).returns({
        content: "Response",
        metadata: {},
        title_updated: false
      })

      @conversation.chat_messages.create!(role: "user", content: "Hello")
      @conversation.chat_messages.create!(role: "assistant", content: "Response")

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello" }

      body = response.body
      assert_includes body, "event: connected"
      # connected should appear before any chunk or done event
      connected_pos = body.index("event: connected")
      done_pos = body.index("event: done")
      assert_operator connected_pos, :<, done_pos, "connected event should appear before done"
    end

    test "stream emits done before html_ready" do
      ChatResponderService.any_instance.stubs(:call).returns({
        content: "Response",
        metadata: {},
        title_updated: false
      })

      @conversation.chat_messages.create!(role: "user", content: "Hello")
      @conversation.chat_messages.create!(role: "assistant", content: "Response")

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello" }

      body = response.body
      done_pos = body.index("event: done")
      html_ready_pos = body.index("event: html_ready")
      assert_not_nil done_pos, "should have done event"
      assert_not_nil html_ready_pos, "should have html_ready event"
      assert_operator done_pos, :<, html_ready_pos, "done should appear before html_ready"
    end

    test "stream without retry=1 emits user_message event normally" do
      ChatResponderService.any_instance.stubs(:call).returns({
        content: "Normal response.",
        metadata: {},
        title_updated: false
      })

      @conversation.chat_messages.create!(role: "user", content: "Hello")
      @conversation.chat_messages.create!(role: "assistant", content: "Normal response.")

      post stream_chat_conversation_messages_path(@conversation),
        params: { content: "Hello" }

      body = response.body
      assert_includes body, "event: user_message", "normal stream should emit user_message event"
    end
  end
end
