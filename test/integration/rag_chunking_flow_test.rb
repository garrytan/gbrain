require "test_helper"

class RagChunkingFlowTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  # ─────────────────────────────────────────────────────────
  # Full Flow: XPost → ContentSource → Chunks
  # ─────────────────────────────────────────────────────────

  test "full flow: XPost classified worthy → ContentSource chunked" do
    # Create tweet ContentSource without worthiness
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      crawl_status: :crawl_complete,
      raw_content: "Political content about housing policy in SF " * 50
    )

    # Create XPost (not yet classified)
    x_post = XPost.create!(
      tweet_id: SecureRandom.hex(8),
      content_source: source,
      author_username: "testuser",
      text: "Political content",
      tweeted_at: Time.current,
      garrylist_worthy: nil
    )

    assert_not source.garrylist_worthy?, "Source should not be worthy yet"
    assert source.content_chunks.empty?, "Should have no chunks initially"

    # Mark as worthy (simulates classifier)
    x_post.update!(garrylist_worthy: true)

    # Run enqueued jobs
    perform_enqueued_jobs

    # Verify chunks created
    source.reload
    assert source.garrylist_worthy?, "Source should be marked worthy"
    assert source.content_chunks.any?, "Should have chunks after job"
    assert source.last_embedded_at.present?, "Should have embedded timestamp"
  end

  test "full flow: article in bundle gets chunks when root becomes worthy" do
    # Create root tweet
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/root-#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Tweet linking to article"
    )
    root_xpost = XPost.create!(
      tweet_id: "root-#{SecureRandom.hex(8)}",
      content_source: root_source,
      author_username: "testuser",
      text: "Check this article",
      tweeted_at: Time.current,
      garrylist_worthy: nil  # Not yet classified
    )

    # Create linked article
    article = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(4)}",
      source_type: :article,
      crawl_status: :crawl_complete,
      raw_content: "Article about housing policy and zoning reform in California " * 50
    )

    # Create bundle with items
    bundle = ContentBundle.create!(root_content_source: root_source, bundle_type: :thread)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article, role: :linked_article, position: 1)

    assert_not article.reload.garrylist_worthy?, "Article should not be worthy yet"

    # Mark root as worthy
    root_xpost.update!(garrylist_worthy: true)

    # Run jobs
    perform_enqueued_jobs

    # Both should be chunked
    assert root_source.reload.garrylist_worthy?, "Root should be worthy"
    assert article.reload.garrylist_worthy?, "Article should inherit worthiness"
    assert article.content_chunks.any?, "Article should have chunks"
  end

  test "full flow: chunks removed when XPost becomes unworthy" do
    # Setup worthy source with chunks
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/unworthy-#{SecureRandom.hex(8)}",
      source_type: :tweet,
      crawl_status: :crawl_complete,
      raw_content: "Content that will become unworthy " * 50,
      garrylist_worthy: true
    )
    source.content_chunks.create!(
      chunk_text: "Test chunk",
      chunk_position: 0,
      embedding: [0.1] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )
    source.update!(last_embedded_at: Time.current)

    x_post = XPost.create!(
      tweet_id: "unworthy-#{SecureRandom.hex(8)}",
      content_source: source,
      author_username: "testuser",
      text: "Content",
      tweeted_at: Time.current,
      garrylist_worthy: true
    )

    assert source.content_chunks.any?, "Should have chunks initially"

    # Mark as unworthy
    x_post.update!(garrylist_worthy: false)

    # Run jobs
    perform_enqueued_jobs

    source.reload
    assert_not source.garrylist_worthy?, "Source should be marked unworthy"
    assert source.content_chunks.empty?, "Should have no chunks after becoming unworthy"
    assert_nil source.last_embedded_at, "Should clear embedded timestamp"
  end

  # ─────────────────────────────────────────────────────────
  # Bundle Item Addition Flow
  # ─────────────────────────────────────────────────────────

  test "bundle item inherits worthiness when added to bundle with worthy root" do
    # Create worthy root
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/worthy-root-#{SecureRandom.hex(8)}",
      source_type: :tweet,
      garrylist_worthy: true
    )
    XPost.create!(
      tweet_id: "worthy-root-#{SecureRandom.hex(8)}",
      content_source: root_source,
      author_username: "testuser",
      text: "Worthy root",
      tweeted_at: Time.current,
      garrylist_worthy: true
    )

    # Create bundle with root
    bundle = ContentBundle.create!(root_content_source: root_source, bundle_type: :thread)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)

    # Create article (not yet worthy)
    article = ContentSource.create!(
      source_url: "https://example.com/new-article-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false
    )

    assert_not article.garrylist_worthy?, "Article should not be worthy before adding to bundle"

    # Add to bundle - should inherit worthiness
    ContentBundleItem.create!(content_bundle: bundle, content_source: article, role: :linked_article, position: 1)

    assert article.reload.garrylist_worthy?, "Article should be worthy after adding to worthy bundle"
  end

  # ─────────────────────────────────────────────────────────
  # Edge Cases
  # ─────────────────────────────────────────────────────────

  test "blog posts are not affected by ChunkContentJob" do
    source = ContentSource.create!(
      source_url: "https://garryslist.org/posts/blog-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      garrylist_worthy: true,
      raw_content: "Blog post content " * 50
    )

    ChunkContentJob.perform_now("ContentSource", source.id)

    # Blog posts should not be chunked by this job (BlogPostRagService handles them)
    assert source.content_chunks.empty?, "Blog posts should not be chunked by ChunkContentJob"
  end

  test "rapid worthiness toggle does not cause issues" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/toggle-#{SecureRandom.hex(8)}",
      source_type: :tweet,
      crawl_status: :crawl_complete,
      raw_content: "Content for toggle test " * 50
    )
    x_post = XPost.create!(
      tweet_id: "toggle-#{SecureRandom.hex(8)}",
      content_source: source,
      author_username: "testuser",
      text: "Toggle test",
      tweeted_at: Time.current,
      garrylist_worthy: nil
    )

    # Toggle rapidly
    x_post.update!(garrylist_worthy: true)
    x_post.update!(garrylist_worthy: false)
    x_post.update!(garrylist_worthy: true)

    perform_enqueued_jobs

    # Final state should be worthy with chunks
    source.reload
    assert source.garrylist_worthy?, "Should be worthy after final toggle"
    # Note: chunks may or may not exist depending on job ordering,
    # but there should be no errors
  end
end
