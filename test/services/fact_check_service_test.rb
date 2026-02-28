require "test_helper"

class FactCheckServiceTest < ActiveSupport::TestCase
  setup do
    @body = <<~BODY
      San Francisco's Board of Supervisors voted 8-3 to approve the new housing policy on January 15, 2026.
      The policy is expected to create 50,000 new housing units over the next decade.
      According to the SF Chronicle, Mayor Breed called it "the most significant housing legislation in a generation."
      The median home price in San Francisco is currently $1.4 million.
    BODY

    @config = {
      enabled: true,
      max_claims_per_blast: 15,
      concurrency_limit: 3,
      concurrency_timeout: 30,
      blast_timeout: 15,
      min_body_words: 10,
      min_relevance_score: 0.3,
      min_advisory_confidence: 0.6,
      blocked_domains: ["medium.com"]
    }
    AppConstants.stubs(:fact_check).returns(@config)

    # Stub the semaphore
    FactCheckService::SEMAPHORE.stubs(:try_acquire).returns(true)
    FactCheckService::SEMAPHORE.stubs(:release)

    # Default: stub search services as unavailable
    WebSearchService.stubs(:available?).returns(false)
    CaptainService.stubs(:available?).returns(false)
  end

  # ─────────────────────────────────────────────────────────
  # GATE CHECKS
  # ─────────────────────────────────────────────────────────

  test "skips when body is too short" do
    @config[:min_body_words] = 1000
    service = FactCheckService.new(body: "Too short.", mode: :editor)

    result = service.check

    assert_equal "body_too_short", result["skipped"]
    assert_equal 0, result["summary"]["total"]
    assert result["ran_at"].present?
  end

  # ─────────────────────────────────────────────────────────
  # FULL PIPELINE (stubbed LLM + search)
  # ─────────────────────────────────────────────────────────

  test "returns structured result with items and summary" do
    service = FactCheckService.new(body: @body, mode: :editor)

    # Stub the private pipeline methods
    service.stubs(:extract_claims).returns([
      { id: "claim_1", text: "voted 8-3", category: "statistic", context_sentence: "Board voted 8-3", has_existing_link: false, existing_link_url: "" },
      { id: "claim_2", text: "$1.4 million", category: "statistic", context_sentence: "Median price $1.4 million", has_existing_link: false, existing_link_url: "" }
    ])
    service.stubs(:parallel_evidence_blast).returns({
      "claim_1" => { sources: [], link_status: nil },
      "claim_2" => { sources: [], link_status: nil }
    })
    service.stubs(:condense_evidence).returns({
      "claim_1" => { supporting: "8-3 vote confirmed", contradicting: "", best_source_url: "https://sfchron.com", best_source_title: "SF Chronicle" },
      "claim_2" => { supporting: "Zillow reports $1.38M", contradicting: "Slightly off", best_source_url: "https://zillow.com", best_source_title: "Zillow" }
    })
    service.stubs(:judge_claims).returns([
      { "id" => "fc_1", "claim_id" => "claim_1", "confidence" => 0.9, "type" => "verified", "severity" => "green", "category" => "factual_error", "commentary" => "8-3 vote confirmed", "context_sentence" => "Board voted 8-3", "source_url" => "https://sfchron.com", "source_title" => "SF Chronicle", "current_text" => nil, "proposed_text" => nil },
      { "id" => "fc_2", "claim_id" => "claim_2", "confidence" => 0.7, "type" => "advisory", "severity" => "yellow", "category" => "unsourced", "commentary" => "Price slightly off", "context_sentence" => "Median price", "current_text" => nil, "proposed_text" => nil, "source_url" => nil, "source_title" => nil }
    ])

    result = service.check

    assert result["items"].is_a?(Array)
    assert_equal 2, result["items"].size
    assert_equal 2, result["summary"]["total"]
    assert_equal 1, result["summary"]["verified"]
    assert_equal 1, result["summary"]["advisory"]
    assert_equal 1, result["summary"]["green"]
    assert_equal 1, result["summary"]["yellow"]
    assert result["ran_at"].present?
    assert result["duration_seconds"].is_a?(Numeric)
  end

  test "returns actionable items with current_text and proposed_text" do
    service = FactCheckService.new(body: @body, mode: :editor)

    service.stubs(:extract_claims).returns([
      { id: "claim_1", text: "$20 billion", category: "statistic", context_sentence: "Lost $20 billion", has_existing_link: false, existing_link_url: "" }
    ])
    service.stubs(:parallel_evidence_blast).returns({
      "claim_1" => { sources: [], link_status: nil }
    })
    service.stubs(:condense_evidence).returns({})
    service.stubs(:judge_claims).returns([
      { "id" => "fc_1", "type" => "actionable", "severity" => "red", "category" => "factual_error",
        "commentary" => "Market cap loss was ~$17-18B not $20B",
        "current_text" => "lost $20 billion", "proposed_text" => "fell nearly 20%",
        "context_sentence" => "Lost $20 billion", "source_url" => "https://reuters.com", "source_title" => "Reuters" }
    ])

    result = service.check

    item = result["items"].first
    assert_equal "actionable", item["type"]
    assert_equal "red", item["severity"]
    assert_equal "lost $20 billion", item["current_text"]
    assert_equal "fell nearly 20%", item["proposed_text"]
    assert_equal 1, result["summary"]["red"]
    assert_equal 1, result["summary"]["actionable"]
  end

  test "returns empty result when no claims found" do
    service = FactCheckService.new(body: @body, mode: :editor)
    service.stubs(:extract_claims).returns([])

    result = service.check

    assert_equal "no_claims", result["skipped"]
    assert_equal 0, result["summary"]["total"]
  end

  # ─────────────────────────────────────────────────────────
  # SEMAPHORE
  # ─────────────────────────────────────────────────────────

  test "raises when semaphore times out" do
    FactCheckService::SEMAPHORE.unstub(:try_acquire)
    FactCheckService::SEMAPHORE.stubs(:try_acquire).returns(false)

    assert_raises(RuntimeError, /semaphore timeout/) do
      FactCheckService.new(body: @body, mode: :editor).check
    end
  end

  # ─────────────────────────────────────────────────────────
  # EXTRACTION (LLM integration)
  # ─────────────────────────────────────────────────────────

  test "extract_claims parses LLM tool response" do
    service = FactCheckService.new(body: @body, mode: :editor)

    llm_response = {
      content: "",
      tool_use: [{
        id: "tu_1", name: "report_claims",
        input: {
          "claims" => [
            { "text" => "voted 8-3", "category" => "statistic", "context_sentence" => "Board voted 8-3", "has_existing_link" => false },
            { "text" => "", "category" => "statistic", "context_sentence" => "empty claim", "has_existing_link" => false }
          ]
        }
      }],
      metadata: { model: "test", input_tokens: 100, output_tokens: 50, latency_ms: 100 }
    }
    LlmClient.any_instance.stubs(:chat).returns(llm_response)

    claims = service.send(:extract_claims)

    assert_equal 1, claims.size, "Should filter out blank claims"
    assert_equal "voted 8-3", claims.first[:text]
    assert_equal "claim_1", claims.first[:id]
  end

  test "extract_claims returns empty array when no tool_use" do
    service = FactCheckService.new(body: @body, mode: :editor)

    LlmClient.any_instance.stubs(:chat).returns({
      content: "No claims found", tool_use: nil,
      metadata: { model: "test", input_tokens: 100, output_tokens: 50, latency_ms: 100 }
    })

    claims = service.send(:extract_claims)
    assert_equal [], claims
  end

  # ─────────────────────────────────────────────────────────
  # JUDGMENT (LLM integration)
  # ─────────────────────────────────────────────────────────

  test "judge_claims assigns sequential fc_N ids" do
    service = FactCheckService.new(body: @body, mode: :editor)

    llm_response = {
      content: "",
      tool_use: [{
        id: "tu_1", name: "report_fact_check",
        input: {
          "items" => [
            { "type" => "verified", "severity" => "green", "category" => "factual_error", "commentary" => "ok", "context_sentence" => "ctx1" },
            { "type" => "advisory", "severity" => "yellow", "category" => "unsourced", "commentary" => "check", "context_sentence" => "ctx2" }
          ]
        }
      }],
      metadata: { model: "test", input_tokens: 100, output_tokens: 50, latency_ms: 100 }
    }
    LlmClient.any_instance.stubs(:chat).returns(llm_response)

    items = service.send(:judge_claims, [], {})

    assert_equal "fc_1", items[0]["id"]
    assert_equal "fc_2", items[1]["id"]
  end

  # ─────────────────────────────────────────────────────────
  # SEARCH INTEGRATION
  # ─────────────────────────────────────────────────────────

  test "parallel_evidence_blast searches Exa when available" do
    WebSearchService.unstub(:available?)
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.expects(:search).with(
      "voted 8-3", num_results: 3, include_content: true, category: "news"
    ).returns({
      results: [{ title: "Vote Article", url: "https://news.com/vote", content: "8-3 vote text", score: 0.8 }]
    })

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "voted 8-3", has_existing_link: false, existing_link_url: "" }]

    evidence = service.send(:parallel_evidence_blast, claims)

    assert evidence["claim_1"][:sources].any? { |s| s[:source] == "exa" }
  end

  test "parallel_evidence_blast filters blocked domains" do
    WebSearchService.unstub(:available?)
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns({
      results: [
        { title: "Good", url: "https://news.com/good", content: "good", score: 0.8 },
        { title: "Blocked", url: "https://medium.com/bad", content: "bad", score: 0.9 }
      ]
    })

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false, existing_link_url: "" }]

    evidence = service.send(:parallel_evidence_blast, claims)

    urls = evidence["claim_1"][:sources].map { |s| s[:url] }
    assert_includes urls, "https://news.com/good"
    refute_includes urls, "https://medium.com/bad"
  end

  test "parallel_evidence_blast gracefully handles Exa errors" do
    WebSearchService.unstub(:available?)
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).raises(StandardError.new("API error"))

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false, existing_link_url: "" }]

    evidence = service.send(:parallel_evidence_blast, claims)

    assert_equal [], evidence["claim_1"][:sources]
  end

  test "parallel_evidence_blast caps at max_claims_per_blast" do
    @config[:max_claims_per_blast] = 2
    WebSearchService.unstub(:available?)
    WebSearchService.stubs(:available?).returns(true)

    search_count = 0
    WebSearchService.stubs(:search).with { search_count += 1; true }.returns({ results: [] })

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = 5.times.map { |i| { id: "claim_#{i + 1}", text: "claim #{i}", has_existing_link: false, existing_link_url: "" } }

    service.send(:parallel_evidence_blast, claims)

    assert_equal 2, search_count, "Should only search max_claims_per_blast claims"
  end

  # ─────────────────────────────────────────────────────────
  # TOOL_LOG OBSERVABILITY
  # ─────────────────────────────────────────────────────────

  test "tool_log present on full pipeline result" do
    service = FactCheckService.new(body: @body, mode: :editor)

    service.stubs(:extract_claims).returns([
      { id: "claim_1", text: "voted 8-3", category: "statistic", context_sentence: "Board voted 8-3", has_existing_link: false, existing_link_url: "" }
    ])
    service.stubs(:parallel_evidence_blast).returns({
      "claim_1" => { sources: [], link_status: nil }
    })
    service.stubs(:condense_evidence).returns({})
    service.stubs(:judge_claims).returns([
      { "id" => "fc_1", "type" => "verified", "severity" => "green", "category" => "factual_error", "commentary" => "ok", "context_sentence" => "ctx" }
    ])

    result = service.check

    assert result["tool_log"].is_a?(Hash), "tool_log should be a Hash"
    assert result["tool_log"]["started_at"].present?, "tool_log should have started_at"
  end

  test "tool_log present on early return (body too short)" do
    @config[:min_body_words] = 1000
    service = FactCheckService.new(body: "Short.", mode: :editor)

    result = service.check

    assert result["tool_log"].is_a?(Hash), "tool_log should be present on early return"
    assert result["tool_log"]["services"].is_a?(Hash), "services should be logged even on early return"
  end

  test "tool_log present on early return (no claims)" do
    service = FactCheckService.new(body: @body, mode: :editor)
    service.stubs(:extract_claims).returns([])

    result = service.check

    assert result["tool_log"].is_a?(Hash)
    assert result["tool_log"]["started_at"].present?
  end

  test "tool_log services has availability for all providers" do
    service = FactCheckService.new(body: @body, mode: :editor)
    service.stubs(:extract_claims).returns([])

    result = service.check

    services = result["tool_log"]["services"]
    %w[exa captain grok x_api].each do |provider|
      assert services.key?(provider), "services should include #{provider}"
      assert [true, false].include?(services[provider]["available"]), "#{provider} should have boolean available"
    end
  end

  test "tool_log llm_calls populated after full pipeline" do
    service = FactCheckService.new(body: @body, mode: :editor)

    llm_response = {
      content: "",
      tool_use: [{ id: "tu_1", name: "report_claims", input: { "claims" => [
        { "text" => "voted 8-3", "category" => "statistic", "context_sentence" => "Board voted 8-3", "has_existing_link" => false }
      ] } }],
      metadata: { model: "test", input_tokens: 100, output_tokens: 50, latency_ms: 100 },
      usage: { input_tokens: 100, output_tokens: 50 }
    }
    condense_response = {
      content: "",
      tool_use: [{ id: "tu_2", name: "condense_evidence", input: { "condensed" => [] } }],
      metadata: { model: "test", input_tokens: 50, output_tokens: 30, latency_ms: 50 },
      usage: { input_tokens: 50, output_tokens: 30 }
    }
    judge_response = {
      content: "",
      tool_use: [{ id: "tu_3", name: "report_fact_check", input: { "items" => [
        { "type" => "verified", "severity" => "green", "category" => "factual_error", "commentary" => "ok", "context_sentence" => "ctx" }
      ] } }],
      metadata: { model: "test", input_tokens: 200, output_tokens: 100, latency_ms: 200 },
      usage: { input_tokens: 200, output_tokens: 100 }
    }

    # Opus called twice (extraction + judgment), Haiku once (condensation)
    opus_adapter = mock("opus_adapter")
    haiku_adapter = mock("haiku_adapter")

    LlmClient.any_instance.stubs(:chat).returns(llm_response).then.returns(condense_response).then.returns(judge_response)

    result = service.check

    llm_calls = result["tool_log"]["llm_calls"]
    assert_equal 3, llm_calls.size, "Should have 3 LLM calls (extraction, condensation, judgment)"
    assert_equal "extraction", llm_calls[0]["phase"]
    assert_equal "condensation", llm_calls[1]["phase"]
    assert_equal "judgment", llm_calls[2]["phase"]

    llm_calls.each do |call|
      assert call["started_at"].present?, "LLM call should have started_at"
      assert call["duration_ms"].is_a?(Integer), "LLM call should have duration_ms"
      assert call["model"].present?, "LLM call should have model"
    end
  end

  test "tool_log evidence_blast populated per claim" do
    WebSearchService.unstub(:available?)
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns({ results: [] })

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [
      { id: "claim_1", text: "voted 8-3", has_existing_link: false, existing_link_url: "" },
      { id: "claim_2", text: "$1.4 million", has_existing_link: false, existing_link_url: "" }
    ]

    service.send(:parallel_evidence_blast, claims)

    blast_log = service.instance_variable_get(:@tool_log)["evidence_blast"]
    assert_equal 2, blast_log.size, "Should have one log entry per claim"

    blast_log.each do |entry|
      assert entry["claim_id"].present?
      assert entry["claim_text"].present?
      assert entry["exa"].is_a?(Hash)
      assert entry["captain"].is_a?(Hash)
      assert entry["grok"].is_a?(Hash)
      assert entry["total_sources"].is_a?(Integer)
    end
  end

  # ─────────────────────────────────────────────────────────
  # GROK X_SEARCH INTEGRATION
  # ─────────────────────────────────────────────────────────

  test "parallel_evidence_blast calls Grok for attribution claims" do
    # Stub credentials so GrokSearchService initializes
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns("test-key")
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)

    grok_mock = mock("grok_search_service")
    grok_mock.stubs(:x_search).returns([
      { author: "sfmayor", text: "Big announcement today", url: "https://x.com/sfmayor/status/123" }
    ])
    GrokSearchService.stubs(:new).returns(grok_mock)

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "Mayor said X", category: "attribution", has_existing_link: false, existing_link_url: "" }]

    evidence = service.send(:parallel_evidence_blast, claims)

    grok_sources = evidence["claim_1"][:sources].select { |s| s[:source] == "grok" }
    assert_equal 1, grok_sources.size
    assert_equal "@sfmayor", grok_sources.first[:title]
    assert_equal "https://x.com/sfmayor/status/123", grok_sources.first[:url]
  end

  test "parallel_evidence_blast calls Grok for x.com-linked claims" do
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns("test-key")
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)

    grok_mock = mock("grok_search_service")
    grok_mock.stubs(:x_search).returns([
      { author: "tech_user", text: "Tweet about topic", url: "https://x.com/tech_user/status/456" }
    ])
    GrokSearchService.stubs(:new).returns(grok_mock)

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "Tech claim", category: "statistic", has_existing_link: true, existing_link_url: "https://x.com/tech_user/status/456" }]

    evidence = service.send(:parallel_evidence_blast, claims)

    grok_sources = evidence["claim_1"][:sources].select { |s| s[:source] == "grok" }
    assert grok_sources.any?, "Should call Grok for x.com-linked claims"
  end

  test "parallel_evidence_blast skips Grok for non-attribution non-x.com claims" do
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns("test-key")
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)

    grok_mock = mock("grok_search_service")
    grok_mock.expects(:x_search).never
    GrokSearchService.stubs(:new).returns(grok_mock)

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "a statistic", category: "statistic", has_existing_link: false, existing_link_url: "" }]

    service.send(:parallel_evidence_blast, claims)
  end

  test "parallel_evidence_blast skips Grok when API key missing" do
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)
    GrokSearchService.expects(:new).never

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "Mayor said X", category: "attribution", has_existing_link: false, existing_link_url: "" }]

    evidence = service.send(:parallel_evidence_blast, claims)

    grok_sources = evidence["claim_1"][:sources].select { |s| s[:source] == "grok" }
    assert_equal 0, grok_sources.size
  end

  test "parallel_evidence_blast handles Grok errors gracefully" do
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns("test-key")
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)

    grok_mock = mock("grok_search_service")
    grok_mock.stubs(:x_search).raises(StandardError.new("Grok API error"))
    GrokSearchService.stubs(:new).returns(grok_mock)

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "Mayor said X", category: "attribution", has_existing_link: false, existing_link_url: "" }]

    evidence = service.send(:parallel_evidence_blast, claims)

    grok_sources = evidence["claim_1"][:sources].select { |s| s[:source] == "grok" }
    assert_equal 0, grok_sources.size, "Grok error should result in no grok sources"
  end

  test "parallel_evidence_blast logs Grok search in tool_log" do
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns("test-key")
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)

    grok_mock = mock("grok_search_service")
    grok_mock.stubs(:x_search).returns([
      { author: "user1", text: "tweet text", url: "https://x.com/user1/status/789" }
    ])
    GrokSearchService.stubs(:new).returns(grok_mock)

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "Mayor said X", category: "attribution", has_existing_link: false, existing_link_url: "" }]

    service.send(:parallel_evidence_blast, claims)

    blast_log = service.instance_variable_get(:@tool_log)["evidence_blast"]
    grok_entry = blast_log.find { |e| e["claim_id"] == "claim_1" }
    assert_equal true, grok_entry["grok"]["searched"]
    assert_equal 1, grok_entry["grok"]["results"]
  end

  # ─────────────────────────────────────────────────────────
  # EMBEDDED TWEET FETCH
  # ─────────────────────────────────────────────────────────

  test "fetch_embedded_tweets returns map from body with tweet embeds" do
    body_with_tweets = <<~BODY
      Some text here. {{tweet:https://x.com/elonmusk/status/123456}} and more text.
      Also {{tweet:https://twitter.com/sfmayor/status/789012|compact}} here.
    BODY
    service = FactCheckService.new(body: body_with_tweets, mode: :editor)

    mock_api = mock("x_api")
    mock_api.stubs(:fetch_tweets).returns([
      { "id" => "123456", "text" => "Elon tweet text", "author" => { "username" => "elonmusk" } },
      { "id" => "789012", "text" => "Mayor tweet text", "author" => { "username" => "sfmayor" } }
    ])
    mock_api.stubs(:full_text).with(has_entry("id", "123456")).returns("Elon tweet text")
    mock_api.stubs(:full_text).with(has_entry("id", "789012")).returns("Mayor tweet text")
    XApiService.stubs(:new).returns(mock_api)

    result = service.send(:fetch_embedded_tweets)

    assert_equal 2, result.size
    assert_equal "Elon tweet text", result["https://x.com/elonmusk/status/123456"][:text]
    assert_equal "elonmusk", result["https://x.com/elonmusk/status/123456"][:author]
    assert_equal "Mayor tweet text", result["https://twitter.com/sfmayor/status/789012"][:text]
  end

  test "fetch_embedded_tweets returns empty hash when no embeds" do
    service = FactCheckService.new(body: "No tweets here.", mode: :editor)
    XApiService.expects(:new).never

    result = service.send(:fetch_embedded_tweets)

    assert_equal({}, result)
  end

  test "fetch_embedded_tweets rescues XApiService errors" do
    body_with_tweet = "Text {{tweet:https://x.com/user/status/111}} here."
    service = FactCheckService.new(body: body_with_tweet, mode: :editor)

    XApiService.stubs(:new).raises(RuntimeError.new("X API bearer token not configured"))

    result = service.send(:fetch_embedded_tweets)

    assert_equal({}, result)
    assert_equal "X API bearer token not configured", service.instance_variable_get(:@tool_log)["embedded_tweets"]["error"]
  end

  test "parallel_evidence_blast injects embedded tweet as primary source" do
    service = FactCheckService.new(body: @body, mode: :editor)
    embedded = {
      "https://x.com/sfmayor/status/999" => { text: "Mayor announcement", author: "sfmayor" }
    }
    claims = [
      { id: "claim_1", text: "Mayor said X", category: "attribution", has_existing_link: true,
        existing_link_url: "https://x.com/sfmayor/status/999" }
    ]

    evidence = service.send(:parallel_evidence_blast, claims, embedded_tweets: embedded)

    tweet_sources = evidence["claim_1"][:sources].select { |s| s[:source] == "embedded_tweet" }
    assert_equal 1, tweet_sources.size
    assert_equal 1.0, tweet_sources.first[:score]
    assert_equal "@sfmayor", tweet_sources.first[:title]
    assert_equal "Mayor announcement", tweet_sources.first[:content]
  end

  test "parallel_evidence_blast does not inject tweet when URL doesn't match" do
    service = FactCheckService.new(body: @body, mode: :editor)
    embedded = {
      "https://x.com/other_user/status/999" => { text: "Other tweet", author: "other_user" }
    }
    claims = [
      { id: "claim_1", text: "a statistic", category: "statistic", has_existing_link: false, existing_link_url: "" }
    ]

    evidence = service.send(:parallel_evidence_blast, claims, embedded_tweets: embedded)

    tweet_sources = evidence["claim_1"][:sources].select { |s| s[:source] == "embedded_tweet" }
    assert_equal 0, tweet_sources.size
  end

  # ─────────────────────────────────────────────────────────
  # POST-JUDGMENT FILTERS
  # ─────────────────────────────────────────────────────────

  test "filter removes advisory item when claim has existing link" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [
      { id: "claim_1", text: "test", has_existing_link: true, existing_link_url: "https://example.com" }
    ]
    items = [
      { "type" => "advisory", "severity" => "yellow", "claim_id" => "claim_1", "confidence" => 0.8, "commentary" => "Consider adding source" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 0, filtered.size
  end

  test "filter keeps advisory item when claim has no existing link" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [
      { id: "claim_1", text: "test", has_existing_link: false, existing_link_url: "" }
    ]
    items = [
      { "type" => "advisory", "severity" => "yellow", "claim_id" => "claim_1", "confidence" => 0.8, "commentary" => "Needs source" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 1, filtered.size
  end

  test "filter removes advisory item with low confidence" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false }]
    items = [
      { "type" => "advisory", "severity" => "yellow", "claim_id" => "claim_1", "confidence" => 0.3, "commentary" => "Maybe unsourced" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 0, filtered.size
  end

  test "filter keeps advisory item with confidence at threshold" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false }]
    items = [
      { "type" => "advisory", "severity" => "yellow", "claim_id" => "claim_1", "confidence" => 0.6, "commentary" => "Unsourced" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 1, filtered.size
  end

  test "filter never removes actionable items regardless of confidence" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: true }]
    items = [
      { "type" => "actionable", "severity" => "red", "claim_id" => "claim_1", "confidence" => 0.1, "commentary" => "Error found" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 1, filtered.size
  end

  test "filter never removes verified items" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: true }]
    items = [
      { "type" => "verified", "severity" => "green", "claim_id" => "claim_1", "confidence" => 0.9, "commentary" => "Confirmed" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 1, filtered.size
  end

  test "filter populates tool_log with filter stats" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [
      { id: "claim_1", text: "test", has_existing_link: true },
      { id: "claim_2", text: "test2", has_existing_link: false }
    ]
    items = [
      { "type" => "advisory", "severity" => "yellow", "claim_id" => "claim_1", "confidence" => 0.8, "commentary" => "Linked" },
      { "type" => "advisory", "severity" => "yellow", "claim_id" => "claim_2", "confidence" => 0.2, "commentary" => "Low conf" },
      { "type" => "verified", "severity" => "green", "claim_id" => "claim_1", "confidence" => 0.9, "commentary" => "OK" }
    ]

    service.send(:apply_post_judgment_filters, items, claims)

    filters = service.instance_variable_get(:@tool_log)["filters_applied"]
    assert_equal 3, filters["original_count"]
    assert_equal 2, filters["filtered_count"]
    assert_equal 0.6, filters["min_advisory_confidence"]
  end

  test "judge_claims includes claim_id and confidence in output" do
    service = FactCheckService.new(body: @body, mode: :editor)

    llm_response = {
      content: "",
      tool_use: [{
        id: "tu_1", name: "report_fact_check",
        input: {
          "items" => [
            { "claim_id" => "claim_1", "confidence" => 0.85, "type" => "verified", "severity" => "green",
              "category" => "factual_error", "commentary" => "ok", "context_sentence" => "ctx1" },
            { "claim_id" => "claim_2", "confidence" => 0.4, "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "check", "context_sentence" => "ctx2" }
          ]
        }
      }],
      metadata: { model: "test", input_tokens: 100, output_tokens: 50, latency_ms: 100 },
      usage: { input_tokens: 100, output_tokens: 50 }
    }
    LlmClient.any_instance.stubs(:chat).returns(llm_response)

    items = service.send(:judge_claims, [], {})

    assert_equal "claim_1", items[0]["claim_id"]
    assert_in_delta 0.85, items[0]["confidence"], 0.001
    assert_equal "claim_2", items[1]["claim_id"]
    assert_in_delta 0.4, items[1]["confidence"], 0.001
  end

  # ─────────────────────────────────────────────────────────
  # RESULT STRUCTURE
  # ─────────────────────────────────────────────────────────

  test "build_result computes correct summary" do
    service = FactCheckService.new(body: @body, mode: :editor)

    items = [
      { "type" => "actionable", "severity" => "red" },
      { "type" => "actionable", "severity" => "yellow" },
      { "type" => "advisory", "severity" => "yellow" },
      { "type" => "verified", "severity" => "green" },
      { "type" => "verified", "severity" => "green" }
    ]

    result = service.send(:build_result, items)

    assert_equal 5, result["summary"]["total"]
    assert_equal 2, result["summary"]["actionable"]
    assert_equal 1, result["summary"]["advisory"]
    assert_equal 2, result["summary"]["verified"]
    assert_equal 1, result["summary"]["red"]
    assert_equal 2, result["summary"]["yellow"]
    assert_equal 2, result["summary"]["green"]
  end
end
