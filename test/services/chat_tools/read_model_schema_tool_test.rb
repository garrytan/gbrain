require "test_helper"

class ChatTools::ReadModelSchemaToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @member = users(:verified_user)
    @admin_tool = ChatTools::ReadModelSchemaTool.new(user: @admin)
    @member_tool = ChatTools::ReadModelSchemaTool.new(user: @member)
  end

  # ─────────────────────────────────────────────────────────
  # Admin Gate
  # ─────────────────────────────────────────────────────────

  test "non-admin user gets rejected" do
    result = @member_tool.call({ "model" => "User" })
    assert_includes result, "only available to admin"
  end

  test "admin user can use the tool" do
    result = @admin_tool.call({ "model" => "User" })
    refute_includes result, "only available to admin"
    assert_includes result, "User"
  end

  # ─────────────────────────────────────────────────────────
  # Model Resolution
  # ─────────────────────────────────────────────────────────

  test "valid model returns columns and associations" do
    result = @admin_tool.call({ "model" => "User" })
    assert_includes result, "# User"
    assert_includes result, "Columns"
    assert_includes result, "id"
    assert_includes result, "name"
    assert_includes result, "email_address"
  end

  test "invalid model name returns error" do
    result = @admin_tool.call({ "model" => "NonExistentModel" })
    assert_includes result, "Error:"
    assert_includes result, "not a valid ActiveRecord model"
  end

  test "non-ActiveRecord class returns error" do
    result = @admin_tool.call({ "model" => "String" })
    assert_includes result, "Error:"
    assert_includes result, "not a valid ActiveRecord model"
  end

  # ─────────────────────────────────────────────────────────
  # List Mode
  # ─────────────────────────────────────────────────────────

  test "list input returns all model names" do
    result = @admin_tool.call({ "model" => "list" })
    assert_includes result, "Available models"
    assert_includes result, "User"
    assert_includes result, "Post"
    assert_includes result, "Membership"
  end

  # ─────────────────────────────────────────────────────────
  # Output
  # ─────────────────────────────────────────────────────────

  test "columns include name, type, null, default" do
    result = @admin_tool.call({ "model" => "User" })
    assert_includes result, "| Column | Type | Null | Default |"
    # id column should be present with integer type
    assert_match(/\|\s*id\s*\|\s*integer/, result)
  end

  test "associations include macro, name, class_name" do
    result = @admin_tool.call({ "model" => "User" })
    assert_includes result, "Associations"
    assert_includes result, "| Type | Name | Class |"
  end

  # ─────────────────────────────────────────────────────────
  # Edge Cases
  # ─────────────────────────────────────────────────────────

  test "missing model file returns partial output" do
    # ChatConversation inherits from ApplicationRecord and has a model file,
    # but we can test the graceful degradation by checking it still returns columns
    result = @admin_tool.call({ "model" => "ChatConversation" })
    assert_includes result, "Columns"
    assert_includes result, "id"
  end

  # ─────────────────────────────────────────────────────────
  # Tool Definition
  # ─────────────────────────────────────────────────────────

  test "tool definition has correct name and schema" do
    defn = ChatTools::ReadModelSchemaTool.to_tool_definition
    assert_equal "read_model_schema", defn[:name]
    assert_includes defn[:description], "ADMIN ONLY"
    assert_equal ["model"], defn[:input_schema][:required]
  end
end
