require "test_helper"

class CaptainQueryOptimizerTest < ActiveSupport::TestCase
  test "strips site: prefix and extracts keywords" do
    input = "site:washingtonpost.com Departing billionaires took $1.1 trillion in wealth"
    result = CaptainQueryOptimizer.optimize(input)

    assert_includes result, "Departing"
    assert_includes result, "billionaires"
    assert_includes result, "$1.1"
    assert_includes result, "trillion"
    assert_includes result, "wealth"
    refute_includes result, "site:"
    refute_includes result, "washingtonpost"
  end

  test "strips URLs from query" do
    input = "https://example.com/article housing crisis California budget"
    result = CaptainQueryOptimizer.optimize(input)

    refute_includes result, "https://"
    refute_includes result, "example.com"
    assert_includes result, "housing"
    assert_includes result, "California"
  end

  test "removes stop words" do
    input = "the impact of the new housing policy in California"
    result = CaptainQueryOptimizer.optimize(input)

    refute_includes result.downcase.split(/\s+/), "the"
    refute_includes result.downcase.split(/\s+/), "of"
    refute_includes result.downcase.split(/\s+/), "in"
    assert_includes result, "California"
  end

  test "boosts proper nouns and numbers" do
    input = "some people in San Francisco spent $500 million on housing"
    result = CaptainQueryOptimizer.optimize(input)

    words = result.split(/\s+/)
    # San, Francisco, $500 should appear before generic words
    assert_includes words, "San"
    assert_includes words, "Francisco"
    assert_includes words, "$500"
  end

  test "limits to MAX_KEYWORDS" do
    input = "California Governor Newsom announced major housing infrastructure transportation education healthcare budget reform initiative"
    result = CaptainQueryOptimizer.optimize(input)

    assert result.split(/\s+/).length <= CaptainQueryOptimizer::MAX_KEYWORDS
  end

  test "falls back to truncated original when too few keywords" do
    input = "the the the cat"
    result = CaptainQueryOptimizer.optimize(input)

    # Should have at least some content (fallback to original tokens)
    assert result.present?
  end

  test "handles nil input" do
    assert_nil CaptainQueryOptimizer.optimize(nil)
  end

  test "handles empty string" do
    assert_equal "", CaptainQueryOptimizer.optimize("")
  end

  test "handles single word" do
    # Single word falls back to original since < MIN_KEYWORDS
    result = CaptainQueryOptimizer.optimize("housing")
    assert_equal "housing", result
  end

  test "handles already short query" do
    result = CaptainQueryOptimizer.optimize("housing crisis California")
    assert_includes result, "housing"
    assert_includes result, "California"
  end

  test "handles query with only URLs" do
    result = CaptainQueryOptimizer.optimize("https://example.com/article https://another.com/page")
    # Falls back to something since URLs get stripped
    assert result.is_a?(String)
  end

  test "removes quotes" do
    input = '"housing crisis" in "San Francisco"'
    result = CaptainQueryOptimizer.optimize(input)

    refute_includes result, '"'
    assert_includes result, "San"
    assert_includes result, "Francisco"
  end

  test "real-world fact check query optimization" do
    # This is the kind of bloated query FactCheckService sends
    input = "site:washingtonpost.com Departing billionaires took $1.1 trillion in wealth with them when they left from high-tax states according to the IRS data"
    result = CaptainQueryOptimizer.optimize(input)

    words = result.split(/\s+/)
    assert words.length <= 8
    assert words.length >= 3
    refute_includes result, "site:"
    # Should keep the important parts
    assert_includes result, "billionaires"
    assert_includes result, "$1.1"
    assert_includes result, "trillion"
  end

  test "handles unicode text" do
    result = CaptainQueryOptimizer.optimize("San Jose Mercado de Pulgas reopening")
    assert result.present?
    assert_includes result, "San"
    assert_includes result, "Jose"
  end

  test "handles query with all stop words" do
    result = CaptainQueryOptimizer.optimize("the and or but in on at to for")
    # Falls back to truncated original
    assert result.present?
  end

  # ─────────────────────────────────────────────────────────
  # optimize_with_llm
  # ─────────────────────────────────────────────────────────
  test "optimize_with_llm calls Groq for verbose queries" do
    GroqQuerySimplifier.any_instance.unstub(:simplify)
    GroqQuerySimplifier.any_instance.expects(:simplify).returns("Anthropic AI spending")

    result = CaptainQueryOptimizer.optimize_with_llm(
      "Menlo Ventures' 2025 State of Generative AI Enterprise report Anthropic earns 40% of enterprise LLM spend versus OpenAI at 27%"
    )

    assert_equal "Anthropic AI spending", result
  end

  test "optimize_with_llm falls back to deterministic on Groq nil" do
    GroqQuerySimplifier.any_instance.unstub(:simplify)
    GroqQuerySimplifier.any_instance.stubs(:simplify).returns(nil)

    result = CaptainQueryOptimizer.optimize_with_llm(
      "Menlo Ventures' 2025 State of Generative AI Enterprise report Anthropic earns 40% of enterprise LLM spend versus OpenAI at 27%"
    )

    # Should get deterministic result, not nil
    assert result.present?
    assert_not_equal "Anthropic AI spending", result
  end

  test "optimize_with_llm skips Groq for short queries" do
    GroqQuerySimplifier.any_instance.unstub(:simplify)
    GroqQuerySimplifier.any_instance.expects(:simplify).never

    result = CaptainQueryOptimizer.optimize_with_llm("housing crisis California")

    assert_includes result, "housing"
    assert_includes result, "California"
  end

  test "optimize_with_llm calls Groq when stat markers present even in short query" do
    GroqQuerySimplifier.any_instance.unstub(:simplify)
    GroqQuerySimplifier.any_instance.expects(:simplify).returns("inflation rate")

    result = CaptainQueryOptimizer.optimize_with_llm("inflation 40% increase")

    assert_equal "inflation rate", result
  end

  # ─────────────────────────────────────────────────────────
  # needs_llm_simplification? heuristic
  # ─────────────────────────────────────────────────────────
  test "needs_llm_simplification? returns false for blank" do
    refute CaptainQueryOptimizer.needs_llm_simplification?(nil)
    refute CaptainQueryOptimizer.needs_llm_simplification?("")
  end

  test "needs_llm_simplification? returns false for short queries" do
    refute CaptainQueryOptimizer.needs_llm_simplification?("housing crisis California")
    refute CaptainQueryOptimizer.needs_llm_simplification?("SF mayor election")
  end

  test "needs_llm_simplification? returns true for >5 words" do
    assert CaptainQueryOptimizer.needs_llm_simplification?("San Francisco Board Supervisors housing reform initiative")
  end

  test "needs_llm_simplification? returns true for percentage markers" do
    assert CaptainQueryOptimizer.needs_llm_simplification?("Anthropic 40% spend")
  end

  test "needs_llm_simplification? returns true for dollar markers" do
    assert CaptainQueryOptimizer.needs_llm_simplification?("housing $1.2 billion bond")
  end

  test "needs_llm_simplification? returns true for large number markers" do
    assert CaptainQueryOptimizer.needs_llm_simplification?("won 35 point margin")
    assert CaptainQueryOptimizer.needs_llm_simplification?("5 billion investment")
    assert CaptainQueryOptimizer.needs_llm_simplification?("lost 20 percent votes")
  end
end
