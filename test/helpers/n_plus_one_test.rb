require "test_helper"
require_relative "../support/query_counter"

# N+1 query detection tests for post rendering pipeline
# These tests create posts with multiple embeds and verify that
# ContentSource/ContentMedia lookups are batched, not per-embed.
class NPlusOneTest < ActionView::TestCase
  include ApplicationHelper

  setup do
    @admin = users(:admin_user)
    @uniq = rand(100000..999999)

    # Create root content source for the bundle
    root_source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/n1test/status/#{@uniq}9000000",
      title: "Root tweet",
      raw_content: "Root tweet content",
      metadata: { "tweet_id" => "#{@uniq}9000000", "author_name" => "Test User", "author_username" => "n1test" }
    )

    # Create a bundle with multiple tweet ContentSources
    bundle = ContentBundle.create!(bundle_type: "thread", root_content_source: root_source)

    @tweet_sources = 5.times.map do |i|
      tweet_id = "#{@uniq}0#{i}"
      cs = ContentSource.create!(
        source_type: :tweet,
        source_url: "https://x.com/n1test/status/#{tweet_id}",
        title: "Test tweet #{i}",
        raw_content: "This is test tweet content #{i}",
        metadata: { "tweet_id" => tweet_id, "author_name" => "Test User", "author_username" => "n1test" }
      )
      ContentBundleItem.create!(content_bundle: bundle, content_source: cs, role: :root, position: i)
      cs
    end

    # Create article ContentSources for excerpt embeds
    @article_sources = 3.times.map do |i|
      cs = ContentSource.create!(
        source_type: :article,
        source_url: "https://example.com/n1-article-#{@uniq}#{i}",
        title: "Test Article #{i}",
        author: "Author #{i}",
        raw_content: "Article content #{i}"
      )
      ContentBundleItem.create!(content_bundle: bundle, content_source: cs, role: :linked_article, position: i)
      cs
    end

    # Create ContentMedia records for media embeds
    @media_records = 4.times.map do |i|
      ContentMedia.create!(
        content_source: @tweet_sources.first,
        media_type: :photo,
        original_url: "https://pbs.twimg.com/media/n1test#{@uniq}#{i}.jpg",
        s3_key: "media/test_n1_#{@uniq}#{i}.jpg",
        processing_status: :complete
      )
    end

    # Build post body with multiple embeds of each type
    tweet_embeds = @tweet_sources.map { |cs| "{{tweet:#{cs.source_url}}}" }.join("\n\n")
    media_embeds = @media_records.map { |m| "{{media:#{m.id}}}" }.join("\n\n")
    excerpt_embeds = @article_sources.each_with_index.map { |_cs, i| "{{excerpt:#{i + 1}|Quote from article #{i}}}" }.join("\n\n")

    body_text = "# Test\n\n#{tweet_embeds}\n\n#{media_embeds}\n\n#{excerpt_embeds}"

    post = Post.create!(
      title: "N+1 Test Post",
      status: "published",
      visibility: "public",
      author: @admin,
      content_bundle: bundle,
      structured_content: { "body" => body_text }
    )

    # Reload from DB to match controller behavior (fresh associations, no stale caches)
    @post = Post.find(post.id)
    @bundle_id = bundle.id
  end

  # Simulate controller preloading (PostsController#show)
  def preload_post_associations!
    ActiveRecord::Associations::Preloader.new(
      records: [@post],
      associations: [
        { featured_content_media: :content_source },
        { content_bundle: { content_bundle_items: :content_source } },
        { associated_bundles: { content_bundle_items: :content_source } }
      ]
    ).call
  end

  # ─────────────────────────────────────────────────────────
  # Tweet embed N+1: ContentSource lookups should be batched
  # ─────────────────────────────────────────────────────────

  test "tweet embeds do not cause N+1 ContentSource queries" do
    preload_post_associations!

    content_source_queries = QueryCounter.count_matching(/FROM\s+"?content_sources"?/i) do
      markdown_with_embeds(@post.body, post: @post)
    end

    # With batch preloading: 1 query for all tweet ContentSources (the batch IN query)
    # Without: 5 individual queries (one per tweet)
    assert content_source_queries <= 2,
      "Expected at most 2 ContentSource queries (batch load), got #{content_source_queries}. N+1 detected!"
  end

  # ─────────────────────────────────────────────────────────
  # Media embed N+1: ContentMedia lookups should be batched
  # ─────────────────────────────────────────────────────────

  test "media embeds do not cause N+1 ContentMedia queries" do
    content_media_queries = QueryCounter.count_matching(/FROM\s+"?content_media"?/i) do
      markdown_with_embeds(@post.body, post: @post)
    end

    # With batch preloading: 1 query for all media (the batch IN query)
    # Without: 4 individual queries (one per media embed)
    assert content_media_queries <= 2,
      "Expected at most 2 ContentMedia queries (batch load), got #{content_media_queries}. N+1 detected!"
  end

  # ─────────────────────────────────────────────────────────
  # Bundle association N+1: should be preloaded by controller
  # ─────────────────────────────────────────────────────────

  test "bundle content_bundle_items are preloaded and not re-queried" do
    preload_post_associations!

    bundle_item_queries = QueryCounter.count_matching(/FROM\s+"?content_bundle_items"?/i) do
      markdown_with_embeds(@post.body, post: @post)
    end

    # With preloading + in-memory filtering: 0 queries
    # Without: 1+ per bundle per excerpt
    assert bundle_item_queries == 0,
      "Expected 0 content_bundle_items queries (preloaded + filtered in memory), got #{bundle_item_queries}. N+1 detected!"
  end

  # ─────────────────────────────────────────────────────────
  # Full render: total query count stays bounded
  # ─────────────────────────────────────────────────────────

  test "full post render with all embed types has bounded query count" do
    preload_post_associations!

    # Count only application table queries (exclude framework/schema queries)
    app_tables = %w[content_sources content_media content_bundle_items content_bundles x_posts posts]
    app_query_count = 0
    callback = ->(_name, _start, _finish, _id, payload) {
      table = payload[:sql][/FROM\s+"?(\w+)"?/i, 1]
      app_query_count += 1 if app_tables.include?(table)
    }
    ActiveSupport::Notifications.subscribed(callback, "sql.active_record") do
      markdown_with_embeds(@post.body, post: @post)
    end

    # With all optimizations: ~3 queries (tweet batch + media batch + media content_source includes)
    # Without: 12+ queries (5 tweets + 4 media + 3 excerpts individually)
    assert app_query_count <= 5,
      "Expected at most 5 app-table queries for render with 12 embeds, got #{app_query_count}. Likely N+1!"
  end

  # ─────────────────────────────────────────────────────────
  # Scaling: doubling embeds should NOT double queries
  # ─────────────────────────────────────────────────────────

  test "query count does not scale linearly with number of tweet embeds" do
    # Create extra tweet sources (double to 10 total)
    bundle = ContentBundle.find(@bundle_id)
    extra_sources = 5.times.map do |i|
      tweet_id = "#{@uniq}1#{i}"
      cs = ContentSource.create!(
        source_type: :tweet,
        source_url: "https://x.com/n1other/status/#{tweet_id}",
        title: "Extra tweet #{i}",
        raw_content: "Extra tweet content #{i}",
        metadata: { "tweet_id" => tweet_id, "author_name" => "Other User", "author_username" => "n1other" }
      )
      ContentBundleItem.create!(content_bundle: bundle, content_source: cs, role: :thread_item, position: 10 + i)
      cs
    end

    all_sources = @tweet_sources + extra_sources
    big_body = all_sources.map { |cs| "{{tweet:#{cs.source_url}}}" }.join("\n\n")
    @post.update!(structured_content: { "body" => big_body })

    # Reload fresh from DB
    @post = Post.find(@post.id)
    preload_post_associations!

    queries_10_tweets = QueryCounter.count_matching(/FROM\s+"?content_sources"?/i) do
      markdown_with_embeds(@post.body, post: @post)
    end

    # Batch query means 10 tweets should still be ~1 query, not 10
    assert queries_10_tweets <= 2,
      "Expected at most 2 ContentSource queries for 10 tweets (batched), got #{queries_10_tweets}. Linear scaling detected!"
  end
end
