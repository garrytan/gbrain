require "test_helper"

class PostWriterAgentServiceTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @post.update!(structured_content: {
      "body" => "## Intro\n\nThis is the intro.\n\n## Details\n\nSome details here.",
      "tldr" => "Test tldr"
    })
    @llm = mock("llm")
  end

  test "implements required ToolCallingLoop interface" do
    service = PostWriterAgentService.new(@post, llm: @llm)
    assert_respond_to service, :tool_classes
    assert_respond_to service, :loop_system_prompt
    assert_respond_to service, :loop_llm_client
    assert_respond_to service, :loop_user
    assert_respond_to service, :loop_max_iterations
    assert_respond_to service, :build_tool_instance
  end

  test "tool_classes includes all execution tools" do
    service = PostWriterAgentService.new(@post, llm: @llm)
    tool_names = service.tool_classes.map(&:name)
    assert_includes tool_names, "read_draft"
    assert_includes tool_names, "replace_text"
    assert_includes tool_names, "write_field"
    assert_includes tool_names, "write_body"
  end

  test "loop_max_iterations is 10" do
    service = PostWriterAgentService.new(@post, llm: @llm)
    assert_equal 10, service.loop_max_iterations
  end

  test "build_tool_instance creates tools with post context" do
    service = PostWriterAgentService.new(@post, llm: @llm)
    tool = service.build_tool_instance(PostWriterExecutionTools::ReadDraftTool)
    assert_instance_of PostWriterExecutionTools::ReadDraftTool, tool
    # Tool should be able to read the post
    result = tool.call({})
    assert_includes result, "Intro"
  end

  test "loop_llm_client returns the provided llm" do
    service = PostWriterAgentService.new(@post, llm: @llm)
    assert_equal @llm, service.loop_llm_client
  end

  test "body unchanged after execution raises" do
    service = PostWriterAgentService.new(@post, llm: @llm)
    service.stubs(:run_tool_loop).returns(nil)
    error = assert_raises(RuntimeError) do
      service.execute_edit(editorial_notes: "Make it better")
    end
    assert_includes error.message, "without making any changes"
  end

  test "nil structured_content body treated as empty string" do
    @post.update!(structured_content: {})
    service = PostWriterAgentService.new(@post, llm: @llm)
    service.stubs(:run_tool_loop).returns(nil)
    error = assert_raises(RuntimeError) do
      service.execute_edit(editorial_notes: "Make it better")
    end
    assert_includes error.message, "without making any changes"
  end

  test "tool_classes includes all 4 execution tools" do
    service = PostWriterAgentService.new(@post, llm: @llm)
    classes = service.tool_classes
    assert_equal 4, classes.length
    assert_includes classes, PostWriterExecutionTools::ReadDraftTool
    assert_includes classes, PostWriterExecutionTools::ReplaceTextTool
    assert_includes classes, PostWriterExecutionTools::WriteFieldTool
    assert_includes classes, PostWriterExecutionTools::WriteBodyTool
  end

  # ─── Transaction safety ───────────────────────────────────

  test "transaction rolls back field writes when body unchanged" do
    original_title = @post.title
    post = @post
    service = PostWriterAgentService.new(post, llm: @llm)

    # Override run_tool_loop to simulate: write title but don't change body
    service.define_singleton_method(:run_tool_loop) do |_messages|
      PostWriterExecutionTools::WriteFieldTool.new(post: post).call("field" => "title", "value" => "Changed Title")
      { content: "Done", metadata: {} }
    end

    assert_raises(RuntimeError) { service.execute_edit(editorial_notes: "Test") }
    post.reload
    assert_equal original_title, post.title, "Title should be rolled back when body unchanged"
  end

  test "transaction commits when body changes" do
    post = @post
    service = PostWriterAgentService.new(post, llm: @llm)

    service.define_singleton_method(:run_tool_loop) do |_messages|
      PostWriterExecutionTools::ReplaceTextTool.new(post: post).call(
        "find" => "This is the intro.",
        "replace" => "A completely new intro."
      )
      { content: "Done", metadata: {} }
    end

    service.execute_edit(editorial_notes: "Test")
    post.reload
    assert_includes post.structured_content["body"], "A completely new intro."
  end
end
