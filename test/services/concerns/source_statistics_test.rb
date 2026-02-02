# frozen_string_literal: true

require "test_helper"

class SourceStatisticsTest < ActiveSupport::TestCase
  # Test class that includes the concern
  class TestService
    include SourceStatistics
  end

  def setup
    @service = TestService.new
    @bundle = content_bundles(:thread_bundle)
  end

  test "calculates source stats for single bundle" do
    stats = @service.calculate_source_stats_for_bundle(@bundle)

    assert stats.is_a?(Hash)
    assert stats.key?(:total_words)
    assert stats.key?(:has_article)
    assert stats.key?(:article_words)
    assert stats.key?(:thread_length)
  end

  test "counts total words from all sources" do
    # Create a bundle with known content
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/stats_test_001",
      source_type: "tweet",
      raw_content: "This is a test tweet with exactly ten words total"
    )

    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: "single"
    )

    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: source,
      role: "root",
      position: 0
    )

    stats = @service.calculate_source_stats_for_bundle(bundle)

    assert_equal 10, stats[:total_words]
    assert_equal 1, stats[:thread_length]
    assert_equal false, stats[:has_article]
    assert_equal 0, stats[:article_words]
  end

  test "calculates stats for multiple bundles" do
    # Create two bundles
    source1 = ContentSource.create!(
      source_url: "https://x.com/test/status/stats_test_002",
      source_type: "tweet",
      raw_content: "Five words in this tweet"
    )

    source2 = ContentSource.create!(
      source_url: "https://x.com/test/status/stats_test_003",
      source_type: "tweet",
      raw_content: "Another five words here too"
    )

    bundle1 = ContentBundle.create!(
      root_content_source: source1,
      bundle_type: "single"
    )
    ContentBundleItem.create!(
      content_bundle: bundle1,
      content_source: source1,
      role: "root",
      position: 0
    )

    bundle2 = ContentBundle.create!(
      root_content_source: source2,
      bundle_type: "single"
    )
    ContentBundleItem.create!(
      content_bundle: bundle2,
      content_source: source2,
      role: "root",
      position: 0
    )

    stats = @service.calculate_source_stats_for_bundles([bundle1, bundle2])

    # Should sum across both bundles
    assert_equal 10, stats[:total_words]
    assert_equal 2, stats[:thread_length]
  end

  test "includes article words when linked articles exist" do
    # Create a tweet with a linked article
    tweet = ContentSource.create!(
      source_url: "https://x.com/test/status/stats_test_004",
      source_type: "tweet",
      raw_content: "Check out this article"
    )

    article = ContentSource.create!(
      source_url: "https://example.com/article-for-stats-test",
      source_type: "article",
      raw_content: "This is article content with exactly eight words total",
      clean_content: "This is clean article content"
    )

    # Link them via TweetLink
    TweetLink.create!(
      tweet: tweet,
      linked_content: article,
      x_account: x_accounts(:garrytan)
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: "single"
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: tweet,
      role: "root",
      position: 0
    )

    stats = @service.calculate_source_stats_for_bundle(bundle)

    assert stats[:has_article]
    assert stats[:article_words] > 0
    # Total should include both tweet and article
    assert stats[:total_words] > stats[:thread_length]
  end

  test "prefers clean_content for article word count" do
    article = ContentSource.create!(
      source_url: "https://example.com/article-for-stats-test-2",
      source_type: "article",
      raw_content: "This is raw content with advertising and junk navigation menus",
      clean_content: "This is clean content"
    )

    tweet = ContentSource.create!(
      source_url: "https://x.com/test/status/stats_test_005",
      source_type: "tweet",
      raw_content: "Tweet"
    )

    TweetLink.create!(
      tweet: tweet,
      linked_content: article,
      x_account: x_accounts(:garrytan)
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: "single"
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: tweet,
      role: "root",
      position: 0
    )

    stats = @service.calculate_source_stats_for_bundle(bundle)

    # Should use clean_content (4 words) not raw_content (10+ words)
    assert_equal 4, stats[:article_words]
  end
end
