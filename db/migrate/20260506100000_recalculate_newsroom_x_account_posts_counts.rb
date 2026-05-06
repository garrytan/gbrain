class RecalculateNewsroomXAccountPostsCounts < ActiveRecord::Migration[8.1]
  # The `Post.from_x_account` scope used to join through the brittle
  # `x_posts.content_source_id` FK, which gets out of sync when duplicate
  # `content_sources` rows exist for the same tweet (the bundle root and
  # the XPost FK can land on different duplicates). The scope was rewritten
  # to match via `content_sources.metadata->>'tweet_id'`. Existing counter
  # caches are stale until each row is recalculated.
  def up
    NewsroomXAccount.find_each(&:recalculate_posts_count!)
  end

  def down
    # No-op. Recalculation is idempotent — leaving the corrected counters
    # in place is safe.
  end
end
