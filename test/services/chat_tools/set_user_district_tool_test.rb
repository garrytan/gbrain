require "test_helper"

class ChatTools::SetUserDistrictToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::SetUserDistrictTool.new(user: @user)
  end

  test "has correct tool name" do
    assert_equal "set_user_district", ChatTools::SetUserDistrictTool.name
  end

  test "has description mentioning SF Supervisor district" do
    description = ChatTools::SetUserDistrictTool.description
    assert description.present?
    assert_includes description.downcase, "supervisor"
  end

  test "input schema requires district" do
    schema = ChatTools::SetUserDistrictTool.input_schema
    assert_includes schema[:required], "district"
  end

  test "sets valid district number" do
    result = @tool.call({ "district" => 6 })

    @user.reload
    assert_equal 6, @user.supervisor_district
    assert_includes result, "District 6"
  end

  test "handles symbol keys" do
    @tool.call({ district: 8 })

    @user.reload
    assert_equal 8, @user.supervisor_district
  end

  test "rejects district below 1" do
    result = @tool.call({ "district" => 0 })
    assert_includes result, "Invalid district"
  end

  test "rejects district above 11" do
    result = @tool.call({ "district" => 12 })
    assert_includes result, "Invalid district"
  end

  test "rejects non-integer district" do
    result = @tool.call({ "district" => "six" })
    assert_includes result, "Invalid district"
  end

  test "accepts district 1" do
    result = @tool.call({ "district" => 1 })

    @user.reload
    assert_equal 1, @user.supervisor_district
    refute_includes result, "Invalid"
  end

  test "accepts district 11" do
    result = @tool.call({ "district" => 11 })

    @user.reload
    assert_equal 11, @user.supervisor_district
    refute_includes result, "Invalid"
  end

  test "returns success message" do
    result = @tool.call({ "district" => 5 })
    assert_includes result, "Successfully"
    assert_includes result, "District 5"
  end

  test "tool is callable" do
    assert_respond_to @tool, :call
  end
end
