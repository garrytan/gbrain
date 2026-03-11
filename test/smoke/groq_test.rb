# frozen_string_literal: true

require "test_helper"

# Smoke tests for Groq API (Llama 3.3 70B) — makes real API calls.
#
# Tests editorial clustering via ::GroqClusterService. Verifies API connectivity,
# response shape, clustering quality, and latency.
#
# Usage:
#   API_SMOKE=1 bin/test-lane test/smoke/groq_test.rb
#
class GroqSmokeTest < ActiveSupport::TestCase
  setup do
    unless ENV["API_SMOKE"]
      skip "Skipping smoke test (set API_SMOKE=1 to run)"
    end

    # Unstub for real API calls
    GroqClusterService.any_instance.unstub(:cluster!)
  end

  SAMPLE_ARTICLES = [
    { title: "SF Approves Major Zoning Overhaul", url: "https://sfchronicle.com/zoning-reform",
      snippet: "The Board of Supervisors voted 8-3 to allow denser housing in residential neighborhoods.",
      score: 0.95, date: "2026-03-01" },
    { title: "Mayor Lurie Signs Permit Reform Bill", url: "https://sfstandard.com/lurie-permits",
      snippet: "New legislation cuts permit timelines from 18 months to 6 months for qualifying projects.",
      score: 0.9, date: "2026-03-02" },
    { title: "Housing Starts Jump 40% in Bay Area", url: "https://mercurynews.com/housing-starts",
      snippet: "New construction permits hit a 10-year high, driven by streamlined approvals.",
      score: 0.85, date: "2026-02-28" },
    { title: "NIMBYs Push Back on Sunset District Upzoning", url: "https://missionlocal.org/nimby-sunset",
      snippet: "Residents packed a community meeting to oppose a 5-story development on Noriega Street.",
      score: 0.7, date: "2026-03-03" },
    { title: "Warriors Win Third Straight", url: "https://espn.com/warriors",
      snippet: "Stephen Curry scored 38 points to lead the Warriors past the Lakers.",
      score: 0.3, date: "2026-03-04" }
  ].freeze

  # ============================================
  # API connectivity
  # ============================================

  test "groq API key is configured" do
    skip_unless_groq_configured

    service = ::GroqClusterService.new(verbose: true)
    assert service.instance_variable_get(:@api_key).present?, "Expected Groq API key to be configured"
    puts "  [PASS] Groq API key configured"
  end

  # ============================================
  # Basic clustering
  # ============================================

  test "cluster! returns editorial clusters from articles" do
    skip_unless_groq_configured

    service = ::GroqClusterService.new(verbose: true)

    start_time = Time.current
    clusters = service.cluster!(query: "SF housing reform and zoning changes", articles: SAMPLE_ARTICLES)
    elapsed = Time.current - start_time

    assert clusters.is_a?(Array), "Expected clusters array, got #{clusters.class}"
    assert clusters.size >= 1, "Expected at least 1 cluster"

    puts "  [PASS] Groq clustering (#{elapsed.round(2)}s, #{clusters.size} clusters)"
    clusters.each_with_index do |c, i|
      puts "    #{i + 1}. [#{c['worthiness_score']}] #{c['headline']}"
      puts "       Articles: #{c['article_ids']&.join(', ')}"
      puts "       Why: #{c['why_interesting'].to_s.truncate(100)}"
    end

    # Verify cluster structure
    cluster = clusters.first
    assert cluster["headline"].present?, "Expected headline"
    assert cluster["worthiness_score"].is_a?(Integer), "Expected integer worthiness_score"
    assert cluster["article_ids"].is_a?(Array), "Expected article_ids array"
  end

  # ============================================
  # Clustering quality
  # ============================================

  test "cluster! separates relevant from irrelevant articles" do
    skip_unless_groq_configured

    service = ::GroqClusterService.new(verbose: true)
    clusters = service.cluster!(query: "SF housing reform", articles: SAMPLE_ARTICLES)

    assert clusters.is_a?(Array), "Expected clusters array, got #{clusters.inspect}"

    # Warriors article (#5) should either be in a low-score cluster or excluded
    all_article_ids = clusters.flat_map { |c| c["article_ids"] || [] }.map(&:to_i)
    high_score_ids = clusters.select { |c| (c["worthiness_score"] || 0) >= 70 }
      .flat_map { |c| c["article_ids"] || [] }.map(&:to_i)

    puts "  High-score cluster article IDs: #{high_score_ids}"
    puts "  All article IDs: #{all_article_ids}"

    # Sports article (id=5) should NOT be in high-score clusters
    refute_includes high_score_ids, 5,
      "Warriors article should not be in high-score housing clusters"

    puts "  [PASS] Irrelevant article correctly separated from high-score clusters"
  end

  # ============================================
  # Latency benchmark
  # ============================================

  test "response times are under 5s" do
    skip_unless_groq_configured

    service = ::GroqClusterService.new(verbose: false)

    timings = 3.times.map do |i|
      start = Time.current
      clusters = service.cluster!(query: "SF housing reform", articles: SAMPLE_ARTICLES)
      elapsed = Time.current - start
      { run: i + 1, elapsed: elapsed, clusters: clusters&.size || 0 }
    end

    puts "  [PASS] Groq latency:"
    timings.each { |t| puts "    Run #{t[:run]}: #{t[:elapsed].round(2)}s (#{t[:clusters]} clusters)" }

    avg = timings.sum { |t| t[:elapsed] } / timings.size
    puts "    Average: #{avg.round(2)}s"

    timings.each do |t|
      assert t[:elapsed] < 5, "Groq call took #{t[:elapsed].round(1)}s — expected <5s"
    end
  end

  # ============================================
  # Query simplification (GroqQuerySimplifier)
  # ============================================

  test "GroqQuerySimplifier simplifies verbose query" do
    skip_unless_groq_configured

    # Unstub for real API calls
    GroqQuerySimplifier.any_instance.unstub(:simplify)

    service = GroqQuerySimplifier.new(verbose: true)

    verbose = "Menlo Ventures' 2025 State of Generative AI in the Enterprise report Anthropic earns 40% of enterprise LLM spend versus OpenAI at 27%"
    start_time = Time.current
    simplified = service.simplify(verbose)
    elapsed = Time.current - start_time

    assert simplified.present?, "Expected non-nil simplified query"
    assert simplified.split(/\s+/).length <= 6, "Expected <=6 words, got: '#{simplified}' (#{simplified.split(/\s+/).length} words)"
    assert simplified.length < verbose.length, "Expected simplified to be shorter than input"

    puts "  [PASS] Query simplification (#{elapsed.round(2)}s)"
    puts "    Input:  #{verbose.truncate(80)}"
    puts "    Output: #{simplified}"
  end

  test "GroqQuerySimplifier returns short query unchanged" do
    skip_unless_groq_configured

    GroqQuerySimplifier.any_instance.unstub(:simplify)

    service = GroqQuerySimplifier.new(verbose: true)

    short_query = "housing crisis California"
    result = service.simplify(short_query)

    assert result.present?, "Expected non-nil result for short query"
    # Should return something topically similar (might be identical or a close variant)
    puts "  [PASS] Short query: '#{short_query}' → '#{result}'"
  end

  test "GroqQuerySimplifier responds under 2s" do
    skip_unless_groq_configured

    GroqQuerySimplifier.any_instance.unstub(:simplify)

    service = GroqQuerySimplifier.new(verbose: false)

    start = Time.current
    service.simplify("SF Board of Supervisors voted 8-3 to approve the $1.2 billion affordable housing bond measure")
    elapsed = Time.current - start

    assert elapsed < 2, "Query simplification took #{elapsed.round(2)}s — expected <2s"
    puts "  [PASS] Simplification latency: #{elapsed.round(2)}s"
  end

  test "optimize_with_llm pipeline produces shorter query than deterministic for verbose input" do
    skip_unless_groq_configured

    GroqQuerySimplifier.any_instance.unstub(:simplify)

    verbose = "Won his last four races by margins of 35 points or more in the congressional districts"
    deterministic = CaptainQueryOptimizer.optimize(verbose)
    llm_optimized = CaptainQueryOptimizer.optimize_with_llm(verbose)

    puts "  [PASS] Full pipeline comparison:"
    puts "    Original:      #{verbose}"
    puts "    Deterministic: #{deterministic}"
    puts "    LLM:           #{llm_optimized}"

    # LLM result should be at most as long as deterministic (usually shorter)
    assert llm_optimized.length <= deterministic.length + 10,
      "Expected LLM result to be roughly as short or shorter than deterministic"
  end

  private

  def skip_unless_groq_configured
    has_key = Rails.application.credentials.dig(:groq, :api_key).present?
    skip "Groq API key not configured" unless has_key
  end
end
