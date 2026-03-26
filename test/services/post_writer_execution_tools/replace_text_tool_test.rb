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
end
