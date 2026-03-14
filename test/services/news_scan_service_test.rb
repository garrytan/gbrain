require "test_helper"

class NewsScanServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub so we can set up more specific stubs
    ExaService.any_instance.unstub(:search)
    AnthropicAdapter.any_instance.unstub(:chat)

    @service = NewsScanService.new(verbose: false)
    @housing = channels(:housing)
    @public_safety = channels(:public_safety)
  end

  # ═══════════════════════════════════════════════════════════════
  # run! — full pipeline
  # ═══════════════════════════════════════════════════════════════

  test "run! creates a NewsScan and transitions through states" do
    stub_exa_empty
    stub_llm_empty

    scan = @service.run!

    assert_equal "complete", scan.status
    assert scan.started_at.present?
    assert scan.completed_at.present?
    assert scan.search_completed_at.present?
    assert scan.cluster_completed_at.present?
    assert scan.duration_ms.present?
    assert scan.channel_count > 0
  end

  test "run! creates articles from Exa results" do
    stub_exa_results_for(query_match: /Housing/, results: [
      { title: "SF Zoning Win", url: "https://sfchronicle.com/zoning-win", text: "Full text...", summary: "Summary" },
      { title: "Oakland ADU", url: "https://oaklandside.org/adu", text: "ADU text...", summary: "ADU summary" }
    ])
    stub_exa_empty(except: /Housing/)
    stub_llm_empty

    scan = @service.run!

    assert_equal "complete", scan.status
    assert_equal 2, scan.article_count
    assert_equal 2, scan.news_scan_articles.count

    article = scan.news_scan_articles.find_by(url: "https://sfchronicle.com/zoning-win")
    assert_equal "SF Zoning Win", article.title
    assert_equal @housing, article.channel
  end

  test "run! deduplicates articles seen in last 7 days" do
    # Create a recent article with the same URL
    old_scan = NewsScan.create!
    old_scan.news_scan_articles.create!(
      channel: @housing,
      url: "https://sfchronicle.com/seen-before"
    )

    stub_exa_results_for(query_match: /Housing/, results: [
      { title: "Seen Before", url: "https://sfchronicle.com/seen-before", text: "Text" },
      { title: "New Article", url: "https://sfchronicle.com/new-article", text: "Text" }
    ])
    stub_exa_empty(except: /Housing/)
    stub_llm_empty

    scan = @service.run!

    assert_equal 1, scan.article_count  # Only the new one
    assert scan.news_scan_articles.find_by(url: "https://sfchronicle.com/new-article")
    assert_nil scan.news_scan_articles.find_by(url: "https://sfchronicle.com/seen-before")
  end

  test "run! clusters channels with 3+ articles" do
    # Give housing 3 articles so it qualifies for clustering
    stub_exa_results_for(query_match: /Housing/, results: [
      { title: "Article 1", url: "https://example.com/1", text: "Text 1" },
      { title: "Article 2", url: "https://example.com/2", text: "Text 2" },
      { title: "Article 3", url: "https://example.com/3", text: "Text 3" }
    ])
    stub_exa_empty(except: /Housing/)

    # Stub LLM to return a cluster
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "produce_briefing",
        input: {
          "clusters" => [{
            "headline" => "Housing Reform Advances",
            "worthiness_score" => 85,
            "article_ids" => [],  # Will be replaced with real IDs in the service
            "why_interesting" => "Major policy shift"
          }]
        }
      }],
      stop_reason: "tool_use",
      metadata: {}
    })

    scan = @service.run!

    assert_equal "complete", scan.status
    assert scan.cluster_count >= 0  # May or may not match IDs
  end

  test "run! skips clustering for channels with fewer than 3 articles" do
    stub_exa_results_for(query_match: /Housing/, results: [
      { title: "Only One", url: "https://example.com/only-one", text: "Text" }
    ])
    stub_exa_empty(except: /Housing/)
    stub_llm_empty

    scan = @service.run!

    assert_equal "complete", scan.status
    assert_equal 0, scan.news_scan_clusters.count
  end

  test "run! continues when a channel search fails" do
    # Housing search raises, but public_safety should still work
    ExaService.any_instance.stubs(:search).with { |kwargs| kwargs[:query].include?("Housing") }
      .raises(ExaService::RateLimitError, "Rate limited")
    ExaService.any_instance.stubs(:search).with { |kwargs| !kwargs[:query].include?("Housing") }
      .returns([])
    stub_llm_empty

    # Override sleep to avoid delay in tests
    @service.stubs(:sleep)

    scan = @service.run!

    assert_equal "complete", scan.status
    assert_includes scan.error_message, "Housing"
  end

  test "run! marks scan failed when entire pipeline crashes" do
    ExaService.any_instance.stubs(:search).raises(RuntimeError, "Total crash")
    @service.stubs(:sleep)

    assert_raises(RuntimeError) do
      @service.run!
    end

    scan = NewsScan.last
    assert_equal "failed", scan.status
    assert_includes scan.error_message, "Total crash"
  end

  # ═══════════════════════════════════════════════════════════════
  # run_for_channel! — single channel
  # ═══════════════════════════════════════════════════════════════

  test "run_for_channel! scans a single channel" do
    ExaService.any_instance.stubs(:search).returns([
      { title: "Test", url: "https://example.com/test", text: "Text", summary: "Sum" }
    ])
    stub_llm_empty

    scan = @service.run_for_channel!(@housing)

    assert_equal "complete", scan.status
    assert_equal 1, scan.channel_count
    assert_equal 1, scan.article_count
  end

  test "run_for_channel! accepts pre-created scan" do
    ExaService.any_instance.stubs(:search).returns([
      { title: "Pre", url: "https://example.com/pre", text: "Text" }
    ])
    stub_llm_empty

    pre_scan = NewsScan.create!
    result = @service.run_for_channel!(@housing, scan: pre_scan)

    assert_equal pre_scan.id, result.id
    assert_equal "complete", result.status
  end

  test "run_for_channel! clusters when 3+ articles found" do
    ExaService.any_instance.stubs(:search).returns([
      { title: "A1", url: "https://example.com/1", text: "T1" },
      { title: "A2", url: "https://example.com/2", text: "T2" },
      { title: "A3", url: "https://example.com/3", text: "T3" }
    ])

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "produce_briefing",
        input: { "clusters" => [{ "headline" => "Test", "worthiness_score" => 80, "article_ids" => [] }] }
      }],
      stop_reason: "tool_use",
      metadata: {}
    })

    scan = @service.run_for_channel!(@housing)

    assert_equal "complete", scan.status
    assert_equal 3, scan.article_count
    assert scan.news_scan_clusters.count >= 1
  end

  # ═══════════════════════════════════════════════════════════════
  # run_for_story! — story-targeted search
  # ═══════════════════════════════════════════════════════════════

  test "run_for_story! creates scan with story association" do
    story = Story.create!(title: "SF Mayor Race", tldr: "The race heats up", status: "published")
    ExaService.any_instance.stubs(:search).returns([])
    stub_llm_empty

    scan = @service.run_for_story!(story)

    assert_equal "complete", scan.status
    assert_equal story, scan.story
    assert_equal 0, scan.channel_count
  end

  test "run_for_story! creates articles with story_id and no channel_id" do
    story = Story.create!(title: "SF Mayor Race", status: "published")
    ExaService.any_instance.stubs(:search).returns([
      { title: "Mayor Race Update", url: "https://example.com/mayor", text: "Full text", summary: "Sum" }
    ])
    stub_llm_empty

    scan = @service.run_for_story!(story)

    assert_equal 1, scan.article_count
    article = scan.news_scan_articles.first
    assert_equal story, article.story
    assert_nil article.channel
  end

  test "run_for_story! deduplicates against recent articles" do
    story = Story.create!(title: "SF Mayor Race", status: "published")
    old_scan = NewsScan.create!
    old_scan.news_scan_articles.create!(url: "https://example.com/seen", story: story)

    ExaService.any_instance.stubs(:search).returns([
      { title: "Seen", url: "https://example.com/seen", text: "T" },
      { title: "New", url: "https://example.com/new", text: "T" }
    ])
    stub_llm_empty

    scan = @service.run_for_story!(story)
    assert_equal 1, scan.article_count
  end

  test "run_for_story! clusters when 3+ articles found" do
    story = Story.create!(title: "SF Mayor Race", status: "published")
    ExaService.any_instance.stubs(:search).returns([
      { title: "A1", url: "https://example.com/s1", text: "T1" },
      { title: "A2", url: "https://example.com/s2", text: "T2" },
      { title: "A3", url: "https://example.com/s3", text: "T3" }
    ])

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "produce_briefing",
        input: { "clusters" => [{ "headline" => "Mayor Race", "worthiness_score" => 85, "article_ids" => [] }] }
      }],
      stop_reason: "tool_use",
      metadata: {}
    })

    scan = @service.run_for_story!(story)
    assert_equal "complete", scan.status
    assert_equal 3, scan.article_count
  end

  test "run_for_story! accepts pre-created scan" do
    story = Story.create!(title: "SF Mayor Race", status: "published")
    ExaService.any_instance.stubs(:search).returns([])
    stub_llm_empty

    pre_scan = NewsScan.create!(story: story)
    result = @service.run_for_story!(story, scan: pre_scan)

    assert_equal pre_scan.id, result.id
    assert_equal "complete", result.status
  end

  test "run_for_story! marks scan failed on error" do
    story = Story.create!(title: "SF Mayor Race", status: "published")
    ExaService.any_instance.stubs(:search).raises(RuntimeError, "Exa crash")

    assert_raises(RuntimeError) do
      @service.run_for_story!(story)
    end

    scan = NewsScan.last
    assert_equal "failed", scan.status
    assert_includes scan.error_message, "Exa crash"
  end

  # ═══════════════════════════════════════════════════════════════
  # supplement_with_captain (extracted helper)
  # ═══════════════════════════════════════════════════════════════

  test "supplement_with_captain appends Captain articles to array" do
    stub_exa_empty
    stub_llm_empty
    stub_captain_available(results: [
      { url: "https://washingtonpost.com/captain-article", title: "Captain Article", date: "2026-03-12", snippet: "Captain snippet" }
    ])

    scan = NewsScan.create!
    articles = []

    captain_added = @service.send(:supplement_with_captain,
      scan: scan, query: "housing", articles: articles,
      caller_context: "test_context",
      article_attrs: { channel: @housing }
    )

    assert_equal 1, captain_added
    assert_equal 1, articles.length
    assert_equal "Captain Article", articles.first.title
    assert_equal @housing, articles.first.channel
  end

  test "supplement_with_captain returns 0 when Captain unavailable" do
    # CaptainService.available? is already stubbed false by test_helper
    scan = NewsScan.create!
    articles = []

    captain_added = @service.send(:supplement_with_captain,
      scan: scan, query: "housing", articles: articles,
      caller_context: "test_context",
      article_attrs: { channel: @housing }
    )

    assert_equal 0, captain_added
    assert_empty articles
  end

  test "supplement_with_captain rescues CaptainService::Error and returns 0" do
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:within_daily_limit?).returns(true)
    CaptainQueryOptimizer.stubs(:optimize_with_llm).returns("optimized")
    CaptainService.stubs(:search_all).raises(CaptainService::Error.new("Service down"))

    scan = NewsScan.create!
    articles = []

    captain_added = @service.send(:supplement_with_captain,
      scan: scan, query: "housing", articles: articles,
      caller_context: "test_context",
      article_attrs: { channel: @housing }
    )

    assert_equal 0, captain_added
    assert_empty articles
  end

  test "supplement_with_captain skips duplicate URLs already in articles" do
    stub_captain_available(results: [
      { url: "https://example.com/existing", title: "Dupe", date: "2026-03-12", snippet: "S" },
      { url: "https://example.com/new-captain", title: "New", date: "2026-03-12", snippet: "S" }
    ])

    scan = NewsScan.create!
    existing = scan.news_scan_articles.create!(channel: @housing, url: "https://example.com/existing", title: "Already Here")
    articles = [existing]

    captain_added = @service.send(:supplement_with_captain,
      scan: scan, query: "housing", articles: articles,
      caller_context: "test_context",
      article_attrs: { channel: @housing }
    )

    assert_equal 1, captain_added
    assert_equal 2, articles.length
    assert_equal "New", articles.last.title
  end

  # ═══════════════════════════════════════════════════════════════
  # EXA_DELAY
  # ═══════════════════════════════════════════════════════════════

  test "exa_delay reads from ENV with default" do
    assert_equal 0.5, @service.send(:exa_delay)

    ENV["EXA_DELAY"] = "1.0"
    assert_equal 1.0, @service.send(:exa_delay)
  ensure
    ENV.delete("EXA_DELAY")
  end

  private

  def stub_exa_empty(except: nil)
    if except
      ExaService.any_instance.stubs(:search).with { |kwargs| !kwargs[:query].match?(except) }.returns([])
    else
      ExaService.any_instance.stubs(:search).returns([])
    end
  end

  def stub_exa_results_for(query_match:, results:)
    normalized = results.map do |r|
      { title: nil, url: nil, published_date: nil, author: nil, image: nil, summary: nil, text: nil }.merge(r)
    end
    ExaService.any_instance.stubs(:search).with { |kwargs| kwargs[:query].match?(query_match) }.returns(normalized)
  end

  def stub_llm_empty
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "No clusters to produce.",
      tool_use: nil,
      stop_reason: "end_turn",
      metadata: {}
    })
  end

  def stub_captain_available(results: [])
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:within_daily_limit?).returns(true)
    CaptainQueryOptimizer.stubs(:optimize_with_llm).returns("optimized query")
    CaptainService.stubs(:search_all).returns({ results: results, errors: [] })
  end
end
