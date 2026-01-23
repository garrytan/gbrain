require "test_helper"

class UserGroupMatchTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @match = user_group_matches(:growsf_match)
  end

  test "belongs to user and political_group" do
    assert_respond_to @match, :user
    assert_respond_to @match, :political_group
  end

  test "validates uniqueness of user and group" do
    duplicate = UserGroupMatch.new(
      user: @match.user,
      political_group: @match.political_group,
      match_score: 0.5
    )
    assert_not duplicate.valid?
  end

  test "validates status inclusion" do
    @match.status = "invalid"
    assert_not @match.valid?
  end

  test "by_score orders by match_score descending" do
    matches = @user.group_matches.by_score
    scores = matches.pluck(:match_score)
    assert_equal scores.sort.reverse, scores
  end

  test "suggested scope returns suggested matches" do
    suggested = UserGroupMatch.suggested
    assert suggested.all? { |m| m.status == "suggested" }
  end

  test "not_dismissed excludes dismissed matches" do
    @match.update!(status: "dismissed")
    assert_not @user.group_matches.not_dismissed.include?(@match)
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

  test "to_recommendation_hash includes group and match info" do
    hash = @match.to_recommendation_hash
    assert hash.key?(:group)
    assert hash.key?(:match_score)
    assert hash.key?(:match_reasoning)
    assert hash.key?(:status)
  end
end
