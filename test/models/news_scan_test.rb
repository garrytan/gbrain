require "test_helper"

class NewsScanTest < ActiveSupport::TestCase
  test "creates with default status pending" do
    scan = NewsScan.create!
    assert_equal "pending", scan.status
  end

  test "validates status inclusion" do
    scan = NewsScan.new(status: "invalid")
    assert_not scan.valid?
    assert_includes scan.errors[:status], "is not included in the list"
  end

  test "searching! transitions from pending" do
    scan = NewsScan.create!
    scan.searching!
    assert_equal "searching", scan.status
    assert_not_nil scan.started_at
  end

  test "clustering! transitions and records search completion" do
    scan = NewsScan.create!(status: "searching", started_at: 1.minute.ago)
    scan.clustering!
    assert_equal "clustering", scan.status
    assert_not_nil scan.search_completed_at
  end

  test "complete! sets final stats" do
    scan = NewsScan.create!(status: "clustering", started_at: 1.minute.ago)
    channel = channels(:housing)

    # Create articles and clusters to verify counts
    article = scan.news_scan_articles.create!(channel: channel, url: "https://example.com/1")
    scan.news_scan_clusters.create!(
      channel: channel,
      headline: "Test Cluster",
      article_ids: [article.id],
      worthiness_score: 80
    )
    scan.news_scan_clusters.create!(
      channel: channel,
      headline: "Dismissed Cluster",
      article_ids: [],
      worthiness_score: 30,
      dismissed: true
    )

    scan.complete!

    assert_equal "complete", scan.status
    assert_not_nil scan.completed_at
    assert_not_nil scan.cluster_completed_at
    assert_not_nil scan.duration_ms
    assert_equal 1, scan.article_count
    assert_equal 1, scan.cluster_count  # only non-dismissed
  end

  test "failed! records error" do
    scan = NewsScan.create!(status: "searching", started_at: 1.minute.ago)
    scan.failed!("Exa API down")
    assert_equal "failed", scan.status
    assert_equal "Exa API down", scan.error_message
    assert_not_nil scan.completed_at
    assert_not_nil scan.duration_ms
  end

  test "append_error concatenates messages" do
    scan = NewsScan.create!
    scan.append_error("Channel A failed")
    assert_equal "Channel A failed", scan.error_message

    scan.append_error("Channel B failed")
    assert_equal "Channel A failed; Channel B failed", scan.error_message
  end

  # ═══════════════════════════════════════════════════════════════
  # Scoping and staleness
  # ═══════════════════════════════════════════════════════════════

  test "active scope returns in-progress scans created within 15 minutes" do
    fresh = NewsScan.create!(status: "searching", started_at: Time.current)
    assert_includes NewsScan.active, fresh
  end

  test "active scope excludes stale scans" do
    stale = NewsScan.create!(status: "searching", started_at: 20.minutes.ago)
    stale.update_column(:created_at, 20.minutes.ago)
    assert_not_includes NewsScan.active, stale
  end

  test "active scope excludes complete/failed scans" do
    complete = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current)
    failed = NewsScan.create!(status: "failed", started_at: 1.minute.ago, completed_at: Time.current)
    assert_not_includes NewsScan.active, complete
    assert_not_includes NewsScan.active, failed
  end

  test "for_channel scope filters by channel_id" do
    housing = channels(:housing)
    safety = channels(:public_safety)
    scan_housing = NewsScan.create!(channel: housing)
    scan_safety = NewsScan.create!(channel: safety)
    scan_cron = NewsScan.create!  # no channel (cron scan)

    results = NewsScan.for_channel(housing)
    assert_includes results, scan_housing
    assert_not_includes results, scan_safety
    assert_not_includes results, scan_cron
  end

  test "stale? returns true for old in-progress scans" do
    scan = NewsScan.create!(status: "searching", started_at: 20.minutes.ago)
    scan.update_column(:created_at, 20.minutes.ago)
    assert scan.stale?
  end

  test "stale? returns false for recent in-progress scans" do
    scan = NewsScan.create!(status: "searching", started_at: Time.current)
    assert_not scan.stale?
  end

  test "stale? returns false for completed scans" do
    scan = NewsScan.create!(status: "complete", started_at: 20.minutes.ago, completed_at: Time.current)
    scan.update_column(:created_at, 20.minutes.ago)
    assert_not scan.stale?
  end
end

# NewsScanArticleTest and NewsScanClusterTest moved to dedicated test files
# with comprehensive coverage:
#   test/models/news_scan_article_test.rb
#   test/models/news_scan_cluster_test.rb
