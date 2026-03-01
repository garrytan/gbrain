require "test_helper"

class ChatTools::AdminStatsToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @member = users(:verified_user)
    @admin_tool = ChatTools::AdminStatsTool.new(user: @admin)
    @member_tool = ChatTools::AdminStatsTool.new(user: @member)
  end

  # ─────────────────────────────────────────────────────────
  # Admin Gate
  # ─────────────────────────────────────────────────────────

  test "non-admin user gets rejected" do
    result = @member_tool.call({ "category" => "members" })
    assert_includes result, "only available to admin"
  end

  test "admin user can use the tool" do
    result = @admin_tool.call({ "category" => "members" })
    refute_includes result, "only available to admin"
    assert_includes result, "Member Stats"
  end

  # ─────────────────────────────────────────────────────────
  # Categories
  # ─────────────────────────────────────────────────────────

  test "members category returns member counts" do
    result = @admin_tool.call({ "category" => "members" })
    assert_includes result, "Member Stats"
    assert_includes result, "Total users"
    assert_includes result, "Active members"
  end

  test "content category returns post counts" do
    result = @admin_tool.call({ "category" => "content" })
    assert_includes result, "Content Stats"
    assert_includes result, "Total posts"
  end

  test "engagement category returns activity metrics" do
    result = @admin_tool.call({ "category" => "engagement" })
    assert_includes result, "Engagement Stats"
    assert_includes result, "chat conversations"
  end

  test "applications category returns applicant counts" do
    result = @admin_tool.call({ "category" => "applications" })
    assert_includes result, "Application Stats"
    assert_includes result, "Pending applications"
  end

  test "emails category returns email metrics" do
    result = @admin_tool.call({ "category" => "emails" })
    assert_includes result, "Email Stats"
    assert_includes result, "Digest runs"
  end

  # ─────────────────────────────────────────────────────────
  # Params
  # ─────────────────────────────────────────────────────────

  test "period_days param changes date range" do
    result_7 = @admin_tool.call({ "category" => "members", "period_days" => 7 })
    assert_includes result_7, "last 7 days"

    result_90 = @admin_tool.call({ "category" => "members", "period_days" => 90 })
    assert_includes result_90, "last 90 days"
  end

  # ─────────────────────────────────────────────────────────
  # Tool Definition
  # ─────────────────────────────────────────────────────────

  test "tool definition has correct name and schema" do
    defn = ChatTools::AdminStatsTool.to_tool_definition
    assert_equal "admin_stats", defn[:name]
    assert_includes defn[:description], "ADMIN ONLY"
    assert_equal ["category"], defn[:input_schema][:required]
  end
end
