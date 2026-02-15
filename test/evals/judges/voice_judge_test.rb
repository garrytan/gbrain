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
end
