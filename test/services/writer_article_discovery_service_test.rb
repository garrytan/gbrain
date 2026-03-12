# frozen_string_literal: true

require "test_helper"

class WriterArticleDiscoveryServiceTest < ActiveSupport::TestCase
  setup do
    @voice = writing_voices(:garry_voice)
    @voice.update_columns(writer_name: "Garry Tan", writer_aliases: ["GT", "@garrytan"])
    @service = WriterArticleDiscoveryService.new(@voice)

    # Unstub and re-stub classifier as pass-through
    ArticleUrlClassifierService.any_instance.unstub(:filter_articles)
    ArticleUrlClassifierService.any_instance.unstub(:identify_venues)

    # Default: classifier passes through input, no venues found
    # Using define_method pattern since Mocha .returns can't pass through args
    ArticleUrlClassifierService.any_instance.stubs(:filter_articles).with(anything).returns(nil)
    ArticleUrlClassifierService.any_instance.stubs(:identify_venues).returns([])
  end

  # ── search_exa ──

  test "search_exa returns formatted results with attribution" do
    ExaService.any_instance.stubs(:search).returns([
      { title: "How YC Changed", url: "https://garrytan.com/article", author: "Garry Tan", text: "Some text" },
      { title: "Tech Trends", url: "https://reuters.com/article", author: "Jane Doe", text: "Different text" }
    ])

    results = @service.search_exa(max_results: 5)

    assert_equal 2, results.length
    assert_equal "exa", results.first[:source]
    assert_equal "garrytan.com", results.first[:domain]
    assert results.first[:attribution][:match], "Expected byline match for Garry Tan"
    assert_not results.last[:attribution][:match], "Expected no match for Jane Doe"
    assert_includes results.last[:attribution][:reason], "Jane Doe"
  end

  test "search_exa returns empty array when writer_name is blank" do
    @voice.update_columns(writer_name: nil)
    results = WriterArticleDiscoveryService.new(@voice).search_exa
    assert_equal [], results
  end

  test "search_exa handles Exa errors gracefully" do
    ExaService.any_instance.stubs(:search).raises(ExaService::Error.new("Rate limited"))
    results = @service.search_exa
    assert_equal [], results
  end

  test "classify_attribution matches aliases" do
    ExaService.any_instance.stubs(:search).returns([
      { title: "Article", url: "https://example.com", author: "GT wrote this", text: "text" }
    ])

    results = @service.search_exa
    assert results.first[:attribution][:match], "Expected alias match for GT"
  end

  test "classify_attribution marks no-byline as uncertain" do
    ExaService.any_instance.stubs(:search).returns([
      { title: "Article", url: "https://example.com", author: nil, text: "text" }
    ])

    results = @service.search_exa
    assert_not results.first[:attribution][:confident]
    assert_includes results.first[:attribution][:reason], "No byline"
  end

  # ── search_perplexity ──

  test "search_perplexity uses search_for_writer_articles" do
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:search_for_writer_articles).returns({
      answer: "Found some articles by Garry Tan",
      citations: ["https://example.com/article1", "https://example.com/article2"],
      usage: {}
    })

    results = @service.search_perplexity

    assert_equal 2, results.length
    assert_equal "perplexity", results.first[:source]
    assert_not results.first[:attribution][:confident], "Perplexity results should be unverified"
  end

  test "search_perplexity returns empty when service unavailable" do
    PerplexityService.stubs(:available?).returns(false)
    results = @service.search_perplexity
    assert_equal [], results
  end

  # ── search_all (full pipeline) ──

  test "search_all combines Exa and enriched Perplexity results" do
    ExaService.any_instance.stubs(:search).returns([
      { title: "Exa Article", url: "https://garrytan.com/exa", author: "Garry Tan", text: "text" }
    ])
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:search_for_writer_articles).returns({
      answer: "Found", citations: ["https://example.com/pplx"], usage: {}
    })
    FirecrawlService.stubs(:scrape).returns({
      title: "Enriched Title", author: "Garry Tan", content: "Some content here", published_at: "2024-06-01"
    })

    results = @service.search_all

    assert results.length >= 2, "Expected at least 2 results (Exa + Perplexity)"
    sources = results.map { |r| r[:source] }
    assert_includes sources, "exa"
    assert_includes sources, "perplexity"

    # Perplexity result should be enriched with Firecrawl data
    pplx_result = results.find { |r| r[:source] == "perplexity" }
    assert_equal "Enriched Title", pplx_result[:title]
    assert_equal "Garry Tan", pplx_result[:author]
  end

  test "search_all deduplicates Perplexity URLs already found by Exa" do
    shared_url = "https://garrytan.com/shared-article"
    ExaService.any_instance.stubs(:search).returns([
      { title: "Exa Version", url: shared_url, author: "Garry Tan", text: "text" }
    ])
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:search_for_writer_articles).returns({
      answer: "Found", citations: [shared_url], usage: {}
    })

    results = @service.search_all

    # Should only have the Exa version, not duplicated
    matching = results.select { |r| r[:url] == shared_url }
    assert_equal 1, matching.length
    assert_equal "exa", matching.first[:source]
  end

  test "search_all returns empty when writer_name is blank" do
    @voice.update_columns(writer_name: nil)
    results = WriterArticleDiscoveryService.new(@voice).search_all
    assert_equal [], results
  end

  test "search_all calls on_status callback at each phase" do
    ExaService.any_instance.stubs(:search).returns([])
    PerplexityService.stubs(:available?).returns(false)

    statuses = []
    @service.search_all(on_status: ->(s) { statuses << s })

    assert_includes statuses, "enriching"
    assert_includes statuses, "classifying"
  end

  test "search_all survives on_status callback failure" do
    ExaService.any_instance.stubs(:search).returns([])
    PerplexityService.stubs(:available?).returns(false)

    # Callback that raises — should not crash pipeline
    bad_callback = ->(s) { raise "callback error" if s == "enriching" }

    # Should not raise
    results = @service.search_all(on_status: bad_callback)
    assert_equal [], results
  end

  # ── URL heuristic pre-filter ──

  test "filter removes homepage URLs" do
    results = [
      { url: "https://example.com/", title: "Homepage" },
      { url: "https://example.com/great-article", title: "Article" }
    ]
    filtered = @service.send(:filter_obvious_non_articles, results)
    assert_equal 1, filtered.size
    assert_equal "https://example.com/great-article", filtered.first[:url]
  end

  test "filter removes tag and category pages" do
    results = [
      { url: "https://blog.com/tag/tech", title: "Tech Tag" },
      { url: "https://blog.com/category/essays", title: "Essays Category" },
      { url: "https://blog.com/real-article", title: "Real Article" }
    ]
    filtered = @service.send(:filter_obvious_non_articles, results)
    assert_equal 1, filtered.size
    assert_equal "https://blog.com/real-article", filtered.first[:url]
  end

  test "filter removes author profile pages" do
    results = [
      { url: "https://medium.com/author/garrytan", title: "Garry Tan Profile" },
      { url: "https://medium.com/@garrytan/startup-advice-abc123", title: "Real Article" }
    ]
    filtered = @service.send(:filter_obvious_non_articles, results)
    assert_equal 1, filtered.size
    assert_includes filtered.first[:url], "startup-advice"
  end

  test "filter removes paginated listing pages" do
    results = [
      { url: "https://blog.com/page/2", title: "Page 2" },
      { url: "https://blog.com/2024/article-slug", title: "Real Article" }
    ]
    filtered = @service.send(:filter_obvious_non_articles, results)
    assert_equal 1, filtered.size
  end

  # ── answer text parsing ──

  test "parse_perplexity_answer extracts snippets for citations" do
    answer = "Garry Tan wrote a great essay about startup fundraising [1]. He also discussed " \
             "the future of San Francisco [2]."
    citations = ["https://example.com/fundraising", "https://example.com/sf-future"]

    snippets = @service.send(:parse_perplexity_answer, answer, citations)

    assert snippets["https://example.com/fundraising"].present?
  end

  test "parse_perplexity_answer returns empty hash for blank answer" do
    snippets = @service.send(:parse_perplexity_answer, "", ["https://example.com"])
    assert_equal({}, snippets)
  end

  test "parse_perplexity_answer returns empty hash for nil citations" do
    snippets = @service.send(:parse_perplexity_answer, "Some answer", nil)
    assert_equal({}, snippets)
  end

  # ── Perplexity enrichment ──

  test "search_perplexity_enriched enriches URLs via FirecrawlService" do
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:search_for_writer_articles).returns({
      answer: "Found", citations: ["https://example.com/article"], usage: {}
    })
    FirecrawlService.stubs(:scrape).returns({
      title: "Real Title", author: "Garry Tan", content: "Article content about startups", published_at: "2024-03-15"
    })

    results = @service.search_perplexity_enriched

    assert_equal 1, results.length
    result = results.first
    assert_equal "Real Title", result[:title]
    assert_equal "Garry Tan", result[:author]
    assert result[:snippet].present?, "Expected snippet from Firecrawl content"
    assert result[:attribution][:match], "Expected byline match after enrichment"
  end

  test "enrichment falls back to UrlMetadataService when FirecrawlService fails" do
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:search_for_writer_articles).returns({
      answer: "Found", citations: ["https://example.com/article"], usage: {}
    })
    FirecrawlService.stubs(:scrape).raises(StandardError.new("Firecrawl down"))
    UrlMetadataService.stubs(:fetch).returns({
      "https://example.com/article" => { title: "Fallback Title", domain: "example.com" }
    })

    results = @service.search_perplexity_enriched

    assert_equal 1, results.length
    assert_equal "Fallback Title", results.first[:title]
  end

  test "enrichment handles partial FirecrawlService failures gracefully" do
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:search_for_writer_articles).returns({
      answer: "Found",
      citations: ["https://example.com/good", "https://example.com/bad"],
      usage: {}
    })

    # First URL succeeds, second fails
    FirecrawlService.stubs(:scrape).with("https://example.com/good").returns({
      title: "Good Title", author: "Garry Tan", content: "Content", published_at: nil
    })
    FirecrawlService.stubs(:scrape).with("https://example.com/bad").raises(StandardError.new("timeout"))
    UrlMetadataService.stubs(:fetch).returns({
      "https://example.com/bad" => { title: "Fallback Title", domain: "example.com" }
    })

    results = @service.search_perplexity_enriched

    assert_equal 2, results.length
    assert_equal "Good Title", results.first[:title]
    assert_equal "Fallback Title", results.last[:title]
  end

  # ── Venue crawl ──

  test "crawl_venues discovers and scrapes articles from venues" do
    # Unstub classifier for this test
    ArticleUrlClassifierService.any_instance.unstub(:filter_articles)
    ArticleUrlClassifierService.any_instance.unstub(:identify_venues)

    # Stub Groq API key present
    Rails.application.credentials.stubs(:dig).with(:groq, :api_key).returns("test-key")

    # Stub discover_urls to return some URLs
    FirecrawlService.stubs(:discover_urls).with("https://paulgraham.com", limit: 100).returns([
      "https://paulgraham.com/ds.html",
      "https://paulgraham.com/startupideas.html",
      "https://paulgraham.com/about.html"
    ])

    # Stub classifier to pass through (no actual Groq call)
    ArticleUrlClassifierService.any_instance.stubs(:filter_articles).returns { |results| results }

    # Stub scrape
    FirecrawlService.stubs(:scrape).returns({
      title: "Scraped Title", author: "Paul Graham", content: "Essay content", published_at: nil
    })

    results = @service.send(:crawl_venues, ["https://paulgraham.com"], existing_urls: Set.new)

    # about.html should be filtered by URL heuristic; ds.html and startupideas.html should remain
    assert results.size >= 1
    assert results.all? { |r| r[:source]&.start_with?("venue:") }
  end

  test "crawl_venues skips URLs already in existing results" do
    FirecrawlService.stubs(:discover_urls).returns(["https://example.com/already-found"])

    results = @service.send(:crawl_venues, ["https://example.com"],
                            existing_urls: Set.new(["example.com/already-found"]))

    assert_equal 0, results.size
  end

  test "crawl_venues handles discover_urls failure gracefully" do
    FirecrawlService.stubs(:discover_urls).raises(FirecrawlService::Error.new("Map failed"))

    results = @service.send(:crawl_venues, ["https://example.com"], existing_urls: Set.new)
    assert_equal [], results
  end

  # ── URL ranking ──

  test "rank_article_urls prefers URLs with dates and long slugs" do
    results = [
      { url: "https://blog.com/short" },
      { url: "https://blog.com/2024/03/this-is-a-long-article-slug-about-topic" },
      { url: "https://blog.com/another-page.html" }
    ]

    ranked = @service.send(:rank_article_urls, results)

    # URL with date + long slug should be first
    assert_includes ranked.first[:url], "2024/03"
  end
end
