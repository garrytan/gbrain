require "test_helper"

class ContentBundleFormatterTest < ActiveSupport::TestCase
  setup do
    @garry_tweet = content_sources(:garry_tweet)
  end

  test "formats root tweet with author and engagement" do
    bundle = ContentBundle.create!(
      root_content_source: @garry_tweet,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: @garry_tweet,
      position: 0,
      role: :root
    )

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format

    assert_includes output, "Tweet by @garrytan"
    assert_includes output, @garry_tweet.raw_content
  end

  test "formats thread with numbered positions" do
    conv_id = "conv456"

    tweet1 = ContentSource.create!(
      source_url: "https://x.com/author/status/3001",
      source_type: :tweet,
      title: "Thread tweet 1",
      raw_content: "First in the thread",
      conversation_id: conv_id,
      thread_position: 1,
      published_at: 2.hours.ago,
      metadata: {
        tweet_id: "3001",
        author_username: "author",
        public_metrics: { "like_count" => 100, "retweet_count" => 20 }
      }
    )

    tweet2 = ContentSource.create!(
      source_url: "https://x.com/author/status/3002",
      source_type: :tweet,
      title: "Thread tweet 2",
      raw_content: "Second in the thread",
      conversation_id: conv_id,
      thread_position: 2,
      published_at: 1.hour.ago,
      metadata: { tweet_id: "3002", author_username: "author" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet1,
      bundle_type: :thread
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: tweet1, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: tweet2, position: 1, role: :thread_item)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format

    assert_includes output, "Tweet by @author"
    assert_includes output, "First in the thread"
  end

  test "formats linked articles with summaries" do
    article = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(8)}",
      source_type: :blog_post,
      title: "Important Article",
      raw_content: "This is the article content that explains something important about policy."
    )

    bundle = ContentBundle.create!(
      root_content_source: @garry_tweet,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article, position: 1, role: :linked_article)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format

    assert_includes output, "Linked Content"
    assert_includes output, "Important Article"
  end
end
