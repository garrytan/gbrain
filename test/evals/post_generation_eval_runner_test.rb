# frozen_string_literal: true

require "test_helper"
require_relative "post_generation_eval_runner"

class PostGenerationEvalRunnerTest < ActiveSupport::TestCase
  setup do
    @original_eval_tier = ENV["EVAL_TIER"]
  end

  teardown do
    if @original_eval_tier
      ENV["EVAL_TIER"] = @original_eval_tier
    else
      ENV.delete("EVAL_TIER")
    end
  end

  test "eval_tier defaults to quick" do
    ENV.delete("EVAL_TIER")
    assert_equal "quick", PostGenerationEvalRunner.eval_tier
  end

  test "eval_tier accepts lfg" do
    ENV["EVAL_TIER"] = "lfg"
    assert_equal "lfg", PostGenerationEvalRunner.eval_tier
  end

  test "eval_tier accepts mega" do
    ENV["EVAL_TIER"] = "mega"
    assert_equal "mega", PostGenerationEvalRunner.eval_tier
  end

  test "eval_thinking_mode maps quick to standard" do
    ENV["EVAL_TIER"] = "quick"
    assert_equal :standard, PostGenerationEvalRunner.eval_thinking_mode
  end

  test "eval_thinking_mode maps lfg to max_thinking" do
    ENV["EVAL_TIER"] = "lfg"
    assert_equal :max_thinking, PostGenerationEvalRunner.eval_thinking_mode
  end

  test "eval_thinking_mode maps mega to max_thinking" do
    ENV["EVAL_TIER"] = "mega"
    assert_equal :max_thinking, PostGenerationEvalRunner.eval_thinking_mode
  end

  test "eval_synthesis? is false for quick" do
    ENV["EVAL_TIER"] = "quick"
    assert_equal false, PostGenerationEvalRunner.eval_synthesis?
  end

  test "eval_synthesis? is false for lfg" do
    ENV["EVAL_TIER"] = "lfg"
    assert_equal false, PostGenerationEvalRunner.eval_synthesis?
  end

  test "eval_synthesis? is true for mega" do
    ENV["EVAL_TIER"] = "mega"
    assert_equal true, PostGenerationEvalRunner.eval_synthesis?
  end

  test "eval_tier rejects invalid tier" do
    ENV["EVAL_TIER"] = "gpt4"
    error = assert_raises(RuntimeError) { PostGenerationEvalRunner.eval_tier }
    assert_match(/Invalid EVAL_TIER=gpt4/, error.message)
    assert_match(/quick, lfg, mega, revise, agent/, error.message)
  end
end
