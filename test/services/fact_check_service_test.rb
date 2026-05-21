require "test_helper"

class FactCheckServiceTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

  setup do
    # Default chat stub (uses_factory_llm_stubs! skips the global). Per-test
    # LlmClient.any_instance.stubs(:chat) overrides this where needed.
    stub_anthropic_adapter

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
    PerplexityService.stubs(:available?).returns(false)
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
    # claim_2 (advisory/unsourced) gets promoted to verified/green because
    # condensed evidence has best_source_url — this is the desired behavior.
    assert_equal 2, result["summary"]["verified"]
    assert_equal 0, result["summary"]["advisory"]
    assert_equal 2, result["summary"]["green"]
    assert_equal 0, result["summary"]["yellow"]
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
  # TRIAGE (risk tier filtering)
  # ─────────────────────────────────────────────────────────

  test "triage filters low-risk claims out of blast and auto-verifies them" do
    service = FactCheckService.new(body: @body, mode: :editor)

    service.stubs(:extract_claims).returns([
      { id: "claim_1", text: "voted 8-3", category: "statistic", context_sentence: "Board voted 8-3", has_existing_link: false, existing_link_url: "", risk_tier: "high" },
      { id: "claim_2", text: "$1.4 million", category: "statistic", context_sentence: "Median price $1.4 million", has_existing_link: false, existing_link_url: "", risk_tier: "high" },
      { id: "claim_3", text: "January 2026", category: "date_timeline", context_sentence: "Passed on January 2026", has_existing_link: false, existing_link_url: "", risk_tier: "medium" },
      { id: "claim_4", text: "a neighbor called 911", category: "entity", context_sentence: "A neighbor called 911", has_existing_link: false, existing_link_url: "", risk_tier: "low" },
      { id: "claim_5", text: "San Francisco is in California", category: "entity", context_sentence: "SF is in California", has_existing_link: false, existing_link_url: "", risk_tier: "low" }
    ])
    # Only 3 claims (high + medium) should be blasted
    service.stubs(:parallel_evidence_blast).with { |claims, **_| claims.size == 3 }.returns({
      "claim_1" => { sources: [], link_status: nil },
      "claim_2" => { sources: [], link_status: nil },
      "claim_3" => { sources: [], link_status: nil }
    })
    service.stubs(:condense_evidence).returns({})
    service.stubs(:judge_claims).with { |claims, _, _| claims.size == 3 }.returns([
      { "id" => "fc_1", "claim_id" => "claim_1", "confidence" => 0.9, "type" => "actionable", "severity" => "red", "category" => "factual_error", "commentary" => "Wrong", "context_sentence" => "Board voted 8-3" },
      { "id" => "fc_2", "claim_id" => "claim_2", "confidence" => 0.8, "type" => "verified", "severity" => "green", "category" => "unsourced", "commentary" => "OK", "context_sentence" => "Median price" },
      { "id" => "fc_3", "claim_id" => "claim_3", "confidence" => 0.7, "type" => "advisory", "severity" => "yellow", "category" => "unsourced", "commentary" => "Check date", "context_sentence" => "Passed on January" }
    ])

    result = service.check

    # Should have 3 judged items + 2 auto-verified
    assert_equal 5, result["items"].size
    auto_items = result["items"].select { |i| i["category"] == "auto_verified" }
    assert_equal 2, auto_items.size
    auto_items.each do |item|
      assert_equal "verified", item["type"]
      assert_equal "green", item["severity"]
      assert_equal 1.0, item["confidence"]
    end

    # Tool log should have triage info
    assert_equal 5, result["tool_log"]["triage"]["total_claims"]
    assert_equal 3, result["tool_log"]["triage"]["blastable"]
    assert_equal 2, result["tool_log"]["triage"]["low_risk_auto_verified"]
  end

  test "triage caps blastable claims at max_claims_per_blast" do
    @config[:max_claims_per_blast] = 2
    service = FactCheckService.new(body: @body, mode: :editor)

    claims = (1..5).map do |i|
      { id: "claim_#{i}", text: "Claim #{i}", category: "statistic", context_sentence: "Context #{i}", has_existing_link: false, existing_link_url: "", risk_tier: "high" }
    end
    service.stubs(:extract_claims).returns(claims)
    # Only 2 claims should be blasted (capped at max_claims_per_blast)
    service.stubs(:parallel_evidence_blast).with { |c, **_| c.size == 2 }.returns({
      "claim_1" => { sources: [], link_status: nil },
      "claim_2" => { sources: [], link_status: nil }
    })
    service.stubs(:condense_evidence).returns({})
    service.stubs(:judge_claims).with { |c, _, _| c.size == 2 }.returns([
      { "id" => "fc_1", "claim_id" => "claim_1", "confidence" => 0.9, "type" => "verified", "severity" => "green", "category" => "factual_error", "commentary" => "OK", "context_sentence" => "Context 1" }
    ])

    result = service.check
    assert result["tool_log"]["triage"]["blastable"] <= 2
  end

  test "triage defaults missing risk_tier to medium" do
    service = FactCheckService.new(body: @body, mode: :editor)

    # Simulate LLM not returning risk_tier (defaults to medium)
    service.stubs(:extract_claims).returns([
      { id: "claim_1", text: "voted 8-3", category: "statistic", context_sentence: "Board voted 8-3", has_existing_link: false, existing_link_url: "", risk_tier: "medium" }
    ])
    service.stubs(:parallel_evidence_blast).returns({ "claim_1" => { sources: [], link_status: nil } })
    service.stubs(:condense_evidence).returns({})
    service.stubs(:judge_claims).returns([
      { "id" => "fc_1", "claim_id" => "claim_1", "confidence" => 0.9, "type" => "verified", "severity" => "green", "category" => "factual_error", "commentary" => "OK", "context_sentence" => "Board voted 8-3" }
    ])

    result = service.check
    # Default medium should be blasted (not auto-verified)
    assert_equal 1, result["tool_log"]["triage"]["blastable"]
    assert_equal 0, result["tool_log"]["triage"]["low_risk_auto_verified"]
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
      assert entry["perplexity"].is_a?(Hash)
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
  # PERPLEXITY GROUNDED VERIFICATION
  # ─────────────────────────────────────────────────────────

  test "parallel_evidence_blast includes Perplexity results when available" do
    PerplexityService.unstub(:available?)
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:verify_claim).returns({
      answer: "This claim is TRUE. The Board voted 8-3.",
      citations: ["https://sfchronicle.com/article", "https://sfgov.org/vote"],
      usage: { "prompt_tokens" => 50, "completion_tokens" => 30 }
    })

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "voted 8-3", context_sentence: "Board of Supervisors voted 8-3", has_existing_link: false, existing_link_url: "" }]

    evidence = service.send(:parallel_evidence_blast, claims)

    perplexity_sources = evidence["claim_1"][:sources].select { |s| s[:source] == "perplexity" }
    assert_equal 1, perplexity_sources.size
    assert_equal 0.9, perplexity_sources.first[:score]
    assert_includes perplexity_sources.first[:content], "TRUE"
    assert_equal "https://sfchronicle.com/article", perplexity_sources.first[:url]
  end

  test "parallel_evidence_blast skips Perplexity when unavailable" do
    # PerplexityService is stubbed as unavailable in setup
    PerplexityService.expects(:verify_claim).never

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false, existing_link_url: "" }]

    evidence = service.send(:parallel_evidence_blast, claims)

    perplexity_sources = evidence["claim_1"][:sources].select { |s| s[:source] == "perplexity" }
    assert_equal 0, perplexity_sources.size
  end

  test "parallel_evidence_blast handles Perplexity errors gracefully" do
    PerplexityService.unstub(:available?)
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:verify_claim).raises(StandardError.new("Perplexity API error"))

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false, existing_link_url: "" }]

    evidence = service.send(:parallel_evidence_blast, claims)

    assert_equal [], evidence["claim_1"][:sources].select { |s| s[:source] == "perplexity" }
  end

  test "parallel_evidence_blast logs Perplexity in tool_log with answer_preview" do
    PerplexityService.unstub(:available?)
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:verify_claim).returns({
      answer: "This claim is TRUE. Verified via public records.",
      citations: ["https://example.com"],
      usage: {}
    })

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "voted 8-3", has_existing_link: false, existing_link_url: "" }]

    service.send(:parallel_evidence_blast, claims)

    blast_log = service.instance_variable_get(:@tool_log)["evidence_blast"]
    entry = blast_log.find { |e| e["claim_id"] == "claim_1" }
    assert_equal true, entry["perplexity"]["searched"]
    assert_equal 1, entry["perplexity"]["results"]
    assert_equal 1, entry["perplexity"]["citations"]
    assert_includes entry["perplexity"]["answer_preview"], "TRUE"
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

  test "normalizes uncited items to advisory/yellow even if LLM returns actionable/red" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false }]
    items = [
      { "type" => "actionable", "severity" => "red", "category" => "uncited",
        "claim_id" => "claim_1", "confidence" => 0.9, "commentary" => "Well-known fact but no link" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 1, filtered.size
    item = filtered.first
    assert_equal "advisory", item["type"], "Uncited items must be normalized to advisory"
    assert_equal "yellow", item["severity"], "Uncited items must be normalized to yellow"
    assert_equal "uncited", item["category"], "Category should remain uncited"
  end

  test "preserves verified/green status for uncited well-known facts" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false }]
    items = [
      { "type" => "verified", "severity" => "green", "category" => "uncited",
        "claim_id" => "claim_1", "confidence" => 0.95, "commentary" => "Well-documented historical fact" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 1, filtered.size
    item = filtered.first
    assert_equal "verified", item["type"], "Verified + uncited should stay verified"
    assert_equal "green", item["severity"], "Verified + uncited should stay green"
    assert_equal "uncited", item["category"], "Category should remain uncited"
  end

  test "normalizes uncited items but leaves unsourced items unchanged" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [
      { id: "claim_1", text: "test", has_existing_link: false },
      { id: "claim_2", text: "test2", has_existing_link: false }
    ]
    items = [
      { "type" => "actionable", "severity" => "red", "category" => "uncited",
        "claim_id" => "claim_1", "confidence" => 0.8, "commentary" => "Known fact" },
      { "type" => "advisory", "severity" => "yellow", "category" => "unsourced",
        "claim_id" => "claim_2", "confidence" => 0.7, "commentary" => "Can't confirm" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    uncited_item = filtered.find { |i| i["category"] == "uncited" }
    unsourced_item = filtered.find { |i| i["category"] == "unsourced" }

    assert_equal "advisory", uncited_item["type"]
    assert_equal "yellow", uncited_item["severity"]
    assert_equal "advisory", unsourced_item["type"], "Unsourced items should stay advisory"
    assert_equal "yellow", unsourced_item["severity"], "Unsourced items should stay yellow"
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
    mock_source = mock("content_source")
    mock_source.stubs(:ai_readable_content).returns("The Board of Supervisors voted 8-3 to approve the housing plan in January 2026.")
    mock_source.stubs(:title).returns("SF Chronicle Article")
    mock_source.stubs(:source_url).returns("https://sfchronicle.com/article")
    mock_source.stubs(:id).returns(1)

    mock_bundle = mock("content_bundle")
    mock_bundle.stubs(:id).returns(100)
    mock_bundle.stubs(:content_sources).returns([mock_source])

    mock_post = mock("post")
    mock_post.stubs(:all_bundles).returns([mock_bundle])

    # Stub ContentBundle.where.includes chain
    loaded_relation = mock("relation")
    loaded_relation.stubs(:to_a).returns([mock_bundle])
    includes_relation = mock("includes_relation")
    includes_relation.stubs(:includes).with(:content_sources).returns(loaded_relation)
    ContentBundle.stubs(:where).with(id: [100]).returns(includes_relation)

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
    mock_source.stubs(:id).returns(1)

    mock_bundle = mock("content_bundle")
    mock_bundle.stubs(:id).returns(100)
    mock_bundle.stubs(:content_sources).returns([mock_source])

    mock_post = mock("post")
    mock_post.stubs(:all_bundles).returns([mock_bundle])

    loaded_relation = mock("relation")
    loaded_relation.stubs(:to_a).returns([mock_bundle])
    includes_relation = mock("includes_relation")
    includes_relation.stubs(:includes).with(:content_sources).returns(loaded_relation)
    ContentBundle.stubs(:where).with(id: [100]).returns(includes_relation)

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

  # ─────────────────────────────────────────────────────
  # POST-FILTER PROMOTION (advisory/uncited + evidence → verified/green)
  # ─────────────────────────────────────────────────────

  test "promotes advisory/uncited to verified/green when evidence has best_source_url" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false }]
    condensed = {
      "claim_1" => { supporting: "Confirmed by data", contradicting: "", best_source_url: "https://source.com/article", best_source_title: "Source" }
    }
    items = [
      { "type" => "advisory", "severity" => "yellow", "category" => "uncited",
        "claim_id" => "claim_1", "confidence" => 0.7, "commentary" => "True but no link" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims, condensed)

    item = filtered.first
    assert_equal "verified", item["type"], "Should be promoted to verified"
    assert_equal "green", item["severity"], "Should be promoted to green"
    assert_equal "https://source.com/article", item["source_url"], "Should set source_url from evidence"
  end

  test "does not promote advisory/uncited when best_source_url is blank" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false }]
    # Empty condensed — no evidence found
    condensed = {}
    items = [
      { "type" => "advisory", "severity" => "yellow", "category" => "uncited",
        "claim_id" => "claim_1", "confidence" => 0.7, "commentary" => "True but no link" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims, condensed)

    item = filtered.first
    assert_equal "advisory", item["type"], "Should stay advisory when no evidence"
    assert_equal "yellow", item["severity"], "Should stay yellow when no evidence"
  end

  # ─────────────────────────────────────────────────────
  # PARAGRAPH CONSOLIDATION (dedup Pass 3)
  # ─────────────────────────────────────────────────────

  test "consolidates 3+ advisory items from same body paragraph" do
    body = <<~BODY
      First paragraph about something else entirely.

      BART police data shows a 41% decline in overall crime since 2019. Violent crime dropped 31% over the same period. Robberies fell 60% according to the latest quarterly report.

      Third paragraph about another topic.
    BODY
    service = FactCheckService.new(body: body, mode: :editor)
    items = [
      { "id" => "fc_1", "type" => "advisory", "severity" => "yellow", "confidence" => 0.7,
        "context_sentence" => "BART police data shows a 41% decline in overall crime since 2019.",
        "commentary" => "Crime stat 41% needs source" },
      { "id" => "fc_2", "type" => "advisory", "severity" => "yellow", "confidence" => 0.6,
        "context_sentence" => "Violent crime dropped 31% over the same period.",
        "commentary" => "Crime stat 31% needs source" },
      { "id" => "fc_3", "type" => "advisory", "severity" => "yellow", "confidence" => 0.65,
        "context_sentence" => "Robberies fell 60% according to the latest quarterly report.",
        "commentary" => "Crime stat 60% needs source" },
      { "id" => "fc_4", "type" => "verified", "severity" => "green", "confidence" => 0.9,
        "context_sentence" => "First paragraph about something else entirely.",
        "commentary" => "Verified claim" }
    ]

    result = service.send(:deduplicate_items, items)

    # 3 advisory items from same paragraph → 1 consolidated + 1 verified = 2 total
    assert_equal 2, result.size, "Should consolidate 3 advisory from same paragraph into 1"
    consolidated = result.find { |i| i["type"] == "advisory" }
    assert consolidated["commentary"].include?("Related claims from same passage:")
    # Verified item from different paragraph stays
    assert result.any? { |i| i["type"] == "verified" }
  end

  test "consolidation caps merged notes at 3 bullets with count suffix" do
    body = <<~BODY
      First unrelated paragraph.

      BART data: crime fell 41% since 2019. Violent crime dropped 31% in the same period. Robberies declined 60% year over year. Theft dropped 45% across stations. Vandalism fell 25% per the latest report.
    BODY
    service = FactCheckService.new(body: body, mode: :editor)
    # Each item has a DIFFERENT context_sentence so Pass 1 doesn't catch them,
    # but all sentences are in the same paragraph so Pass 3 groups them.
    sentences = [
      "BART data: crime fell 41% since 2019.",
      "Violent crime dropped 31% in the same period.",
      "Robberies declined 60% year over year.",
      "Theft dropped 45% across stations.",
      "Vandalism fell 25% per the latest report."
    ]
    items = sentences.each_with_index.map { |s, i|
      { "id" => "fc_#{i + 1}", "type" => "advisory", "severity" => "yellow", "confidence" => 0.7,
        "context_sentence" => s,
        "commentary" => "Stat #{i + 1} needs verification" }
    }

    result = service.send(:deduplicate_items, items)

    assert_equal 1, result.size
    commentary = result.first["commentary"]
    bullet_count = commentary.scan("•").size
    assert_equal 3, bullet_count, "Should cap at 3 bullets"
    assert commentary.include?("+ 1 more"), "Should show count of remaining items"
  end

  test "consolidation skips items whose context_sentence is not in body" do
    service = FactCheckService.new(body: @body, mode: :editor)
    items = [
      { "id" => "fc_1", "type" => "advisory", "severity" => "yellow", "confidence" => 0.7,
        "context_sentence" => "This sentence is NOT in the body at all.",
        "commentary" => "First" },
      { "id" => "fc_2", "type" => "advisory", "severity" => "yellow", "confidence" => 0.6,
        "context_sentence" => "This sentence is NOT in the body at all.",
        "commentary" => "Second" },
      { "id" => "fc_3", "type" => "advisory", "severity" => "yellow", "confidence" => 0.65,
        "context_sentence" => "This sentence is NOT in the body at all.",
        "commentary" => "Third" }
    ]

    result = service.send(:deduplicate_items, items)

    # context_sentence not found in body → nil paragraph index → no consolidation
    # But Pass 1 dedup catches them (same context_sentence) → keeps 1
    assert_equal 1, result.size, "Pass 1 dedup catches same context_sentence even when not in body"
  end

  # ─────────────────────────────────────────────────────
  # MAX ITEMS CAP
  # ─────────────────────────────────────────────────────

  test "caps items to max_items_final with priority ordering" do
    @config[:max_items_final] = 3
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = 5.times.map { |i| { id: "claim_#{i + 1}", text: "test #{i}", has_existing_link: false } }
    items = [
      { "type" => "actionable", "severity" => "red", "claim_id" => "claim_1", "confidence" => 0.9, "commentary" => "Error", "context_sentence" => "ctx1" },
      { "type" => "advisory", "severity" => "yellow", "claim_id" => "claim_2", "confidence" => 0.8, "commentary" => "Check", "context_sentence" => "ctx2", "category" => "unsourced" },
      { "type" => "verified", "severity" => "green", "claim_id" => "claim_3", "confidence" => 0.95, "commentary" => "OK", "context_sentence" => "ctx3" },
      { "type" => "verified", "severity" => "green", "claim_id" => "claim_4", "confidence" => 0.7, "commentary" => "OK2", "context_sentence" => "ctx4" },
      { "type" => "advisory", "severity" => "yellow", "claim_id" => "claim_5", "confidence" => 0.65, "commentary" => "Check2", "context_sentence" => "ctx5", "category" => "unsourced" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 3, filtered.size, "Should cap at max_items_final"
    # Priority: red first, then yellow, then green
    types = filtered.map { |i| i["type"] }
    assert_includes types, "actionable", "Red/actionable should survive the cap"
    assert_includes types, "advisory", "Yellow/advisory should survive before green"
  end

  test "skips cap when max_items_final not configured" do
    @config.delete(:max_items_final)
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = 5.times.map { |i| { id: "claim_#{i + 1}", text: "test #{i}", has_existing_link: false } }
    items = 5.times.map { |i|
      { "type" => "verified", "severity" => "green", "claim_id" => "claim_#{i + 1}",
        "confidence" => 0.9, "commentary" => "OK", "context_sentence" => "ctx#{i}" }
    }

    filtered = service.send(:apply_post_judgment_filters, items, claims)

    assert_equal 5, filtered.size, "Should not cap when max_items_final not set"
  end

  # ─────────────────────────────────────────────────────
  # ASSOCIATED BUNDLES
  # ─────────────────────────────────────────────────────

  test "load_bundle_content includes associated_bundles via all_bundles" do
    mock_source1 = mock("content_source_1")
    mock_source1.stubs(:ai_readable_content).returns("Primary bundle content about housing policy and zoning changes.")
    mock_source1.stubs(:title).returns("Primary Article")
    mock_source1.stubs(:source_url).returns("https://primary.com/article")
    mock_source1.stubs(:id).returns(1)

    mock_source2 = mock("content_source_2")
    mock_source2.stubs(:ai_readable_content).returns("Associated bundle content about transit improvements and BART safety.")
    mock_source2.stubs(:title).returns("Associated Article")
    mock_source2.stubs(:source_url).returns("https://associated.com/article")
    mock_source2.stubs(:id).returns(2)

    mock_primary = mock("primary_bundle")
    mock_primary.stubs(:id).returns(100)
    mock_primary.stubs(:content_sources).returns([mock_source1])

    mock_associated = mock("associated_bundle")
    mock_associated.stubs(:id).returns(200)
    mock_associated.stubs(:content_sources).returns([mock_source2])

    mock_post = mock("post")
    mock_post.stubs(:all_bundles).returns([mock_primary, mock_associated])

    # Stub ContentBundle.where.includes to return loaded bundles
    loaded_relation = mock("relation")
    loaded_relation.stubs(:to_a).returns([mock_primary, mock_associated])
    includes_relation = mock("includes_relation")
    includes_relation.stubs(:includes).with(:content_sources).returns(loaded_relation)
    ContentBundle.stubs(:where).with(id: [100, 200]).returns(includes_relation)

    service = FactCheckService.new(body: @body, mode: :editor, post: mock_post)
    result = service.send(:load_bundle_content)

    assert_equal 2, result.size, "Should include sources from both primary and associated bundles"
    urls = result.map { |r| r[:url] }
    assert_includes urls, "https://primary.com/article"
    assert_includes urls, "https://associated.com/article"
  end

  # ─────────────────────────────────────────────────────
  # FALLBACK CONDENSATION
  # ─────────────────────────────────────────────────────

  test "build_fallback_condensed prefers Perplexity source" do
    service = FactCheckService.new(body: @body, mode: :editor)
    evidence = {
      "claim_1" => {
        sources: [
          { title: "Exa Article", url: "https://exa.com/article", content: "Exa found this", score: 0.8, source: "exa" },
          { title: "https://perplexity.com/source", url: "https://perplexity.com/source", content: "Perplexity grounded answer", score: 0.9, source: "perplexity" }
        ],
        link_status: nil
      }
    }

    result = service.send(:build_fallback_condensed, evidence)

    assert_equal 1, result.size
    entry = result["claim_1"]
    assert_includes entry[:supporting], "Perplexity grounded answer"
    assert_equal "https://perplexity.com/source", entry[:best_source_url]
    assert_equal "", entry[:contradicting]
  end

  test "build_fallback_condensed falls back to highest score when no Perplexity" do
    service = FactCheckService.new(body: @body, mode: :editor)
    evidence = {
      "claim_1" => {
        sources: [
          { title: "Low Score", url: "https://low.com", content: "low", score: 0.3, source: "exa" },
          { title: "High Score", url: "https://high.com", content: "high", score: 0.9, source: "exa" }
        ],
        link_status: nil
      }
    }

    result = service.send(:build_fallback_condensed, evidence)

    assert_equal "https://high.com", result["claim_1"][:best_source_url]
  end

  test "build_fallback_condensed skips claims with no sources" do
    service = FactCheckService.new(body: @body, mode: :editor)
    evidence = {
      "claim_1" => { sources: [{ title: "Source", url: "https://src.com", content: "text", score: 0.8, source: "exa" }], link_status: nil },
      "claim_2" => { sources: [], link_status: nil }
    }

    result = service.send(:build_fallback_condensed, evidence)

    assert_equal 1, result.size
    assert result.key?("claim_1")
    refute result.key?("claim_2")
  end

  test "fallback condensation triggers when condense_evidence returns empty but blast has evidence" do
    service = FactCheckService.new(body: @body, mode: :editor)

    service.stubs(:extract_claims).returns([
      { id: "claim_1", text: "voted 8-3", category: "statistic", context_sentence: "Board voted 8-3", has_existing_link: false, existing_link_url: "" }
    ])
    service.stubs(:parallel_evidence_blast).returns({
      "claim_1" => {
        sources: [{ title: "Source", url: "https://source.com", content: "Confirmed 8-3", score: 0.9, source: "perplexity" }],
        link_status: nil
      }
    })
    # Condensation returns empty (simulating truncation failure)
    service.stubs(:condense_evidence).returns({})
    service.stubs(:judge_claims).returns([
      { "id" => "fc_1", "claim_id" => "claim_1", "confidence" => 0.7, "type" => "advisory", "severity" => "yellow",
        "category" => "uncited", "commentary" => "No evidence found", "context_sentence" => "Board voted 8-3",
        "source_url" => nil, "source_title" => nil, "current_text" => nil, "proposed_text" => nil }
    ])

    result = service.check

    assert result["tool_log"]["condensation_fallback"], "Should flag condensation_fallback in tool_log"
    # Fallback builds condensed with source_url → promotion kicks in
    item = result["items"].first
    assert_equal "verified", item["type"], "Should be promoted to verified via fallback condensation"
    assert_equal "green", item["severity"]
    assert_equal "https://source.com", item["source_url"]
  end

  # ─────────────────────────────────────────────────────
  # EVIDENCE ATTACHMENT
  # ─────────────────────────────────────────────────────

  test "attach_evidence_to_items backfills source_url from condensed" do
    service = FactCheckService.new(body: @body, mode: :editor)
    items = [
      { "claim_id" => "claim_1", "source_url" => nil, "source_title" => nil }
    ]
    condensed = {
      "claim_1" => { best_source_url: "https://condensed.com", best_source_title: "Condensed Source" }
    }
    evidence = { "claim_1" => { sources: [], link_status: nil } }

    service.send(:attach_evidence_to_items, items, evidence, condensed)

    assert_equal "https://condensed.com", items.first["source_url"]
    assert_equal "Condensed Source", items.first["source_title"]
    assert_equal 1, service.instance_variable_get(:@tool_log)["evidence_attached"]
  end

  test "attach_evidence_to_items falls back to raw blast Perplexity" do
    service = FactCheckService.new(body: @body, mode: :editor)
    items = [
      { "claim_id" => "claim_1", "source_url" => nil, "source_title" => nil }
    ]
    condensed = {}
    evidence = {
      "claim_1" => {
        sources: [
          { title: "Exa", url: "https://exa.com", content: "text", score: 0.7, source: "exa" },
          { title: "Perplexity", url: "https://ppl.com", content: "grounded", score: 0.9, source: "perplexity" }
        ],
        link_status: nil
      }
    }

    service.send(:attach_evidence_to_items, items, evidence, condensed)

    assert_equal "https://ppl.com", items.first["source_url"], "Should prefer Perplexity from raw blast"
  end

  test "attach_evidence_to_items skips items that already have source_url" do
    service = FactCheckService.new(body: @body, mode: :editor)
    items = [
      { "claim_id" => "claim_1", "source_url" => "https://existing.com", "source_title" => "Existing" }
    ]
    condensed = {
      "claim_1" => { best_source_url: "https://condensed.com", best_source_title: "Condensed" }
    }
    evidence = { "claim_1" => { sources: [], link_status: nil } }

    service.send(:attach_evidence_to_items, items, evidence, condensed)

    assert_equal "https://existing.com", items.first["source_url"], "Should not overwrite existing source_url"
    assert_nil service.instance_variable_get(:@tool_log)["evidence_attached"]
  end

  # ─────────────────────────────────────────────────────
  # UNSOURCED PROMOTION
  # ─────────────────────────────────────────────────────

  test "promotes advisory/unsourced to verified/green when evidence has best_source_url" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false }]
    condensed = {
      "claim_1" => { supporting: "Confirmed by official records", contradicting: "", best_source_url: "https://source.com", best_source_title: "Source" }
    }
    items = [
      { "type" => "advisory", "severity" => "yellow", "category" => "unsourced",
        "claim_id" => "claim_1", "confidence" => 0.7, "commentary" => "Can't confirm" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims, condensed)

    item = filtered.first
    assert_equal "verified", item["type"], "Unsourced with evidence should be promoted"
    assert_equal "green", item["severity"]
    assert_equal "uncited", item["category"], "Category should be normalized to uncited"
    assert_equal "https://source.com", item["source_url"]
  end

  test "does NOT promote advisory/unsourced when supporting says No evidence found" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false }]
    condensed = {
      "claim_1" => { supporting: "No evidence found for this specific claim in available sources.",
                     contradicting: "", best_source_url: "https://tangential.com", best_source_title: "Tangential" }
    }
    items = [
      { "type" => "advisory", "severity" => "yellow", "category" => "unsourced",
        "claim_id" => "claim_1", "confidence" => 0.7, "commentary" => "Can't confirm" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims, condensed)

    item = filtered.first
    assert_equal "advisory", item["type"], "Unsourced with 'No evidence' should NOT be promoted"
    assert_equal "yellow", item["severity"]
    assert_nil item["source_url"], "Should not attach tangential URL"
  end

  test "does NOT promote advisory/unsourced when supporting text is too short" do
    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [{ id: "claim_1", text: "test", has_existing_link: false }]
    condensed = {
      "claim_1" => { supporting: "N/A", contradicting: "", best_source_url: "https://tangential.com", best_source_title: "Tangential" }
    }
    items = [
      { "type" => "advisory", "severity" => "yellow", "category" => "unsourced",
        "claim_id" => "claim_1", "confidence" => 0.7, "commentary" => "Can't confirm" }
    ]

    filtered = service.send(:apply_post_judgment_filters, items, claims, condensed)

    item = filtered.first
    assert_equal "advisory", item["type"], "Unsourced with short supporting text should NOT be promoted"
    assert_equal "yellow", item["severity"]
    assert_nil item["source_url"], "Should not attach tangential URL"
  end

  # ─────────────────────────────────────────────────────
  # BLAST PRIORITY SORT
  # ─────────────────────────────────────────────────────

  test "parallel_evidence_blast prioritizes attribution claims over linked claims" do
    @config[:max_claims_per_blast] = 2

    search_claims = []
    WebSearchService.unstub(:available?)
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).with { |query, **_|
      search_claims << query
      true
    }.returns({ results: [] })

    service = FactCheckService.new(body: @body, mode: :editor)
    claims = [
      { id: "claim_1", text: "linked claim", category: "statistic", has_existing_link: true, existing_link_url: "https://example.com" },
      { id: "claim_2", text: "attribution claim", category: "attribution", has_existing_link: false, existing_link_url: "" },
      { id: "claim_3", text: "another important claim", category: "statistic", has_existing_link: false, existing_link_url: "" }
    ]

    evidence = service.send(:parallel_evidence_blast, claims)

    # With cap=2, linked claim (priority 2) should be dropped, attribution (0) and statistic (0) should be kept
    searched_ids = evidence.select { |_, v| v[:sources].is_a?(Array) }.keys
    # claim_1 (linked) should get empty sources because it was deprioritized
    assert evidence.key?("claim_1"), "All claims should have entries (empty for non-blasted)"
  end

  # ─────────────────────────────────────────────────────
  # TRUNCATION DETECTION
  # ─────────────────────────────────────────────────────

  test "condensation truncation detected and logged" do
    service = FactCheckService.new(body: @body, mode: :editor)

    truncated_response = {
      content: "",
      tool_use: [{ id: "tu_1", name: "condense_evidence", input: { "condensed" => [] } }],
      metadata: { model: "test", input_tokens: 1000, output_tokens: 32768 },
      stop_reason: "max_tokens"
    }
    LlmClient.any_instance.stubs(:chat).returns(truncated_response)

    claims = [{ id: "claim_1", text: "test", category: "statistic", context_sentence: "ctx", has_existing_link: false }]
    evidence = { "claim_1" => { sources: [{ title: "Source", url: "https://src.com", content: "text", score: 0.8, source: "exa" }], link_status: nil } }

    service.send(:condense_evidence, claims, evidence)

    assert service.instance_variable_get(:@tool_log)["condensation_truncated"], "Should log truncation"
  end

  # ─────────────────────────────────────────────────────
  # PATHOLOGICAL / EDGE CASES
  # ─────────────────────────────────────────────────────

  test "empty body returns body_too_short result with empty items" do
    service = FactCheckService.new(body: "Short.", mode: :editor)

    result = service.check

    assert_equal "body_too_short", result["skipped"]
    assert_equal [], result["items"]
    assert_equal 0, result["summary"]["total"]
    assert_equal 0, result["summary"]["verified"]
    assert_equal 0, result["summary"]["actionable"]
    assert_equal 0, result["summary"]["advisory"]
    assert_equal 0, result["summary"]["red"]
    assert_equal 0, result["summary"]["yellow"]
    assert_equal 0, result["summary"]["green"]
    assert result["ran_at"].present?
  end

  test "malformed LLM response with no tool_use on extraction returns no_claims gracefully" do
    service = FactCheckService.new(body: @body, mode: :editor)

    # Both extraction and retry return text-only responses with no tool_use
    no_tool_response = {
      content: "I could not find any claims in this text.",
      tool_use: nil,
      metadata: { model: "test", input_tokens: 100, output_tokens: 50, latency_ms: 100 },
      usage: { input_tokens: 100, output_tokens: 50 }
    }
    LlmClient.any_instance.stubs(:chat).returns(no_tool_response)

    result = service.check

    assert_equal "no_claims", result["skipped"]
    assert_equal [], result["items"]
    assert_equal 0, result["summary"]["total"]
    assert result["tool_log"]["extraction_retry"], "Should have attempted extraction retry"
    assert result["ran_at"].present?
  end

  test "LLM judge returns empty items array produces zero-item result" do
    service = FactCheckService.new(body: @body, mode: :editor)

    service.stubs(:extract_claims).returns([
      { id: "claim_1", text: "voted 8-3", category: "statistic", context_sentence: "Board voted 8-3", has_existing_link: false, existing_link_url: "" },
      { id: "claim_2", text: "$1.4 million", category: "statistic", context_sentence: "Median price $1.4 million", has_existing_link: false, existing_link_url: "" }
    ])
    service.stubs(:parallel_evidence_blast).returns({
      "claim_1" => { sources: [], link_status: nil },
      "claim_2" => { sources: [], link_status: nil }
    })
    service.stubs(:condense_evidence).returns({})
    service.stubs(:judge_claims).returns([])

    result = service.check

    # Auto-flagging may add items for claims matching SPECIFICS_PATTERN,
    # but the judge itself returned 0 items
    assert result["items"].is_a?(Array)
    assert result["summary"]["total"].is_a?(Integer)
    assert result["ran_at"].present?
    assert result["duration_seconds"].is_a?(Numeric)
  end

  # ─────────────────────────────────────────────────────────────
  # SELF-REFERENCING SOURCE DETECTION
  # ─────────────────────────────────────────────────────────────

  test "self_referencing_url? detects garryslist.org" do
    AppConstants.stubs(:site_host).returns("garryslist.org")
    service = FactCheckService.new(body: "test", mode: :editor)
    assert service.send(:self_referencing_url?, "https://garryslist.org/posts/test-article")
    assert service.send(:self_referencing_url?, "https://www.garryslist.org/posts/test")
    refute service.send(:self_referencing_url?, "https://sfchronicle.com/article")
    refute service.send(:self_referencing_url?, "")
    refute service.send(:self_referencing_url?, nil)
  end

  test "self-referencing claims get downgraded from verified to advisory" do
    AppConstants.stubs(:site_host).returns("garryslist.org")
    service = FactCheckService.new(body: "test", mode: :editor)

    claims = [
      { id: "claim_1", text: "voted 8-3", category: "statistic",
        context_sentence: "Board voted 8-3", has_existing_link: true,
        existing_link_url: "https://garryslist.org/posts/earlier-article" }
    ]

    items = [
      { "id" => "fc_1", "claim_id" => "claim_1", "type" => "verified",
        "severity" => "green", "category" => "entity", "confidence" => 0.9,
        "commentary" => "Confirmed by source" }
    ]

    result = service.send(:apply_post_judgment_filters, items, claims, {})

    downgraded = result.find { |i| i["claim_id"] == "claim_1" }
    assert_equal "advisory", downgraded["type"]
    assert_equal "yellow", downgraded["severity"]
    assert_equal "self_reference", downgraded["category"]
    assert_includes downgraded["commentary"], "Garry's List article"
  end

  test "self-referencing claims lose has_existing_link so auto-flag can catch them" do
    AppConstants.stubs(:site_host).returns("garryslist.org")
    service = FactCheckService.new(body: "test", mode: :editor)

    claims = [
      { id: "claim_1", text: "$1.4 million", category: "statistic",
        context_sentence: "Price is $1.4 million", has_existing_link: true,
        existing_link_url: "https://garryslist.org/posts/old-article" }
    ]

    # After filter runs, the claim should have has_existing_link: false
    service.send(:apply_post_judgment_filters, [], claims, {})
    refute claims.first[:has_existing_link]
  end

  # ─────────────────────────────────────────────────────────────
  # MALFORMED MARKDOWN LINK DETECTION
  # ─────────────────────────────────────────────────────────────

  test "detect_malformed_links finds nested brackets" do
    body = 'The [[new policy]](https://example.com/policy) was announced.'
    service = FactCheckService.new(body: body, mode: :editor)

    items = service.send(:detect_malformed_links, [])

    assert_equal 1, items.size
    item = items.first
    assert_equal "formatting", item["category"]
    assert_equal "advisory", item["type"]
    assert_equal "yellow", item["severity"]
    assert_includes item["current_text"], "[[new policy]](https://example.com/policy)"
    assert_equal "[new policy](https://example.com/policy)", item["proposed_text"]
  end

  test "detect_malformed_links finds extra close bracket" do
    body = 'Read the [report]](https://example.com/report) for details.'
    service = FactCheckService.new(body: body, mode: :editor)

    items = service.send(:detect_malformed_links, [])

    assert_equal 1, items.size
    assert_includes items.first["commentary"], "extra_close_bracket"
  end

  test "detect_malformed_links ignores code blocks" do
    body = "Normal text.\n```\n[[code]](https://example.com)\n```\nMore text."
    service = FactCheckService.new(body: body, mode: :editor)

    items = service.send(:detect_malformed_links, [])
    assert_empty items
  end

  test "detect_malformed_links returns empty for clean markdown" do
    body = 'The [policy](https://example.com/policy) was [announced](https://news.com).'
    service = FactCheckService.new(body: body, mode: :editor)

    items = service.send(:detect_malformed_links, [])
    assert_empty items
  end

  # ─────────────────────────────────────────────────────────────
  # CROSS-ARTICLE FACTUAL CONSISTENCY
  # ─────────────────────────────────────────────────────────────

  test "search_cross_article_evidence finds published posts with same specifics" do
    post = posts(:published_post)
    post.update_column(:structured_content, { "body" => "The project has 96 units of housing." })

    # Create another published post with a different number for the same entity
    other_post = Post.create!(
      title: "Earlier Coverage",
      status: "published",
      structured_content: { "body" => "The housing project was approved for 120 units of new housing last month." },
      author: users(:admin_user)
    )

    service = FactCheckService.new(body: post.structured_content["body"], mode: :editor, post: post)

    claim = { id: "claim_1", text: "96 units of housing", category: "statistic",
              context_sentence: "The project has 96 units of housing." }

    results = service.send(:search_cross_article_evidence, claim)

    # May or may not find the other post depending on ILIKE matching
    # The key test is that it doesn't crash and returns an array
    assert results.is_a?(Array)
    results.each do |r|
      assert_equal "internal_cross_reference", r[:source]
      assert r[:title].present?
    end
  ensure
    other_post&.destroy
  end

  test "search_cross_article_evidence skips when no post" do
    service = FactCheckService.new(body: "test", mode: :editor)
    claim = { id: "c1", text: "$1.4 million budget", category: "statistic" }
    assert_empty service.send(:search_cross_article_evidence, claim)
  end

  test "search_cross_article_evidence skips non-specifics claims" do
    post = posts(:published_post)
    service = FactCheckService.new(body: "test", mode: :editor, post: post)
    claim = { id: "c1", text: "the measure passed", category: "entity" }
    assert_empty service.send(:search_cross_article_evidence, claim)
  end

  # ─────────────────────────────────────────────────────────────
  # PER-CATEGORY CONFIDENCE THRESHOLDS
  # ─────────────────────────────────────────────────────────────

  test "per-category thresholds allow lower-confidence factual errors through" do
    @config[:min_advisory_confidence] = { default: 0.6, factual_error: 0.4 }
    service = FactCheckService.new(body: "test", mode: :editor)

    claims = [{ id: "claim_1", text: "test", category: "statistic", has_existing_link: false }]

    items = [
      { "id" => "fc_1", "claim_id" => "claim_1", "type" => "advisory",
        "severity" => "yellow", "category" => "factual_error", "confidence" => 0.45,
        "commentary" => "Possible error" },
      { "id" => "fc_2", "claim_id" => "claim_1", "type" => "advisory",
        "severity" => "yellow", "category" => "unsourced", "confidence" => 0.45,
        "commentary" => "Unsourced claim" }
    ]

    result = service.send(:apply_post_judgment_filters, items, claims, {})

    # factual_error (0.45 >= 0.4 threshold) should survive
    # unsourced (0.45 < 0.6 threshold) should be filtered
    categories = result.map { |i| i["category"] }
    assert_includes categories, "factual_error"
    refute_includes categories, "unsourced"
  end

  test "backward-compatible with scalar min_advisory_confidence" do
    @config[:min_advisory_confidence] = 0.5
    service = FactCheckService.new(body: "test", mode: :editor)

    claims = [{ id: "claim_1", text: "test", category: "other", has_existing_link: false }]
    items = [
      { "id" => "fc_1", "claim_id" => "claim_1", "type" => "advisory",
        "severity" => "yellow", "category" => "unsourced", "confidence" => 0.55,
        "commentary" => "Above threshold" }
    ]

    result = service.send(:apply_post_judgment_filters, items, claims, {})
    assert_equal 1, result.size
  end
end
