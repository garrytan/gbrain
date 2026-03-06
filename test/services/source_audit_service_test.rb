require "test_helper"

class SourceAuditServiceTest < ActiveSupport::TestCase
  SAMPLE_BODY = <<~BODY
    The San Francisco Board of Supervisors voted 8-3 to approve the housing reform package on January 15, 2026.
    According to the SF Chronicle, this represents a major shift in city policy. The budget allocates $2.3 million
    for affordable housing construction. Mayor Breed praised the decision, calling it "a victory for common sense."
    Oakland is considering similar legislation after seeing SF's success with streamlined permitting.
  BODY

  setup do
    # Stub Haiku LLM for claim extraction
    stub_claim_extraction
    # Stub WebSearchService as available
    WebSearchService.stubs(:available?).returns(true)
    # Stub config
    AppConstants.stubs(:source_audit).returns({
      enabled: true,
      max_searches: 8,
      min_body_words: 10,
      min_relevance_score: 0.5,
      blocked_domains: ["medium.com"]
    })
  end

  # ─────────────────────────────────────────────────────────
  # Gate checks
  # ─────────────────────────────────────────────────────────

  test "returns unchanged body when disabled" do
    AppConstants.stubs(:source_audit).returns({ enabled: false, max_searches: 8, min_body_words: 10, min_relevance_score: 0.5, blocked_domains: [] })

    result = SourceAuditService.new(SAMPLE_BODY).audit

    assert_equal SAMPLE_BODY, result[:patched_body]
    assert_equal "disabled", result[:audit][:skipped]
  end

  test "returns unchanged body when Exa unavailable" do
    WebSearchService.stubs(:available?).returns(false)

    result = SourceAuditService.new(SAMPLE_BODY).audit

    assert_equal SAMPLE_BODY, result[:patched_body]
    # Should still extract claims even without Exa
    assert result[:audit][:claims_found] >= 0
    assert_equal 0, result[:audit][:claims_sourced]
    assert_equal 0, result[:audit][:searches_performed]
  end

  test "returns unchanged body when body too short" do
    AppConstants.stubs(:source_audit).returns({ enabled: true, max_searches: 8, min_body_words: 1000, min_relevance_score: 0.5, blocked_domains: [] })

    result = SourceAuditService.new("Short body.").audit

    assert_equal "Short body.", result[:patched_body]
    assert_equal "body_too_short", result[:audit][:skipped]
  end

  # ─────────────────────────────────────────────────────────
  # Claim extraction
  # ─────────────────────────────────────────────────────────

  test "extracts claims from body via Haiku" do
    service = SourceAuditService.new(SAMPLE_BODY)
    claims = service.send(:extract_claims)

    assert claims.size >= 1
    assert claims.first.key?(:factual_core)
    assert claims.first.key?(:priority)
  end

  # ─────────────────────────────────────────────────────────
  # Exa search
  # ─────────────────────────────────────────────────────────

  test "searches Exa for each claim" do
    WebSearchService.stubs(:search).returns({
      results: [{ title: "SF Housing Vote", url: "https://sfchronicle.com/housing", content: "Details...", score: 0.8 }]
    })

    service = SourceAuditService.new(SAMPLE_BODY)
    claims = [{ factual_core: "voted 8-3", attribution: "Board of Supervisors", priority: "high", context_sentence: "..." }]
    results = service.send(:search_for_sources, claims)

    assert results.key?("voted 8-3")
    assert_equal "SF Housing Vote", results["voted 8-3"][:title]
  end

  test "parallel Exa searches collect all results" do
    call_count = Concurrent::AtomicFixnum.new(0)
    WebSearchService.stubs(:search).with do |query, **_opts|
      call_count.increment
      true
    end.returns({
      results: [{ title: "Result", url: "https://example.com/article", content: "...", score: 0.8 }]
    })

    service = SourceAuditService.new(SAMPLE_BODY)
    claims = 3.times.map do |i|
      { factual_core: "claim #{i}", attribution: "", priority: "normal", context_sentence: "..." }
    end
    results = service.send(:search_for_sources, claims)

    assert_equal 3, results.size
    assert_equal 3, call_count.value
  end

  # ─────────────────────────────────────────────────────────
  # Patching
  # ─────────────────────────────────────────────────────────

  test "patches body with verified sources via exact match" do
    body = "The city voted 8-3 on the proposal."
    patches = [
      { original_text: "voted 8-3", patched_text: "[voted 8-3](https://sfchron.com/vote)", applied: false }
    ]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_includes result[:patched_body], "[voted 8-3](https://sfchron.com/vote)"
    assert patches.first[:applied]
  end

  test "skips ambiguous matches where original_text appears more than once" do
    body = "The vote was 8-3. Another vote was 8-3."
    patches = [
      { original_text: "8-3", patched_text: "[8-3](https://example.com)", applied: false }
    ]

    result = SafeTextPatcher.apply_patches(body, patches)

    # Should not patch (ambiguous)
    refute_includes result[:patched_body], "[8-3]"
    refute patches.first[:applied]
  end

  test "respects max_searches limit" do
    AppConstants.stubs(:source_audit).returns({
      enabled: true,
      max_searches: 2,
      min_body_words: 10,
      min_relevance_score: 0.5,
      blocked_domains: []
    })

    search_count = Concurrent::AtomicFixnum.new(0)
    WebSearchService.stubs(:search).with do |_q, **_opts|
      search_count.increment
      true
    end.returns({ results: [{ title: "R", url: "https://example.com/a", content: "...", score: 0.8 }] })

    service = SourceAuditService.new(SAMPLE_BODY)
    claims = 5.times.map do |i|
      { factual_core: "claim #{i}", attribution: "", priority: "normal", context_sentence: "..." }
    end
    service.send(:search_for_sources, claims)

    assert_operator search_count.value, :<=, 2
  end

  test "excludes existing URLs from search results" do
    existing = ["https://sfchronicle.com/housing"]
    WebSearchService.stubs(:search).returns({
      results: [
        { title: "Already linked", url: "https://sfchronicle.com/housing", content: "...", score: 0.9 },
        { title: "New source", url: "https://sfexaminer.com/housing", content: "...", score: 0.7 }
      ]
    })

    service = SourceAuditService.new(SAMPLE_BODY, existing_urls: existing)
    claims = [{ factual_core: "voted 8-3", attribution: "", priority: "normal", context_sentence: "..." }]
    results = service.send(:search_for_sources, claims)

    # Should pick the second result (not the existing URL)
    assert_equal "New source", results["voted 8-3"][:title]
  end

  test "filters blocked domains from search results" do
    WebSearchService.stubs(:search).returns({
      results: [
        { title: "Medium article", url: "https://medium.com/housing-take", content: "...", score: 0.9 },
        { title: "Good source", url: "https://sfchronicle.com/housing", content: "...", score: 0.7 }
      ]
    })

    service = SourceAuditService.new(SAMPLE_BODY)
    claims = [{ factual_core: "voted 8-3", attribution: "", priority: "normal", context_sentence: "..." }]
    results = service.send(:search_for_sources, claims)

    assert_equal "Good source", results["voted 8-3"][:title]
  end

  # ─────────────────────────────────────────────────────────
  # C7: Captain fallback when Exa finds no match
  # ─────────────────────────────────────────────────────────

  test "falls back to Captain when Exa returns no matching results" do
    # Exa returns results but none pass the min_score filter
    WebSearchService.stubs(:search).returns({
      results: [{ title: "Low Score", url: "https://example.com/low", content: "...", score: 0.1 }]
    })

    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:search_all).returns({
      results: [
        { title: "WaPo Source", url: "https://washingtonpost.com/vote", snippet: "Vote details.", date: "2026-01-15", source: "washpost" }
      ],
      errors: []
    })

    service = SourceAuditService.new(SAMPLE_BODY)
    claims = [{ factual_core: "voted 8-3", attribution: "Board of Supervisors", priority: "high", context_sentence: "..." }]
    results = service.send(:search_for_sources, claims)

    assert_equal "WaPo Source", results["voted 8-3"][:title]
    assert_equal "https://washingtonpost.com/vote", results["voted 8-3"][:url]
  end

  test "passes caller_name and caller_context to Captain search_all" do
    WebSearchService.stubs(:search).returns({ results: [] })
    CaptainService.stubs(:available?).returns(true)
    CaptainService.expects(:search_all).with(
      anything,
      limit_per_dataset: 1,
      caller_name: "source_audit",
      caller_context: "post_42"
    ).returns({ results: [], errors: [] })

    service = SourceAuditService.new(SAMPLE_BODY, post_id: 42)
    claims = [{ factual_core: "voted 8-3", attribution: "", priority: "high", context_sentence: "..." }]
    service.send(:search_for_sources, claims)
  end

  test "does not call Captain when Exa finds a match" do
    WebSearchService.stubs(:search).returns({
      results: [{ title: "Good Exa Source", url: "https://sfchronicle.com/vote", content: "Details.", score: 0.8 }]
    })

    CaptainService.stubs(:available?).returns(true)
    CaptainService.expects(:search_all).never

    service = SourceAuditService.new(SAMPLE_BODY)
    claims = [{ factual_core: "voted 8-3", attribution: "", priority: "high", context_sentence: "..." }]
    results = service.send(:search_for_sources, claims)

    assert_equal "Good Exa Source", results["voted 8-3"][:title]
  end

  # ─────────────────────────────────────────────────────────
  # Audit report
  # ─────────────────────────────────────────────────────────

  test "returns audit report with correct structure" do
    # Full pipeline: extract claims -> search -> patch -> apply
    WebSearchService.stubs(:search).returns({
      results: [{ title: "Source", url: "https://sfchron.com/vote", content: "Details", score: 0.8 }]
    })
    stub_patching

    result = SourceAuditService.new(SAMPLE_BODY).audit

    audit = result[:audit]
    assert audit.key?(:claims_found)
    assert audit.key?(:claims_sourced)
    assert audit.key?(:searches_performed)
    assert audit.key?(:patches)
    assert audit.key?(:warnings)
    assert_kind_of Array, audit[:patches]
    assert_kind_of Array, audit[:warnings]
  end

  # ─────────────────────────────────────────────────────────
  # Error handling
  # ─────────────────────────────────────────────────────────

  test "handles LLM error gracefully and returns unchanged body" do
    LlmClient.any_instance.stubs(:chat).raises(StandardError.new("API timeout"))

    result = SourceAuditService.new(SAMPLE_BODY).audit

    assert_equal SAMPLE_BODY, result[:patched_body]
    assert result[:audit].key?(:error)
    assert_includes result[:audit][:error], "API timeout"
  end

  private

  def stub_claim_extraction
    LlmClient.any_instance.stubs(:chat).with do |args|
      args[:tools]&.any? { |t| t[:name] == "report_unsourced_claims" }
    end.returns({
      tool_use: [{
        input: {
          claims: [
            { factual_core: "voted 8-3", attribution: "Board of Supervisors", priority: "high", context_sentence: "The SF Board of Supervisors voted 8-3..." },
            { factual_core: "$2.3 million", attribution: "", priority: "normal", context_sentence: "The budget allocates $2.3 million..." }
          ]
        }
      }]
    })
  end

  def stub_patching
    LlmClient.any_instance.stubs(:chat).with do |args|
      args[:tools]&.any? { |t| t[:name] == "apply_patches" }
    end.returns({
      tool_use: [{
        input: {
          patches: [
            { original_text: "voted 8-3", patched_text: "[voted 8-3](https://sfchron.com/vote)" }
          ]
        }
      }]
    })
  end
end
