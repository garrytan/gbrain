require "test_helper"

class ChatTools::DescribeTableToolTest < ActiveSupport::TestCase
  setup { @tool = ChatTools::DescribeTableTool.new(user: users(:admin_user)) }

  test "returns column names + types for an app table by canonical name" do
    out = @tool.call({ "table" => "organizations" })

    assert_match(/Table: organizations \(model: Organization\)/, out)
    assert_match(/Editable columns/, out)
    assert_match(/name \(string/, out)
    assert_match(/slug \(string/, out)
    # implicit columns are listed separately, never in the editable block
    assert_match(/Implicit columns.*id.*created_at/, out)
  end

  test "accepts a model name as well as a table name" do
    out = @tool.call({ "table" => "Organization" })
    assert_match(/Table: organizations \(model: Organization\)/, out)
  end

  test "refuses system tables by canonical name" do
    out = @tool.call({ "table" => "change_sets" })
    assert_match(/Refused.*system\/infrastructure/, out)
  end

  test "refuses a system table by model-name alias (denylist bypass guard)" do
    out = @tool.call({ "table" => "ChangeSet" })
    assert_match(/Refused.*system\/infrastructure/, out)
  end

  test "refuses non-ApplicationRecord constants (no schema leak)" do
    out = @tool.call({ "table" => "Kernel" })
    assert_match(/Unknown table/, out)
  end

  test "missing table parameter is a clean error" do
    assert_match(/required/, @tool.call({ "table" => "" }))
  end

  test "registered in Gl::ToolRunner so the propose agent + MCP can find it" do
    names = Gl::ToolRunner.new(user: nil).tool_classes.map(&:name)
    assert_includes names, "describe_table"
  end
end
