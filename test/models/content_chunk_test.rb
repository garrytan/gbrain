require "test_helper"

class ContentChunkTest < ActiveSupport::TestCase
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

  # ─────────────────────────────────────────────────────────
  # Hybrid search
  # ─────────────────────────────────────────────────────────

  test "hybrid_search returns results from both vector and keyword matches" do
    # Source found ONLY via keyword (far embedding filtered by vector threshold, but title matches)
    keyword_only_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-kw-only-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing policy reform in California",
      garrylist_worthy: true,
      raw_content: "Keyword content"
    )
    keyword_only_source.content_chunks.create!(
      chunk_text: "chunk-test-keyword-only",
      chunk_position: 0,
      embedding: make_embedding(0.3, 0.9),
      token_count: 10,
      embedded_at: Time.current
    )

    # Source found ONLY via vector (close embedding, but title won't match "housing")
    vector_only_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-vec-only-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Unrelated topic about technology",
      garrylist_worthy: true,
      raw_content: "Vector content"
    )
    vector_only_source.content_chunks.create!(
      chunk_text: "chunk-test-vector-only",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    results = ContentChunk.hybrid_search("housing", limit: 10)
    texts = results.map(&:chunk_text)

    assert_includes texts, "chunk-test-keyword-only", "Keyword-matched source should appear"
    assert_includes texts, "chunk-test-vector-only", "Vector-matched source should appear"
  end

  test "hybrid_search deduplicates sources appearing in both lists" do
    # Source with title matching keyword AND close embedding → appears in both lists
    both_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-both-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing policy reform",
      garrylist_worthy: true,
      raw_content: "Both content"
    )
    both_source.content_chunks.create!(
      chunk_text: "chunk-test-both-match",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    results = ContentChunk.hybrid_search("housing", limit: 10)

    # Should appear exactly once (not duplicated from both lists)
    matching = results.select { |r| r.content_source_id == both_source.id }
    assert_equal 1, matching.length, "Same source should appear only once after RRF merge"
  end

  test "hybrid_search returns keyword-only results when embedding fails" do
    EmbeddingService.unstub(:embed)
    EmbeddingService.stubs(:embed).returns(nil)

    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-kw-fallback-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing policy reform",
      garrylist_worthy: true,
      raw_content: "Keyword fallback content"
    )
    source.content_chunks.create!(
      chunk_text: "chunk-test-kw-fallback",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    results = ContentChunk.hybrid_search("housing", limit: 10)
    texts = results.map(&:chunk_text)

    assert_includes texts, "chunk-test-kw-fallback", "Should still find via keyword when embedding fails"
  end

  test "hybrid_search returns vector-only results when keyword search empty" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-vec-fallback-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Unrelated title that will not match",
      garrylist_worthy: true,
      raw_content: "Vector fallback content"
    )
    source.content_chunks.create!(
      chunk_text: "chunk-test-vec-fallback",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    # Search term that won't match any title in tsvector
    results = ContentChunk.hybrid_search("zyxwvutnonexistent", limit: 10)
    texts = results.map(&:chunk_text)

    assert_includes texts, "chunk-test-vec-fallback", "Should find via vector when keyword returns nothing"
  end

  test "hybrid_search returns empty when both searches return nothing" do
    EmbeddingService.unstub(:embed)
    EmbeddingService.stubs(:embed).returns(nil)

    results = ContentChunk.hybrid_search("zyxwvutnonexistent", limit: 10)
    assert_empty results
  end

  test "hybrid_search with user applies interest boost" do
    user = users(:verified_user)

    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-interest-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing policy",
      garrylist_worthy: true,
      raw_content: "Content"
    )
    source.content_chunks.create!(
      chunk_text: "chunk-test-interest-boosted",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    ContentRelevanceService.expects(:derive_user_interests).with(user).returns(["housing policy"])
    EmbeddingService.unstub(:embed_batch)
    EmbeddingService.expects(:embed_batch).with(["housing policy"]).returns([make_embedding(1.0)])

    with_caching do
      results = ContentChunk.hybrid_search("housing", limit: 10, user: user)
      assert results.any?, "Should return results with user interest boost"
    end
  end

  test "hybrid_search with user without preferences returns results without boost" do
    user = users(:verified_user)

    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-noprefs-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing policy",
      garrylist_worthy: true,
      raw_content: "Content"
    )
    source.content_chunks.create!(
      chunk_text: "chunk-test-no-prefs",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    ContentRelevanceService.stubs(:derive_user_interests).returns([])
    EmbeddingService.unstub(:embed_batch)
    EmbeddingService.expects(:embed_batch).never

    with_caching do
      results = ContentChunk.hybrid_search("housing", limit: 10, user: user)
      assert results.any?, "Should still return results even with no user interests"
    end
  end

  test "hybrid_search respects source_scope filter" do
    article_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-hscope-art-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing article content",
      garrylist_worthy: true,
      raw_content: "Article content"
    )
    article_source.content_chunks.create!(
      chunk_text: "chunk-test-hscope-article",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    tweet_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-hscope-tw-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Housing tweet content",
      garrylist_worthy: true,
      raw_content: "Tweet content"
    )
    tweet_source.content_chunks.create!(
      chunk_text: "chunk-test-hscope-tweet",
      chunk_position: 0,
      embedding: make_embedding(0.99),
      token_count: 10,
      embedded_at: Time.current
    )

    scope = ContentSource.where(source_type: "article")
    results = ContentChunk.hybrid_search("housing", limit: 10, source_scope: scope)
    texts = results.map(&:chunk_text)

    assert_includes texts, "chunk-test-hscope-article"
    assert_not_includes texts, "chunk-test-hscope-tweet"
  end

  test "hybrid_search respects exclude_source_ids" do
    included_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-hincl-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing included content",
      garrylist_worthy: true,
      raw_content: "Included content"
    )
    included_source.content_chunks.create!(
      chunk_text: "chunk-test-hybrid-included",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    excluded_source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-hexcl-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing excluded content",
      garrylist_worthy: true,
      raw_content: "Excluded content"
    )
    excluded_source.content_chunks.create!(
      chunk_text: "chunk-test-hybrid-excluded",
      chunk_position: 0,
      embedding: make_embedding(0.99),
      token_count: 10,
      embedded_at: Time.current
    )

    results = ContentChunk.hybrid_search("housing", limit: 10, exclude_source_ids: [excluded_source.id])
    texts = results.map(&:chunk_text)

    assert_includes texts, "chunk-test-hybrid-included"
    assert_not_includes texts, "chunk-test-hybrid-excluded"
  end

  test "hybrid_search caches interest embeddings across calls" do
    user = users(:verified_user)

    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-cache-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing policy",
      garrylist_worthy: true,
      raw_content: "Content"
    )
    source.content_chunks.create!(
      chunk_text: "chunk-test-cached",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    ContentRelevanceService.stubs(:derive_user_interests).returns(["housing policy"])
    EmbeddingService.unstub(:embed_batch)
    EmbeddingService.expects(:embed_batch).once.returns([make_embedding(1.0)])

    with_caching do
      ContentChunk.hybrid_search("housing", limit: 5, user: user)
      ContentChunk.hybrid_search("housing", limit: 5, user: user)
    end
  end

  # ─────────────────────────────────────────────────────────
  # cosine_dedup
  # ─────────────────────────────────────────────────────────

  test "cosine_dedup removes near-duplicate chunks" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-dedup-cos-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Content"
    )

    # Create chunks with identical embeddings (cosine similarity = 1.0)
    chunk1 = source.content_chunks.create!(
      chunk_text: "chunk-test-dedup-original",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )
    chunk2 = source.content_chunks.create!(
      chunk_text: "chunk-test-dedup-duplicate",
      chunk_position: 1,
      embedding: make_embedding(1.0),  # Identical embedding
      token_count: 10,
      embedded_at: Time.current
    )

    result = ContentChunk.cosine_dedup([chunk1, chunk2])

    assert_equal 1, result.length, "Should keep only one of two identical chunks"
    assert_equal chunk1, result.first, "Should keep the first chunk"
  end

  test "cosine_dedup keeps different chunks" do
    source1 = ContentSource.create!(
      source_url: "https://example.com/chunk-test-dedup-diff1-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Content"
    )
    source2 = ContentSource.create!(
      source_url: "https://example.com/chunk-test-dedup-diff2-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      garrylist_worthy: true,
      raw_content: "Content"
    )

    chunk1 = source1.content_chunks.create!(
      chunk_text: "chunk-test-different-1",
      chunk_position: 0,
      embedding: make_embedding(1.0, 0.0),
      token_count: 10,
      embedded_at: Time.current
    )
    chunk2 = source2.content_chunks.create!(
      chunk_text: "chunk-test-different-2",
      chunk_position: 0,
      embedding: make_embedding(0.0, 1.0),  # Orthogonal embedding
      token_count: 10,
      embedded_at: Time.current
    )

    result = ContentChunk.cosine_dedup([chunk1, chunk2])

    assert_equal 2, result.length, "Should keep both different chunks"
  end

  test "cosine_dedup handles single chunk" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-dedup-single-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Content"
    )
    chunk = source.content_chunks.create!(
      chunk_text: "chunk-test-single",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    result = ContentChunk.cosine_dedup([chunk])
    assert_equal [chunk], result
  end

  # ─────────────────────────────────────────────────────────
  # enforce_type_diversity
  # ─────────────────────────────────────────────────────────

  test "enforce_type_diversity limits single type to 60%" do
    chunks = []

    # Create 10 chunks: 8 articles, 2 tweets
    8.times do |i|
      s = ContentSource.create!(
        source_url: "https://example.com/chunk-test-div-art-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        garrylist_worthy: true,
        raw_content: "Article #{i}"
      )
      chunks << s.content_chunks.create!(
        chunk_text: "chunk-test-diversity-article-#{i}",
        chunk_position: 0,
        embedding: make_embedding(0.9 + i * 0.01),
        token_count: 10,
        embedded_at: Time.current
      )
    end

    2.times do |i|
      s = ContentSource.create!(
        source_url: "https://example.com/chunk-test-div-tw-#{i}-#{SecureRandom.hex(4)}",
        source_type: :tweet,
        garrylist_worthy: true,
        raw_content: "Tweet #{i}"
      )
      chunks << s.content_chunks.create!(
        chunk_text: "chunk-test-diversity-tweet-#{i}",
        chunk_position: 0,
        embedding: make_embedding(0.8 + i * 0.01),
        token_count: 10,
        embedded_at: Time.current
      )
    end

    result = ContentChunk.enforce_type_diversity(chunks)
    article_count = result.count { |c| c.content_source.source_type == "article" }

    max_allowed = (chunks.size * 0.6).ceil
    assert article_count <= max_allowed,
      "Articles (#{article_count}) should not exceed 60% cap (#{max_allowed})"
  end

  test "enforce_type_diversity preserves order" do
    s1 = ContentSource.create!(
      source_url: "https://example.com/chunk-test-div-order-1-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Content"
    )
    s2 = ContentSource.create!(
      source_url: "https://example.com/chunk-test-div-order-2-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      garrylist_worthy: true,
      raw_content: "Content"
    )

    chunk1 = s1.content_chunks.create!(chunk_text: "chunk-test-div-first", chunk_position: 0,
      embedding: make_embedding(1.0), token_count: 10, embedded_at: Time.current)
    chunk2 = s2.content_chunks.create!(chunk_text: "chunk-test-div-second", chunk_position: 0,
      embedding: make_embedding(0.9), token_count: 10, embedded_at: Time.current)

    result = ContentChunk.enforce_type_diversity([chunk1, chunk2])

    assert_equal chunk1, result.first
    assert_equal chunk2, result.second
  end

  test "enforce_type_diversity handles small input" do
    s = ContentSource.create!(
      source_url: "https://example.com/chunk-test-div-small-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Content"
    )
    chunk = s.content_chunks.create!(chunk_text: "chunk-test-div-only-one", chunk_position: 0,
      embedding: make_embedding(1.0), token_count: 10, embedded_at: Time.current)

    result = ContentChunk.enforce_type_diversity([chunk])
    assert_equal [chunk], result
  end

  # ─────────────────────────────────────────────────────────
  # expanded_hybrid_search
  # ─────────────────────────────────────────────────────────

  test "expanded_hybrid_search calls QueryExpansionService" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-expand-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing policy",
      garrylist_worthy: true,
      raw_content: "Content"
    )
    source.content_chunks.create!(
      chunk_text: "chunk-test-expanded",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    # Verify QueryExpansionService is called
    QueryExpansionService.expects(:expand).with("housing").returns(["housing"])
    EmbeddingService.unstub(:embed_batch)
    EmbeddingService.stubs(:embed_batch).returns([make_embedding(1.0)])

    results = ContentChunk.expanded_hybrid_search("housing", limit: 5)
    assert results.any?, "Should return results"
  end

  test "expanded_hybrid_search returns results from multiple queries" do
    # Create two sources: one matches "housing", one matches "transit"
    s1 = ContentSource.create!(
      source_url: "https://example.com/chunk-test-multi-q1-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing policy reform",
      garrylist_worthy: true,
      raw_content: "Housing content"
    )
    s1.content_chunks.create!(
      chunk_text: "chunk-test-multi-housing",
      chunk_position: 0,
      embedding: make_embedding(1.0, 0.0),
      token_count: 10,
      embedded_at: Time.current
    )

    s2 = ContentSource.create!(
      source_url: "https://example.com/chunk-test-multi-q2-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Transit policy reform",
      garrylist_worthy: true,
      raw_content: "Transit content"
    )
    s2.content_chunks.create!(
      chunk_text: "chunk-test-multi-transit",
      chunk_position: 0,
      embedding: make_embedding(0.0, 1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    # Expansion returns two queries with different embeddings
    QueryExpansionService.stubs(:expand).returns(["housing policy", "transit policy"])
    EmbeddingService.unstub(:embed_batch)
    EmbeddingService.stubs(:embed_batch).with(["housing policy", "transit policy"])
      .returns([make_embedding(1.0, 0.0), make_embedding(0.0, 1.0)])

    results = ContentChunk.expanded_hybrid_search("housing policy", limit: 10)
    texts = results.map(&:chunk_text)

    assert_includes texts, "chunk-test-multi-housing"
    assert_includes texts, "chunk-test-multi-transit"
  end

  test "expanded_hybrid_search falls back gracefully on expansion failure" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunk-test-fallback-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Housing policy",
      garrylist_worthy: true,
      raw_content: "Content"
    )
    source.content_chunks.create!(
      chunk_text: "chunk-test-fallback-expand",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    # Expansion fails but returns [query] as fallback
    QueryExpansionService.stubs(:expand).returns(["housing"])
    EmbeddingService.unstub(:embed_batch)
    EmbeddingService.stubs(:embed_batch).returns([make_embedding(1.0)])

    results = ContentChunk.expanded_hybrid_search("housing", limit: 5)
    assert results.any?, "Should still return results on expansion fallback"
  end

  # ─────────────────────────────────────────────────────────
  # dedup_by_publication
  # ─────────────────────────────────────────────────────────

  test "dedup_by_publication caps results per publication" do
    pub = Publication.create!(
      name: "Test Pub #{SecureRandom.hex(4)}",
      slug: "test-pub-#{SecureRandom.hex(4)}",
      root_url: "https://example.com/test-pub",
      source_type: "news",
      outlet_mode: "news"
    )

    chunks = 3.times.map do |i|
      s = ContentSource.create!(
        source_url: "https://example.com/chunk-test-pub-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        garrylist_worthy: true,
        raw_content: "Content #{i}",
        publication: pub
      )
      s.content_chunks.create!(
        chunk_text: "chunk-test-pub-#{i}",
        chunk_position: 0,
        embedding: make_embedding(0.9 + i * 0.01),
        token_count: 10,
        embedded_at: Time.current
      )
    end

    result = ContentChunk.dedup_by_publication(chunks)
    assert_equal 2, result.length, "Should cap at MAX_PER_PUBLICATION (2)"
  end

  test "dedup_by_publication passes through chunks without publication" do
    chunks = 3.times.map do |i|
      s = ContentSource.create!(
        source_url: "https://example.com/chunk-test-nopub-#{i}-#{SecureRandom.hex(4)}",
        source_type: :tweet,
        garrylist_worthy: true,
        raw_content: "Content #{i}"
      )
      s.content_chunks.create!(
        chunk_text: "chunk-test-nopub-#{i}",
        chunk_position: 0,
        embedding: make_embedding(0.9 + i * 0.01),
        token_count: 10,
        embedded_at: Time.current
      )
    end

    result = ContentChunk.dedup_by_publication(chunks)
    assert_equal 3, result.length, "Chunks without publication should all pass through"
  end

  # ─────────────────────────────────────────────────────────
  # MIN_CHUNK_TOKENS constant
  # ─────────────────────────────────────────────────────────

  test "MIN_CHUNK_TOKENS is defined" do
    assert_equal 15, ContentChunk::MIN_CHUNK_TOKENS
  end
end
