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
      { "id" => "fc_1", "type" => "verified", "severity" => "green", "category" => "factual_error", "commentary" => "8-3 vote confirmed", "context_sentence" => "Board voted 8-3", "source_url" => "https://sfchron.com", "source_title" => "SF Chronicle", "current_text" => nil, "proposed_text" => nil },
      { "id" => "fc_2", "type" => "advisory", "severity" => "yellow", "category" => "unsourced", "commentary" => "Price slightly off", "context_sentence" => "Median price", "current_text" => nil, "proposed_text" => nil, "source_url" => nil, "source_title" => nil }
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
