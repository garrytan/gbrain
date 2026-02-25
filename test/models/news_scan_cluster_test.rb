require "test_helper"

class NewsScanClusterTest < ActiveSupport::TestCase
  setup do
    @channel = channels(:housing)
    @scan = NewsScan.create!(status: "complete", channel: @channel)
  end

  test "requires headline" do
    cluster = NewsScanCluster.new(news_scan: @scan, channel: @channel, headline: nil)
    refute cluster.valid?
    assert_includes cluster.errors[:headline], "can't be blank"
  end

  test "articles loads from article_ids" do
    article = NewsScanArticle.create!(news_scan: @scan, channel: @channel, url: "https://example.com/test")
    cluster = NewsScanCluster.create!(news_scan: @scan, channel: @channel, headline: "Test Cluster", article_ids: [article.id])

    assert_equal [article], cluster.articles.to_a
  end

  test "articles returns none when article_ids is blank" do
    cluster = NewsScanCluster.create!(news_scan: @scan, channel: @channel, headline: "Empty", article_ids: [])
    assert_empty cluster.articles
  end

  test "articles returns none when article_ids is nil" do
    cluster = NewsScanCluster.create!(news_scan: @scan, channel: @channel, headline: "Nil")
    assert_empty cluster.articles
  end

  test "article_urls plucks urls from articles" do
    article = NewsScanArticle.create!(news_scan: @scan, channel: @channel, url: "https://example.com/url-test")
    cluster = NewsScanCluster.create!(news_scan: @scan, channel: @channel, headline: "URLs", article_ids: [article.id])

    assert_equal ["https://example.com/url-test"], cluster.article_urls
  end

  test "score_color returns green for 80-100" do
    cluster = NewsScanCluster.new(worthiness_score: 85)
    assert_equal "green", cluster.score_color
  end

  test "score_color returns green for 100" do
    cluster = NewsScanCluster.new(worthiness_score: 100)
    assert_equal "green", cluster.score_color
  end

  test "score_color returns yellow for 50-79" do
    cluster = NewsScanCluster.new(worthiness_score: 65)
    assert_equal "yellow", cluster.score_color
  end

  test "score_color returns dim for 40-49" do
    cluster = NewsScanCluster.new(worthiness_score: 45)
    assert_equal "dim", cluster.score_color
  end

  test "score_color returns hidden below 40" do
    cluster = NewsScanCluster.new(worthiness_score: 30)
    assert_equal "hidden", cluster.score_color
  end

  test "score_color returns hidden for nil" do
    cluster = NewsScanCluster.new(worthiness_score: nil)
    assert_equal "hidden", cluster.score_color
  end

  test "visible scope excludes dismissed clusters" do
    visible = NewsScanCluster.create!(news_scan: @scan, channel: @channel, headline: "Visible", dismissed: false)
    dismissed = NewsScanCluster.create!(news_scan: @scan, channel: @channel, headline: "Dismissed", dismissed: true)

    results = NewsScanCluster.visible
    assert_includes results, visible
    refute_includes results, dismissed
  end

  test "by_score scope orders by worthiness_score desc" do
    low = NewsScanCluster.create!(news_scan: @scan, channel: @channel, headline: "Low", worthiness_score: 30)
    high = NewsScanCluster.create!(news_scan: @scan, channel: @channel, headline: "High", worthiness_score: 90)

    ordered = NewsScanCluster.by_score
    assert ordered.index(high) < ordered.index(low)
  end

  test "for_channel scope filters by channel" do
    other_channel = channels(:public_safety)
    cluster_a = NewsScanCluster.create!(news_scan: @scan, channel: @channel, headline: "A")
    cluster_b = NewsScanCluster.create!(news_scan: @scan, channel: other_channel, headline: "B")

    results = NewsScanCluster.for_channel(@channel)
    assert_includes results, cluster_a
    refute_includes results, cluster_b
  end
end
