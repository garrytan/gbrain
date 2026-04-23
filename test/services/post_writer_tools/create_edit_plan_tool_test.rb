require "test_helper"

class PostWriterTools::CreateEditPlanToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @post.update!(structured_content: { "body" => "Body text." })
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id
    )
    @tool = PostWriterTools::CreateEditPlanTool.new(
      user: @admin, post: @post, conversation: @conversation
    )
  end

  test "returns validation error without crashing when edits is a String" do
    result = @tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "bad input",
      "edits" => '[{"type":"revise"}]'
    })

    assert_includes result, "Edit plan validation failed"
    assert_includes result, "edits must be a non-empty array"
  end

  test "returns validation error when edits is nil" do
    result = @tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "bad input",
      "edits" => nil
    })

    assert_includes result, "edits must be a non-empty array"
  end

  test "accepts a valid plan" do
    result = @tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Fix a link",
      "edits" => [{ "type" => "revise", "editorial_notes" => "Fix the broken link." }]
    })

    assert_includes result, "Edit Plan Created"
    assert_includes result, "Surgical edit"
    @conversation.reload
    assert_equal "surgical_edit", @conversation.working_draft.dig("edit_plan", "strategy")
  end
end
