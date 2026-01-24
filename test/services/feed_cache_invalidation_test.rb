require "test_helper"

class FeedCacheInvalidationTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @cache_key = "feed:user:#{@user.id}:v1"

    # Use memory store for these tests
    @original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new

    # Pre-populate cache with test data
    Rails.cache.write(@cache_key, [{ type: "test", headline: "Cached item" }])
  end

  teardown do
    Rails.cache.delete(@cache_key)
    Rails.cache = @original_cache
  end

  test "UserFeedService.invalidate_cache clears user feed cache" do
    assert Rails.cache.exist?(@cache_key), "Cache should exist before invalidation"

    UserFeedService.invalidate_cache(@user)

    assert_not Rails.cache.exist?(@cache_key), "Cache should be cleared after invalidation"
  end

  test "UserFeedService.invalidate_cache handles nil user gracefully" do
    assert_nothing_raised do
      UserFeedService.invalidate_cache(nil)
    end
  end

  test "SaveMemoryTool invalidates feed cache when saving memory" do
    assert Rails.cache.exist?(@cache_key), "Cache should exist before tool call"

    tool = ChatTools::SaveMemoryTool.new(user: @user)
    tool.call({
      "memory_type" => "fact",
      "content" => "User lives in the Mission district"
    })

    assert_not Rails.cache.exist?(@cache_key), "Cache should be invalidated after saving memory"
  end

  test "UpdateProfileTool invalidates feed cache when updating profile" do
    assert Rails.cache.exist?(@cache_key), "Cache should exist before tool call"

    tool = ChatTools::UpdateProfileTool.new(user: @user)
    tool.call({
      "issue_position" => {
        "issue" => "housing",
        "stance" => "pro-building"
      }
    })

    assert_not Rails.cache.exist?(@cache_key), "Cache should be invalidated after profile update"
  end

  test "UpdateProfileTool does not invalidate cache when no updates made" do
    assert Rails.cache.exist?(@cache_key), "Cache should exist before tool call"

    tool = ChatTools::UpdateProfileTool.new(user: @user)
    # Call with empty input - no updates should be made
    tool.call({})

    assert Rails.cache.exist?(@cache_key), "Cache should still exist when no updates made"
  end
end
