require "test_helper"
require_relative "voice_judge"

class VoiceJudgeTest < ActiveSupport::TestCase
  test "admin mode uses admin rubric criteria" do
    judge = VoiceJudge.new(mode: :admin)

    # Stub the API call to return admin rubric scores
    judge.stubs(:call_judge).returns('{"no_questions": 0.9, "actionable": 0.8, "coach_energy": 0.7}')

    result = judge.evaluate("Here's a draft thread about the budget crisis. The city spends $1.2B on homelessness with no measurable outcomes.")

    assert result[:scores].key?(:no_questions), "Admin mode should evaluate no_questions criterion"
    assert result[:scores].key?(:actionable), "Admin mode should evaluate actionable criterion"
    assert result[:scores].key?(:coach_energy), "Admin mode should evaluate coach_energy criterion"
    refute result[:scores].key?(:no_hedging), "Admin mode should not use default rubric criteria"
  end

  test "default mode uses original rubric criteria" do
    judge = VoiceJudge.new(mode: :default)

    # Stub the API call to return default rubric scores
    judge.stubs(:call_judge).returns('{"no_hedging": 0.9, "no_filler": 0.8, "direct_tone": 0.7, "uses_specifics": 0.6, "operator_energy": 0.8}')

    result = judge.evaluate("Prop K is straightforward. Vote yes. It fixes the permitting backlog that's been killing small businesses for 3 years.")

    assert result[:scores].key?(:no_hedging), "Default mode should evaluate no_hedging criterion"
    assert result[:scores].key?(:no_filler), "Default mode should evaluate no_filler criterion"
    assert result[:scores].key?(:direct_tone), "Default mode should evaluate direct_tone criterion"
    refute result[:scores].key?(:no_questions), "Default mode should not use admin rubric criteria"
  end

  test "parse_scores handles nested JSON from LLM" do
    judge = VoiceJudge.new(mode: :default)

    nested_response = '{"no_hedging": 0.9, "no_filler": 0.8, "details": {"reason": "clear language"}, "direct_tone": 0.7}'
    scores = judge.send(:parse_scores, nested_response)

    assert_equal 0.9, scores[:no_hedging]
    assert_equal 0.8, scores[:no_filler]
    assert_equal 0.7, scores[:direct_tone]
  end

  test "parse_scores handles multiline JSON response" do
    judge = VoiceJudge.new(mode: :default)

    multiline_response = <<~TEXT
      Here are the scores:
      {
        "no_hedging": 0.85,
        "no_filler": 0.9,
        "direct_tone": 0.7,
        "uses_specifics": 0.6,
        "operator_energy": 0.8
      }
    TEXT
    scores = judge.send(:parse_scores, multiline_response)

    assert_equal 0.85, scores[:no_hedging]
    assert_equal 0.9, scores[:no_filler]
    assert_equal 0.7, scores[:direct_tone]
  end

  test "parse_scores filters non-numeric values" do
    judge = VoiceJudge.new(mode: :default)

    response_with_strings = '{"no_hedging": 0.9, "meta": "some string", "no_filler": 0.8, "note": null}'
    scores = judge.send(:parse_scores, response_with_strings)

    assert_equal 0.9, scores[:no_hedging]
    assert_equal 0.8, scores[:no_filler]
    refute scores.key?(:meta), "String values should be filtered out"
    refute scores.key?(:note), "Null values should be filtered out"
  end

  test "parse_custom_criteria handles nested JSON" do
    judge = VoiceJudge.new(mode: :default)

    nested_response = '{"pass": true, "reasoning": "Good response", "meta": {"source": "eval"}}'
    result = judge.send(:parse_custom_criteria, nested_response)

    assert result[:pass]
    assert_equal "Good response", result[:reasoning]
  end
end
