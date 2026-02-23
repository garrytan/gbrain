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

class NewsScanArticleTest < ActiveSupport::TestCase
  test "validates url presence" do
    article = NewsScanArticle.new(news_scan: NewsScan.create!, channel: channels(:housing))
    assert_not article.valid?
    assert_includes article.errors[:url], "can't be blank"
  end

  test "validates url uniqueness within scan" do
    scan = NewsScan.create!
    channel = channels(:housing)
    NewsScanArticle.create!(news_scan: scan, channel: channel, url: "https://example.com/1")

    dupe = NewsScanArticle.new(news_scan: scan, channel: channel, url: "https://example.com/1")
    assert_not dupe.valid?
  end

  test "url_seen_recently? checks 7-day window" do
    scan = NewsScan.create!
    channel = channels(:housing)
    NewsScanArticle.create!(news_scan: scan, channel: channel, url: "https://example.com/recent")

    assert NewsScanArticle.url_seen_recently?("https://example.com/recent")
    assert_not NewsScanArticle.url_seen_recently?("https://example.com/never-seen")
  end

  test "url_seen_recently? ignores old articles" do
    scan = NewsScan.create!
    channel = channels(:housing)
    article = NewsScanArticle.create!(news_scan: scan, channel: channel, url: "https://example.com/old")
    # Backdate to 8 days ago
    article.update_column(:created_at, 8.days.ago)

    assert_not NewsScanArticle.url_seen_recently?("https://example.com/old")
  end

  test "domain extracts host from url" do
    scan = NewsScan.create!
    article = NewsScanArticle.new(url: "https://www.sfchronicle.com/housing/article-123")
    assert_equal "sfchronicle.com", article.domain
  end
end

class NewsScanClusterTest < ActiveSupport::TestCase
  test "validates headline presence" do
    cluster = NewsScanCluster.new(news_scan: NewsScan.create!, channel: channels(:housing))
    assert_not cluster.valid?
    assert_includes cluster.errors[:headline], "can't be blank"
  end

  test "articles loads from article_ids JSONB" do
    scan = NewsScan.create!
    channel = channels(:housing)
    a1 = scan.news_scan_articles.create!(channel: channel, url: "https://example.com/1")
    a2 = scan.news_scan_articles.create!(channel: channel, url: "https://example.com/2")

    cluster = scan.news_scan_clusters.create!(
      channel: channel,
      headline: "Test",
      article_ids: [a1.id, a2.id]
    )

    assert_equal 2, cluster.articles.count
    assert_includes cluster.articles, a1
    assert_includes cluster.articles, a2
  end

  test "articles returns none for empty article_ids" do
    cluster = NewsScanCluster.new(article_ids: [])
    assert_equal 0, cluster.articles.count
  end

  test "article_urls returns URLs from articles" do
    scan = NewsScan.create!
    channel = channels(:housing)
    a1 = scan.news_scan_articles.create!(channel: channel, url: "https://example.com/1")

    cluster = scan.news_scan_clusters.create!(
      channel: channel,
      headline: "Test",
      article_ids: [a1.id]
    )

    assert_equal ["https://example.com/1"], cluster.article_urls
  end

  test "score_color returns correct colors" do
    cluster = NewsScanCluster.new(headline: "x")
    cluster.worthiness_score = 90
    assert_equal "green", cluster.score_color
    cluster.worthiness_score = 65
    assert_equal "yellow", cluster.score_color
    cluster.worthiness_score = 45
    assert_equal "dim", cluster.score_color
    cluster.worthiness_score = 30
    assert_equal "hidden", cluster.score_color
  end

  test "visible scope excludes dismissed clusters" do
    scan = NewsScan.create!
    channel = channels(:housing)
    visible = scan.news_scan_clusters.create!(channel: channel, headline: "Visible", dismissed: false)
    scan.news_scan_clusters.create!(channel: channel, headline: "Dismissed", dismissed: true)

    results = NewsScanCluster.visible
    assert_includes results, visible
    assert_equal 1, results.count
  end

  test "by_score orders descending" do
    scan = NewsScan.create!
    channel = channels(:housing)
    low = scan.news_scan_clusters.create!(channel: channel, headline: "Low", worthiness_score: 40)
    high = scan.news_scan_clusters.create!(channel: channel, headline: "High", worthiness_score: 90)

    results = NewsScanCluster.by_score.to_a
    assert_equal high, results.first
    assert_equal low, results.last
  end
end
