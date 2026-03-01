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

  test "retries extraction when first pass returns 0 claims" do
    service = FactCheckService.new(body: @body, mode: :editor)

    empty_response = {
      content: "", tool_use: nil,
      metadata: { model: "test", input_tokens: 100, output_tokens: 10, latency_ms: 100 },
      usage: { input_tokens: 100, output_tokens: 10 }
    }
    retry_response = {
      content: "",
      tool_use: [{
        id: "tu_1", name: "report_claims",
        input: { "claims" => [
          { "text" => "voted 8-3", "category" => "statistic", "context_sentence" => "Board voted 8-3", "has_existing_link" => false }
        ] }
      }],
      metadata: { model: "test", input_tokens: 200, output_tokens: 50, latency_ms: 200 },
      usage: { input_tokens: 200, output_tokens: 50 }
    }

    # First call (extraction) returns empty, second call (retry) returns claims
    call_count = 0
    LlmClient.any_instance.stubs(:chat).with { |**args|
      call_count += 1
      true
    }.returns(empty_response).then.returns(retry_response).then.returns({
      content: "", tool_use: [{ id: "tu_3", name: "condense_evidence", input: { "condensed" => [] } }],
      metadata: { model: "test", input_tokens: 50, output_tokens: 30, latency_ms: 50 },
      usage: { input_tokens: 50, output_tokens: 30 }
    }).then.returns({
      content: "", tool_use: [{ id: "tu_4", name: "report_fact_check", input: { "items" => [
        { "claim_id" => "claim_1", "confidence" => 0.9, "type" => "verified", "severity" => "green", "category" => "factual_error", "commentary" => "ok", "context_sentence" => "ctx" }
      ] } }],
      metadata: { model: "test", input_tokens: 100, output_tokens: 50, latency_ms: 100 },
      usage: { input_tokens: 100, output_tokens: 50 }
    })

    result = service.check

    assert result["tool_log"]["extraction_retry"], "Should record extraction retry in tool_log"
    assert result["items"].size >= 1, "Should produce items after retry"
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
    WebSearchService.expects(:search).with { |query, **_opts|
      query.include?("voted 8-3")  # Query expansion adds context, but claim text is always present
    }.returns({
      results: [{ title: "Vote Article", url: "https://news.com/vote", content: "8-3 vote text", score: 0.8 }]
    })

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "voted 8-3", context_sentence: "Board of Supervisors voted 8-3", has_existing_link: false, existing_link_url: "" }]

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

    # Stub XApiService.new BEFORE creating the service so @x_api gets set in constructor
    mock_api = mock("x_api")
    mock_api.stubs(:fetch_tweets).returns([
      { "id" => "123456", "text" => "Elon tweet text", "author" => { "username" => "elonmusk" } },
      { "id" => "789012", "text" => "Mayor tweet text", "author" => { "username" => "sfmayor" } }
    ])
    mock_api.stubs(:full_text).with(has_entry("id", "123456")).returns("Elon tweet text")
    mock_api.stubs(:full_text).with(has_entry("id", "789012")).returns("Mayor tweet text")
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns("test-token")
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns(nil)
    XApiService.stubs(:new).returns(mock_api)

    service = FactCheckService.new(body: body_with_tweets, mode: :editor)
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

  test "fetch_embedded_tweets rescues when X API not available" do
    body_with_tweet = "Text {{tweet:https://x.com/user/status/111}} here."
    # Don't set bearer_token → @x_api stays nil → raises "X API not available"
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns(nil)

    service = FactCheckService.new(body: body_with_tweet, mode: :editor)
    result = service.send(:fetch_embedded_tweets)

    assert_equal({}, result)
    assert_equal "X API not available", service.instance_variable_get(:@tool_log)["embedded_tweets"]["error"]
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

  test "auto-flags unjudged claims with specific numbers" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [
      { id: "claim_1", text: "ridership is down 40%", category: "statistic", context_sentence: "BART ridership down 40%", has_existing_link: false },
      { id: "claim_2", text: "$30 million per month", category: "statistic", context_sentence: "Burning $30 million", has_existing_link: false },
      { id: "claim_3", text: "an opinion about transit", category: "cause_effect", context_sentence: "Transit is important", has_existing_link: false }
    ]
    # No items from judge — all claims were skipped
    items = []

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    auto_items = filtered.select { |i| i["id"].to_s.start_with?("fc_auto_") }
    assert_equal 2, auto_items.size, "Should auto-flag the two claims with specific numbers"
    assert auto_items.all? { |i| i["type"] == "advisory" && i["severity"] == "yellow" }
    assert auto_items.all? { |i| i["category"] == "unsourced" }
  end

  test "auto-flag skips claims with existing links" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [
      { id: "claim_1", text: "cost $2.3 million", category: "statistic", context_sentence: "Cost $2.3 million", has_existing_link: true, existing_link_url: "https://example.com" }
    ]
    items = []

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 0, filtered.size, "Should not auto-flag claims with existing links"
  end

  test "auto-flag skips claims already judged" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [
      { id: "claim_1", text: "cost $2.3 million", category: "statistic", context_sentence: "Cost", has_existing_link: false }
    ]
    items = [
      { "type" => "verified", "severity" => "green", "claim_id" => "claim_1", "confidence" => 0.9, "commentary" => "Confirmed" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    auto_items = filtered.select { |i| i["id"].to_s.start_with?("fc_auto_") }
    assert_equal 0, auto_items.size, "Should not auto-flag claims already judged"
  end

  test "auto-flag items bypass confidence floor filter" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [
      { id: "claim_1", text: "cost $2.3 million", category: "statistic", context_sentence: "Cost", has_existing_link: false }
    ]
    # Start with no items — auto-flagging will add one with confidence 0.5
    items = []

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    # Auto-flagged item has confidence 0.5, below min_advisory_confidence of 0.6
    # But it should NOT be filtered out
    auto_items = filtered.select { |i| i["id"].to_s.start_with?("fc_auto_") }
    assert_equal 1, auto_items.size, "Auto-flagged items should bypass confidence floor"
    assert_equal 0.5, auto_items.first["confidence"]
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

  # ─────────────────────────────────────────────────────
  # BUNDLE SOURCE CROSS-REFERENCE
  # ─────────────────────────────────────────────────────

  test "bundle cross-reference finds matching sources from content_bundle" do
    # Create mock post with content_bundle
    mock_source = mock("content_source")
    mock_source.stubs(:ai_readable_content).returns("The Board of Supervisors voted 8-3 to approve the housing plan in January 2026.")
    mock_source.stubs(:title).returns("SF Chronicle Article")
    mock_source.stubs(:source_url).returns("https://sfchronicle.com/article")

    mock_bundle = mock("content_bundle")
    mock_bundle.stubs(:content_sources).returns([mock_source])

    mock_post = mock("post")
    mock_post.stubs(:content_bundle).returns(mock_bundle)

    service = FactCheckService.new(body: @body, mode: :editor, post: mock_post)
    claim = { text: "voted 8-3 to approve the housing plan", context_sentence: "Board voted 8-3", has_existing_link: false }

    results = service.send(:search_bundle_sources, claim)

    assert_equal 1, results.size
    assert_equal "bundle", results.first[:source]
    assert_equal "SF Chronicle Article", results.first[:title]
    assert_equal "https://sfchronicle.com/article", results.first[:url]
  end

  test "bundle cross-reference returns empty when no post" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claim = { text: "voted 8-3", context_sentence: "Board voted 8-3", has_existing_link: false }

    results = service.send(:search_bundle_sources, claim)

    assert_equal [], results
  end

  test "bundle cross-reference returns empty when claim terms don't match" do
    mock_source = mock("content_source")
    mock_source.stubs(:ai_readable_content).returns("Completely unrelated article about cooking recipes and food preparation techniques.")
    mock_source.stubs(:title).returns("Recipe Article")
    mock_source.stubs(:source_url).returns("https://example.com")

    mock_bundle = mock("content_bundle")
    mock_bundle.stubs(:content_sources).returns([mock_source])

    mock_post = mock("post")
    mock_post.stubs(:content_bundle).returns(mock_bundle)

    service = FactCheckService.new(body: @body, mode: :editor, post: mock_post)
    claim = { text: "voted 8-3 to approve the housing plan", context_sentence: "Board voted 8-3", has_existing_link: false }

    results = service.send(:search_bundle_sources, claim)

    assert_equal 0, results.size
  end

  # ─────────────────────────────────────────────────────
  # QUERY EXPANSION
  # ─────────────────────────────────────────────────────

  test "build_search_query combines claim text with context and title" do
    body = "## Housing Crisis\nSome content about housing."
    service = FactCheckService.new(body: body, mode: :editor)

    claim = { text: "voted 8-3", context_sentence: "Board of Supervisors voted 8-3 to approve", has_existing_link: false }
    query = service.send(:build_search_query, claim)

    assert_includes query, "voted 8-3"
    assert_includes query, "Board of Supervisors voted 8-3 to approve"
    assert_includes query, "Housing Crisis"
  end

  test "build_search_query omits context when same as claim text" do
    body = "## Title\nContent."
    service = FactCheckService.new(body: body, mode: :editor)

    claim = { text: "voted 8-3", context_sentence: "voted 8-3", has_existing_link: false }
    query = service.send(:build_search_query, claim)

    # Should not duplicate "voted 8-3"
    assert_equal 1, query.scan("voted 8-3").size
  end

  test "build_search_query truncates to 200 chars" do
    body = "## Title\nContent."
    service = FactCheckService.new(body: body, mode: :editor)

    claim = { text: "a" * 100, context_sentence: "b" * 100, has_existing_link: false }
    query = service.send(:build_search_query, claim)

    assert query.length <= 200
  end

  test "post_title extracts title from markdown header" do
    body = "## San Francisco Housing Vote\nContent here."
    service = FactCheckService.new(body: body, mode: :editor)

    assert_equal "San Francisco Housing Vote", service.send(:post_title)
  end

  # ─────────────────────────────────────────────────────
  # GROK WARNING
  # ─────────────────────────────────────────────────────

  test "Grok warning logged when API key missing" do
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns("test-token")

    service = FactCheckService.new(body: @body, mode: :editor)
    service.stubs(:extract_claims).returns([])

    result = service.check

    grok_log = result["tool_log"]["services"]["grok"]
    assert_equal false, grok_log["available"]
    assert_equal "xAI API key not configured", grok_log["warning"]
  end

  # ─────────────────────────────────────────────────────
  # RESULT STRUCTURE
  # ─────────────────────────────────────────────────────

  # ─────────────────────────────────────────────────────
  # X.COM LINK VALIDATION (XPost DB → API → fail)
  # ─────────────────────────────────────────────────────

  test "parallel_evidence_blast resolves x.com links from local XPost table" do
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns(nil)

    mock_xpost = mock("xpost")
    mock_xpost.stubs(:tweet_id).returns("123456")
    XPost.stubs(:find_by).with(tweet_id: "123456").returns(mock_xpost)

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{
      id: "claim_1", text: "Mayor said X", category: "attribution",
      has_existing_link: true, existing_link_url: "https://x.com/sfmayor/status/123456"
    }]

    evidence = service.send(:parallel_evidence_blast, claims)

    assert_equal true, evidence["claim_1"][:link_status][:reachable]
    assert_equal 200, evidence["claim_1"][:link_status][:status]
  end

  test "parallel_evidence_blast falls back to XPost.retrieve when not in local DB" do
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns(nil)

    XPost.stubs(:find_by).with(tweet_id: "999999").returns(nil)
    mock_retrieved = mock("retrieved_xpost")
    XPost.stubs(:retrieve).with("999999").returns(mock_retrieved)

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{
      id: "claim_1", text: "Some tweet", category: "statistic",
      has_existing_link: true, existing_link_url: "https://x.com/user/status/999999"
    }]

    evidence = service.send(:parallel_evidence_blast, claims)

    assert_equal true, evidence["claim_1"][:link_status][:reachable]
  end

  test "parallel_evidence_blast marks missing tweets as unreachable" do
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns(nil)

    XPost.stubs(:find_by).with(tweet_id: "404404").returns(nil)
    XPost.stubs(:retrieve).with("404404").returns(nil)

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{
      id: "claim_1", text: "Deleted tweet", category: "attribution",
      has_existing_link: true, existing_link_url: "https://x.com/deleted_user/status/404404"
    }]

    evidence = service.send(:parallel_evidence_blast, claims)

    assert_equal false, evidence["claim_1"][:link_status][:reachable]
    assert_equal 404, evidence["claim_1"][:link_status][:status]
  end

  test "parallel_evidence_blast uses HEAD for non-x.com URLs" do
    Rails.application.credentials.stubs(:dig).with(:x, :bearer_token).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:xai, :api_key).returns(nil)

    LinkValidatorService.expects(:validate).with(["https://sfchronicle.com/article"]).returns({
      "https://sfchronicle.com/article" => { reachable: true, status: 200 }
    })

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{
      id: "claim_1", text: "article says", category: "attribution",
      has_existing_link: true, existing_link_url: "https://sfchronicle.com/article"
    }]

    evidence = service.send(:parallel_evidence_blast, claims)

    assert_equal true, evidence["claim_1"][:link_status][:reachable]
  end

  # ─────────────────────────────────────────────────────
  # POSITION ANNOTATION
  # ─────────────────────────────────────────────────────

  test "annotate_positions finds line and column for current_text" do
    body = "Line one\nLine two has a claim here\nLine three"
    service = FactCheckService.new(body: body, mode: :editor)

    items = [
      { "current_text" => "a claim here", "context_sentence" => "Line two has a claim here" }
    ]

    result = service.send(:annotate_positions, items)

    assert result.first["position"].present?
    assert_equal 2, result.first["position"]["line"]
    assert_equal 14, result.first["position"]["col"]
    assert_equal 12, result.first["position"]["length"]
  end

  test "annotate_positions uses context_sentence when no current_text" do
    body = "First line\nSecond line with context\nThird line"
    service = FactCheckService.new(body: body, mode: :editor)

    items = [
      { "current_text" => nil, "context_sentence" => "Second line with context" }
    ]

    result = service.send(:annotate_positions, items)

    assert result.first["position"].present?
    assert_equal 2, result.first["position"]["line"]
  end

  test "annotate_positions skips items with no body match" do
    body = "Completely unrelated text"
    service = FactCheckService.new(body: body, mode: :editor)

    items = [
      { "current_text" => "this text does not exist", "context_sentence" => "also not in body" }
    ]

    result = service.send(:annotate_positions, items)

    assert_nil result.first["position"]
  end

  # ─────────────────────────────────────────────────────
  # RESULT STRUCTURE
  # ─────────────────────────────────────────────────────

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

  # ─────────────────────────────────────────────────────
  # DEDUPLICATION
  # ─────────────────────────────────────────────────────

  test "deduplicate_items collapses items with same context_sentence" do
    service = FactCheckService.new(body: @body, mode: :editor)
    items = [
      { "id" => "fc_1", "type" => "verified", "severity" => "green", "confidence" => 0.9,
        "context_sentence" => "The board voted 8-3.", "commentary" => "First" },
      { "id" => "fc_2", "type" => "verified", "severity" => "green", "confidence" => 0.8,
        "context_sentence" => "The board voted 8-3.", "commentary" => "Second" }
    ]

    result = service.send(:deduplicate_items, items)

    assert_equal 1, result.size
    assert_equal "fc_1", result.first["id"]  # higher confidence kept
    assert_equal 1, service.instance_variable_get(:@tool_log)["deduped_count"]
  end

  test "deduplicate_items keeps higher severity item" do
    service = FactCheckService.new(body: @body, mode: :editor)
    items = [
      { "id" => "fc_1", "type" => "advisory", "severity" => "green", "confidence" => 0.9,
        "context_sentence" => "Revenue grew 15%.", "commentary" => "Green" },
      { "id" => "fc_2", "type" => "advisory", "severity" => "yellow", "confidence" => 0.7,
        "context_sentence" => "Revenue grew 15%.", "commentary" => "Yellow" }
    ]

    result = service.send(:deduplicate_items, items)

    assert_equal 1, result.size
    assert_equal "fc_2", result.first["id"]  # yellow > green
  end

  test "deduplicate_items skips blank context_sentence" do
    service = FactCheckService.new(body: @body, mode: :editor)
    items = [
      { "id" => "fc_1", "type" => "verified", "severity" => "green", "confidence" => 0.9,
        "context_sentence" => "", "commentary" => "First" },
      { "id" => "fc_2", "type" => "verified", "severity" => "green", "confidence" => 0.8,
        "context_sentence" => "", "commentary" => "Second" },
      { "id" => "fc_3", "type" => "verified", "severity" => "green", "confidence" => 0.7,
        "context_sentence" => nil, "commentary" => "Third" }
    ]

    result = service.send(:deduplicate_items, items)

    assert_equal 3, result.size  # all kept — blank context not grouped
    assert_equal 0, service.instance_variable_get(:@tool_log)["deduped_count"]
  end

  test "deduplicate_items actionable beats advisory for same context" do
    service = FactCheckService.new(body: @body, mode: :editor)
    items = [
      { "id" => "fc_1", "type" => "advisory", "severity" => "yellow", "confidence" => 0.9,
        "context_sentence" => "Spending hit $2.5 billion.", "commentary" => "Advisory" },
      { "id" => "fc_2", "type" => "actionable", "severity" => "red", "confidence" => 0.85,
        "context_sentence" => "Spending hit $2.5 billion.", "commentary" => "Actionable" }
    ]

    result = service.send(:deduplicate_items, items)

    assert_equal 1, result.size
    assert_equal "fc_2", result.first["id"]  # actionable > advisory
    assert_equal 1, service.instance_variable_get(:@tool_log)["deduped_count"]
  end

  test "deduplicate_items collapses items with same current_text and proposed_text" do
    service = FactCheckService.new(body: @body, mode: :editor)
    items = [
      { "id" => "fc_1", "type" => "actionable", "severity" => "red", "confidence" => 0.9,
        "context_sentence" => "First sentence with the link.", "commentary" => "Broken link",
        "current_text" => "https://cnbc.com/article", "proposed_text" => "https://www.cnbc.com/article" },
      { "id" => "fc_2", "type" => "actionable", "severity" => "red", "confidence" => 0.85,
        "context_sentence" => "Second sentence with same link.", "commentary" => "Broken link",
        "current_text" => "https://cnbc.com/article", "proposed_text" => "https://www.cnbc.com/article" }
    ]

    result = service.send(:deduplicate_items, items)

    assert_equal 1, result.size
    assert_equal "fc_1", result.first["id"]  # higher confidence wins
    assert_equal 1, service.instance_variable_get(:@tool_log)["deduped_count"]
  end

  test "deduplicate_items keeps both when same current_text but different proposed_text" do
    service = FactCheckService.new(body: @body, mode: :editor)
    items = [
      { "id" => "fc_1", "type" => "actionable", "severity" => "red", "confidence" => 0.9,
        "context_sentence" => "Sentence one.", "commentary" => "Fix A",
        "current_text" => "broken link", "proposed_text" => "fix A" },
      { "id" => "fc_2", "type" => "actionable", "severity" => "red", "confidence" => 0.85,
        "context_sentence" => "Sentence two.", "commentary" => "Fix B",
        "current_text" => "broken link", "proposed_text" => "fix B" }
    ]

    result = service.send(:deduplicate_items, items)

    assert_equal 2, result.size  # different proposed_text = different fixes, keep both
  end
end
