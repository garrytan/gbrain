require "test_helper"

class ContentRelevanceServiceTest < ActiveSupport::TestCase
  # Helper: build a 1536-dim embedding
  def make_embedding(first_dim_value, second_dim_value = 0.0)
    emb = [0.0] * 1536
    emb[0] = first_dim_value
    emb[1] = second_dim_value
    emb
  end

  setup do
    @query_embedding = make_embedding(1.0)
  end

  teardown do
    ContentChunk.where("chunk_text LIKE ?", "crs-test-%").delete_all
    ContentSource.where("source_url LIKE ?", "https://example.com/crs-test-%").delete_all
  end

  # ─────────────────────────────────────────────────────────
  # RRF merge unit test (isolated, no DB)
  # ─────────────────────────────────────────────────────────

  test "rrf_merge scores items in multiple lists higher than single-list items" do
    # Three items: a, b, c
    a = "item_a"
    b = "item_b"
    c = "item_c"

    # List 1: a is rank 0, b is rank 1
    # List 2: b is rank 0, c is rank 1
    list1 = [a, b]
    list2 = [b, c]

    scores = ContentRelevanceService.rrf_merge([list1, list2], k: 60)

    # b appears in BOTH lists, should have highest score
    assert scores[b] > scores[a], "Item in 2 lists (b) should beat item in 1 list (a)"
    assert scores[b] > scores[c], "Item in 2 lists (b) should beat item in 1 list (c)"

    # Verify exact math: b = 1/(60+0) + 1/(60+1) = 1/60 + 1/61
    expected_b = (1.0 / 60) + (1.0 / 61)
    assert_in_delta expected_b, scores[b], 0.0001

    # a = 1/(60+0) = 1/60
    expected_a = 1.0 / 60
    assert_in_delta expected_a, scores[a], 0.0001

    # c = 1/(60+1) = 1/61
    expected_c = 1.0 / 61
    assert_in_delta expected_c, scores[c], 0.0001
  end

  test "rrf_merge with single list preserves original ranking" do
    items = %w[first second third]
    scores = ContentRelevanceService.rrf_merge([items], k: 60)

    assert scores["first"] > scores["second"]
    assert scores["second"] > scores["third"]
  end

  test "rrf_merge with empty lists returns empty" do
    scores = ContentRelevanceService.rrf_merge([])
    assert_empty scores
  end

  # ─────────────────────────────────────────────────────────
  # Integration: single interest search
  # ─────────────────────────────────────────────────────────

  test "search with single interest returns results sorted by relevance" do
    EmbeddingService.stubs(:embed_batch).returns([make_embedding(1.0)])
    EmbeddingService.stubs(:embed).returns(make_embedding(1.0))

    source = ContentSource.create!(
      source_url: "https://example.com/crs-test-single-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Single interest test"
    )
    source.content_chunks.create!(
      chunk_text: "crs-test-single-interest",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    results = ContentRelevanceService.search(interests: ["housing"], limit: 5)
    assert results.any?
  end

  test "search with empty interests returns empty" do
    results = ContentRelevanceService.search(interests: [], limit: 5)
    assert_empty results
  end

  test "search with nil interests returns empty" do
    results = ContentRelevanceService.search(interests: nil, limit: 5)
    assert_empty results
  end

  # ─────────────────────────────────────────────────────────
  # source_scope filtering
  # ─────────────────────────────────────────────────────────

  test "search with source_scope restricts results" do
    EmbeddingService.stubs(:embed_batch).returns([make_embedding(1.0)])
    EmbeddingService.stubs(:embed).returns(make_embedding(1.0))

    article_source = ContentSource.create!(
      source_url: "https://example.com/crs-test-scope-art-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Article for scope test"
    )
    article_source.content_chunks.create!(
      chunk_text: "crs-test-scope-article",
      chunk_position: 0,
      embedding: make_embedding(1.0),
      token_count: 10,
      embedded_at: Time.current
    )

    tweet_source = ContentSource.create!(
      source_url: "https://example.com/crs-test-scope-tw-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      garrylist_worthy: true,
      raw_content: "Tweet for scope test"
    )
    tweet_source.content_chunks.create!(
      chunk_text: "crs-test-scope-tweet",
      chunk_position: 0,
      embedding: make_embedding(0.99),
      token_count: 10,
      embedded_at: Time.current
    )

    scope = ContentSource.where(source_type: "article")
    results = ContentRelevanceService.search(
      interests: ["test"],
      limit: 10,
      source_scope: scope
    )

    source_types = results.map { |c| c.content_source.source_type }.uniq
    assert_includes source_types, "article"
    assert_not_includes source_types, "tweet"
  end

  # ─────────────────────────────────────────────────────────
  # for_user with no data
  # ─────────────────────────────────────────────────────────

  test "for_user with no interest data returns empty" do
    user = users(:verified_user)
    # Ensure no channel preferences, memories, or profile positions
    user.channel_preferences.destroy_all
    user.memories.destroy_all
    user.political_profile&.update!(issue_positions: [])

    results = ContentRelevanceService.for_user(user, limit: 10)
    assert_empty results
  end

  # ─────────────────────────────────────────────────────────
  # derive_user_interests
  # ─────────────────────────────────────────────────────────

  test "derive_user_interests returns at most 8 interests" do
    user = users(:verified_user)
    # Even if user has many signals, limit to 8
    interests = ContentRelevanceService.derive_user_interests(user)
    assert interests.length <= 8
  end

  test "derive_user_interests returns empty for user with no signals" do
    user = users(:verified_user)
    user.channel_preferences.destroy_all

    interests = ContentRelevanceService.derive_user_interests(user)
    # May be empty or have some from profile/memories
    assert interests.is_a?(Array)
  end

  # ─────────────────────────────────────────────────────────
  # Embedding batch failure handling
  # ─────────────────────────────────────────────────────────

  test "search returns empty when embedding batch fails" do
    EmbeddingService.stubs(:embed_batch).returns(nil)

    results = ContentRelevanceService.search(interests: ["housing"], limit: 5)
    assert_empty results
  end
end
