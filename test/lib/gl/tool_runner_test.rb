require "test_helper"
require_relative "../../../lib/gl/tool_runner"

class Gl::ToolRunnerTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @runner = Gl::ToolRunner.new(user: @admin)
  end

  # --- Registry ---

  test "tool_classes returns non-empty array of tool classes" do
    assert @runner.tool_classes.length > 20
    @runner.tool_classes.each do |t|
      assert t < ChatTools::BaseTool || t < PostWriterTools::BaseTool,
        "#{t.name} should inherit from ChatTools::BaseTool or PostWriterTools::BaseTool"
    end
  end

  test "includes PostWriterTools in registry" do
    names = @runner.tool_classes.map(&:name)
    assert_includes names, "view_draft"
    assert_includes names, "link_validate"
    assert_includes names, "create_edit_plan"
  end

  test "excludes WriteReplyTool and ScoreApplicantTool" do
    names = @runner.tool_classes.map(&:name)
    refute_includes names, "write_reply"
    refute_includes names, "score_applicant"
  end

  test "find_tool returns tool class by name" do
    assert_equal ChatTools::AdminStatsTool, @runner.find_tool("admin_stats")
  end

  test "find_tool returns nil for unknown tool" do
    assert_nil @runner.find_tool("nonexistent_tool")
  end

  test "find_tool resolves CLI shortcuts" do
    assert_equal ChatTools::QueryDatabaseTool, @runner.find_tool("sql")
    assert_equal ChatTools::LookupUserTool, @runner.find_tool("user")
    assert_equal ChatTools::ReadModelSchemaTool, @runner.find_tool("schema")
  end

  test "find_tool returns nil for unknown shortcut" do
    assert_nil @runner.find_tool("not_a_shortcut")
  end

  # --- Write tool gating ---

  test "blocks write tools by default" do
    runner = Gl::ToolRunner.new(user: @admin, allow_writes: false)
    assert_output("", /Write tools disabled/) do
      result = runner.call("set_user_name", { "name" => "Test" })
      assert_nil result
    end
  end

  test "write guard uses resolved tool name not shortcut name" do
    runner = Gl::ToolRunner.new(user: @admin, allow_writes: false)
    # find_tool resolves "ingest" → IngestUrlTool (a write tool)
    runner.stubs(:find_tool).with("ingest").returns(ChatTools::IngestUrlTool)

    assert_output("", /Write tools disabled/) do
      result = runner.call("ingest", { "url" => "https://example.com" })
      assert_nil result
    end
  end

  test "allows write tools with allow_writes flag" do
    runner = Gl::ToolRunner.new(user: @admin, allow_writes: true)
    # Should attempt to call the tool (not block it)
    result = runner.call("set_user_name", { "name" => "Test Name" })
    # Result depends on tool implementation, but it shouldn't be nil from gating
    assert_not_nil result
  end

  # --- normalize_result ---

  test "normalize_result passes strings through" do
    assert_equal "hello", @runner.normalize_result("hello")
  end

  test "normalize_result extracts text from document blocks" do
    blocks = [
      { type: "document", source: { type: "text", data: "content1" }, title: "Doc 1" },
      { type: "document", source: { type: "text", data: "content2" }, title: "Doc 2" },
    ]
    result = @runner.normalize_result(blocks)
    assert_includes result, "content1"
    assert_includes result, "content2"
  end

  test "normalize_result handles text blocks with string keys" do
    blocks = [
      { "type" => "text", "text" => "hello world" },
      { "type" => "text", "text" => "second block" },
    ]
    result = @runner.normalize_result(blocks)
    assert_includes result, "hello world"
    assert_includes result, "second block"
  end

  test "normalize_result stringifies non-string non-array" do
    assert_equal "42", @runner.normalize_result(42)
    assert_equal "{}", @runner.normalize_result({})
  end

  # --- Error detection ---

  test "call returns error string for unknown tool" do
    assert_output("", /Unknown tool/) do
      result = @runner.call("nonexistent", {})
      assert_nil result
    end
  end

  test "call rescues tool exceptions" do
    tool_class = Class.new(ChatTools::BaseTool) do
      def self.name = "test_exploding"
      def call(_input) = raise "boom"
    end
    @runner.tool_classes # force registry build
    @runner.instance_variable_get(:@tool_classes) << tool_class

    assert_output("", /Tool error.*boom/) do
      result = @runner.call("test_exploding", {})
      assert_nil result
    end
  end

  # --- Session logging ---

  test "logs to session file when session_id is set" do
    session_id = "test-#{SecureRandom.hex(4)}"
    runner = Gl::ToolRunner.new(user: @admin, session_id: session_id)

    runner.call("admin_stats", { "category" => "members" })

    path = Rails.root.join("tmp", "gl_sessions", "#{session_id}.jsonl")
    assert File.exist?(path), "Session log file should exist"

    entries = File.readlines(path).map { |l| JSON.parse(l) }
    assert_equal 1, entries.length
    assert_equal "admin_stats", entries.first["tool"]
    assert entries.first["duration_ms"].is_a?(Integer)
    assert entries.first["result_length"].is_a?(Integer)
  ensure
    FileUtils.rm_f(path) if path
  end

  test "does not log when session_id is nil" do
    before = Dir.glob(Rails.root.join("tmp", "gl_sessions", "*.jsonl"))

    runner = Gl::ToolRunner.new(user: @admin, session_id: nil)
    runner.call("admin_stats", { "category" => "members" })

    after = Dir.glob(Rails.root.join("tmp", "gl_sessions", "*.jsonl"))
    assert_equal before, after, "No new session file should be created when session_id is nil"
  end

  # --- PostWriterTool handling ---

  test "PostWriterTools require post_id" do
    result = @runner.call("view_draft", {})
    assert_includes result, "post_id is required"
  end

  test "PostWriterTools work with valid post_id" do
    post = posts(:published_post)
    post.update_column(:structured_content, { "body" => "Test body content.", "title" => "Test" })
    result = @runner.call("view_draft", { "post_id" => post.id })
    assert_includes result, "Test body content"
  end

  test "tool_definitions inject post_id for PostWriterTools" do
    defs = @runner.tool_definitions
    view_draft_def = defs.find { |d| d[:name] == "view_draft" }
    assert view_draft_def, "view_draft should be in tool_definitions"
    props = view_draft_def[:input_schema][:properties] || view_draft_def[:input_schema]["properties"]
    assert props[:post_id] || props["post_id"], "view_draft schema should include post_id"
  end

  # --- Tool definitions ---

  test "tool_definitions returns array of hashes with name and description" do
    defs = @runner.tool_definitions
    assert defs.length > 20
    defs.each do |d|
      assert d[:name].present?, "Tool definition must have a name"
      assert d[:description].present?, "Tool definition must have a description"
      assert d[:input_schema].is_a?(Hash), "Tool definition must have input_schema"
    end
  end
end
