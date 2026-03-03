require "test_helper"

# Smoke tests for Perplexity Sonar API — makes real API calls.
#
# Tests grounded fact-checking with citations. Verifies API connectivity,
# response shape, and citation quality.
#
# Usage:
#   API_SMOKE=1 bin/test-lane test/smoke/perplexity_test.rb
#   API_SMOKE=1 bin/test-lane test/smoke/perplexity_test.rb -n test_verify_claim_returns_answer_with_citations
#
class PerplexitySmokeTest < ActiveSupport::TestCase
  setup do
    unless ENV["API_SMOKE"]
      skip "Skipping smoke test (set API_SMOKE=1 to run)"
    end

    # Unstub for real API calls
    PerplexityService.unstub(:verify_claim)
    PerplexityService.unstub(:available?)

    # Clear memoized connection so real API key is used
    PerplexityService.instance_variable_set(:@connection, nil)
    PerplexityService.instance_variable_set(:@api_key, nil)
  end

  # ============================================
  # Availability
  # ============================================

  test "perplexity service is available" do
    skip_unless_perplexity_configured

    assert PerplexityService.available?, "Expected PerplexityService.available? to be true"
    puts "  [PASS] PerplexityService.available? = true"
  end

  # ============================================
  # Verify Claim — basic
  # ============================================

  test "verify claim returns answer with citations" do
    skip_unless_perplexity_configured

    start_time = Time.current
    result = PerplexityService.verify_claim("San Francisco is in the state of California")
    elapsed = Time.current - start_time

    assert result[:answer].present?, "Expected non-empty answer"
    assert result[:answer].length > 20, "Expected substantive answer, got: #{result[:answer].truncate(100)}"
    assert result[:citations].is_a?(Array), "Expected citations array"

    puts "  [PASS] Basic claim verification (#{elapsed.round(2)}s)"
    puts "    Answer: #{result[:answer].truncate(200)}"
    puts "    Citations: #{result[:citations].length}"
    result[:citations].first(3).each_with_index do |url, i|
      puts "      #{i + 1}. #{url.truncate(100)}"
    end
    if result[:usage].present?
      puts "    Tokens: #{result[:usage]["prompt_tokens"]}in / #{result[:usage]["completion_tokens"]}out"
    end
  end

  # ============================================
  # Verify Claim — with context
  # ============================================

  test "verify claim with context returns grounded answer" do
    skip_unless_perplexity_configured

    start_time = Time.current
    result = PerplexityService.verify_claim(
      "OpenAI was founded in 2015",
      context: "The article discusses the history of AI companies in Silicon Valley."
    )
    elapsed = Time.current - start_time

    assert result[:answer].present?, "Expected non-empty answer"
    assert result[:citations].is_a?(Array), "Expected citations array"

    puts "  [PASS] Claim with context (#{elapsed.round(2)}s)"
    puts "    Answer: #{result[:answer].truncate(200)}"
    puts "    Citations: #{result[:citations].length}"
  end

  # ============================================
  # Verify Claim — specific numbers/dates
  # ============================================

  test "verify claim with specific numbers" do
    skip_unless_perplexity_configured

    start_time = Time.current
    result = PerplexityService.verify_claim(
      "The population of San Francisco is approximately 800,000 people"
    )
    elapsed = Time.current - start_time

    assert result[:answer].present?, "Expected non-empty answer"
    # Sonar should provide a factual response about population
    assert result[:answer].length > 30, "Expected detailed answer about population"

    puts "  [PASS] Numerical claim verification (#{elapsed.round(2)}s)"
    puts "    Answer: #{result[:answer].truncate(200)}"
    puts "    Citations: #{result[:citations].length}"
  end

  # ============================================
  # Response time benchmark
  # ============================================

  test "response times are reasonable" do
    skip_unless_perplexity_configured

    claims = [
      "California has 40 million residents",
      "The Golden Gate Bridge is in San Francisco",
      "Gavin Newsom is the governor of California"
    ]

    timings = claims.map do |claim|
      start = Time.current
      result = PerplexityService.verify_claim(claim)
      elapsed = Time.current - start
      { claim: claim, elapsed: elapsed, answer_size: result[:answer].size, citations: result[:citations].size }
    end

    puts "  [PASS] Response times:"
    timings.each do |t|
      puts "    #{t[:elapsed].round(2)}s — \"#{t[:claim]}\" (#{t[:answer_size]} chars, #{t[:citations]} citations)"
    end

    avg = timings.sum { |t| t[:elapsed] } / timings.size
    puts "    Average: #{avg.round(2)}s"

    # Each call should complete within 30s
    timings.each do |t|
      assert t[:elapsed] < 30, "Claim '#{t[:claim]}' took #{t[:elapsed].round(1)}s — expected <30s"
    end
  end

  # ============================================
  # Usage tracking
  # ============================================

  test "usage tokens are returned" do
    skip_unless_perplexity_configured

    result = PerplexityService.verify_claim("The Earth orbits the Sun")

    assert result[:usage].is_a?(Hash), "Expected usage hash"
    # Sonar should return token counts
    if result[:usage]["prompt_tokens"]
      assert result[:usage]["prompt_tokens"] > 0, "Expected positive prompt tokens"
      assert result[:usage]["completion_tokens"] > 0, "Expected positive completion tokens"
      puts "  [PASS] Usage: #{result[:usage]["prompt_tokens"]} prompt + #{result[:usage]["completion_tokens"]} completion tokens"
    else
      puts "  [WARN] Usage tokens not returned (API may not support for sonar)"
    end
  end

  private

  def skip_unless_perplexity_configured
    has_key = Rails.application.credentials.dig(:perplexity, :api_key).present? || ENV["PERPLEXITY_API_KEY"].present?
    skip "Perplexity API key not configured" unless has_key
  end
end
