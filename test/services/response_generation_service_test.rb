require "test_helper"

class ResponseGenerationServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @reply = user_replies(:pending_reply)
  end

  # ============================================
  # Tool loop path: LLM calls write_reply
  # ============================================

  test "generates response email when LLM calls write_reply tool" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        id: "tu_1",
        name: "write_reply",
        input: {
          body: "Glad to have you! Housing is one of the biggest issues right now.\n\n{{signoff}}",
          reasoning: "Brief warm response to thanks + housing engagement"
        }
      }],
      usage: { input_tokens: 1500, output_tokens: 100 }
    })

    service = ResponseGenerationService.new(@reply)
    response_email = nil
    assert_enqueued_with(job: SaveAskedQuestionsJob) do
      response_email = service.generate!
    end

    assert_not_nil response_email
    assert_equal "response", response_email.email_type
    assert_equal "generated", response_email.status
    assert_includes response_email.generated_body.downcase, "housing"
    assert_equal @reply.user_id, response_email.user_id
    assert_equal @reply.id, response_email.in_response_to_reply_id
    assert_equal @reply.user_email_id, response_email.conversation_id

    # Reply should be marked needs_review
    assert_equal "needs_review", @reply.reload.inbox_status
  end

  # ============================================
  # Tool loop with research: search → write_reply
  # ============================================

  test "generates response after LLM researches with tools then calls write_reply" do
    ChatTools::SearchKnowledgeTool.any_instance.stubs(:call).returns("Found: Housing article about YIMBY policies")

    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(
        # First call: LLM searches for knowledge
        {
          content: "Let me look that up...",
          tool_use: [{
            id: "tu_search",
            name: "search_knowledge",
            input: { query: "housing policy" }
          }]
        }
      )
      .then.returns(
        # Second call: LLM calls write_reply after research
        {
          content: "",
          tool_use: [{
            id: "tu_reply",
            name: "write_reply",
            input: {
              body: "Great question about housing. We covered this recently.\n\n{{signoff}}",
              reasoning: "Reference the article found via search"
            }
          }]
        }
      )
      .then.returns(
        # Third call: after write_reply tool result, loop finishes
        { content: "Done", metadata: {} }
      )

    service = ResponseGenerationService.new(@reply)
    response_email = service.generate!

    assert_not_nil response_email
    assert_includes response_email.generated_body, "housing"
  end

  # ============================================
  # Fallback path: LLM doesn't call write_reply
  # ============================================

  test "falls back to single-shot when tool loop finishes without write_reply" do
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(
        # Tool loop: LLM just responds with text, no tool calls
        { content: "Here's what I think...", metadata: {} }
      )
      .then.returns(
        # Fallback forced tool use: LLM produces write_reply
        {
          content: "",
          tool_use: [{
            name: "write_reply",
            input: {
              body: "Fallback response body.\n\n{{signoff}}",
              reasoning: "Generated via fallback"
            }
          }],
          usage: { input_tokens: 1000, output_tokens: 80 }
        }
      )

    service = ResponseGenerationService.new(@reply)
    response_email = nil
    assert_enqueued_with(job: SaveAskedQuestionsJob) do
      response_email = service.generate!
    end

    assert_not_nil response_email
    assert_includes response_email.generated_body, "Fallback response body"
    assert_equal "needs_review", @reply.reload.inbox_status
  end

  # ============================================
  # Error handling
  # ============================================

  test "handles LLM error gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API error")

    service = ResponseGenerationService.new(@reply)
    result = service.generate!

    assert_nil result
  end

  # ============================================
  # Conversation threading
  # ============================================

  test "uses conversation thread for context" do
    prompt = ResponsePromptBuilder.new(
      reply: @reply,
      conversation_thread: @reply.user_email.conversation_thread,
      user: @reply.user,
      screening: @reply.user.applicant_screening
    ).build

    assert_includes prompt[:user_message], "Conversation Thread"
    assert_includes prompt[:system], "Garry Tan"
  end

  test "sets correct conversation_id on response email" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        id: "tu_1",
        name: "write_reply",
        input: { body: "Test.\n\n{{signoff}}", reasoning: "test" }
      }],
      usage: { input_tokens: 100, output_tokens: 50 }
    })

    service = ResponseGenerationService.new(@reply)
    response_email = service.generate!

    expected_conv_id = @reply.conversation_id || @reply.user_email&.conversation_id || @reply.user_email_id
    assert_equal expected_conv_id, response_email.conversation_id
  end

  # ============================================
  # Tool instructions in prompt
  # ============================================

  test "system prompt includes tool instructions" do
    prompt = ResponsePromptBuilder.new(
      reply: @reply,
      conversation_thread: @reply.user_email.conversation_thread,
      user: @reply.user,
      screening: @reply.user.applicant_screening
    ).build

    assert_includes prompt[:system], "search_knowledge"
    assert_includes prompt[:system], "recall_memories"
    assert_includes prompt[:system], "write_reply"
    assert_includes prompt[:system], "Tools"
  end

  # ============================================
  # RESPONSE_TOOLS includes all expected tools
  # ============================================

  test "RESPONSE_TOOLS includes all chat tools plus write_reply" do
    tool_names = ResponseGenerationService::RESPONSE_TOOLS.map(&:name)

    # Core research tools
    assert_includes tool_names, "search_knowledge"
    assert_includes tool_names, "recall_memories"
    assert_includes tool_names, "save_memory"

    # Profile/context tools
    assert_includes tool_names, "update_user_profile"
    assert_includes tool_names, "get_profile_context"

    # Civic tools
    assert_includes tool_names, "lookup_candidate"
    assert_includes tool_names, "lookup_measure"
    assert_includes tool_names, "get_my_ballot"
    assert_includes tool_names, "browse_news"
    assert_includes tool_names, "lookup_election_results"
    assert_includes tool_names, "get_organization_recommendations"

    # Web search (conditional on WebSearchService availability)
    if WebSearchService.available?
      assert_includes tool_names, "search_web"
    end

    # Terminal tool
    assert_includes tool_names, "write_reply"

    # At least 15 tools (14 chat + write_reply), plus search_web if available.
    # Was 16 when endorsements_lookup_tool existed (removed in commit ad3c97b30 —
    # GL endorsement system retired).
    assert tool_names.length >= 15
  end

  # ============================================
  # Cold inbound: nil user_email
  # ============================================

  # ============================================
  # Duplicate prevention
  # ============================================

  test "returns existing draft when one already exists" do
    # Create an existing response email for this reply
    # Use parent email's id as conversation_id to satisfy FK constraint
    parent_email = @reply.user_email
    existing_draft = UserEmail.create!(
      user: @reply.user,
      email_type: "response",
      status: "generated",
      generated_body: "Existing draft body",
      in_response_to_reply: @reply,
      conversation_id: parent_email.id
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    service = ResponseGenerationService.new(@reply)
    result = service.generate!

    assert_equal existing_draft.id, result.id
    assert_equal "Existing draft body", result.generated_body
  end

  test "handles ActiveRecord::RecordNotUnique by returning existing draft" do
    # Create an existing draft that the rescue block will find after the collision
    parent_email = @reply.user_email
    existing_draft = UserEmail.create!(
      user: @reply.user,
      email_type: "response",
      status: "generated",
      generated_body: "Race condition draft",
      in_response_to_reply: @reply,
      conversation_id: parent_email.id
    )

    # Stub response_email to return nil first (guard check passes),
    # then return the existing draft (rescue block finds it after collision).
    @reply.stubs(:response_email).returns(nil).then.returns(existing_draft)

    # Stub LLM to produce a result so the service tries to create
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        id: "tu_1",
        name: "write_reply",
        input: { body: "Duplicate attempt.\n\n{{signoff}}", reasoning: "test" }
      }],
      usage: { input_tokens: 100, output_tokens: 50 }
    })

    # Stub UserEmail.create! to raise RecordNotUnique (simulating race condition)
    UserEmail.stubs(:create!).raises(ActiveRecord::RecordNotUnique.new("Duplicate key"))

    service = ResponseGenerationService.new(@reply)
    result = service.generate!

    assert_equal existing_draft.id, result.id
  end

  # ============================================
  # Cold inbound: nil user_email
  # ============================================

  test "generates response for reply with nil user_email (cold inbound)" do
    # Create a cold inbound reply — has user but no user_email
    user = users(:verified_user)
    cold_reply = UserReply.create!(
      user: user,
      raw_body: "Hey Garry, I have a question about housing.",
      extracted_body: "Hey Garry, I have a question about housing.",
      from_email: user.email_address,
      subject: "Housing question",
      message_id: "<cold-test-#{SecureRandom.hex(4)}@mail.example.com>",
      processing_status: "processed",
      inbox_status: "needs_review",
      received_at: Time.current
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        id: "tu_1",
        name: "write_reply",
        input: {
          body: "Great question about housing.\n\n{{signoff}}",
          reasoning: "Brief helpful response"
        }
      }],
      usage: { input_tokens: 1000, output_tokens: 80 }
    })

    service = ResponseGenerationService.new(cold_reply)
    response_email = service.generate!

    assert_not_nil response_email
    assert_equal "response", response_email.email_type
    assert_equal "generated", response_email.status
    assert_includes response_email.generated_body, "housing"
    assert_equal cold_reply.id, response_email.in_response_to_reply_id
    assert_equal cold_reply.conversation_id, response_email.conversation_id
  end
end
