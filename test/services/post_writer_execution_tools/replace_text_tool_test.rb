require "test_helper"

class PostWriterExecutionTools::ReplaceTextToolTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @post.update!(structured_content: {
      "body" => "## Intro\n\nThis is the intro paragraph.\n\n## Middle\n\nThis is the middle section.\n\n## End\n\nThis is the conclusion.",
      "tldr" => "Test tldr"
    })
    @tool = PostWriterExecutionTools::ReplaceTextTool.new(post: @post)
  end

  test "tool name is replace_text" do
    assert_equal "replace_text", PostWriterExecutionTools::ReplaceTextTool.name
  end

  test "replaces unique text successfully" do
    result = @tool.call("find" => "This is the intro paragraph.", "replace" => "A new intro.")
    assert_includes result, "Replaced"
    @post.reload
    assert_includes @post.structured_content["body"], "A new intro."
    refute_includes @post.structured_content["body"], "This is the intro paragraph."
  end

  test "returns error when text not found" do
    result = @tool.call("find" => "nonexistent text", "replace" => "new text")
    assert_includes result, "Error"
    assert_includes result, "not found"
  end

  test "returns error when text not unique" do
    @post.update!(structured_content: { "body" => "hello world. hello world." })
    result = @tool.call("find" => "hello world.", "replace" => "goodbye world.")
    assert_includes result, "Error"
    assert_includes result, "2 times"
  end

  test "preserves backslash sequences in replacement" do
    @post.update!(structured_content: { "body" => "replace this text" })
    result = @tool.call("find" => "replace this text", "replace" => 'path\\to\\file \\1')
    assert_includes result, "Replaced"
    @post.reload
    assert_equal 'path\\to\\file \\1', @post.structured_content["body"]
  end

  test "handles whitespace-normalized fallback" do
    @post.update!(structured_content: { "body" => "hello   world\n\nfoo" })
    # LLM sends text with normalized whitespace
    result = @tool.call("find" => "hello world", "replace" => "goodbye world")
    assert_includes result, "whitespace-normalized"
    @post.reload
    assert_includes @post.structured_content["body"], "goodbye world"
  end

  test "returns error when find is blank" do
    result = @tool.call("find" => "", "replace" => "new text")
    assert_includes result, "Error"
  end

  test "allows empty replace to delete text" do
    result = @tool.call("find" => "This is the intro paragraph.", "replace" => "")
    assert_includes result, "Replaced"
    @post.reload
    refute_includes @post.structured_content["body"], "This is the intro paragraph."
  end

  test "returns error when replace is nil" do
    result = @tool.call("find" => "intro")
    assert_includes result, "Error"
  end

  test "handles leading whitespace in body during normalized matching" do
    @post.update!(structured_content: { "body" => "\n\n  hello   world\n\nfoo" })
    result = @tool.call("find" => "hello world", "replace" => "goodbye world")
    assert_includes result, "whitespace-normalized"
    @post.reload
    assert_includes @post.structured_content["body"], "goodbye world"
    # Leading whitespace should be preserved
    assert @post.structured_content["body"].start_with?("\n\n  ")
  end

  test "reloads post after update" do
    @tool.call("find" => "This is the intro paragraph.", "replace" => "Updated intro.")
    # The tool should have reloaded — in-memory post should match DB
    assert_includes @post.structured_content["body"], "Updated intro."
  end

  # ─── Whitespace mapping verification ─────────────────

  test "whitespace mapping verification catches bad range" do
    # Stub map_normalized_position_to_original to return a wrong range
    @post.update!(structured_content: { "body" => "hello   world  foo bar" })
    tool = PostWriterExecutionTools::ReplaceTextTool.new(post: @post)

    # Override the mapping method to return wrong range
    tool.define_singleton_method(:map_normalized_position_to_original) do |_original, _normalized, _norm_start, _norm_length|
      # Return a range that points to "foo bar" instead of the search text
      16...23
    end

    result = tool.call("find" => "hello world", "replace" => "goodbye world")
    assert_includes result, "Error"
    assert_includes result, "verification failed"
  end

  # ─── Body preview in not-found errors ────────────────

  test "not-found error includes body preview" do
    @post.update!(structured_content: { "body" => "The quick brown fox jumps over the lazy dog." })
    result = @tool.call("find" => "completely nonexistent text", "replace" => "new text")
    assert_includes result, "Error"
    assert_includes result, "The quick brown fox"
    assert_includes result, "Current body starts with"
  end

  # ─── Optimistic locking ──────────────────────────────

  test "optimistic_update returns error when post modified concurrently" do
    # Test optimistic_update! directly — tool's call() does reload first which refreshes lock_version
    @post.reload
    # Bump lock_version in DB (simulating another process writing after our read)
    Post.where(id: @post.id).update_all(lock_version: @post.lock_version + 1)
    # @post still has stale lock_version in memory
    error = @tool.send(:optimistic_update!, structured_content: { "body" => "test" })
    assert_includes error, "modified by another process"
  end

  test "increments lock_version on successful write" do
    original_lock = @post.lock_version
    @tool.call("find" => "This is the intro paragraph.", "replace" => "New intro.")
    @post.reload
    assert_equal original_lock + 1, @post.lock_version
  end
end
