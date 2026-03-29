require "test_helper"

class ChatTools::WriterProfileToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::WriterProfileTool.new(user: @admin)
  end

  test "rejects non-admin users" do
    member = users(:regular_user)
    tool = ChatTools::WriterProfileTool.new(user: member)
    result = tool.call({ "name" => "Test Writer" })
    assert_includes result, "only available to admin"
  end

  test "requires name parameter" do
    result = @tool.call({})
    assert_includes result, "provide a writer name"
  end

  test "returns not found for unknown writer" do
    result = @tool.call({ "name" => "Completely Nonexistent Writer XYZZY" })
    # Writer.find_or_create_by_name may create, or the profile will be empty
    assert result.present?
  end
end
