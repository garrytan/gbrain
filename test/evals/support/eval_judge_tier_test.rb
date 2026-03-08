require "test_helper"
require_relative "eval_judge_tier"

class EvalJudgeTierTest < ActiveSupport::TestCase
  teardown do
    ENV.delete("EVAL_JUDGE_TIER")
  end

  test "defaults to standard when env var unset" do
    ENV.delete("EVAL_JUDGE_TIER")
    assert_equal "standard", EvalJudgeTier.current_tier
  end

  test "structural_model returns Sonnet at standard tier" do
    ENV["EVAL_JUDGE_TIER"] = "standard"
    assert_equal AnthropicAdapter::MODEL_SONNET, EvalJudgeTier.structural_model
  end

  test "persona_model returns Sonnet at standard tier" do
    ENV["EVAL_JUDGE_TIER"] = "standard"
    assert_equal AnthropicAdapter::MODEL_SONNET, EvalJudgeTier.persona_model
  end

  test "structural_model returns Haiku at fast tier" do
    ENV["EVAL_JUDGE_TIER"] = "fast"
    assert_equal AnthropicAdapter::MODEL_HAIKU, EvalJudgeTier.structural_model
  end

  test "persona_model returns Haiku at fast tier" do
    ENV["EVAL_JUDGE_TIER"] = "fast"
    assert_equal AnthropicAdapter::MODEL_HAIKU, EvalJudgeTier.persona_model
  end

  test "structural_model returns Sonnet at full tier" do
    ENV["EVAL_JUDGE_TIER"] = "full"
    assert_equal AnthropicAdapter::MODEL_SONNET, EvalJudgeTier.structural_model
  end

  test "persona_model returns Opus at full tier" do
    ENV["EVAL_JUDGE_TIER"] = "full"
    assert_equal AnthropicAdapter::MODEL_OPUS, EvalJudgeTier.persona_model
  end

  test "accepts alias haiku for fast" do
    ENV["EVAL_JUDGE_TIER"] = "haiku"
    assert_equal "fast", EvalJudgeTier.current_tier
    assert_equal AnthropicAdapter::MODEL_HAIKU, EvalJudgeTier.structural_model
  end

  test "accepts alias sonnet for standard" do
    ENV["EVAL_JUDGE_TIER"] = "sonnet"
    assert_equal "standard", EvalJudgeTier.current_tier
  end

  test "accepts alias opus for full" do
    ENV["EVAL_JUDGE_TIER"] = "opus"
    assert_equal "full", EvalJudgeTier.current_tier
    assert_equal AnthropicAdapter::MODEL_OPUS, EvalJudgeTier.persona_model
  end

  test "is case insensitive" do
    ENV["EVAL_JUDGE_TIER"] = "FULL"
    assert_equal "full", EvalJudgeTier.current_tier

    ENV["EVAL_JUDGE_TIER"] = "Fast"
    assert_equal "fast", EvalJudgeTier.current_tier
  end

  test "raises on invalid tier" do
    ENV["EVAL_JUDGE_TIER"] = "turbo"
    assert_raises(RuntimeError, /Invalid EVAL_JUDGE_TIER/) { EvalJudgeTier.current_tier }
  end

  test "tier_label returns current tier name" do
    ENV["EVAL_JUDGE_TIER"] = "fast"
    assert_equal "fast", EvalJudgeTier.tier_label
  end
end
