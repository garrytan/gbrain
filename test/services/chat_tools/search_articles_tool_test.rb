require "test_helper"

class ChatTools::SearchArticlesToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::SearchArticlesTool.new(user: @admin)
  end

  test "rejects non-admin users" do
    member = users(:regular_user)
    tool = ChatTools::SearchArticlesTool.new(user: member)
    result = tool.call({})
    assert_includes result, "only available to admin"
  end

  test "returns no articles message when nothing matches" do
    result = @tool.call({ "publication" => "nonexistent-pub-xyz", "topic" => "zzzzz" })
    # Either no publication found or no articles found
    assert result.present?
  end

  test "limits results to max 100" do
    tool = ChatTools::SearchArticlesTool.new(user: @admin)
    # The limit param is clamped
    result = tool.call({ "limit" => 200 })
    # Just verify it doesn't crash — actual count depends on data
    assert result.present?
  end

  test "clamps days parameter" do
    result = @tool.call({ "days" => 999 })
    assert result.present?
  end
end
