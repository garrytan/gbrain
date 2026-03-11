require "test_helper"

class BlockListScanJobTest < ActiveSupport::TestCase
  setup do
    # Remove fixture match to avoid conflicts
    BlockListMatch.delete_all
    @original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
  end

  teardown do
    Rails.cache = @original_cache
  end

  test "creates matches for users that match blocked accounts" do
    user = users(:regular_user)
    ba = blocked_accounts(:hydrated_account)

    BlockListMatcher.stubs(:check_user).returns([])
    BlockListMatcher.stubs(:check_user).with(user).returns([
      BlockListMatcher::Match.new(blocked_account: ba, confidence: "high", match_type: "x_handle")
    ])

    BlockListScanJob.perform_now

    match = BlockListMatch.find_by(user: user, blocked_account: ba)
    assert_not_nil match
    assert_equal "high", match.confidence
    assert_equal "x_handle", match.match_type
  end

  test "removes stale matches" do
    old_match = BlockListMatch.create!(
      user: users(:regular_user),
      blocked_account: blocked_accounts(:hydrated_account),
      confidence: "high",
      match_type: "x_handle",
      scanned_at: 1.week.ago
    )

    BlockListMatcher.stubs(:check_user).returns([])

    BlockListScanJob.perform_now

    assert_nil BlockListMatch.find_by(id: old_match.id)
  end

  test "is idempotent - updates existing matches" do
    user = users(:regular_user)
    ba = blocked_accounts(:hydrated_account)

    existing = BlockListMatch.create!(
      user: user,
      blocked_account: ba,
      confidence: "medium",
      match_type: "name",
      scanned_at: 1.day.ago
    )

    BlockListMatcher.stubs(:check_user).returns([])
    BlockListMatcher.stubs(:check_user).with(user).returns([
      BlockListMatcher::Match.new(blocked_account: ba, confidence: "high", match_type: "x_handle")
    ])

    BlockListScanJob.perform_now

    existing.reload
    assert_equal "high", existing.confidence
    assert_equal "x_handle", existing.match_type
  end

  test "check_user error does not abort job, stale non-errored matches still cleaned" do
    user_a = users(:regular_user)
    user_b = users(:admin_user)
    ba = blocked_accounts(:hydrated_account)

    # user_b has a stale match — should be cleaned because user_b scanned OK
    stale = BlockListMatch.create!(
      user: user_b, blocked_account: ba,
      confidence: "medium", match_type: "name", scanned_at: 1.week.ago
    )

    # user_a raises, user_b returns no matches, all others return []
    BlockListMatcher.stubs(:check_user).returns([])
    BlockListMatcher.stubs(:check_user).with(user_a).raises(StandardError, "boom")

    BlockListScanJob.perform_now

    # user_b's stale match cleaned (user_b didn't error)
    assert_nil BlockListMatch.find_by(id: stale.id)
  end

  test "writes pipeline progress and marks complete" do
    BlockListMatcher.stubs(:check_user).returns([])

    # Set up pipeline as if earlier stages ran
    Rails.cache.write(BlocklistSyncJob::PIPELINE_CACHE_KEY, {
      stage: "classifying", started_at: 5.minutes.ago
    }, expires_in: 2.hours)

    BlockListScanJob.perform_now

    pipeline = Rails.cache.read(BlocklistSyncJob::PIPELINE_CACHE_KEY)
    assert_equal "complete", pipeline[:stage]
    assert_not_nil pipeline[:completed_at]
    assert pipeline[:scanned] >= 0
    assert_not_nil pipeline[:started_at] # preserved from earlier stages
  end

  test "errored user's existing matches are preserved during stale cleanup" do
    user_a = users(:regular_user)
    ba = blocked_accounts(:hydrated_account)

    # user_a has a valid match from a prior scan
    preserved = BlockListMatch.create!(
      user: user_a, blocked_account: ba,
      confidence: "high", match_type: "x_handle", scanned_at: 1.day.ago
    )

    # user_a errors this run — match should NOT be deleted
    BlockListMatcher.stubs(:check_user).returns([])
    BlockListMatcher.stubs(:check_user).with(user_a).raises(StandardError, "boom")

    BlockListScanJob.perform_now

    assert_not_nil BlockListMatch.find_by(id: preserved.id), "Errored user's match should be preserved"
  end
end
