require "test_helper"

class ResponseGenerationServiceTest < ActiveSupport::TestCase
  setup do
    @reply = user_replies(:pending_reply)
  end

  test "generates response email from reply" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_reply",
        input: {
          body: "Glad to have you! Housing is one of the biggest issues right now.\n\n-Garry",
          reasoning: "Brief warm response to thanks + housing engagement"
        }
      }],
      usage: { input_tokens: 1500, output_tokens: 100 }
    })

    service = ResponseGenerationService.new(@reply)
    response_email = service.generate!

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

  test "handles LLM error gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API error")

    service = ResponseGenerationService.new(@reply)
    result = service.generate!

    assert_nil result
  end

  test "scopes RAG search to blog posts only" do
    called_with_scope = nil
    ContentChunk.stubs(:search).with { |_query, **kwargs|
      called_with_scope = kwargs[:source_scope]
      true
    }.returns([])

    service = ResponseGenerationService.new(@reply)
    service.send(:find_relevant_articles)

    assert_not_nil called_with_scope, "Expected source_scope to be passed"
    assert_includes called_with_scope.to_sql, "blog_post"
  end

  test "uses conversation thread for context" do
    service = ResponseGenerationService.new(@reply)
    prompt = ResponsePromptBuilder.new(
      reply: @reply,
      conversation_thread: @reply.user_email.conversation_thread,
      user: @reply.user,
      screening: @reply.user.applicant_screening
    ).build

    assert_includes prompt[:user_message], "Conversation Thread"
    assert_includes prompt[:system], "Garry Tan"
  end
end
