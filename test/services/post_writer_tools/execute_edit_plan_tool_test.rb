require "test_helper"

class PostWriterTools::ExecuteEditPlanToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @post.update!(
      structured_content: { "body" => "Original body text." },
      generation_status: :generated,
      generated_at: 1.hour.ago
    )
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id,
      working_draft: {
        "edit_plan" => {
          "strategy" => "surgical_edit",
          "notes_summary" => "Fix broken links",
          "edits" => [{ "type" => "revise", "editorial_notes" => "Fix the broken link in paragraph 1" }],
          "post_id" => @post.id
        }
      }
    )
    @tool = PostWriterTools::ExecuteEditPlanTool.new(user: @admin, post: @post, conversation: @conversation)
  end

  test "returns error when no conversation" do
    tool = PostWriterTools::ExecuteEditPlanTool.new(user: @admin, post: @post, conversation: nil)
    result = tool.call({})
    assert_includes result, "no conversation context"
  end

  test "returns error when no edit plan exists" do
    @conversation.update!(working_draft: {})
    result = @tool.call({})
    assert_includes result, "no edit plan found"
  end

  test "returns error when post is already being processed" do
    @post.update!(generation_status: :generating, async_job_type: "writer_edit")
    result = @tool.call({})
    assert_includes result, "already being processed"
  end

  test "executes edit plan and returns job_id" do
    mock_job = stub(job_id: "test-uuid-123")
    PostWriterJob.stubs(:perform_later).returns(mock_job)

    result = @tool.call({})

    assert_includes result, "Edit Plan Executing"
    assert_includes result, "test-uuid-123"
    assert_includes result, "get_job_status"

    # Post should now be in generating state
    @post.reload
    assert_equal "generating", @post.generation_status
    assert_equal "writer_edit", @post.async_job_type
  end

  test "creates version snapshot before executing" do
    mock_job = stub(job_id: "test-uuid-456")
    PostWriterJob.stubs(:perform_later).returns(mock_job)

    assert_difference "PostVersion.count", 1 do
      @tool.call({})
    end

    version = PostVersion.last
    assert_equal @post.id, version.post_id
    assert_equal "writer_chat", version.snapshot_trigger
  end

  test "tool is registered in POST_WRITER_TOOLS" do
    assert_includes ChatResponderService::POST_WRITER_TOOLS, PostWriterTools::ExecuteEditPlanTool
  end

  test "tool is terminal" do
    assert PostWriterTools::ExecuteEditPlanTool.terminal?
  end

  test "tool has correct name" do
    assert_equal "execute_edit_plan", PostWriterTools::ExecuteEditPlanTool.name
  end
end
