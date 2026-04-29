require "test_helper"

class ContentBundleTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  test "bundle_type enum includes all expected types" do
    assert ContentBundle.bundle_types.key?("single")
    assert ContentBundle.bundle_types.key?("thread")
    assert ContentBundle.bundle_types.key?("quote_thread")
  end

  test "validates presence of bundle_type" do
    bundle = ContentBundle.new(root_content_source: content_sources(:garry_tweet))
    assert_not bundle.valid?
    assert_includes bundle.errors[:bundle_type], "can't be blank"
  end

  test "has_context? returns true for thread bundles" do
    bundle = ContentBundle.new(bundle_type: :thread)
    assert bundle.has_context?
  end

  test "has_context? returns true for quote_thread bundles" do
    bundle = ContentBundle.new(bundle_type: :quote_thread)
    assert bundle.has_context?
  end

  test "has_context? returns false for single bundles with one item" do
    source = content_sources(:garry_tweet)
    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: source,
      position: 0,
      role: :root
    )

    assert_not bundle.has_context?
  end

  test "has_context? returns true for single bundles with multiple items" do
    source1 = content_sources(:garry_tweet)
    source2 = content_sources(:growsf_article)
    bundle = ContentBundle.create!(
      root_content_source: source1,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: source1, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: source2, position: 1, role: :linked_article)

    assert bundle.has_context?
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Worthiness Propagation Tests
  # ─────────────────────────────────────────────────────────────────────────────

  test "propagates worthiness to all bundle items when root has worthy XPost" do
    # Create root tweet with worthy XPost
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      garrylist_worthy: nil
    )
    XPost.create!(
      tweet_id: SecureRandom.hex(8),
      content_source: root_source,
      garrylist_worthy: true,
      author_username: "testuser",
      text: "Root tweet",
      tweeted_at: Time.current
    )

    # Create linked article (not yet worthy)
    article = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false
    )

    # Create PDF (not yet worthy)
    pdf = ContentSource.create!(
      source_url: "https://example.com/doc-#{SecureRandom.hex(4)}.pdf",
      source_type: :pdf_document,
      garrylist_worthy: nil
    )

    # Create bundle - this should propagate worthiness
    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: :thread
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article, role: :linked_article, position: 1)
    ContentBundleItem.create!(content_bundle: bundle, content_source: pdf, role: :linked_article, position: 2)

    assert article.reload.garrylist_worthy?, "Article should be marked worthy"
    assert pdf.reload.garrylist_worthy?, "PDF should be marked worthy"
  end

  test "does not propagate when root has no XPost" do
    # Create root without XPost
    root_source = ContentSource.create!(
      source_url: "https://example.com/root-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: nil
    )

    # Create linked article (not worthy)
    article = ContentSource.create!(
      source_url: "https://example.com/linked-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false
    )

    # Create bundle
    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article, role: :linked_article, position: 1)

    assert_not article.reload.garrylist_worthy?, "Article should remain not worthy"
  end

  test "does not propagate when root XPost is not worthy" do
    # Create root with unworthy XPost
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      garrylist_worthy: nil
    )
    XPost.create!(
      tweet_id: SecureRandom.hex(8),
      content_source: root_source,
      garrylist_worthy: false,
      author_username: "testuser",
      text: "Not worthy",
      tweeted_at: Time.current
    )

    # Create linked article
    article = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false
    )

    # Create bundle
    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: :thread
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article, role: :linked_article, position: 1)

    assert_not article.reload.garrylist_worthy?, "Article should remain not worthy"
  end

  test "skips items already marked worthy" do
    # Create root with worthy XPost
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      garrylist_worthy: true
    )
    XPost.create!(
      tweet_id: SecureRandom.hex(8),
      content_source: root_source,
      garrylist_worthy: true,
      author_username: "testuser",
      text: "Worthy",
      tweeted_at: Time.current
    )

    # Create article that's already worthy
    article = ContentSource.create!(
      source_url: "https://example.com/already-worthy-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true
    )
    original_updated_at = article.updated_at

    # Create bundle
    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: :thread
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)

    sleep 0.01  # Ensure time difference would be detectable

    ContentBundleItem.create!(content_bundle: bundle, content_source: article, role: :linked_article, position: 1)

    # Article was already worthy, so no update should have happened
    # (It should still be worthy, but updated_at shouldn't have changed from propagation)
    assert article.reload.garrylist_worthy?, "Article should still be worthy"
  end

  test "propagates on bundle update when root becomes worthy" do
    # Create root with unworthy XPost initially
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      garrylist_worthy: nil
    )
    x_post = XPost.create!(
      tweet_id: SecureRandom.hex(8),
      content_source: root_source,
      garrylist_worthy: false,
      author_username: "testuser",
      text: "Initially not worthy",
      tweeted_at: Time.current
    )

    # Create article
    article = ContentSource.create!(
      source_url: "https://example.com/will-become-worthy-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false
    )

    # Create bundle with unworthy root
    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: :thread
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article, role: :linked_article, position: 1)

    assert_not article.reload.garrylist_worthy?, "Article should not be worthy yet"

    # Now make the root XPost worthy - this triggers XPost callback which updates ContentSource
    # Then the ContentBundle callback will fire when we touch the bundle
    x_post.update!(garrylist_worthy: true)
    bundle.touch  # Trigger after_commit on bundle

    assert article.reload.garrylist_worthy?, "Article should now be worthy after root became worthy"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # check_completeness! Tests
  # ─────────────────────────────────────────────────────────────────────────────

  test "check_completeness! marks complete when all media is processed" do
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet
    )
    ContentMedia.create!(
      content_source: root_source, media_type: :photo, position: 0,
      original_url: "https://example.com/img.jpg", processing_status: :complete
    )

    bundle = ContentBundle.create!(root_content_source: root_source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)

    result = bundle.check_completeness!
    assert result[:complete], "Bundle should be complete"
    assert_empty result[:issues]
    assert bundle.reload.completeness_bundle_complete?
  end

  test "check_completeness! marks incomplete when root media has error" do
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet
    )
    ContentMedia.create!(
      content_source: root_source, media_type: :photo, position: 0,
      original_url: "https://example.com/img.jpg",
      processing_status: :error, last_error: "HTTP 500", error_count: 1
    )

    bundle = ContentBundle.create!(root_content_source: root_source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)

    result = bundle.check_completeness!
    assert_not result[:complete], "Bundle should be incomplete"
    assert_equal 1, result[:issues].size
    assert_match(/ContentMedia.*error/, result[:issues].first)
  end

  test "check_completeness! ignores media errors on linked_article items" do
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet
    )
    ContentMedia.create!(
      content_source: root_source, media_type: :photo, position: 0,
      original_url: "https://example.com/root.jpg", processing_status: :complete
    )

    article_source = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(4)}",
      source_type: :article
    )
    # Article has errored media — should NOT block completeness
    ContentMedia.create!(
      content_source: article_source, media_type: :photo, position: 0,
      original_url: "https://example.com/article-img.jpg",
      processing_status: :error, last_error: "HTTP 404", error_count: 3
    )

    bundle = ContentBundle.create!(root_content_source: root_source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article_source, role: :linked_article, position: 1)

    result = bundle.check_completeness!
    assert result[:complete], "Bundle should be complete despite linked_article media error"
    assert_empty result[:issues]
  end

  test "check_completeness! ignores media errors on rag_discovered items" do
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet
    )
    ContentMedia.create!(
      content_source: root_source, media_type: :photo, position: 0,
      original_url: "https://example.com/root.jpg", processing_status: :complete
    )

    rag_source = ContentSource.create!(
      source_url: "https://example.com/rag-#{SecureRandom.hex(4)}",
      source_type: :article
    )
    ContentMedia.create!(
      content_source: rag_source, media_type: :photo, position: 0,
      original_url: "https://example.com/rag-img.jpg",
      processing_status: :error, last_error: "HTTP 404", error_count: 3
    )

    bundle = ContentBundle.create!(root_content_source: root_source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: rag_source, role: :rag_discovered, position: 1)

    result = bundle.check_completeness!
    assert result[:complete], "Bundle should be complete despite rag_discovered media error"
    assert_empty result[:issues]
  end

  test "check_completeness! still reports crawl errors on supplementary items" do
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet
    )

    article_source = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(4)}",
      source_type: :article,
      crawl_status: :crawl_error,
      last_error: "Connection refused"
    )

    bundle = ContentBundle.create!(root_content_source: root_source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article_source, role: :linked_article, position: 1)

    result = bundle.check_completeness!
    assert_not result[:complete], "Bundle should be incomplete due to crawl error"
    assert_match(/crawl error/, result[:issues].first)
  end

  test "check_completeness! reports pending media on root items" do
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet
    )
    ContentMedia.create!(
      content_source: root_source, media_type: :photo, position: 0,
      original_url: "https://example.com/img.jpg", processing_status: :pending
    )

    bundle = ContentBundle.create!(root_content_source: root_source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, role: :root, position: 0)

    result = bundle.check_completeness!
    assert_not result[:complete]
    assert_match(/still pending/, result[:issues].first)
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Per-newsroom merge isolation (Code B)
  # ─────────────────────────────────────────────────────────────────────────────

  test "merge_target_same_newsroom blocks cross-newsroom merge" do
    gl = Newsroom.find_by!(slug: "garrys-list")
    ra = Newsroom.find_by!(slug: "root-access")

    gl_root = ContentSource.create!(
      newsroom: gl,
      source_url: "https://x.com/gl/status/cross-merge-1",
      source_type: :tweet
    )
    ra_root = ContentSource.create!(
      newsroom: ra,
      source_url: "https://x.com/ra/status/cross-merge-2",
      source_type: :tweet
    )

    gl_bundle = ContentBundle.create!(newsroom: gl, root_content_source: gl_root, bundle_type: :single)
    ra_bundle = ContentBundle.create!(newsroom: ra, root_content_source: ra_root, bundle_type: :single)

    gl_bundle.merged_into = ra_bundle
    assert_not gl_bundle.valid?
    assert_match(/same newsroom/, gl_bundle.errors[:merged_into].join)
  end

  test "merge_candidate_same_newsroom blocks cross-newsroom flagging" do
    gl = Newsroom.find_by!(slug: "garrys-list")
    ra = Newsroom.find_by!(slug: "root-access")

    gl_root = ContentSource.create!(
      newsroom: gl,
      source_url: "https://x.com/gl/status/cross-cand-1",
      source_type: :tweet
    )
    ra_root = ContentSource.create!(
      newsroom: ra,
      source_url: "https://x.com/ra/status/cross-cand-2",
      source_type: :tweet
    )

    gl_bundle = ContentBundle.create!(newsroom: gl, root_content_source: gl_root, bundle_type: :single)
    ra_bundle = ContentBundle.create!(newsroom: ra, root_content_source: ra_root, bundle_type: :single)

    gl_bundle.merge_candidate_bundle_id = ra_bundle.id
    assert_not gl_bundle.valid?
    assert_match(/same newsroom/, gl_bundle.errors[:merge_candidate_bundle_id].join)
  end

  test "for_source returns the bundle in the same newsroom" do
    gl = Newsroom.find_by!(slug: "garrys-list")
    ra = Newsroom.find_by!(slug: "root-access")

    url = "https://x.com/dual/status/dual-newsroom-#{SecureRandom.hex(4)}"
    gl_source = ContentSource.create!(newsroom: gl, source_url: url, source_type: :tweet)
    ra_source = ContentSource.create!(newsroom: ra, source_url: url, source_type: :tweet)

    gl_bundle = ContentBundle.create!(newsroom: gl, root_content_source: gl_source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: gl_bundle, content_source: gl_source, role: :root, position: 0)

    ra_bundle = ContentBundle.create!(newsroom: ra, root_content_source: ra_source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: ra_bundle, content_source: ra_source, role: :root, position: 0)

    assert_equal gl_bundle, ContentBundle.for_source(gl_source)
    assert_equal ra_bundle, ContentBundle.for_source(ra_source)
  end
end
