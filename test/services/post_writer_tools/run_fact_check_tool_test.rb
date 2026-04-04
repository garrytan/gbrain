require "test_helper"

class PostWriterTools::RunFactCheckToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @post.update!(structured_content: { "body" => "The measure passed with 62% of the vote." })
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id
    )
    @tool = PostWriterTools::RunFactCheckTool.new(user: @admin, post: @post, conversation: @conversation)
  end

  test "returns error when post has no body" do
    @post.update!(structured_content: {})
    result = @tool.call({})
    assert_includes result, "no body content"
  end

  test "calls FactCheckService and stores results" do
    fc_result = {
      "items" => [
        { "id" => "item_1", "severity" => "red", "type" => "actionable", "claim_text" => "62% of the vote",
          "category" => "statistic", "confidence" => 0.9 },
        { "id" => "item_2", "severity" => "green", "type" => "verified", "claim_text" => "The measure passed",
          "category" => "entity", "confidence" => 0.95 }
      ],
      "duration_seconds" => 12.5,
      "tool_log" => {}
    }

    FactCheckService.any_instance.stubs(:check).returns(fc_result)

    result = @tool.call({})

    # Summary includes counts
    assert_includes result, "2 claims analyzed"
    assert_includes result, "1** issues"

    # Results stored on post
    @post.reload
    assert_equal 2, @post.structured_content["fact_check"]["items"].size

    # Items stored in working_draft for review tool
    @conversation.reload
    assert_equal 2, @conversation.working_draft["fact_check_items"].size
    assert_equal 0, @conversation.working_draft["fact_check_review"]["current_index"]
  end

  test "returns graceful error on FactCheckService failure" do
    FactCheckService.any_instance.stubs(:check).raises(StandardError.new("Opus API timeout"))
    result = @tool.call({})
    assert_includes result, "Fact-check failed"
    assert_includes result, "Opus API timeout"
  end

  test "emits progress updates via on_progress callback" do
    fc_result = {
      "items" => [{ "id" => "item_1", "severity" => "green", "type" => "verified", "claim_text" => "Test" }],
      "duration_seconds" => 5.0,
      "tool_log" => {}
    }
    FactCheckService.any_instance.stubs(:check).returns(fc_result)

    progress_messages = []
    @tool.on_progress = ->(msg) { progress_messages << msg }
    @tool.call({})

    # Tool emits initial progress before calling FactCheckService
    assert_includes progress_messages, "Extracting claims from post..."
  end

  test "works without on_progress callback set" do
    fc_result = {
      "items" => [],
      "duration_seconds" => 1.0,
      "tool_log" => {}
    }
    FactCheckService.any_instance.stubs(:check).returns(fc_result)

    # Should not raise when on_progress is nil
    result = @tool.call({})
    assert_includes result, "0 claims analyzed"
  end

  test "nil conversation does not crash" do
    tool = PostWriterTools::RunFactCheckTool.new(user: @admin, post: @post, conversation: nil)

    fc_result = {
      "items" => [
        { "id" => "item_1", "severity" => "red", "type" => "actionable", "claim_text" => "62% of the vote",
          "category" => "statistic", "confidence" => 0.9 }
      ],
      "duration_seconds" => 3.0,
      "tool_log" => {}
    }
    FactCheckService.any_instance.stubs(:check).returns(fc_result)

    result = tool.call({})

    # Returns summary string without crashing
    assert_includes result, "1 claims analyzed"
    assert_includes result, "1** issues"

    # Post still gets fact_check results stored
    @post.reload
    assert_equal 1, @post.structured_content["fact_check"]["items"].size

    # Original conversation's working_draft is NOT touched
    @conversation.reload
    assert_nil @conversation.working_draft
  end

  test "FactCheckService raising unexpected error returns error message" do
    FactCheckService.any_instance.stubs(:check).raises(StandardError.new("API timeout"))

    result = @tool.call({})

    assert_includes result, "Fact-check failed: API timeout"
  end

  test "empty items array reports no issues found" do
    fc_result = {
      "items" => [],
      "duration_seconds" => 0.5,
      "tool_log" => {}
    }
    FactCheckService.any_instance.stubs(:check).returns(fc_result)

    result = @tool.call({})

    assert_includes result, "0 claims analyzed"
    assert_includes result, "No issues found"
  end
end
