require "test_helper"

class ChatTools::SetNameToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::SetNameTool.new(user: @user)
  end

  test "has correct tool name" do
    assert_equal "set_user_name", ChatTools::SetNameTool.name
  end

  test "has description" do
    description = ChatTools::SetNameTool.description
    assert description.present?
    assert_includes description.downcase, "name"
  end

  test "input schema requires first_name" do
    schema = ChatTools::SetNameTool.input_schema
    assert_includes schema[:required], "first_name"
  end

  test "input schema has optional last_name" do
    schema = ChatTools::SetNameTool.input_schema
    assert schema[:properties].key?(:last_name)
  end

  test "sets first name only" do
    result = @tool.call({ first_name: "Alice" })

    @user.reload
    assert_equal "Alice", @user.name
    assert_includes result, "Alice"
  end

  test "sets first and last name" do
    result = @tool.call({ first_name: "Alice", last_name: "Smith" })

    @user.reload
    assert_equal "Alice Smith", @user.name
    assert_includes result, "Alice"
  end

  test "handles string keys" do
    @tool.call({ "first_name" => "Bob", "last_name" => "Jones" })

    @user.reload
    assert_equal "Bob Jones", @user.name
  end

  test "returns error for blank first name" do
    result = @tool.call({ first_name: "" })
    assert_includes result, "No name provided"
  end

  test "returns error for nil first name" do
    result = @tool.call({ first_name: nil })
    assert_includes result, "No name provided"
  end

  test "strips whitespace from names" do
    @tool.call({ first_name: "  Alice  ", last_name: "  Smith  " })

    @user.reload
    assert_equal "Alice Smith", @user.name
  end

  test "handles nil last name gracefully" do
    @tool.call({ first_name: "Alice", last_name: nil })

    @user.reload
    assert_equal "Alice", @user.name
  end

  test "returns success message with first name" do
    result = @tool.call({ first_name: "Charlie" })
    assert_includes result, "Charlie"
    assert_includes result, "saved"
  end
end
