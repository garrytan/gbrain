require "test_helper"

class ChatTools::UpdateProfileToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @tool = ChatTools::UpdateProfileTool.new(user: @user)
  end

  # THE BUG WE CAUGHT: Nested objects also need key normalization
  test "handles symbol keys from Anthropic API" do
    input = {
      disliked_politician: {
        name: "Daniel Lurie",
        reasons: "User expressed skepticism"
      }
    }

    result = @tool.call(input)

    assert_includes result, "Noted concerns about Daniel Lurie"
    profile = @user.political_profile.reload
    assert profile.disliked_politicians.any? { |p| p["name"] == "Daniel Lurie" }
  end

  test "handles nested symbol keys in issue_position" do
    input = {
      issue_position: {
        issue: :housing,
        stance: "pro-building",
        reasoning: "Supply helps affordability"
      }
    }

    result = @tool.call(input)

    assert_includes result, "Recorded position on housing"
    profile = @user.political_profile.reload
    assert profile.issue_positions.any? { |p| p["issue"] == "housing" }
  end

  test "handles string keys" do
    input = {
      "admired_politician" => {
        "name" => "Scott Wiener",
        "reasons" => "Housing champion"
      }
    }

    result = @tool.call(input)

    assert_includes result, "Noted admiration for Scott Wiener"
  end

  test "updates narrative field" do
    input = {
      field: "political_origin_story",
      value: "Got interested after seeing SF's decline"
    }

    result = @tool.call(input)

    assert_includes result, "Updated political origin story"
    assert_equal "Got interested after seeing SF's decline",
      @user.political_profile.reload.political_origin_story
  end

  test "updates multiple fields in one call" do
    input = {
      field: "political_goals",
      value: "Help elect pragmatic candidates",
      issue_position: {
        issue: "public_safety",
        stance: "pro-enforcement"
      }
    }

    result = @tool.call(input)

    assert_includes result, "political goals"
    assert_includes result, "public_safety"
  end

  test "creates profile if not exists" do
    # Use a user without a profile fixture
    new_user = User.create!(
      email_address: "newuser_#{SecureRandom.hex(4)}@example.com",
      password: "password123",
      verification_status: "unverified"
    )
    tool = ChatTools::UpdateProfileTool.new(user: new_user)

    assert_nil new_user.political_profile

    input = {
      field: "political_origin_story",
      value: "Test story"
    }

    tool.call(input)

    assert_not_nil new_user.reload.political_profile
  end

  test "updates completeness score after changes" do
    input = {
      field: "political_origin_story",
      value: "My story"
    }

    @tool.call(input)

    profile = @user.political_profile.reload
    assert profile.completeness_score > 0
  end

  test "handles admired_politician with confidence" do
    input = {
      admired_politician: {
        name: "London Breed",
        reasons: "Gets things done",
        confidence: 85
      }
    }

    @tool.call(input)

    profile = @user.political_profile.reload
    politician = profile.admired_politicians.find { |p| p["name"] == "London Breed" }
    assert_equal 85, politician["confidence"]
  end
end
