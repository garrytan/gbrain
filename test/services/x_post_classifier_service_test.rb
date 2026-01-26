require "test_helper"

class XPostClassifierServiceTest < ActiveSupport::TestCase
  setup do
    @service = XPostClassifierService.new(verbose: false)
  end

  # ─────────────────────────────────────────────────────────
  # Response Parsing (3-state classification)
  # ─────────────────────────────────────────────────────────

  test "parse_results handles true worthy with high confidence" do
    response = {
      content: '[{"index": 1, "is_worthy": true, "confidence": "high", "category": "housing", "reasoning": "clearly about policy"}]'
    }

    results = @service.send(:parse_results, response, 1)

    assert_equal 1, results.length
    assert_equal true, results[0][:is_worthy]
    assert_equal "high", results[0][:confidence]
    assert_equal "housing", results[0][:category]
    assert_equal "clearly about policy", results[0][:reasoning]
  end

  test "parse_results handles false worthy" do
    response = {
      content: '[{"index": 1, "is_worthy": false, "confidence": "high", "category": "personal", "reasoning": "food tweet"}]'
    }

    results = @service.send(:parse_results, response, 1)

    assert_equal false, results[0][:is_worthy]
  end

  test "parse_results handles null worthy as nil (unclear)" do
    response = {
      content: '[{"index": 1, "is_worthy": null, "confidence": "medium", "category": "unclear", "reasoning": "borderline"}]'
    }

    results = @service.send(:parse_results, response, 1)

    assert_nil results[0][:is_worthy], "null should parse to nil for unclear tweets"
    assert_equal "medium", results[0][:confidence]
  end

  test "parse_results handles batch of mixed results" do
    response = {
      content: <<~JSON
        [
          {"index": 1, "is_worthy": true, "confidence": "high", "category": "elections", "reasoning": "clearly political"},
          {"index": 2, "is_worthy": false, "confidence": "high", "category": "food", "reasoning": "restaurant review"},
          {"index": 3, "is_worthy": null, "confidence": "low", "category": "unclear", "reasoning": "could be either"}
        ]
      JSON
    }

    results = @service.send(:parse_results, response, 3)

    assert_equal 3, results.length
    assert_equal true, results[0][:is_worthy]
    assert_equal false, results[1][:is_worthy]
    assert_nil results[2][:is_worthy]
  end

  test "parse_results handles missing confidence with default" do
    response = {
      content: '[{"index": 1, "is_worthy": true, "category": "housing", "reasoning": "test"}]'
    }

    results = @service.send(:parse_results, response, 1)

    assert_equal "medium", results[0][:confidence], "Missing confidence should default to medium"
  end

  test "parse_results handles malformed JSON gracefully" do
    response = { content: "not valid json at all" }

    results = @service.send(:parse_results, response, 3)

    assert_equal 3, results.length
    assert results.all?(&:nil?), "Malformed JSON should return array of nils"
  end

  test "parse_results handles empty response" do
    response = { content: "" }

    results = @service.send(:parse_results, response, 2)

    assert_equal 2, results.length
    assert results.all?(&:nil?)
  end

  test "parse_results handles JSON with extra text around it" do
    response = {
      content: 'Here is my analysis:\n\n[{"index": 1, "is_worthy": true, "confidence": "high", "category": "policy", "reasoning": "test"}]\n\nLet me know if you need more.'
    }

    results = @service.send(:parse_results, response, 1)

    assert_equal true, results[0][:is_worthy]
  end

  test "parse_results handles out of order indices" do
    response = {
      content: '[{"index": 3, "is_worthy": true, "confidence": "high", "category": "a", "reasoning": "a"}, {"index": 1, "is_worthy": false, "confidence": "low", "category": "b", "reasoning": "b"}]'
    }

    results = @service.send(:parse_results, response, 3)

    assert_equal false, results[0][:is_worthy], "Index 1 should be at position 0"
    assert_nil results[1], "Index 2 missing should be nil"
    assert_equal true, results[2][:is_worthy], "Index 3 should be at position 2"
  end

  # ─────────────────────────────────────────────────────────
  # Prompt Structure
  # ─────────────────────────────────────────────────────────

  test "system prompt includes 3-state classification instructions" do
    prompt = XPostClassifierService::SYSTEM_PROMPT

    assert_includes prompt, "true if clearly about politics"
    assert_includes prompt, "false if clearly NOT political"
    assert_includes prompt, "null if borderline/unclear"
    assert_includes prompt, "confidence"
  end
end
