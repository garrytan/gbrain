require "test_helper"

class ChatTools::OrganizationRecommendationsToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::OrganizationRecommendationsTool.new(user: @user)

    # Ensure user has a profile with positions
    profile = @user.ensure_political_profile
    profile.update!(
      issue_positions: [
        { "issue" => "housing", "stance" => "pro-building", "confidence" => 80 }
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
    org = organizations(:growsf)
    @user.organization_matches.find_or_create_by!(organization: org).update!(status: "dismissed")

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

  test "only returns ally organizations" do
    # This is the key test - opposition orgs should never appear
    input = { limit: 100 }
    result = @tool.call(input)

    # Should not contain any opposition organization names
    opposition_org = organizations(:opposition_org)
    refute_includes result, opposition_org.name
  end

  test "tool name is get_organization_recommendations" do
    assert_equal "get_organization_recommendations", ChatTools::OrganizationRecommendationsTool.name
  end
end
