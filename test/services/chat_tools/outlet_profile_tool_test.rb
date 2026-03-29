require "test_helper"

class ChatTools::OutletProfileToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::OutletProfileTool.new(user: @admin)
  end

  test "rejects non-admin users" do
    member = users(:regular_user)
    tool = ChatTools::OutletProfileTool.new(user: member)
    result = tool.call({ "publication" => "test" })
    assert_includes result, "only available to admin"
  end

  test "requires publication parameter" do
    result = @tool.call({})
    assert_includes result, "provide a publication"
  end

  test "returns not found for unknown publication" do
    result = @tool.call({ "publication" => "completely-nonexistent-pub-xyzzy" })
    assert_includes result, "No publication found"
  end
end
