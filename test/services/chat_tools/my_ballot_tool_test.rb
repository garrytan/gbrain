require "test_helper"

class ChatTools::MyBallotToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::MyBallotTool.new(user: @user)
  end

  test "has correct tool name" do
    assert_equal "get_my_ballot", ChatTools::MyBallotTool.name
  end

  test "has description mentioning personalized ballot" do
    description = ChatTools::MyBallotTool.description
    assert description.present?
    assert_includes description.downcase, "personalized"
  end

  test "input schema has no required parameters" do
    schema = ChatTools::MyBallotTool.input_schema
    assert_equal [], schema[:required]
  end

  test "returns message when no location on file" do
    @user.update!(zip_code: nil, supervisor_district: nil, city: nil, address_1: nil)
    result = @tool.call({})
    assert_includes result, "location"
  end

  test "returns ballot info with user location" do
    @user.update!(
      zip_code: "94110",
      supervisor_district: 8,
      city: "San Francisco"
    )

    result = @tool.call({})

    # Should return some ballot information
    assert result.present?
  end

  test "call method exists and accepts input" do
    assert_respond_to @tool, :call
  end
end
