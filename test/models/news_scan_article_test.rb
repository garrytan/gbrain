require "test_helper"

class NewsScanArticleTest < ActiveSupport::TestCase
  setup do
    @channel = channels(:housing)
    @scan = NewsScan.create!(status: "complete", channel: @channel)
  end

  test "requires url" do
    article = NewsScanArticle.new(news_scan: @scan, channel: @channel, url: nil)
    refute article.valid?
    assert_includes article.errors[:url], "can't be blank"
  end

  test "url must be unique within a scan" do
    NewsScanArticle.create!(news_scan: @scan, channel: @channel, url: "https://example.com/article")
    duplicate = NewsScanArticle.new(news_scan: @scan, channel: @channel, url: "https://example.com/article")
    refute duplicate.valid?
  end

  test "same url allowed in different scans" do
    other_scan = NewsScan.create!(status: "complete", channel: @channel)
    NewsScanArticle.create!(news_scan: @scan, channel: @channel, url: "https://example.com/article")
    other = NewsScanArticle.new(news_scan: other_scan, channel: @channel, url: "https://example.com/article")
    assert other.valid?
  end

  test "url_seen_recently? returns true within window" do
    NewsScanArticle.create!(news_scan: @scan, channel: @channel, url: "https://example.com/seen")
    assert NewsScanArticle.url_seen_recently?("https://example.com/seen")
  end

  test "url_seen_recently? returns false outside window" do
    article = NewsScanArticle.create!(news_scan: @scan, channel: @channel, url: "https://example.com/old")
    article.update_column(:created_at, 8.days.ago)
    refute NewsScanArticle.url_seen_recently?("https://example.com/old")
  end

  test "url_seen_recently? respects custom window" do
    article = NewsScanArticle.create!(news_scan: @scan, channel: @channel, url: "https://example.com/custom")
    article.update_column(:created_at, 2.days.ago)
    assert NewsScanArticle.url_seen_recently?("https://example.com/custom", window: 3.days)
    refute NewsScanArticle.url_seen_recently?("https://example.com/custom", window: 1.day)
  end

  test "domain extracts domain from url" do
    article = NewsScanArticle.new(url: "https://sfstandard.com/2024/housing-plan")
    assert_equal "sfstandard.com", article.domain
  end

  test "domain strips www prefix" do
    article = NewsScanArticle.new(url: "https://www.nytimes.com/article")
    assert_equal "nytimes.com", article.domain
  end

  test "domain returns url on parse error" do
    article = NewsScanArticle.new(url: "not a valid url ://")
    assert_equal "not a valid url ://", article.domain
  end

  test "for_channel scope filters by channel" do
    other_channel = channels(:public_safety)
    article_a = NewsScanArticle.create!(news_scan: @scan, channel: @channel, url: "https://example.com/a")
    article_b = NewsScanArticle.create!(news_scan: @scan, channel: other_channel, url: "https://example.com/b")

    results = NewsScanArticle.for_channel(@channel)
    assert_includes results, article_a
    refute_includes results, article_b
  end

  test "recent scope orders by created_at desc" do
    old = NewsScanArticle.create!(news_scan: @scan, channel: @channel, url: "https://example.com/old")
    old.update_column(:created_at, 1.day.ago)
    new_article = NewsScanArticle.create!(news_scan: @scan, channel: @channel, url: "https://example.com/new")

    assert_equal new_article.id, NewsScanArticle.recent.first.id
  end
end
