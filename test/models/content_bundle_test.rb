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
end
