require "test_helper"

class UserOrganizationMatchTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @match = user_organization_matches(:growsf_match)
  end

  test "belongs to user and organization" do
    assert_respond_to @match, :user
    assert_respond_to @match, :organization
  end

  test "validates uniqueness of user and organization" do
    duplicate = UserOrganizationMatch.new(
      user: @match.user,
      organization: @match.organization,
      match_score: 0.5
    )
    assert_not duplicate.valid?
  end

  test "validates status inclusion" do
    @match.status = "invalid"
    assert_not @match.valid?
  end

  test "by_score orders by match_score descending" do
    matches = @user.organization_matches.by_score
    scores = matches.pluck(:match_score)
    assert_equal scores.sort.reverse, scores
  end

  test "suggested scope returns suggested matches" do
    suggested = UserOrganizationMatch.suggested
    assert suggested.all? { |m| m.status == "suggested" }
  end

  test "not_dismissed excludes dismissed matches" do
    @match.update!(status: "dismissed")
    assert_not @user.organization_matches.not_dismissed.include?(@match)
  end

  test "mark_interested updates status" do
    @match.mark_interested!
    assert_equal "interested", @match.status
  end

  test "mark_dismissed updates status" do
    @match.mark_dismissed!
    assert_equal "dismissed", @match.status
  end

  test "mark_joined updates status" do
    @match.mark_joined!
    assert_equal "joined", @match.status
  end

  test "to_recommendation_hash includes organization and match info" do
    hash = @match.to_recommendation_hash
    assert hash.key?(:organization)
    assert hash.key?(:match_score)
    assert hash.key?(:match_reasoning)
    assert hash.key?(:status)
  end
end
