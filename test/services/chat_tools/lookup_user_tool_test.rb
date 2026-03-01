require "test_helper"

class ChatTools::LookupUserToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @member = users(:verified_user)
    @admin_tool = ChatTools::LookupUserTool.new(user: @admin)
    @member_tool = ChatTools::LookupUserTool.new(user: @member)
  end

  # ─────────────────────────────────────────────────────────
  # Admin Gate
  # ─────────────────────────────────────────────────────────

  test "non-admin user gets rejected" do
    result = @member_tool.call({ "query" => "test" })
    assert_includes result, "only available to admin"
  end

  test "admin user can use the tool" do
    result = @admin_tool.call({ "query" => @member.id.to_s })
    refute_includes result, "only available to admin"
  end

  # ─────────────────────────────────────────────────────────
  # Search Modes
  # ─────────────────────────────────────────────────────────

  test "numeric input finds user by ID" do
    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, @member.name
    assert_includes result, @member.email_address
  end

  test "email input finds user by email" do
    result = @admin_tool.call({ "query" => @member.email_address })
    assert_includes result, @member.name
  end

  test "name input searches by ILIKE returns up to 5" do
    # Search for a partial name that matches our fixture users
    result = @admin_tool.call({ "query" => "User" })
    # Should return a table with multiple matches
    refute_includes result, "No users found"
  end

  # ─────────────────────────────────────────────────────────
  # Edge Cases
  # ─────────────────────────────────────────────────────────

  test "user not found returns message" do
    result = @admin_tool.call({ "query" => "999999" })
    assert_includes result, "No users found"
  end

  test "user with nil membership handled safely" do
    # Create a user without a membership
    user_without_membership = User.create!(
      name: "No Membership User",
      email_address: "nomembership@test.com",
      password: "password123"
    )
    result = @admin_tool.call({ "query" => user_without_membership.id.to_s })
    assert_includes result, "No application"
  ensure
    user_without_membership&.destroy
  end

  test "SQL injection chars in name input prevented" do
    # % and _ should be stripped to prevent wildcard injection
    result = @admin_tool.call({ "query" => "%_" })
    # Should return empty (stripped query is blank)
    assert_includes result, "No users found"
  end

  # ─────────────────────────────────────────────────────────
  # Output
  # ─────────────────────────────────────────────────────────

  test "result includes name email membership status" do
    result = @admin_tool.call({ "query" => @admin.id.to_s })
    assert_includes result, @admin.name
    assert_includes result, @admin.email_address
    assert_includes result, "Membership"
  end

  # ─────────────────────────────────────────────────────────
  # Tool Definition
  # ─────────────────────────────────────────────────────────

  test "tool definition has correct name and schema" do
    defn = ChatTools::LookupUserTool.to_tool_definition
    assert_equal "lookup_user", defn[:name]
    assert_includes defn[:description], "ADMIN ONLY"
    assert_equal ["query"], defn[:input_schema][:required]
  end
end
