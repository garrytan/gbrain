require "test_helper"

class ContentSourceJudgeTest < ActiveSupport::TestCase
  setup do
    # Clean slate for each test
    ContentChunk.delete_all
  end

  # ─────────────────────────────────────────────────────────
  # worthy_source_ids method
  # ─────────────────────────────────────────────────────────

  test "worthy_source_ids returns sources with garrylist_worthy true" do
    worthy_source = ContentSource.create!(
      source_url: "https://example.com/worthy-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true
    )

    unworthy_source = ContentSource.create!(
      source_url: "https://example.com/unworthy-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false
    )

    nil_worthy_source = ContentSource.create!(
      source_url: "https://example.com/nil-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: nil
    )

    worthy_ids = ContentSourceJudge.worthy_source_ids

    assert_includes worthy_ids, worthy_source.id
    assert_not_includes worthy_ids, unworthy_source.id
    assert_not_includes worthy_ids, nil_worthy_source.id
  end

  # ─────────────────────────────────────────────────────────
  # worthy_sources method
  # ─────────────────────────────────────────────────────────

  test "worthy_sources returns scope of worthy sources" do
    worthy_source = ContentSource.create!(
      source_url: "https://example.com/scope-worthy-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true
    )

    unworthy_source = ContentSource.create!(
      source_url: "https://example.com/scope-unworthy-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false
    )

    sources = ContentSourceJudge.worthy_sources

    assert_includes sources.pluck(:id), worthy_source.id
    assert_not_includes sources.pluck(:id), unworthy_source.id
  end

  # ─────────────────────────────────────────────────────────
  # sources_needing_chunks method
  # ─────────────────────────────────────────────────────────

  test "sources_needing_chunks returns worthy sources without chunks" do
    source = ContentSource.create!(
      source_url: "https://example.com/needs-chunks-#{SecureRandom.hex(4)}",
      source_type: :article,
      crawl_status: :crawl_complete,
      raw_content: "Content needing chunks",
      garrylist_worthy: true
    )

    needing = ContentSourceJudge.sources_needing_chunks
    assert_includes needing.pluck(:id), source.id
  end

  test "sources_needing_chunks excludes sources that already have chunks" do
    source = ContentSource.create!(
      source_url: "https://example.com/has-chunks-#{SecureRandom.hex(4)}",
      source_type: :article,
      crawl_status: :crawl_complete,
      raw_content: "Content with chunks",
      garrylist_worthy: true
    )
    source.content_chunks.create!(
      chunk_text: "Existing chunk",
      chunk_position: 0,
      embedding: [0.1] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )

    needing = ContentSourceJudge.sources_needing_chunks
    assert_not_includes needing.pluck(:id), source.id
  end

  test "sources_needing_chunks excludes blog_post sources" do
    source = ContentSource.create!(
      source_url: "https://garryslist.org/posts/blog-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      crawl_status: :crawl_complete,
      raw_content: "Blog post content",
      garrylist_worthy: true
    )

    needing = ContentSourceJudge.sources_needing_chunks
    assert_not_includes needing.pluck(:id), source.id
  end

  test "sources_needing_chunks excludes sources without raw_content" do
    source = ContentSource.create!(
      source_url: "https://example.com/no-content-#{SecureRandom.hex(4)}",
      source_type: :article,
      crawl_status: :crawl_complete,
      raw_content: nil,
      garrylist_worthy: true
    )

    needing = ContentSourceJudge.sources_needing_chunks
    assert_not_includes needing.pluck(:id), source.id
  end

  test "sources_needing_chunks includes tweets with crawl_pending that have raw_content" do
    # Tweets get raw_content directly from X API and never go through crawling,
    # so they stay crawl_pending forever. They must still be included.
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/pending-tweet-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      crawl_status: :crawl_pending,
      raw_content: "Tweet about housing policy in San Francisco",
      garrylist_worthy: true
    )

    needing = ContentSourceJudge.sources_needing_chunks
    assert_includes needing.pluck(:id), source.id
  end

  test "sources_needing_chunks excludes sources with empty raw_content" do
    source = ContentSource.create!(
      source_url: "https://example.com/empty-#{SecureRandom.hex(4)}",
      source_type: :article,
      crawl_status: :crawl_pending,
      raw_content: "",
      garrylist_worthy: true
    )

    needing = ContentSourceJudge.sources_needing_chunks
    assert_not_includes needing.pluck(:id), source.id
  end

  # ─────────────────────────────────────────────────────────
  # sources_with_orphaned_chunks method
  # ─────────────────────────────────────────────────────────

  test "sources_with_orphaned_chunks returns non-worthy sources that have chunks" do
    source = ContentSource.create!(
      source_url: "https://example.com/orphan-#{SecureRandom.hex(4)}",
      source_type: :article,
      crawl_status: :crawl_complete,
      raw_content: "Content that became unworthy",
      garrylist_worthy: false
    )
    source.content_chunks.create!(
      chunk_text: "Orphaned chunk",
      chunk_position: 0,
      embedding: [0.1] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )

    orphaned = ContentSourceJudge.sources_with_orphaned_chunks
    assert_includes orphaned.pluck(:id), source.id
  end

  test "sources_with_orphaned_chunks excludes worthy sources" do
    source = ContentSource.create!(
      source_url: "https://example.com/worthy-chunks-#{SecureRandom.hex(4)}",
      source_type: :article,
      crawl_status: :crawl_complete,
      raw_content: "Worthy content with chunks",
      garrylist_worthy: true
    )
    source.content_chunks.create!(
      chunk_text: "Valid chunk",
      chunk_position: 0,
      embedding: [0.1] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )

    orphaned = ContentSourceJudge.sources_with_orphaned_chunks
    assert_not_includes orphaned.pluck(:id), source.id
  end

  test "sources_with_orphaned_chunks excludes blog_post sources" do
    source = ContentSource.create!(
      source_url: "https://garryslist.org/posts/orphan-blog-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      crawl_status: :crawl_complete,
      raw_content: "Blog post",
      garrylist_worthy: false  # Even if false, blog posts should be excluded
    )
    source.content_chunks.create!(
      chunk_text: "Blog chunk",
      chunk_position: 0,
      embedding: [0.1] * 1536,
      token_count: 10,
      embedded_at: Time.current
    )

    orphaned = ContentSourceJudge.sources_with_orphaned_chunks
    assert_not_includes orphaned.pluck(:id), source.id
  end
end
