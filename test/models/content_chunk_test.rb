require "test_helper"

class ContentChunkTest < ActiveSupport::TestCase
  # Helper: build a 1536-dim embedding with value in first dim, rest zeros
  def make_embedding(first_dim_value, second_dim_value = 0.0)
    emb = [0.0] * 1536
    emb[0] = first_dim_value
    emb[1] = second_dim_value
    emb
  end

  setup do
    # Query embedding: points in [1, 0, 0, ...] direction
    @query_embedding = make_embedding(1.0)
    EmbeddingService.stubs(:embed).returns(@query_embedding)
  end

  teardown do
    ContentChunk.where("chunk_text LIKE ?", "chunk-test-%").delete_all
    ContentSource.where("source_url LIKE ?", "https://example.com/chunk-test-%").delete_all
  end

  # ─────────────────────────────────────────────────────────
  # Basic search
  # ─────────────────────────────────────────────────────────

  test "search returns results" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Test content"
    )
    # Close embedding — cosine distance ≈ 0
    source.content_chunks.create!(
      chunk_text: "chunk-test-close",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    results = ContentChunk.search("test query", limit: 5)

    assert results.any?, "Should return at least one result"
    assert_equal "chunk-test-close", results.first.chunk_text
  end

  test "search respects limit" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Test content"
    )

    # Create 3 chunks from different sources (to avoid dedup)
    3.times do |i|
      s = ContentSource.create!(
        source_url: "https://example.com/chunk-test-limit-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        garrylist_worthy: true,
        raw_content: "Content #{i}"
      )
      s.content_chunks.create!(
        chunk_text: "chunk-test-limit-#{i}",
        chunk_position: 0,
        embedding: make_embedding(0.9 + i * 0.01),
        token_count: 10,
        embedded_at: Time.current
      )
    end

    results = ContentChunk.search("test query", limit: 2)

    assert results.length <= 2, "Should return at most 2 results"
  end

  # ─────────────────────────────────────────────────────────
  # Distance threshold filtering
  # ─────────────────────────────────────────────────────────

  test "search filters by distance threshold" do
    close_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-close-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Close content"
    )
    # Close embedding: cosine distance ≈ 0 from query [1, 0, ...]
    close_source.content_chunks.create!(
      chunk_text: "chunk-test-close-threshold",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    far_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-far-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Far content"
    )
    # Far embedding: cosine distance = 2.0 from query (opposite direction)
    far_source.content_chunks.create!(
      chunk_text: "chunk-test-far-threshold",
      chunk_position: 0,
      embedding: make_embedding(-1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    results = ContentChunk.search("test query", limit: 10)

    texts = results.map(&:chunk_text)
    assert_includes texts, "chunk-test-close-threshold", "Close chunk should be included"
    assert_not_includes texts, "chunk-test-far-threshold", "Far chunk (distance 2.0 > threshold 1.0) should be excluded"
  end

  test "search returns empty when all exceed threshold" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-allfar-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "All far content"
    )
    # Opposite direction from query — cosine distance = 2.0
    source.content_chunks.create!(
      chunk_text: "chunk-test-too-far",
      chunk_position: 0,
      embedding: make_embedding(-1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    results = ContentChunk.search("test query", limit: 10)
    far_results = results.select { |r| r.chunk_text == "chunk-test-too-far" }

    assert_empty far_results, "Should not return chunks beyond threshold"
  end

  # ─────────────────────────────────────────────────────────
  # Source deduplication
  # ─────────────────────────────────────────────────────────

  test "search deduplicates by source" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-dedup-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Dedup content"
    )
    # 3 chunks from same source, all close to query
    3.times do |i|
      source.content_chunks.create!(
        chunk_text: "chunk-test-dedup-#{i}",
        chunk_position: i,
        embedding: make_embedding(0.95 + i * 0.01, 0.01 * i),
        token_count: 10,
        embedded_at: Time.current
      )
    end

    results = ContentChunk.search("test query", limit: 10)
    from_this_source = results.select { |r| r.content_source_id == source.id }

    assert_equal 1, from_this_source.length, "Should keep only one chunk per source (closest)"
  end

  # ─────────────────────────────────────────────────────────
  # Blog post filtering
  # ─────────────────────────────────────────────────────────

  # ─────────────────────────────────────────────────────────
  # source_scope: filtering
  # ─────────────────────────────────────────────────────────

  test "search with source_scope restricts to matching sources" do
    article_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-scope-article-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Article content"
    )
    article_source.content_chunks.create!(
      chunk_text: "chunk-test-scope-article",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    tweet_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-scope-tweet-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      garrylist_worthy: true,
      raw_content: "Tweet content"
    )
    tweet_source.content_chunks.create!(
      chunk_text: "chunk-test-scope-tweet",
      chunk_position: 0,
      embedding: make_embedding(0.99),
      token_count: 10,
      embedded_at: Time.current
    )

    # Scope to articles only
    scope = ContentSource.where(source_type: "article")
    results = ContentChunk.search("test query", limit: 10, source_scope: scope)
    texts = results.map(&:chunk_text)

    assert_includes texts, "chunk-test-scope-article"
    assert_not_includes texts, "chunk-test-scope-tweet"
  end

  test "search with empty source_scope returns empty" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-empty-scope-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Content"
    )
    source.content_chunks.create!(
      chunk_text: "chunk-test-empty-scope",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    results = ContentChunk.search("test query", limit: 10, source_scope: ContentSource.none)
    assert_empty results
  end

  # ─────────────────────────────────────────────────────────
  # embedding: param
  # ─────────────────────────────────────────────────────────

  test "search with embedding skips EmbeddingService" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-emb-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Embedding test content"
    )
    source.content_chunks.create!(
      chunk_text: "chunk-test-embedding-param",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    # Unstub to prove it doesn't get called
    EmbeddingService.unstub(:embed)
    EmbeddingService.expects(:embed).never

    results = ContentChunk.search(embedding: make_embedding(1.0), limit: 5)
    assert results.any?
    assert_equal "chunk-test-embedding-param", results.first.chunk_text
  end

  test "search without query or embedding returns none when embed returns nil" do
    EmbeddingService.unstub(:embed)
    EmbeddingService.stubs(:embed).with(nil).returns(nil)

    results = ContentChunk.search(limit: 5)
    assert_empty results
  end

  # ─────────────────────────────────────────────────────────
  # Blog post filtering
  # ─────────────────────────────────────────────────────────

  # ─────────────────────────────────────────────────────────
  # exclude_source_ids: filtering
  # ─────────────────────────────────────────────────────────

  test "search excludes chunks from exclude_source_ids" do
    included_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-include-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Included content"
    )
    included_source.content_chunks.create!(
      chunk_text: "chunk-test-included",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    excluded_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-exclude-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Excluded content"
    )
    excluded_source.content_chunks.create!(
      chunk_text: "chunk-test-excluded",
      chunk_position: 0,
      embedding: make_embedding(0.99),
      token_count: 10,
      embedded_at: Time.current
    )

    # With exclusion: only included source returned
    results = ContentChunk.search("test query", limit: 10, exclude_source_ids: [excluded_source.id])
    texts = results.map(&:chunk_text)

    assert_includes texts, "chunk-test-included"
    assert_not_includes texts, "chunk-test-excluded", "Excluded source's chunks should not appear"

    # Without exclusion: both returned
    results_all = ContentChunk.search("test query", limit: 10)
    texts_all = results_all.map(&:chunk_text)

    assert_includes texts_all, "chunk-test-included"
    assert_includes texts_all, "chunk-test-excluded"
  end

  test "search excludes blog post source via exclude_source_ids" do
    post = Post.create!(
      title: "Published blog post #{SecureRandom.hex(4)}",
      status: :published,
      published_at: 1.day.ago,
      author: users(:admin_user)
    )

    blog_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-self-blog-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      garrylist_worthy: true,
      raw_content: "Our own blog post content about housing",
      metadata: { "post_id" => post.id }
    )
    blog_source.content_chunks.create!(
      chunk_text: "chunk-test-self-blog",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    # Without exclusion: published blog post IS returned
    results = ContentChunk.search("test query", limit: 10)
    texts = results.map(&:chunk_text)
    assert_includes texts, "chunk-test-self-blog", "Published blog post should appear without exclusion"

    # With exclusion: blog post is filtered out
    results_excluded = ContentChunk.search("test query", limit: 10, exclude_source_ids: [blog_source.id])
    texts_excluded = results_excluded.map(&:chunk_text)
    assert_not_includes texts_excluded, "chunk-test-self-blog", "Blog post should be excluded when its source ID is in exclude_source_ids"
  end

  test "search filters non-published blog posts" do
    post = Post.create!(
      title: "Draft blog post #{SecureRandom.hex(4)}",
      status: :draft,
      author: users(:admin_user)
    )

    blog_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-blog-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      garrylist_worthy: true,
      raw_content: "Blog content",
      metadata: { "post_id" => post.id }
    )
    blog_source.content_chunks.create!(
      chunk_text: "chunk-test-draft-blog",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    results = ContentChunk.search("test query", limit: 10)
    texts = results.map(&:chunk_text)

    assert_not_includes texts, "chunk-test-draft-blog", "Draft blog post chunks should be excluded"
  end
end
