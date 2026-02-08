require "test_helper"

class RagDiscoveryMaterializationTest < ActiveSupport::TestCase
  # Test harness class that includes the concern
  class TestHarness
    include PostGenerationCore

    attr_accessor :bundle, :post, :llm, :processing_run

    def initialize(bundle:, post: nil)
      @bundle = bundle
      @post = post
      @processing_run = nil
    end
  end

  setup do
    @bundle = ContentBundle.create!(
      root_content_source: content_sources(:garry_tweet),
      bundle_type: :single,
      completeness_status: :bundle_complete
    )
    ContentBundleItem.create!(
      content_bundle: @bundle,
      content_source: content_sources(:garry_tweet),
      role: :root,
      position: 0
    )

    # Create discoverable article sources
    @article_1 = ContentSource.create!(
      source_url: "https://example.com/rag-article-1",
      source_type: :article,
      title: "RAG Article 1",
      raw_content: "Short article content"
    )
    @article_2 = ContentSource.create!(
      source_url: "https://example.com/rag-article-2",
      source_type: :article,
      title: "RAG Article 2",
      raw_content: "Another short article"
    )
    @article_3 = ContentSource.create!(
      source_url: "https://example.com/rag-article-3",
      source_type: :article,
      title: "RAG Article 3",
      raw_content: "Third article content"
    )

    @post = Post.create!(title: "Test RAG Post", author: users(:admin_user), status: :draft)
    @harness = TestHarness.new(bundle: @bundle, post: @post)
  end

  # ─────────────────────────────────────────────────────────
  # Basic materialization
  # ─────────────────────────────────────────────────────────

  test "empty discoveries is a no-op" do
    assert_no_difference "ContentBundleItem.count" do
      @harness.send(:materialize_rag_discoveries, [])
    end
  end

  test "creates rag_discovered items for new sources" do
    assert_difference "ContentBundleItem.count", 3 do
      @harness.send(:materialize_rag_discoveries, [@article_1.id, @article_2.id, @article_3.id])
    end

    items = @bundle.content_bundle_items.where(role: :rag_discovered)
    assert_equal 3, items.count
    assert_equal Set.new([@article_1.id, @article_2.id, @article_3.id]),
                 items.pluck(:content_source_id).to_set
  end

  test "skips sources already in bundle" do
    # garry_tweet is already root in the bundle
    existing_source = content_sources(:garry_tweet)

    assert_difference "ContentBundleItem.count", 1 do
      @harness.send(:materialize_rag_discoveries, [existing_source.id, @article_1.id])
    end

    items = @bundle.content_bundle_items.where(role: :rag_discovered)
    assert_equal 1, items.count
    assert_equal @article_1.id, items.first.content_source_id
  end

  test "skips current post's own blog_post source" do
    blog_source = ContentSource.create!(
      source_url: "https://garryslist.com/posts/test",
      source_type: :blog_post,
      title: "Self-referencing post",
      raw_content: "Post content",
      metadata: { "post_id" => @post.id }
    )

    assert_difference "ContentBundleItem.count", 1 do
      @harness.send(:materialize_rag_discoveries, [blog_source.id, @article_1.id])
    end

    items = @bundle.content_bundle_items.where(role: :rag_discovered)
    assert_equal 1, items.count
    assert_equal @article_1.id, items.first.content_source_id
  end

  test "includes a different post's blog_post source" do
    other_post = Post.create!(title: "Other Post", author: users(:admin_user), status: :published)
    blog_source = ContentSource.create!(
      source_url: "https://garryslist.com/posts/other",
      source_type: :blog_post,
      title: "Prior coverage post",
      raw_content: "Earlier post content",
      metadata: { "post_id" => other_post.id }
    )

    assert_difference "ContentBundleItem.count", 1 do
      @harness.send(:materialize_rag_discoveries, [blog_source.id])
    end

    items = @bundle.content_bundle_items.where(role: :rag_discovered)
    assert_equal blog_source.id, items.first.content_source_id
  end

  # ─────────────────────────────────────────────────────────
  # Trimming
  # ─────────────────────────────────────────────────────────

  test "trims to max_sources_per_bundle when too many discovered" do
    sources = (1..8).map do |i|
      ContentSource.create!(
        source_url: "https://example.com/trim-test-#{i}",
        source_type: :article,
        title: "Trim Test #{i}",
        raw_content: "Content #{i}"
      )
    end

    @harness.send(:materialize_rag_discoveries, sources.map(&:id))

    items = @bundle.content_bundle_items.where(role: :rag_discovered)
    assert_equal AppConstants.max_rag_sources_per_bundle, items.count
  end

  # ─────────────────────────────────────────────────────────
  # Reingest merge + trim
  # ─────────────────────────────────────────────────────────

  test "reingest: keeps existing rag_discovered items and adds new ones" do
    # Pre-existing rag_discovered items
    ContentBundleItem.create!(content_bundle: @bundle, content_source: @article_1, role: :rag_discovered, position: 10)
    ContentBundleItem.create!(content_bundle: @bundle, content_source: @article_2, role: :rag_discovered, position: 11)

    # New discoveries include article_1 (re-found) and article_3 (new)
    @harness.send(:materialize_rag_discoveries, [@article_1.id, @article_3.id])

    items = @bundle.content_bundle_items.where(role: :rag_discovered)
    source_ids = items.pluck(:content_source_id).to_set
    # article_1 (re-found via find_or_create_by), article_2 (existing, kept), article_3 (new)
    assert_equal Set.new([@article_1.id, @article_2.id, @article_3.id]), source_ids
  end

  test "reingest: trims stale items first when over limit" do
    max = AppConstants.max_rag_sources_per_bundle
    # Create max existing rag_discovered items
    existing_sources = (1..max).map do |i|
      src = ContentSource.create!(
        source_url: "https://example.com/existing-#{i}",
        source_type: :article,
        title: "Existing #{i}",
        raw_content: "Content #{i}"
      )
      ContentBundleItem.create!(content_bundle: @bundle, content_source: src, role: :rag_discovered, position: 10 + i)
      src
    end

    # New run discovers 3 new sources, doesn't re-find any existing
    new_sources = (1..3).map do |i|
      ContentSource.create!(
        source_url: "https://example.com/new-reingest-#{i}",
        source_type: :article,
        title: "New #{i}",
        raw_content: "New content #{i}"
      )
    end

    @harness.send(:materialize_rag_discoveries, new_sources.map(&:id))

    items = @bundle.content_bundle_items.where(role: :rag_discovered)
    assert_equal max, items.count

    # New sources should be kept (they're in current run)
    item_source_ids = items.pluck(:content_source_id).to_set
    new_sources.each do |src|
      assert_includes item_source_ids, src.id
    end
  end

  test "reingest: all re-found results in no item count change" do
    # Create existing rag_discovered items
    ContentBundleItem.create!(content_bundle: @bundle, content_source: @article_1, role: :rag_discovered, position: 10)
    ContentBundleItem.create!(content_bundle: @bundle, content_source: @article_2, role: :rag_discovered, position: 11)

    assert_no_difference "ContentBundleItem.count" do
      @harness.send(:materialize_rag_discoveries, [@article_1.id, @article_2.id])
    end
  end

  # ─────────────────────────────────────────────────────────
  # Race safety
  # ─────────────────────────────────────────────────────────

  test "handles RecordNotUnique gracefully" do
    # Pre-create the item to simulate existing item
    ContentBundleItem.create!(content_bundle: @bundle, content_source: @article_1, role: :rag_discovered, position: 10)

    # Should not raise, just use find_or_create_by
    assert_nothing_raised do
      @harness.send(:materialize_rag_discoveries, [@article_1.id, @article_2.id])
    end

    items = @bundle.content_bundle_items.where(role: :rag_discovered)
    assert_includes items.pluck(:content_source_id), @article_2.id
  end

  # ─────────────────────────────────────────────────────────
  # Cache invalidation
  # ─────────────────────────────────────────────────────────

  test "invalidates bundle context cache" do
    @bundle.update!(context_generated_at: Time.current)

    @harness.send(:materialize_rag_discoveries, [@article_1.id])

    @bundle.reload
    assert_nil @bundle.context_generated_at
  end

  test "invalidates cache on retry when all discoveries already exist" do
    # Simulate first run: items already materialized
    ContentBundleItem.create!(content_bundle: @bundle, content_source: @article_1, role: :rag_discovered, position: 10)
    ContentBundleItem.create!(content_bundle: @bundle, content_source: @article_2, role: :rag_discovered, position: 11)

    # Stale cache from first run (e.g., generated with old formatting rules)
    @bundle.update!(context_generated_at: 30.minutes.ago, formatted_context: "stale cached content")

    # Retry: same discoveries, no new items — but cache must still be invalidated
    assert_no_difference "ContentBundleItem.count" do
      @harness.send(:materialize_rag_discoveries, [@article_1.id, @article_2.id])
    end

    @bundle.reload
    assert_nil @bundle.context_generated_at, "Cache should be invalidated even when no new items are created"
  end

  # ─────────────────────────────────────────────────────────
  # Position assignment
  # ─────────────────────────────────────────────────────────

  test "assigns positions after existing items" do
    @harness.send(:materialize_rag_discoveries, [@article_1.id, @article_2.id])

    items = @bundle.content_bundle_items.where(role: :rag_discovered).order(:position)
    # Root is at position 0, so rag_discovered should start at 1+
    assert items.first.position > 0
    assert items.last.position > items.first.position
  end

  # ─────────────────────────────────────────────────────────
  # Source type coverage (tweets, PDFs, mixed)
  # ─────────────────────────────────────────────────────────

  test "materializes tweet sources" do
    tweet = ContentSource.create!(
      source_url: "https://x.com/someone/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "An important policy tweet from the past",
      metadata: { "author_username" => "someone", "tweet_id" => SecureRandom.hex(8) }
    )

    assert_difference "ContentBundleItem.count", 1 do
      @harness.send(:materialize_rag_discoveries, [tweet.id])
    end

    item = @bundle.content_bundle_items.where(role: :rag_discovered).first
    assert_equal tweet.id, item.content_source_id
    assert_equal "tweet", item.content_source.source_type
  end

  test "materializes pdf_document sources (text/summary used, media excluded by prompt builder)" do
    pdf = ContentSource.create!(
      source_url: "https://example.com/report.pdf",
      source_type: :pdf_document,
      title: "Policy Report PDF",
      raw_content: "Extracted PDF text about housing policy",
      generated_summary: "Summary of housing policy report"
    )

    assert_difference "ContentBundleItem.count", 1 do
      @harness.send(:materialize_rag_discoveries, [pdf.id])
    end

    item = @bundle.content_bundle_items.where(role: :rag_discovered).first
    assert_equal "pdf_document", item.content_source.source_type
  end

  test "materializes youtube_video sources" do
    youtube = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=abc123",
      source_type: :youtube_video,
      title: "Policy Discussion Video",
      raw_content: "Transcript of the video discussion about housing",
      metadata: { "video_id" => "abc123" }
    )

    assert_difference "ContentBundleItem.count", 1 do
      @harness.send(:materialize_rag_discoveries, [youtube.id])
    end

    item = @bundle.content_bundle_items.where(role: :rag_discovered).first
    assert_equal "youtube_video", item.content_source.source_type
  end

  test "materializes mixed source types together" do
    tweet = ContentSource.create!(
      source_url: "https://x.com/someone/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Related tweet found via RAG",
      metadata: { "author_username" => "someone", "tweet_id" => SecureRandom.hex(8) }
    )
    pdf = ContentSource.create!(
      source_url: "https://example.com/study.pdf",
      source_type: :pdf_document,
      title: "Research Study",
      raw_content: "Study findings"
    )

    assert_difference "ContentBundleItem.count", 3 do
      @harness.send(:materialize_rag_discoveries, [tweet.id, @article_1.id, pdf.id])
    end

    items = @bundle.content_bundle_items.where(role: :rag_discovered)
    types = items.map { |i| i.content_source.source_type }.sort
    assert_equal %w[article pdf_document tweet], types
  end

  # ─────────────────────────────────────────────────────────
  # Source filtering (token budget protection)
  # ─────────────────────────────────────────────────────────

  test "materializes sources with many media items (media excluded by prompt builder)" do
    heavy_source = ContentSource.create!(
      source_url: "https://example.com/media-heavy-article",
      source_type: :article,
      title: "Article with tons of images",
      raw_content: "Content"
    )
    25.times do |i|
      ContentMedia.create!(
        content_source: heavy_source, media_type: :photo, position: i,
        original_url: "https://example.com/img-#{i}.jpg", processing_status: :complete
      )
    end

    # Source IS materialized (text/summary is valuable), but its media
    # will be excluded by PostPromptBuilder and ContentBundleFormatter
    assert_difference "ContentBundleItem.count", 1 do
      @harness.send(:materialize_rag_discoveries, [heavy_source.id])
    end
  end

  test "skips nonexistent source IDs gracefully" do
    fake_id = 999_999_999
    # Only article_1 should be created (fake_id filtered out)
    assert_difference "ContentBundleItem.count", 1 do
      @harness.send(:materialize_rag_discoveries, [fake_id, @article_1.id])
    end

    items = @bundle.content_bundle_items.where(role: :rag_discovered)
    assert_equal 1, items.count
    assert_equal @article_1.id, items.first.content_source_id
  end
end
