# frozen_string_literal: true

require "test_helper"
require "gl/mcp_tool_adapter"

class Gl::McpToolAdapterTest < ActiveSupport::TestCase
  test "build_tools returns MCP::Tool subclasses" do
    tools = Gl::McpToolAdapter.build_tools
    assert tools.is_a?(Array)
    assert tools.length > 40, "Should have 40+ tools, got #{tools.length}"
    assert tools.all? { |t| t < MCP::Tool }, "All tools should be MCP::Tool subclasses"
  end

  test "all tools have valid names" do
    tools = Gl::McpToolAdapter.build_tools
    tools.each do |tool|
      name = tool.name_value
      assert name.present?, "Tool should have a name"
      assert name.match?(/\A[A-Za-z\d_\-\.]+\z/), "Tool name '#{name}' should match MCP naming spec"
    end
  end

  test "chat tools include find_post and get_job_status" do
    tools = Gl::McpToolAdapter.chat_tools
    names = tools.map(&:name_value)
    assert_includes names, "find_post"
    assert_includes names, "get_job_status"
    assert_includes names, "admin_stats"
    assert_includes names, "query_database"
  end

  test "post writer tools include post_id in schema" do
    tools = Gl::McpToolAdapter.post_writer_tools
    tools.each do |tool|
      schema = tool.input_schema_value.to_h
      properties = schema[:properties] || schema["properties"] || {}
      assert properties.key?("post_id") || properties.key?(:post_id),
        "PostWriterTool '#{tool.name_value}' should have post_id in schema"
    end
  end

  test "sanitize_schema handles symbol keys" do
    schema = { type: "object", properties: {}, required: [] }
    sanitized = Gl::McpToolAdapter.send(:sanitize_schema, schema)
    refute sanitized.key?("required"), "Empty required array should be removed"
    assert_equal "object", sanitized["type"]
  end

  test "sanitize_schema preserves non-empty required" do
    schema = { "type" => "object", "properties" => { "query" => { "type" => "string" } }, "required" => ["query"] }
    sanitized = Gl::McpToolAdapter.send(:sanitize_schema, schema)
    assert_equal ["query"], sanitized["required"]
  end

  # --- MCP ↔ CLI Parity ---

  test "MCP and CLI expose the same tool names (minus fail-closed write tools)" do
    mcp_names = Gl::McpToolAdapter.build_tools.map(&:name_value).sort
    cli_names = Gl::ToolRunner.new(user: nil, allow_writes: false).tool_classes.map(&:name).sort

    # Write tools are MCP-exposed only via the MCP_EXPOSED_WRITE_TOOLS
    # allowlist (fail closed). The rest — apply_change_set, revert_change_set,
    # raw propose_change_set — are deliberately CLI-only so the AI can never
    # write directly. Those expected-absent tools are subtracted here.
    cli_only_by_design =
      Gl::ToolRunner::WRITE_TOOLS - Gl::McpToolAdapter::MCP_EXPOSED_WRITE_TOOLS

    mcp_only = mcp_names - cli_names
    cli_only = cli_names - mcp_names - cli_only_by_design

    assert mcp_only.empty?,
      "Tools in MCP but not CLI (add to ToolRunner#build_registry): #{mcp_only.join(', ')}"
    assert cli_only.empty?,
      "Tools in CLI but not MCP (add to McpToolAdapter, or MCP_EXPOSED_WRITE_TOOLS if a write tool): #{cli_only.join(', ')}"
  end

  test "no write tool reaches MCP unless explicitly allowlisted (fail closed)" do
    mcp_names = Gl::McpToolAdapter.build_tools.map(&:name_value)
    leaked = (mcp_names & Gl::ToolRunner::WRITE_TOOLS) - Gl::McpToolAdapter::MCP_EXPOSED_WRITE_TOOLS
    assert_empty leaked,
      "Write tool(s) on the MCP surface without being in MCP_EXPOSED_WRITE_TOOLS: #{leaked.join(', ')}"
    # The change-set write tools specifically must never be MCP-reachable.
    %w[apply_change_set revert_change_set propose_change_set].each do |t|
      refute_includes mcp_names, t, "#{t} must not be exposed over MCP"
    end
  end
end
