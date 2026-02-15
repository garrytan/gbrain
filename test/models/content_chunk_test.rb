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
