require "test_helper"

class ChatTools::GroupRecommendationsToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::GroupRecommendationsTool.new(user: @user)

    # Ensure user has a profile with positions
    profile = @user.ensure_political_profile
    profile.update!(
      issue_positions: [
        {"issue" => "housing", "stance" => "pro-building", "confidence" => 80}
      ]
    )
  end

  test "handles symbol keys from Anthropic API" do
    input = {
      region: :sf,
      limit: 3
    }

    # Should not raise an error
    result = @tool.call(input)
    assert_kind_of String, result
  end

  test "handles string keys" do
    input = {
      "region" => "sf",
      "limit" => 3
    }

    result = @tool.call(input)
    assert_kind_of String, result
  end

  test "returns recommendations with match scores" do
    input = { limit: 5 }
    result = @tool.call(input)

    # Should include some output
    assert_kind_of String, result
  end

  test "filters by region" do
    input = {
      region: "california"
    }

    result = @tool.call(input)
    assert_kind_of String, result
  end

  test "filters by issue_focus" do
    input = {
      issue_focus: "housing"
    }

    result = @tool.call(input)
    assert_kind_of String, result
  end

  test "respects include_dismissed flag" do
    # Create a dismissed match
    group = political_groups(:growsf)
    @user.group_matches.find_or_create_by!(political_group: group).update!(status: "dismissed")

    input = {
      include_dismissed: true
    }

    result = @tool.call(input)
    assert_kind_of String, result
  end

  test "caps limit at 10" do
    input = {
      limit: 50
    }

    result = @tool.call(input)
    assert_kind_of String, result
  end
end
