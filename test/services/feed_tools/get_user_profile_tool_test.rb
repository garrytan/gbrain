require "test_helper"

class FeedTools::GetUserProfileToolTest < ActiveSupport::TestCase
  test "returns nil when no user provided" do
    tool = FeedTools::GetUserProfileTool.new(user: nil)

    assert_nil tool.call({})
  end

  test "returns user profile data" do
    user = users(:verified_user)

    # Update or create political profile
    profile = user.political_profile || user.create_political_profile!
    profile.update!(
      political_origin_story: "Grew up in SF",
      political_goals: "Better housing"
    )

    # Create a memory
    user.memories.create!(
      content: "Lives in the Mission",
      memory_type: "fact",
      confidence: 90
    )

    tool = FeedTools::GetUserProfileTool.new(user: user)
    result = tool.call({})

    assert_equal user.name, result[:name]
    assert_equal "Grew up in SF", result[:political_profile][:origin_story]
    assert_includes result[:memories], "Lives in the Mission"
    assert_equal 8, result[:districts][:supervisor]
  end

  test "returns result with empty profile fields when no profile data" do
    user = users(:regular_user)
    user.political_profile&.destroy
    user.reload

    tool = FeedTools::GetUserProfileTool.new(user: user)
    result = tool.call({})

    assert_equal user.name, result[:name]
    # Profile may exist but with nil/empty values, or be nil
    assert result[:memories].empty? || result[:memories].nil?
  end
end
