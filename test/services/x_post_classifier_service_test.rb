require "test_helper"

class XPostClassifierServiceTest < ActiveSupport::TestCase
  setup do
    @service = XPostClassifierService.new(verbose: false)
  end

  # ─────────────────────────────────────────────────────────
  # Response Parsing (channel-based classification)
  # ─────────────────────────────────────────────────────────

  test "parse_results handles channel assignment with high confidence" do
    response = {
      content: '[{"index": 1, "channel": "housing", "confidence": "high", "reasoning": "clearly about policy"}]'
    }

    results = @service.send(:parse_results, response, 1)

    assert_equal 1, results.length
    assert_equal "housing", results[0][:channel_name]
    assert_equal "high", results[0][:confidence]
    assert_equal "clearly about policy", results[0][:reasoning]
  end

  test "parse_results handles ignored channel" do
    response = {
      content: '[{"index": 1, "channel": "ignored", "confidence": "high", "reasoning": "food tweet"}]'
    }

    results = @service.send(:parse_results, response, 1)

    assert_equal "ignored", results[0][:channel_name]
  end

  test "parse_results handles null channel as nil (unclear)" do
    response = {
      content: '[{"index": 1, "channel": null, "confidence": "medium", "reasoning": "borderline"}]'
    }

    results = @service.send(:parse_results, response, 1)

    assert_nil results[0][:channel_name], "null should parse to nil for unclear tweets"
    assert_equal "medium", results[0][:confidence]
  end

  test "parse_results handles batch of mixed results" do
    response = {
      content: <<~JSON
        [
          {"index": 1, "channel": "elections", "confidence": "high", "reasoning": "clearly political"},
          {"index": 2, "channel": "ignored", "confidence": "high", "reasoning": "restaurant review"},
          {"index": 3, "channel": null, "confidence": "low", "reasoning": "could be either"}
        ]
      JSON
    }

    results = @service.send(:parse_results, response, 3)

    assert_equal 3, results.length
    assert_equal "elections", results[0][:channel_name]
    assert_equal "ignored", results[1][:channel_name]
    assert_nil results[2][:channel_name]
  end

  test "parse_results handles missing confidence with default" do
    response = {
      content: '[{"index": 1, "channel": "housing", "reasoning": "test"}]'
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
      content: 'Here is my analysis:\n\n[{"index": 1, "channel": "public_safety", "confidence": "high", "reasoning": "test"}]\n\nLet me know if you need more.'
    }

    results = @service.send(:parse_results, response, 1)

    assert_equal "public_safety", results[0][:channel_name]
  end

  test "parse_results handles out of order indices" do
    response = {
      content: '[{"index": 3, "channel": "housing", "confidence": "high", "reasoning": "a"}, {"index": 1, "channel": "ignored", "confidence": "low", "reasoning": "b"}]'
    }

    results = @service.send(:parse_results, response, 3)

    assert_equal "ignored", results[0][:channel_name], "Index 1 should be at position 0"
    assert_nil results[1], "Index 2 missing should be nil"
    assert_equal "housing", results[2][:channel_name], "Index 3 should be at position 2"
  end

  test "parse_results handles JSON wrapped in markdown code fences" do
    response = {
      content: "```json\n[{\"index\": 1, \"channel\": \"housing\", \"confidence\": \"high\", \"reasoning\": \"about policy\"}]\n```"
    }

    results = @service.send(:parse_results, response, 1)

    assert_equal "housing", results[0][:channel_name]
  end

  # ─────────────────────────────────────────────────────────
  # Prompt Structure
  # ─────────────────────────────────────────────────────────

  test "system prompt includes channel-based classification instructions" do
    # Need to load channels first for the prompt to render
    @service.send(:load_channels!)
    prompt = @service.send(:system_prompt)

    assert_includes prompt, "ignored"
    assert_includes prompt, "confidence"
    assert_includes prompt, "CHANNELS"
    assert_includes prompt, "null"
  end
end
