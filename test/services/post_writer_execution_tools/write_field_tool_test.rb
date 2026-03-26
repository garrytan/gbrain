require "test_helper"

class PostWriterExecutionTools::WriteFieldToolTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @post.update!(
      title: "Original Title",
      subtitle: "Original Subtitle",
      structured_content: { "body" => "body text", "tldr" => "Original TLDR" }
    )
    @tool = PostWriterExecutionTools::WriteFieldTool.new(post: @post)
  end

  test "tool name is write_field" do
    assert_equal "write_field", PostWriterExecutionTools::WriteFieldTool.name
  end

  test "updates title" do
    result = @tool.call("field" => "title", "value" => "New Title")
    assert_includes result, "Updated title"
    @post.reload
    assert_equal "New Title", @post.title
  end

  test "updates subtitle" do
    result = @tool.call("field" => "subtitle", "value" => "New Subtitle")
    assert_includes result, "Updated subtitle"
    @post.reload
    assert_equal "New Subtitle", @post.subtitle
  end

  test "updates tldr" do
    result = @tool.call("field" => "tldr", "value" => "New TLDR")
    assert_includes result, "Updated tldr"
    @post.reload
    assert_equal "New TLDR", @post.structured_content["tldr"]
  end

  test "rejects invalid field" do
    result = @tool.call("field" => "generation_status", "value" => "failed")
    assert_includes result, "Error"
    assert_includes result, "not allowed"
  end

  test "rejects user_id field" do
    result = @tool.call("field" => "user_id", "value" => "999")
    assert_includes result, "Error"
  end

  # ─── Length validation ────────────────────────────────

  test "rejects too-long title" do
    result = @tool.call("field" => "title", "value" => "x" * 256)
    assert_includes result, "Error"
    assert_includes result, "too long"
    assert_includes result, "256 chars"
    assert_includes result, "max 255"
  end

  test "accepts title at exactly max length" do
    result = @tool.call("field" => "title", "value" => "x" * 255)
    assert_includes result, "Updated title"
  end

  test "rejects too-long tldr" do
    result = @tool.call("field" => "tldr", "value" => "x" * 1001)
    assert_includes result, "Error"
    assert_includes result, "too long"
    assert_includes result, "max 1000"
  end

  # ─── Optimistic locking ──────────────────────────────

  test "optimistic_update returns error when post modified concurrently" do
    @post.reload
    Post.where(id: @post.id).update_all(lock_version: @post.lock_version + 1)
    error = @tool.send(:optimistic_update!, title: "New Title")
    assert_includes error, "modified by another process"
  end
end
