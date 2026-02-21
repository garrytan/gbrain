require "test_helper"

class UserPoliticalProfileTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @profile = user_political_profiles(:complete_profile)
  end

  test "belongs to user" do
    assert_respond_to @profile, :user
    assert_equal @user, @profile.user
  end

  test "calculates completeness score" do
    empty_profile = user_political_profiles(:empty_profile)
    assert_equal 0, empty_profile.calculate_completeness_score

    assert @profile.calculate_completeness_score > 0
  end

  test "adds issue position" do
    profile = @user.ensure_political_profile
    profile.issue_positions = []
    profile.save!

    profile.add_issue_position(
      issue: "transit",
      stance: "pro-expansion",
      reasoning: "Need better public transit"
    )

    assert_equal 1, profile.issue_positions.size
    assert_equal "transit", profile.issue_positions.first["issue"]
    assert_equal "pro-expansion", profile.issue_positions.first["stance"]
  end

  test "updates existing issue position" do
    profile = @user.ensure_political_profile
    profile.issue_positions = [{ "issue" => "housing", "stance" => "neutral", "confidence" => 50 }]
    profile.save!

    profile.add_issue_position(
      issue: "housing",
      stance: "pro-building",
      confidence: 80
    )

    assert_equal 1, profile.issue_positions.size
    assert_equal "pro-building", profile.issue_positions.first["stance"]
    assert_equal 80, profile.issue_positions.first["confidence"]
  end

  test "adds admired politician" do
    profile = @user.ensure_political_profile
    profile.admired_politicians = []
    profile.save!

    profile.add_admired_politician(
      name: "Scott Wiener",
      reasons: "Housing champion"
    )

    assert_equal 1, profile.admired_politicians.size
    assert_equal "Scott Wiener", profile.admired_politicians.first["name"]
  end

  test "adds disliked politician" do
    profile = @user.ensure_political_profile
    profile.disliked_politicians = []
    profile.save!

    profile.add_disliked_politician(
      name: "Dean Preston",
      reasons: "Blocks housing"
    )

    assert_equal 1, profile.disliked_politicians.size
    assert_equal "Dean Preston", profile.disliked_politicians.first["name"]
  end

  test "returns next question for incomplete profile" do
    empty_profile = user_political_profiles(:empty_profile)
    assert_not_nil empty_profile.next_question
  end

  test "tracks questions asked" do
    profile = @user.ensure_political_profile
    profile.questions_asked = []
    profile.save!

    profile.mark_question_asked(:political_origin_story)
    assert_includes profile.questions_asked, "political_origin_story"
  end

  test "to_context_hash returns profile data" do
    context = @profile.to_context_hash
    assert context.key?(:political_origin_story)
    assert context.key?(:issue_positions)
  end
end
