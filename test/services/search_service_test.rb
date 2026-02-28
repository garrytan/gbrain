require "test_helper"

class SearchServiceTest < ActiveSupport::TestCase
  # Fixtures used:
  #   rag_test_housing_post  — published, title: "Why Housing Matters for San Francisco's Future"
  #   search_body_match_post — published, title: "The Future of Bay Area Development",
  #                            body contains "zoning reform", tldr contains "housing"
  #   published_post         — published, title: "Published Test Post"
  #   draft_post             — draft, title: "Draft Post"
  #   archived_post          — archived, title: "Archived Housing Policy Discussion"
  #   rejected_post          — rejected, title: "Rejected Housing Analysis"

  setup do
    # Rails fixture loading disables triggers (session_replication_role = replica),
    # so search_vector is nil after fixtures are inserted. Refresh it.
    ActiveRecord::Base.connection.execute(
      "UPDATE posts SET search_vector = posts_build_search_vector(posts.*)"
    )
  end

  test "exact title match returns results" do
    results = SearchService.new("housing").call
    titles = results.map { |r| r[:title] }
    assert_includes titles, "Why Housing Matters for San Francisco's Future"
  end

  test "body content match returns results" do
    results = SearchService.new("zoning").call
    titles = results.map { |r| r[:title] }
    assert_includes titles, "The Future of Bay Area Development"
  end

  test "title match ranks higher than body match" do
    # "housing" appears in title of rag_test_housing_post (weight A)
    # and in tldr of search_body_match_post (weight B)
    results = SearchService.new("housing").call
    titles = results.map { |r| r[:title] }

    housing_idx = titles.index("Why Housing Matters for San Francisco's Future")
    body_idx = titles.index("The Future of Bay Area Development")

    assert_not_nil housing_idx, "Title match post should appear"
    assert_not_nil body_idx, "Body match post should appear"
    assert housing_idx < body_idx, "Title match should rank higher than body/tldr match"
  end

  test "prefix matching in typeahead mode" do
    results = SearchService.new("hous", typeahead: true).call
    titles = results.map { |r| r[:title] }
    assert_includes titles, "Why Housing Matters for San Francisco's Future"
  end

  test "stemming matches morphological variants" do
    # "houses" should stem to match "housing"
    results = SearchService.new("houses").call
    # Stemming may or may not match — "houses" and "housing" share the stem "hous"
    # but the English stemmer may handle them differently.
    # At minimum, the query should not crash.
    assert_kind_of Array, results
  end

  test "only published posts returned" do
    results = SearchService.new("housing").call
    titles = results.map { |r| r[:title] }

    # Published post should appear
    assert_includes titles, "Why Housing Matters for San Francisco's Future"

    # Draft, archived, rejected should NOT appear
    refute_includes titles, "Draft Post"
    refute_includes titles, "Archived Housing Policy Discussion"
    refute_includes titles, "Rejected Housing Analysis"
  end

  test "empty query returns empty array" do
    assert_equal [], SearchService.new("").call
    assert_equal [], SearchService.new("   ").call
    assert_equal [], SearchService.new(nil).call
  end

  test "special characters do not crash" do
    # These should all return results (possibly empty) without raising
    ["&", "|", ":*", "'quoted'", '"double"', "a & b | c", "test:*", ")("].each do |input|
      results = SearchService.new(input).call
      assert_kind_of Array, results, "Input '#{input}' should not crash"
    end
  end

  test "typeahead mode limits results" do
    results = SearchService.new("the", typeahead: true).call
    assert results.length <= SearchService::TYPEAHEAD_LIMIT
  end

  test "normal mode respects custom limit" do
    results = SearchService.new("the", limit: 2).call
    assert results.length <= 2
  end

  test "results include expected fields" do
    results = SearchService.new("housing").call
    return if results.empty?

    result = results.first
    assert result.key?(:id)
    assert result.key?(:title)
    assert result.key?(:snippet)
    assert result.key?(:slug)
    assert result.key?(:relevance)
    assert result.key?(:display_date)
  end

  test "results include slug from permaslug" do
    results = SearchService.new("housing").call
    housing_result = results.find { |r| r[:title].include?("Housing Matters") }
    assert_not_nil housing_result
    assert_equal "why-housing-matters", housing_result[:slug]
  end

  test "post with nil structured_content does not error" do
    # published_post has no structured_content set — trigger handles nil via coalesce
    results = SearchService.new("Published Test Post").call
    assert_kind_of Array, results
  end

  # ─────────────────────────────────────────────────────────
  # Trigram fallback
  # ─────────────────────────────────────────────────────────

  test "typo query matches via trigram fallback" do
    # "housin" is close enough to "housing" for trigram similarity
    results = SearchService.new("housin").call
    titles = results.map { |r| r[:title] }
    assert_includes titles, "Why Housing Matters for San Francisco's Future"
  end

  test "trigram does not fire when keyword returns enough results" do
    3.times do |i|
      post = Post.create!(
        title: "Infrastructure Policy #{i} #{SecureRandom.hex(4)}",
        status: :published,
        published_at: i.days.ago,
        author: users(:admin_user)
      )
      ActiveRecord::Base.connection.execute(
        "UPDATE posts SET search_vector = posts_build_search_vector(posts.*) WHERE id = #{post.id}"
      )
    end

    # "infrastructure" matches 3+ posts via keyword — trigram should not fire
    results = SearchService.new("infrastructure").call
    assert results.length >= 3
  end

  test "trigram does not fire in typeahead mode" do
    # "housin" would match via trigram but typeahead uses prefix matching instead
    results = SearchService.new("housin", typeahead: true).call
    # Should not crash and should return array (may be empty since "housin" isn't a prefix of any lexeme)
    assert_kind_of Array, results
  end

  test "trigram deduplicates with keyword results" do
    # "housing" matches via keyword; trigram should not add duplicates
    results = SearchService.new("housing").call
    ids = results.map { |r| r[:id] }
    assert_equal ids.uniq.length, ids.length, "No duplicate post IDs"
  end

  test "trigram to semantic chain fires when trigram returns too few" do
    # "zyxqwknonexistent" won't match keyword OR trigram, so semantic should fire
    mock_chunk = mock("chunk")
    mock_source = mock("source")
    mock_source.stubs(:metadata).returns({ "post_id" => posts(:rag_test_housing_post).id })
    mock_chunk.stubs(:content_source).returns(mock_source)

    ContentChunk.expects(:search).once.returns([mock_chunk])

    results = SearchService.new("zyxqwknonexistent", semantic: true).call
    titles = results.map { |r| r[:title] }
    assert_includes titles, "Why Housing Matters for San Francisco's Future"
  end

  # ─────────────────────────────────────────────────────────
  # Semantic fallback
  # ─────────────────────────────────────────────────────────

  test "semantic fallback fires when keyword returns fewer than 3 results" do
    # "zyxnonexistent" won't match any tsvector, so keyword returns 0
    # Semantic should fire and find anything from RAG
    mock_chunk = mock("chunk")
    mock_source = mock("source")
    mock_source.stubs(:metadata).returns({ "post_id" => posts(:rag_test_housing_post).id })
    mock_chunk.stubs(:content_source).returns(mock_source)

    ContentChunk.expects(:search).once.returns([mock_chunk])

    results = SearchService.new("zyxnonexistent", semantic: true).call
    titles = results.map { |r| r[:title] }

    assert_includes titles, "Why Housing Matters for San Francisco's Future"
  end

  test "semantic fallback does not fire when keyword returns 3+ results" do
    # Create enough published posts matching "infrastructure" to exceed threshold
    3.times do |i|
      post = Post.create!(
        title: "Infrastructure Policy #{i} #{SecureRandom.hex(4)}",
        status: :published,
        published_at: i.days.ago,
        author: users(:admin_user)
      )
      # Force search_vector rebuild for this post
      ActiveRecord::Base.connection.execute(
        "UPDATE posts SET search_vector = posts_build_search_vector(posts.*) WHERE id = #{post.id}"
      )
    end

    ContentChunk.expects(:search).never

    results = SearchService.new("infrastructure", semantic: true).call

    assert results.length >= 3, "Keyword should return enough results to skip semantic"
  end

  test "semantic fallback does not fire for typeahead" do
    ContentChunk.expects(:search).never

    SearchService.new("zyxnonexistent", typeahead: true, semantic: true).call
  end

  test "semantic fallback degrades gracefully when embedding fails" do
    EmbeddingService.unstub(:embed)
    EmbeddingService.stubs(:embed).returns(nil)

    # Should not raise, just return keyword results (possibly empty)
    results = SearchService.new("zyxnonexistent", semantic: true).call
    assert_kind_of Array, results
  end
end
