# frozen_string_literal: true

require "test_helper"

class PostSourceFinderServiceTest < ActiveSupport::TestCase
  setup do
    @post = Post.create!(
      title: "SF's Permitting Miracle Has a Name: Lurie",
      status: "draft",
      visibility: "public",
      author: users(:admin_user),
      structured_content: { "tldr" => "Mayor Lurie's permit reforms cut timelines by 60%. Here's what changed and why it matters." }
    )

    @service = PostSourceFinderService.new(@post, verbose: false)

    # Default stubs — override per test as needed
    stub_perplexity_sources
    stub_exa_unavailable
    stub_captain_unavailable
    stub_url_metadata
    stub_groq_clustering
  end

  # ─────────────────────────────────────────────────────────
  # search! calls Perplexity with correct args
  # ─────────────────────────────────────────────────────────
  test "search! calls PerplexityService.search_for_sources" do
    PerplexityService.expects(:search_for_sources).with(
      "test housing query",
      post_context: regexp_matches(/SF's Permitting Miracle/)
    ).returns(perplexity_result(3))

    @service.search!(query: "test housing query")
  end

  test "search! includes post title and TLDR in post_context" do
    PerplexityService.expects(:search_for_sources).with { |_query, post_context:|
      post_context.include?("SF's Permitting Miracle Has a Name: Lurie") &&
        post_context.include?("Mayor Lurie's permit reforms")
    }.returns(perplexity_result(2))

    @service.search!(query: "test query")
  end

  test "search! includes channel names in post_context" do
    housing = Channel.find_or_create_by!(name: "Housing") { |c| c.channel_type = "issue"; c.display_name = "Housing" }
    zoning = Channel.find_or_create_by!(name: "Zoning") { |c| c.channel_type = "issue"; c.display_name = "Zoning" }
    @post.channels = [housing, zoning]

    PerplexityService.expects(:search_for_sources).with { |_query, post_context:|
      post_context.include?("Housing") && post_context.include?("Zoning")
    }.returns(perplexity_result(2))

    @service.search!(query: "test query")
  end

  test "search! includes existing source URLs in post_context" do
    root_source = ContentSource.create!(source_url: "https://example.com/root2", source_type: "tweet", title: "Root")
    bundle = ContentBundle.create!(bundle_type: "thread", root_content_source: root_source)
    @post.update!(content_bundle: bundle)
    existing = ContentSource.create!(source_url: "https://sfchronicle.com/existing", source_type: "article", title: "Existing")
    ContentBundleItem.create!(content_bundle: bundle, content_source: existing, position: 1, role: :linked_article)

    PerplexityService.expects(:search_for_sources).with { |_query, post_context:|
      post_context.include?("https://sfchronicle.com/existing") &&
        post_context.include?("EXISTING SOURCES")
    }.returns(perplexity_result(2))

    @service.search!(query: "test query")
  end

  # ─────────────────────────────────────────────────────────
  # 3-provider result shape
  # ─────────────────────────────────────────────────────────
  test "search! returns correctly shaped response with Perplexity cluster" do
    stub_perplexity_sources(citations: ["https://example.com/1", "https://example.com/2"],
                            answer: "The reform passed with a 7-4 vote.")

    result = @service.search!(query: "test query")

    assert result[:clusters].is_a?(Array)
    assert_equal "test query", result[:query]
    assert_equal 2, result[:article_count]
    assert_equal 2, result[:source_counts][:perplexity]
    assert_equal 0, result[:source_counts][:exa]
    assert_equal 0, result[:source_counts][:captain]
  end

  test "search! returns empty clusters when no providers return results" do
    stub_perplexity_sources(citations: [], answer: "No relevant sources found.")

    result = @service.search!(query: "obscure query")

    assert_equal [], result[:clusters]
    assert_equal 0, result[:article_count]
  end

  # ─────────────────────────────────────────────────────────
  # 3-provider integration
  # ─────────────────────────────────────────────────────────
  test "search! returns flat clusters from all 3 providers without Groq" do
    stub_perplexity_sources(citations: ["https://example.com/1"])
    stub_exa_available([
      { title: "Exa Housing Result", url: "https://exa.com/housing", content: "Details.", published_date: "2026-02-20", score: 0.9 }
    ])
    stub_captain_available([
      { title: "WaPo Housing", url: "https://washingtonpost.com/housing", snippet: "Policy details.", date: "2026-02-19", source: "washpost" }
    ])

    result = @service.search!(query: "housing query")

    assert_equal 3, result[:clusters].size
    headlines = result[:clusters].map { |c| c["headline"] }
    assert_includes headlines, "Web Sources"
    assert_includes headlines, "Search Results"
    assert_includes headlines, "Newspaper Archives"
    assert_equal 3, result[:article_count]
    assert_equal({ perplexity: 1, exa: 1, captain: 1 }, result[:source_counts])
  end

  test "search! uses Groq clusters when available" do
    stub_perplexity_sources(citations: ["https://example.com/1"])
    stub_exa_available([
      { title: "Exa Result", url: "https://exa.com/1", content: "Content.", published_date: "2026-02-20", score: 0.9 }
    ])
    stub_captain_unavailable

    groq_clusters = [{
      "headline" => "Housing Reform Momentum",
      "worthiness_score" => 85,
      "article_ids" => [1, 2],
      "why_interesting" => "Major policy shift",
      "editorial_brief" => "Cover the reform angle"
    }]
    GroqClusterService.any_instance.stubs(:cluster!).returns(groq_clusters)

    result = @service.search!(query: "housing query")

    assert_equal 1, result[:clusters].size
    assert_equal "Housing Reform Momentum", result[:clusters].first["headline"]
    assert_equal 85, result[:clusters].first["worthiness_score"]
  end

  test "search! falls back to flat clusters when Groq returns nil" do
    stub_perplexity_sources(citations: ["https://example.com/1"])
    stub_exa_unavailable
    stub_captain_unavailable

    # Groq returns nil (default stub)
    result = @service.search!(query: "test query")

    assert_equal 1, result[:clusters].size
    assert_equal "Web Sources", result[:clusters].first["headline"]
  end

  # ─────────────────────────────────────────────────────────
  # Captain integration
  # ─────────────────────────────────────────────────────────
  test "search! adds Captain results as cluster" do
    stub_perplexity_sources(citations: ["https://example.com/1"])
    stub_captain_available([
      { title: "WaPo Housing", url: "https://washingtonpost.com/housing", snippet: "Policy details.", date: "2026-02-19", source: "washpost" },
      { title: "NYT Housing", url: "https://nytimes.com/housing", snippet: "NY perspective.", date: "2026-02-18", source: "nytimes" }
    ])

    result = @service.search!(query: "housing query")

    captain_cluster = result[:clusters].find { |c| c["headline"] == "Newspaper Archives" }
    assert_not_nil captain_cluster
    assert_equal 70, captain_cluster["worthiness_score"]
    assert_equal 2, captain_cluster["evidence_preview"].size
  end

  test "search! works without Captain when unavailable" do
    stub_perplexity_sources(citations: ["https://example.com/1"])
    stub_captain_unavailable

    result = @service.search!(query: "test query")
    assert_equal 0, result[:source_counts][:captain]
  end

  test "search! handles Captain error gracefully" do
    stub_perplexity_sources(citations: ["https://example.com/1"])
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:search_all).raises(CaptainService::Error.new("Service down"))

    result = @service.search!(query: "test query")
    assert_equal 0, result[:source_counts][:captain]
  end

  test "search! uses optimize_with_llm for Captain queries" do
    stub_perplexity_sources(citations: ["https://example.com/1"])
    stub_captain_available([])
    CaptainQueryOptimizer.expects(:optimize_with_llm).returns("optimized query")

    @service.search!(query: "verbose query about things")
  end

  # ─────────────────────────────────────────────────────────
  # Exa integration
  # ─────────────────────────────────────────────────────────
  test "search! adds Exa results as cluster" do
    stub_perplexity_sources(citations: [])
    stub_exa_available([
      { title: "Exa Housing", url: "https://exa.com/housing", content: "Reform details.", published_date: "2026-02-20", score: 0.9 }
    ])

    result = @service.search!(query: "housing query")

    exa_cluster = result[:clusters].find { |c| c["headline"] == "Search Results" }
    assert_not_nil exa_cluster
    assert_equal 75, exa_cluster["worthiness_score"]
    assert_equal 1, result[:source_counts][:exa]
  end

  test "search! handles Exa error gracefully" do
    stub_perplexity_sources(citations: ["https://example.com/1"])
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).raises(WebSearchService::Error.new("API failure"))

    result = @service.search!(query: "test query")
    assert_equal 0, result[:source_counts][:exa]
  end

  # ─────────────────────────────────────────────────────────
  # URL dedup
  # ─────────────────────────────────────────────────────────
  test "search! deduplicates URLs across providers" do
    stub_perplexity_sources(citations: ["https://example.com/shared-article"])
    stub_exa_available([
      { title: "Same Article", url: "https://example.com/shared-article", content: "Content.", published_date: "2026-02-20", score: 0.9 }
    ])
    stub_captain_unavailable

    result = @service.search!(query: "test query")

    # Same URL should only appear once total across all clusters
    all_urls = result[:clusters].flat_map { |c| c["evidence_preview"].map { |e| e["url"] } }
    assert_equal all_urls.uniq.size, all_urls.size
    assert_equal 1, result[:article_count]
  end

  # ─────────────────────────────────────────────────────────
  # URL metadata integration
  # ─────────────────────────────────────────────────────────
  test "search! uses UrlMetadataService titles in evidence_preview" do
    stub_perplexity_sources(citations: ["https://sfchronicle.com/article"])
    UrlMetadataService.stubs(:fetch).returns({
      "https://sfchronicle.com/article" => { title: "SF Housing Reform Passes", domain: "sfchronicle.com" }
    })

    result = @service.search!(query: "test query")

    ev = result[:clusters].first["evidence_preview"].first
    assert_equal "SF Housing Reform Passes", ev["title"]
  end

  test "search! falls back to domain name when metadata unavailable" do
    stub_perplexity_sources(citations: ["https://sfchronicle.com/article"])
    UrlMetadataService.stubs(:fetch).returns({})

    result = @service.search!(query: "test query")

    ev = result[:clusters].first["evidence_preview"].first
    assert_equal "sfchronicle.com", ev["title"]
  end

  # ─────────────────────────────────────────────────────────
  # Progressive search
  # ─────────────────────────────────────────────────────────
  test "search_progressive! yields partial results" do
    stub_perplexity_sources(citations: ["https://example.com/1"])
    stub_exa_unavailable
    stub_captain_unavailable

    progress_calls = []
    @service.search_progressive!(query: "test query") do |partial, resolved, total|
      progress_calls << { resolved: resolved, total: total, clusters: partial[:clusters].size }
    end

    assert progress_calls.any?, "Expected at least one progress callback"
    assert progress_calls.last[:resolved] > 0
  end

  test "search_progressive! returns final result without block" do
    stub_perplexity_sources(citations: ["https://example.com/1"])

    result = @service.search_progressive!(query: "test query")
    assert result[:clusters].is_a?(Array)
  end

  # ─────────────────────────────────────────────────────────
  # Error isolation (providers fail independently)
  # ─────────────────────────────────────────────────────────
  test "search! handles Perplexity error gracefully when other providers work" do
    PerplexityService.stubs(:search_for_sources).raises(PerplexityService::Error.new("API failure"))
    stub_exa_available([
      { title: "Exa Result", url: "https://exa.com/1", content: "Content.", published_date: "2026-02-20", score: 0.9 }
    ])

    result = @service.search!(query: "test query")
    assert_equal 0, result[:source_counts][:perplexity]
    assert_equal 1, result[:source_counts][:exa]
  end

  test "search! returns empty clusters when all providers fail" do
    PerplexityService.stubs(:search_for_sources).raises(PerplexityService::Error.new("API failure"))
    stub_exa_unavailable
    stub_captain_unavailable

    result = @service.search!(query: "test query")
    assert_equal [], result[:clusters]
    assert_equal 0, result[:article_count]
  end

  # ─────────────────────────────────────────────────────────
  # Standalone mode (search_and_cluster)
  # ─────────────────────────────────────────────────────────
  test "search_and_cluster works without post context" do
    PerplexityService.expects(:search_for_sources).with(
      "BART San Jose extension",
      post_context: nil
    ).returns(perplexity_result(2))

    result = PostSourceFinderService.search_and_cluster(query: "BART San Jose extension")

    assert result[:clusters].is_a?(Array)
    assert_equal 2, result[:article_count]
  end

  # ─────────────────────────────────────────────────────────
  # Provider label on flat clusters
  # ─────────────────────────────────────────────────────────
  test "flat clusters include label field" do
    stub_perplexity_sources(citations: ["https://example.com/1"])

    result = @service.search!(query: "test query")

    cluster = result[:clusters].first
    assert_equal "web", cluster["label"]
  end

  # ─────────────────────────────────────────────────────────
  # normalize_url tests (unchanged behavior)
  # ─────────────────────────────────────────────────────────
  test "normalize_url strips www prefix" do
    assert_equal "example.com/path", PostSourceFinderService.normalize_url("https://www.example.com/path")
    assert_equal "example.com/path", PostSourceFinderService.normalize_url("https://example.com/path")
  end

  test "normalize_url handles malformed URLs" do
    assert_nil PostSourceFinderService.normalize_url("not a url at all")
    assert_nil PostSourceFinderService.normalize_url("")
    assert_nil PostSourceFinderService.normalize_url(nil)
  end

  test "normalize_url case-insensitive domain" do
    assert_equal "example.com/Path", PostSourceFinderService.normalize_url("https://Example.COM/Path")
  end

  test "normalize_url strips trailing slash" do
    assert_equal "example.com/path", PostSourceFinderService.normalize_url("https://example.com/path/")
  end

  private

  def perplexity_result(citation_count, answer: "Editorial analysis of the topic.")
    citations = citation_count.times.map { |i| "https://example#{i + 1}.com/article-#{i + 1}" }
    { answer: answer, citations: citations, usage: { "prompt_tokens" => 100, "completion_tokens" => 200 } }
  end

  def stub_perplexity_sources(citations: ["https://example.com/1", "https://example.com/2"], answer: "Analysis.")
    PerplexityService.stubs(:search_for_sources).returns({
      answer: answer,
      citations: citations,
      usage: { "prompt_tokens" => 100, "completion_tokens" => 200 }
    })
  end

  def stub_exa_unavailable
    WebSearchService.stubs(:available?).returns(false)
  end

  def stub_exa_available(results)
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns({ results: results, query: "test", total: results.size })
  end

  def stub_captain_unavailable
    CaptainService.stubs(:available?).returns(false)
  end

  def stub_captain_available(results)
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:search_all).returns({ results: results, errors: [] })
  end

  def stub_url_metadata
    UrlMetadataService.stubs(:fetch).returns({})
  end

  def stub_groq_clustering
    # Default: Groq returns nil (no clustering)
    GroqClusterService.any_instance.stubs(:cluster!).returns(nil)
  end
end
