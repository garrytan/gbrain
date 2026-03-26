require "test_helper"

class PostWriterExecutionTools::WriteBodyToolTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @post.update!(structured_content: { "body" => "Original body content.", "tldr" => "tldr" })
    @tool = PostWriterExecutionTools::WriteBodyTool.new(post: @post)
  end

  test "tool name is write_body" do
    assert_equal "write_body", PostWriterExecutionTools::WriteBodyTool.name
  end

  test "replaces entire body" do
    result = @tool.call("body" => "Completely new body content with more words.")
    assert_includes result, "Replaced entire body"
    @post.reload
    assert_equal "Completely new body content with more words.", @post.structured_content["body"]
  end

  test "reports word count delta" do
    result = @tool.call("body" => "One two three four five six seven eight nine ten.")
    assert_includes result, "words"
  end

  test "returns error for blank body" do
    result = @tool.call("body" => "")
    assert_includes result, "Error"
  end

  test "preserves other structured_content fields" do
    @tool.call("body" => "New body.")
    @post.reload
    assert_equal "tldr", @post.structured_content["tldr"]
  end

  # ─── Optimistic locking ──────────────────────────────

  test "optimistic_update returns error when post modified concurrently" do
    @post.reload
    Post.where(id: @post.id).update_all(lock_version: @post.lock_version + 1)
    error = @tool.send(:optimistic_update!, structured_content: { "body" => "test" })
    assert_includes error, "modified by another process"
  end

  test "increments lock_version on successful write" do
    original_lock = @post.lock_version
    @tool.call("body" => "New body content here.")
    @post.reload
    assert_equal original_lock + 1, @post.lock_version
  end
end
